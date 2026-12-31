import type { RunRecord } from '../services/run-history';
import { EXPENSE_NATURES, type ExpenseNature, type FlowType } from '../types';

/** Days between the Sheets epoch (1899-12-30) and the Unix epoch. */
const SHEETS_EPOCH_OFFSET_DAYS = 25569;
const MS_PER_DAY = 86_400_000;

export interface LedgerRow {
  date: string;
  storeName: string;
  majorCategory: string;
  amount: number;
  flowType: FlowType;
  expenseNature: ExpenseNature;
  source: string;
  paymentAccount: string;
  refId: string;
}

export interface MonthTotal {
  month: string;
  /** Backward-compatible alias for expense */
  amount: number;
  income: number;
  expense: number;
  balance: number;
  fixedExpense: number;
  variableExpense: number;
  specialExpense: number;
  rows: number;
  /** Distinct (date, store) pairs for receipt rows, a stand-in for receipts */
  receipts: number;
}

export interface CategoryTotal {
  name: string;
  amount: number;
}

export interface ReviewItem {
  processedAt: string;
  fileName: string;
  page: number | null;
  reason: string;
  storeName: string;
  date: string;
  receiptTotal: number | null;
  itemsTotal: number | null;
  url: string | null;
}

export interface RunSummary {
  startedAt: string;
  outcome: RunRecord['outcome'];
  found: number;
  appended: number;
  recurringAppended?: number;
  reviewed: number;
  failure?: string;
  files: {
    fileName: string;
    pageCount: number;
    appendedRows: number;
    amount: number;
    reviewPages: number[];
    skippedPages: number[];
    status: string;
  }[];
}

/** Accept Sheets serial dates and YYYY-MM-DD / YYYY/M/D strings. */
export function toIsoDate(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = (Math.floor(value) - SHEETS_EPOCH_OFFSET_DAYS) * MS_PER_DAY;
    return new Date(ms).toISOString().slice(0, 10);
  }
  if (typeof value === 'string') {
    const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(value.trim());
    if (match) {
      const [, year, month, day] = match;
      return `${year}-${month?.padStart(2, '0')}-${day?.padStart(2, '0')}`;
    }
  }
  return undefined;
}

export function toAmount(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const cleaned = value.replace(/[¥,\s円]/g, '');
    if (cleaned !== '' && Number.isFinite(Number(cleaned))) {
      return Number(cleaned);
    }
  }
  return undefined;
}

function normalizeFlowType(value: unknown): FlowType {
  const trimmed = String(value ?? '').trim();
  if (trimmed === '収入' || trimmed === '振替') {
    return trimmed;
  }
  return '支出';
}

function normalizeExpenseNature(value: unknown): ExpenseNature {
  const trimmed = String(value ?? '').trim();
  if ((EXPENSE_NATURES as readonly string[]).includes(trimmed)) {
    return trimmed as ExpenseNature;
  }
  return '変動費';
}

/** Turn FY sheet rows (A:L, header excluded) into ledger rows, dropping junk. */
export function toLedgerRows(values: unknown[][]): LedgerRow[] {
  return values.reduce<LedgerRow[]>((rows, row) => {
    const date = toIsoDate(row[0]);
    const amount = toAmount(row[6]);
    if (date && amount !== undefined) {
      rows.push({
        date,
        storeName: String(row[1] ?? '').trim(),
        majorCategory: String(row[2] ?? '').trim() || '未分類',
        amount,
        flowType: normalizeFlowType(row[7]),
        expenseNature: normalizeExpenseNature(row[8]),
        source: String(row[9] ?? '').trim(),
        paymentAccount: String(row[10] ?? '').trim(),
        refId: String(row[11] ?? '').trim(),
      });
    }
    return rows;
  }, []);
}

/** The `count` months ending with `endMonth` (YYYY-MM), oldest first. */
export function monthRange(endMonth: string, count: number): string[] {
  const [year = 0, month = 1] = endMonth.split('-').map(Number);
  return Array.from({ length: count }, (_, index) => {
    const offset = count - 1 - index;
    const date = new Date(Date.UTC(year, month - 1 - offset, 1));
    return date.toISOString().slice(0, 7);
  });
}

