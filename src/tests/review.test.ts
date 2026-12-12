import { describe, expect, test } from 'bun:test';
import { exitCodeFor } from '../services/batch';
import {
  inferAddOnTax,
  isUnreadableTransaction,
  toAddOnTaxRows,
} from '../services/receipt';
import {
  reviewReceipt,
  todayInTokyo,
  totalTolerance,
} from '../services/review';
import { toReviewRows } from '../services/sheets';
import type { ReceiptAnalysis, Transaction } from '../types';

const TODAY = '2026-12-12';

function row(
  purchasedItem: string,
  amount: number,
  date = '2026-12-10',
): Transaction {
  return {
    date,
    storeName: '東武ストア 前野町店',
    majorCategory: '変動費',
    minorCategory: '食費',
    categoryItem: '食料品',
    purchasedItem,
    amount,
  };
}

function analysis(overrides: Partial<ReceiptAnalysis> = {}): ReceiptAnalysis {
  return {
    transactions: [row('ピーマン', 205), row('玉ねぎ', 128)],
    receiptTotal: 333,
    legible: true,
    legibilityNote: '',
    ...overrides,
  };
}

function reasons(target: ReceiptAnalysis): string[] {
  return reviewReceipt(target, TODAY).map((issue) => issue.reason);
}

describe('reviewReceipt', () => {
  test('passes a legible receipt whose rows add up to the total', () => {
    expect(reviewReceipt(analysis(), TODAY)).toEqual([]);
  });

  test('accepts discount and add-on tax rows that reconcile to the total', () => {
    // セブン-イレブン 2026-07-23: 463 - 189 in coupons + 21 tax = 295
    const receipt = analysis({
      transactions: [
        row('メイジブルガリアYG マスカット', 180),
        row('値引: メイジブルガリアYG マスカット', -90),
        row('PLUSカルピス睡眠・腸活200', 138),
        row('値引: PLUSカルピス睡眠・腸活200', -69),
        row('メグミルク1日分の鉄分ノムYG', 145),
        row('値引: メグミルク1日分の鉄分ノムYG', -30),
        row('消費税（外税8%）', 21),
      ],
      receiptTotal: 295,
    });
    expect(reviewReceipt(receipt, TODAY)).toEqual([]);
  });

  test('flags rows that do not add up to the total', () => {
    // Santoku 2025-06-06: blurred scan, rows summed to 2,012 against 3,522
    const issues = reviewReceipt(
      analysis({
        transactions: [row('じゃが芋', 2012, '2025-06-06')],
        receiptTotal: 3522,
      }),
      TODAY,
    );
    expect(issues.map((issue) => issue.reason)).toEqual(['total_mismatch']);
    expect(issues[0]?.detail).toContain('差 -1,510');
  });

  test('tolerates small rounding gaps', () => {
    expect(totalTolerance(333)).toBe(4);
    expect(reasons(analysis({ receiptTotal: 336 }))).toEqual([]);
    expect(reasons(analysis({ receiptTotal: 338 }))).toEqual([
      'total_mismatch',
    ]);
  });

  test('flags an unreadable total', () => {
    expect(reasons(analysis({ receiptTotal: -1 }))).toEqual([
      'total_unreadable',
    ]);
  });

  test('flags an illegible image with its reason', () => {
    const issues = reviewReceipt(
      analysis({ legible: false, legibilityNote: '全体がぼやけている' }),
      TODAY,
    );
    expect(issues[0]).toEqual({
      reason: 'illegible',
      detail: '判読しにくい画像（全体がぼやけている）',
    });
  });

  test('flags dates in the future, too far in the past, or impossible', () => {
    const at = (date: string) =>
      reasons(analysis({ transactions: [row('a', 333, date)] }));

    expect(at('2026-12-12')).toEqual([]);
    expect(at('2026-12-13')).toEqual(['date_future']);
    expect(at('2024-12-12')).toEqual([]);
    expect(at('2024-12-11')).toEqual(['date_too_old']);
    expect(at('2021-06-12')).toEqual(['date_too_old']);
    expect(at('2026-02-30')).toEqual(['date_invalid']);
  });

  test('flags a receipt whose rows disagree on the date', () => {
    expect(
      reasons(
        analysis({
          transactions: [
            row('a', 205, '2026-12-10'),
            row('b', 128, '2026-12-01'),
          ],
        }),
      ),
    ).toEqual(['date_inconsistent']);
  });

  test('reports every problem at once', () => {
    expect(
      reasons(
        analysis({
          transactions: [row('a', 100, '2021-06-12')],
          receiptTotal: 3522,
          legible: false,
        }),
      ),
    ).toEqual(['illegible', 'total_mismatch', 'date_too_old']);
  });
});

