import { describe, expect, test } from 'bun:test';
import { toSheetValues } from '../services/sheets';
import type { LedgerEntry, Transaction } from '../types';

describe('toSheetValues', () => {
  test('maps plain transactions to 12 columns with receipt defaults', () => {
    const transactions: Transaction[] = [
      {
        date: '2025-10-01',
        storeName: 'コモディイイダ 上板橋店',
        majorCategory: '変動費',
        minorCategory: '食費',
        categoryItem: '食料品',
        purchasedItem: '黒酢もずく',
        amount: 139,
      },
    ];

    expect(toSheetValues(transactions)).toEqual([
      [
        '2025-10-01',
        'コモディイイダ 上板橋店',
        '変動費',
        '食費',
        '食料品',
        '黒酢もずく',
        139,
        '支出',
        '変動費',
        'receipt',
        '',
        '',
      ],
    ]);
  });

  test('preserves explicit PL metadata columns H:L', () => {
    const entries: LedgerEntry[] = [
      {
        date: '2026-12-25',
        storeName: '給与',
        majorCategory: '給与',
        minorCategory: '本業',
        categoryItem: '本業',
        purchasedItem: '給与',
        amount: 350000,
        flowType: '収入',
        expenseNature: '定期収入',
        source: 'recurring',
        paymentAccount: 'メイン銀行',
        refId: 'recurring:2026-12:給与|350000|25',
      },
    ];

    expect(toSheetValues(entries)).toEqual([
      [
        '2026-12-25',
        '給与',
        '給与',
        '本業',
        '本業',
        '給与',
        350000,
        '収入',
        '定期収入',
        'recurring',
        'メイン銀行',
        'recurring:2026-12:給与|350000|25',
      ],
    ]);
  });
});
