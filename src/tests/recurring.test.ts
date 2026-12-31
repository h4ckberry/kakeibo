import { describe, expect, test } from 'bun:test';
import type { sheets_v4 } from 'googleapis';
import {
  buildRecurringRefId,
  isRecurringEnabled,
  parseRecurringDay,
  parseRecurringRules,
  parseYearMonth,
  RECURRING_SHEET_NAME,
  resolveOccurrenceDate,
  runRecurringEntries,
  selectDueRecurringEntries,
} from '../services/recurring';

describe('recurring parsers', () => {
  test('interprets truthy and falsy enabled flags', () => {
    expect(isRecurringEnabled(true)).toBe(true);
    expect(isRecurringEnabled(1)).toBe(true);
    expect(isRecurringEnabled('TRUE')).toBe(true);
    expect(isRecurringEnabled('○')).toBe(true);
    expect(isRecurringEnabled('有効')).toBe(true);
    expect(isRecurringEnabled(false)).toBe(false);
    expect(isRecurringEnabled(0)).toBe(false);
    expect(isRecurringEnabled('FALSE')).toBe(false);
    expect(isRecurringEnabled('')).toBe(false);
    expect(isRecurringEnabled(undefined)).toBe(false);
  });

  test('parses occurrence day (1..28 or 末日)', () => {
    expect(parseRecurringDay(1)).toBe(1);
    expect(parseRecurringDay(28)).toBe(28);
    expect(parseRecurringDay('25')).toBe(25);
    expect(parseRecurringDay('10日')).toBe(10);
    expect(parseRecurringDay('末日')).toBe('末日');
    expect(parseRecurringDay(0)).toBeUndefined();
    expect(parseRecurringDay(29)).toBeUndefined();
    expect(parseRecurringDay('31')).toBeUndefined();
    expect(parseRecurringDay('abc')).toBeUndefined();
  });

  test('parses YYYY-MM strings and Sheets serial dates', () => {
    expect(parseYearMonth('2026-04')).toBe('2026-04');
    expect(parseYearMonth('2026/4')).toBe('2026-04');
    expect(parseYearMonth('2026-04-01')).toBe('2026-04');
    expect(parseYearMonth(46113)).toBe('2026-04'); // 2026-04-01
    expect(parseYearMonth('2026-13')).toBeUndefined();
    expect(parseYearMonth('')).toBeUndefined();
  });

  test('resolves 末日 across month lengths and leap years', () => {
    expect(resolveOccurrenceDate('2026-12', 25)).toBe('2026-12-25');
    expect(resolveOccurrenceDate('2026-12', '末日')).toBe('2026-12-31');
    expect(resolveOccurrenceDate('2026-04', '末日')).toBe('2026-04-30');
    expect(resolveOccurrenceDate('2026-02', '末日')).toBe('2026-02-28');
    expect(resolveOccurrenceDate('2028-02', '末日')).toBe('2028-02-29');
  });
});

describe('parseRecurringRules & selectDueRecurringEntries', () => {
  const sampleRows: unknown[][] = [
    [
      true,
      '収入',
      '定期収入',
      25,
      '給与',
      '給与',
      '本業',
      350000,
      'メイン銀行',
      '2026-04',
      '',
    ],
    [
      'TRUE',
      '支出',
      '固定費',
      '末日',
      '家賃',
      '住居費',
      '家賃',
      '¥120,000',
      'メイン銀行',
      '2026-04',
      '2027-03',
    ],
    [
      true,
      '支出',
      '固定費',
      10,
      'ジム',
      '趣味',
      '運動',
      8000,
      'クレカA',
      '2026-01',
      '2026-11',
    ],
    [
      false,
      '支出',
      '固定費',
      5,
      '無効ルール',
      '通信費',
      '回線',
      5000,
      '',
      '',
      '',
    ],
    [
      true,
      '支出',
      '固定費',
      15,
      '未来開始',
      '通信費',
      '回線',
      5000,
      '',
      '2027-01',
      '',
    ],
    [true, '支出', '固定費', 99, '不正日', '通信費', '', 1000, '', '', ''],
  ];

  test('parses only enabled and valid rules', () => {
    const rules = parseRecurringRules(sampleRows);
    expect(rules.map((rule) => rule.summary)).toEqual([
      '給与',
      '家賃',
      'ジム',
      '未来開始',
    ]);
    expect(rules[1]?.amount).toBe(120000);
    expect(rules[1]?.day).toBe('末日');
  });

  test('filters by start/end month, occurrence day <= today, and refId', () => {
    const rules = parseRecurringRules(sampleRows);

    // On Dec 24: nothing is due (給与=25, 家賃=31, ジム ended Nov, 未来開始 starts Jan)
    const dec24 = selectDueRecurringEntries(rules, '2026-12-24', new Set());
    expect(dec24.entries).toEqual([]);
    expect(dec24.dueCount).toBe(0);

    // On Dec 25: 給与 is due; 家賃 (末日=31) is not yet due
    const dec25 = selectDueRecurringEntries(rules, '2026-12-25', new Set());
    expect(dec25.entries).toHaveLength(1);
    expect(dec25.entries[0]).toEqual({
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
    });

    // On Dec 31 with 給与 already posted: only 家賃 is appended
    const existing = new Set([
      buildRecurringRefId('2026-12', {
        summary: '給与',
        amount: 350000,
        day: 25,
      }),
    ]);
    const dec31 = selectDueRecurringEntries(rules, '2026-12-31', existing);
    expect(dec31.dueCount).toBe(2);
    expect(dec31.skippedExisting).toBe(1);
    expect(dec31.entries).toHaveLength(1);
    expect(dec31.entries[0]?.date).toBe('2026-12-31');
    expect(dec31.entries[0]?.refId).toBe('recurring:2026-12:家賃|120000|末日');
  });
});