describe('todayInTokyo', () => {
  test('uses the Japanese calendar date', () => {
    // 2026-12-11 16:30 UTC is already 12-12 01:30 in Tokyo
    expect(todayInTokyo(new Date('2026-12-11T16:30:00Z'))).toBe('2026-12-12');
  });
});

describe('isUnreadableTransaction', () => {
  test('treats -1 as unknown only for ordinary items', () => {
    expect(isUnreadableTransaction(row('ピーマン', -1))).toBe(true);
    expect(isUnreadableTransaction(row('値引: 端数値引', -1))).toBe(false);
  });
});

describe('toReviewRows', () => {
  test('writes one row per held page with joined reasons', () => {
    expect(
      toReviewRows(
        [
          {
            fileId: 'file-1',
            fileName: '202606_2.pdf',
            page: 16,
            issues: [
              { reason: 'illegible', detail: '判読しにくい画像' },
              { reason: 'total_mismatch', detail: '合計が一致しない' },
            ],
            storeName: 'Santoku ときわ台店',
            date: '2025-06-06',
            receiptTotal: -1,
            itemsTotal: 2012,
          },
        ],
        '2026-12-12T00:00:00.000Z',
      ),
    ).toEqual([
      [
        '2026-12-12T00:00:00.000Z',
        '202606_2.pdf',
        16,
        '判読しにくい画像 / 合計が一致しない',
        'Santoku ときわ台店',
        '2025-06-06',
        '',
        2012,
        'file-1',
      ],
    ]);
  });
});

describe('inferAddOnTax', () => {
  test('recovers a missing single-rate add-on tax', () => {
    // ココス: 8,040 + 10% = 8,844 / CanDo: 200 + 10% = 220
    expect(inferAddOnTax([row('a', 8040)], 8844)).toEqual([
      { rate: '10%・推定', amount: 804 },
    ]);
    expect(inferAddOnTax([row('a', 200)], 220)).toEqual([
      { rate: '10%・推定', amount: 20 },
    ]);
    expect(inferAddOnTax([row('a', 333)], 359)).toEqual([
      { rate: '8%・推定', amount: 26 },
    ]);
  });

  test('leaves gaps that are not a tax rate unexplained', () => {
    // れんが亭: 4,750 vs 5,275 / グーディッシュ: 660 vs 835
    expect(inferAddOnTax([row('a', 4750)], 5275)).toEqual([]);
    expect(inferAddOnTax([row('a', 660)], 835)).toEqual([]);
    expect(inferAddOnTax([row('a', 333)], 333)).toEqual([]);
    expect(inferAddOnTax([row('a', 333)], -1)).toEqual([]);
  });
});

describe('toAddOnTaxRows', () => {
  test('adds one row per rate using the category of the largest item', () => {
    const largest = { ...row('鮭 切身', 636), categoryItem: '鮮魚' };
    expect(
      toAddOnTaxRows(
        [
          { rate: '10%', amount: 57 },
          { rate: '8%', amount: 133 },
          { rate: '8%', amount: 0 },
        ],
        [row('ピーマン', 205), largest],
      ),
    ).toEqual([
      { ...largest, purchasedItem: '消費税（外税10%）', amount: 57 },
      { ...largest, purchasedItem: '消費税（外税8%）', amount: 133 },
    ]);
  });
});

describe('exitCodeFor', () => {
  test('does not fail the job for review holds or non-receipt pages', () => {
    expect(exitCodeFor([])).toBe(0);
    expect(
      exitCodeFor([
        { stage: 'review', message: '合計が一致しない', page: 2 },
        { stage: 'analyze', message: 'no items', page: 5, unreadable: true },
      ]),
    ).toBe(0);
  });

  test('fails the job for system problems', () => {
    expect(exitCodeFor([{ stage: 'analyze', message: 'API error' }])).toBe(1);
    expect(exitCodeFor([{ stage: 'move', message: 'denied' }])).toBe(1);
    expect(exitCodeFor([{ stage: 'download', message: 'timeout' }])).toBe(1);
  });
});