export function previousMonth(month: string): string {
  return monthRange(month, 2)[0] ?? month;
}

/** Fiscal years (April-March) whose sheets can hold rows for these months. */
export function fiscalYearsFor(months: string[]): string[] {
  const names = months.map((month) => {
    const [year = 0, monthNumber = 1] = month.split('-').map(Number);
    const fiscalYear = monthNumber >= 4 ? year : year - 1;
    return `FY${String(fiscalYear % 100).padStart(2, '0')}`;
  });
  return [...new Set(names)];
}

export function totalsByMonth(
  rows: LedgerRow[],
  months: string[],
): MonthTotal[] {
  return months.map((month) => {
    const inMonth = rows.filter(
      (row) => row.date.startsWith(month) && row.flowType !== '振替',
    );
    const incomeRows = inMonth.filter((row) => row.flowType === '収入');
    const expenseRows = inMonth.filter((row) => row.flowType === '支出');
    const receiptRows = expenseRows.filter(
      (row) => row.source === '' || row.source === 'receipt',
    );

    const income = incomeRows.reduce<number>((sum, row) => sum + row.amount, 0);
    const expense = expenseRows.reduce<number>(
      (sum, row) => sum + row.amount,
      0,
    );
    let fixedExpense = 0;
    let variableExpense = 0;
    let specialExpense = 0;
    for (const row of expenseRows) {
      if (row.expenseNature === '固定費') {
        fixedExpense += row.amount;
      } else if (row.expenseNature === '特別費') {
        specialExpense += row.amount;
      } else {
        variableExpense += row.amount;
      }
    }

    return {
      month,
      amount: expense,
      income,
      expense,
      balance: income - expense,
      fixedExpense,
      variableExpense,
      specialExpense,
      rows: inMonth.length,
      receipts: new Set(
        receiptRows.map((row) => `${row.date}|${row.storeName}`),
      ).size,
    };
  });
}

export function totalsByCategory(
  rows: LedgerRow[],
  month: string,
  flowType: '支出' | '収入' = '支出',
): CategoryTotal[] {
  const totals = rows
    .filter((row) => row.date.startsWith(month) && row.flowType === flowType)
    .reduce<Record<string, number>>((acc, row) => {
      acc[row.majorCategory] = (acc[row.majorCategory] ?? 0) + row.amount;
      return acc;
    }, {});
  return Object.entries(totals)
    .map(([name, amount]) => ({ name, amount }))
    .sort((a, b) => b.amount - a.amount);
}

/** 要確認 sheet rows (A:I, header excluded), newest first. */
export function toReviewItems(values: unknown[][]): ReviewItem[] {
  const toNumberOrNull = (value: unknown): number | null =>
    toAmount(value) ?? null;
  return values
    .filter((row) => String(row[1] ?? '').length > 0)
    .map((row) => {
      const fileId = String(row[8] ?? '').trim();
      return {
        processedAt: String(row[0] ?? ''),
        fileName: String(row[1] ?? ''),
        page: toNumberOrNull(row[2]),
        reason: String(row[3] ?? ''),
        storeName: String(row[4] ?? ''),
        date: String(row[5] ?? ''),
        receiptTotal: toNumberOrNull(row[6]),
        itemsTotal: toNumberOrNull(row[7]),
        url: /^[\w-]+$/.test(fileId)
          ? `https://drive.google.com/file/d/${fileId}/view`
          : null,
      };
    })
    .reverse();
}

export function toRunSummary(record: RunRecord): RunSummary {
  const result = record.result;
  return {
    startedAt: record.startedAt,
    outcome: record.outcome,
    found: result?.found ?? 0,
    appended: result?.appended ?? 0,
    ...(result?.recurringAppended
      ? { recurringAppended: result.recurringAppended }
      : {}),
    reviewed: result?.reviewed ?? 0,
    ...(record.failure ? { failure: record.failure } : {}),
    files: (result?.files ?? []).map((file) => ({
      fileName: file.fileName,
      pageCount: file.pageCount,
      appendedRows: file.appendedRows,
      amount: file.amount,
      reviewPages: file.reviewPages,
      skippedPages: file.skippedPages,
      status: file.status,
    })),
  };
}