describe('runRecurringEntries', () => {
  test('skips gracefully when 定期設定 sheet does not exist', async () => {
    const fakeSheets = {
      spreadsheets: {
        get: async () => ({
          data: { sheets: [{ properties: { title: 'FY26' } }] },
        }),
      },
    } as unknown as sheets_v4.Sheets;

    const result = await runRecurringEntries({
      spreadsheetId: 'sheet-1',
      sheets: fakeSheets,
      now: new Date('2026-12-31T01:00:00+09:00'),
    });
    expect(result).toEqual({
      sheetFound: false,
      totalRules: 0,
      dueRules: 0,
      appended: 0,
      skippedExisting: 0,
      fiscalYear: 'FY26',
      refIds: [],
    });
  });

  test('appends due rows once and is idempotent on re-run', async () => {
    const appendedRows: unknown[][] = [];
    const storedRefIds: string[] = [];

    const fakeSheets = {
      spreadsheets: {
        get: async () => ({
          data: {
            sheets: [
              { properties: { title: RECURRING_SHEET_NAME } },
              { properties: { title: 'FY26' } },
            ],
          },
        }),
        values: {
          get: async ({ range }: { range: string }) => {
            if (range === `${RECURRING_SHEET_NAME}!A2:K`) {
              return {
                data: {
                  values: [
                    [
                      true,
                      '支出',
                      '固定費',
                      '末日',
                      '家賃',
                      '住居費',
                      '家賃',
                      120000,
                      '銀行A',
                      '2026-04',
                      '',
                    ],
                  ],
                },
              };
            }
            if (range === 'FY26!L2:L') {
              return {
                data: { values: storedRefIds.map((id) => [id]) },
              };
            }
            return { data: { values: [] } };
          },
          append: async ({
            requestBody,
          }: {
            requestBody: { values: unknown[][] };
          }) => {
            for (const row of requestBody.values) {
              appendedRows.push(row);
              storedRefIds.push(String(row[11] ?? ''));
            }
            return { data: {} };
          },
        },
      },
    } as unknown as sheets_v4.Sheets;

    const first = await runRecurringEntries({
      spreadsheetId: 'sheet-1',
      sheets: fakeSheets,
      now: new Date('2026-12-31T01:00:00+09:00'),
    });
    expect(first.sheetFound).toBe(true);
    expect(first.appended).toBe(1);
    expect(first.skippedExisting).toBe(0);
    expect(appendedRows).toEqual([
      [
        '2026-12-31',
        '家賃',
        '住居費',
        '家賃',
        '家賃',
        '家賃',
        120000,
        '支出',
        '固定費',
        'recurring',
        '銀行A',
        'recurring:2026-12:家賃|120000|末日',
      ],
    ]);

    const second = await runRecurringEntries({
      spreadsheetId: 'sheet-1',
      sheets: fakeSheets,
      now: new Date('2026-12-31T02:00:00+09:00'),
    });
    expect(second.appended).toBe(0);
    expect(second.skippedExisting).toBe(1);
    expect(appendedRows).toHaveLength(1);
  });
});
