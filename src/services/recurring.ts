import { log } from '../logger';
import {
  EXPENSE_NATURES,
  type ExpenseNature,
  FLOW_TYPES,
  type FlowType,
  type LedgerEntry,
} from '../types';
import { getFiscalYear } from './receipt';
import { todayInTokyo } from './review';
import type { SheetsOptions } from './sheets';
import {
  appendTransactions,
  fetchExistingRefIds,
  getOrCreateSheet,
  getSheetsClient,
} from './sheets';

export const RECURRING_SHEET_NAME = '定期設定';
export const RECURRING_SHEET_HEADER = [
  '有効',
  '収支区分',
  '費目性質',
  '発生日',
  '摘要',
  '大項目',
  '小項目',
  '金額',
  '支払・口座',
  '開始月',
  '終了月',
];

const SHEETS_EPOCH_OFFSET_DAYS = 25569;
const MS_PER_DAY = 86_400_000;
const ENABLED_STRINGS = new Set([
  'true',
  '1',
  '○',
  '◯',
  '〇',
  '有効',
  'yes',
  'on',
  'y',
]);

export type RecurringDay = number | '末日';

export interface RecurringRule {
  flowType: FlowType;
  expenseNature: ExpenseNature;
  day: RecurringDay;
  summary: string;
  majorCategory: string;
  minorCategory: string;
  amount: number;
  paymentAccount: string;
  startMonth?: string;
  endMonth?: string;
}

export interface RunRecurringOptions extends SheetsOptions {
  spreadsheetId: string;
  now?: Date;
}

export interface RecurringResult {
  sheetFound: boolean;
  totalRules: number;
  dueRules: number;
  appended: number;
  skippedExisting: number;
  fiscalYear: string;
  refIds: string[];
}

export function isRecurringEnabled(value: unknown): boolean {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return value === 1;
  }
  if (typeof value === 'string') {
    return ENABLED_STRINGS.has(value.trim().toLowerCase());
  }
  return false;
}

export function parseRecurringDay(value: unknown): RecurringDay | undefined {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= 28
      ? value
      : undefined;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '末日') {
      return '末日';
    }
    const match = /^(\d{1,2})日?$/.exec(trimmed);
    if (match) {
      const day = Number(match[1]);
      return day >= 1 && day <= 28 ? day : undefined;
    }
  }
  return undefined;
}

export function parseYearMonth(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = (Math.floor(value) - SHEETS_EPOCH_OFFSET_DAYS) * MS_PER_DAY;
    return new Date(ms).toISOString().slice(0, 7);
  }
  if (typeof value === 'string') {
    const match = /^(\d{4})[-/](\d{1,2})(?:[-/]\d{1,2})?$/.exec(value.trim());
    if (match) {
      const year = match[1];
      const month = Number(match[2]);
      if (month >= 1 && month <= 12) {
        return `${year}-${String(month).padStart(2, '0')}`;
      }
    }
  }
  return undefined;
}

function parsePositiveAmount(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === 'string') {
    const cleaned = value.replace(/[¥,\s円]/g, '');
    if (cleaned !== '') {
      const parsed = Number(cleaned);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    }
  }
  return undefined;
}

function isNonEmptyCell(value: unknown): boolean {
  if (value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  return true;
}

function isFlowType(value: string): value is FlowType {
  return (FLOW_TYPES as readonly string[]).includes(value);
}

function isExpenseNature(value: string): value is ExpenseNature {
  return (EXPENSE_NATURES as readonly string[]).includes(value);
}

export function resolveOccurrenceDate(
  yearMonth: string,
  day: RecurringDay,
): string {
  const [year = 0, month = 1] = yearMonth.split('-').map(Number);
  const resolvedDay =
    day === '末日' ? new Date(Date.UTC(year, month, 0)).getUTCDate() : day;
  return `${yearMonth}-${String(resolvedDay).padStart(2, '0')}`;
}

export function buildRecurringRefId(
  yearMonth: string,
  rule: Pick<RecurringRule, 'summary' | 'amount' | 'day'>,
): string {
  return `recurring:${yearMonth}:${rule.summary}|${rule.amount}|${rule.day}`;
}

/** Parse rows from `定期設定!A2:K` into enabled recurring rules. */
export function parseRecurringRules(values: unknown[][]): RecurringRule[] {
  const rules: RecurringRule[] = [];

  for (const [index, row] of values.entries()) {
    if (!isRecurringEnabled(row[0])) {
      continue;
    }

    const rowNumber = index + 2;
    const rawFlowType = String(row[1] ?? '').trim();
    const flowType: FlowType | undefined =
      rawFlowType === ''
        ? '支出'
        : isFlowType(rawFlowType)
          ? rawFlowType
          : undefined;
    if (!flowType) {
      log('WARN', 'Skipping recurring rule with invalid flowType', {
        rowNumber,
        rawFlowType,
      });
      continue;
    }

    const rawNature = String(row[2] ?? '').trim();
    const expenseNature: ExpenseNature | undefined =
      rawNature === ''
        ? flowType === '収入'
          ? '定期収入'
          : '固定費'
        : isExpenseNature(rawNature)
          ? rawNature
          : undefined;
    if (!expenseNature) {
      log('WARN', 'Skipping recurring rule with invalid expenseNature', {
        rowNumber,
        rawNature,
      });
      continue;
    }

    const day = parseRecurringDay(row[3]);
    const summary = String(row[4] ?? '').trim();
    const majorCategory = String(row[5] ?? '').trim() || '未分類';
    const minorCategory = String(row[6] ?? '').trim();
    const amount = parsePositiveAmount(row[7]);
    const paymentAccount = String(row[8] ?? '').trim();

    if (!day || !summary || amount === undefined) {
      log('WARN', 'Skipping incomplete recurring rule', {
        rowNumber,
        summary,
      });
      continue;
    }

    const hasStart = isNonEmptyCell(row[9]);
    const startMonth = hasStart ? parseYearMonth(row[9]) : undefined;
    if (hasStart && !startMonth) {
      log('WARN', 'Skipping recurring rule with invalid startMonth', {
        rowNumber,
        summary,
      });
      continue;
    }

    const hasEnd = isNonEmptyCell(row[10]);
    const endMonth = hasEnd ? parseYearMonth(row[10]) : undefined;
    if (hasEnd && !endMonth) {
      log('WARN', 'Skipping recurring rule with invalid endMonth', {
        rowNumber,
        summary,
      });
      continue;
    }

    rules.push({
      flowType,
      expenseNature,
      day,
      summary,
      majorCategory,
      minorCategory,
      amount,
      paymentAccount,
      ...(startMonth ? { startMonth } : {}),
      ...(endMonth ? { endMonth } : {}),
    });
  }

  return rules;
}

/**
 * Select recurring rules due in the current JST month (occurrenceDate <= today)
 * whose reference ID is not yet present on the FY sheet.
 */
export function selectDueRecurringEntries(
  rules: RecurringRule[],
  today: string,
  existingRefIds: ReadonlySet<string>,
): { entries: LedgerEntry[]; dueCount: number; skippedExisting: number } {
  const currentMonth = today.slice(0, 7);
  const seenRefIds = new Set<string>(existingRefIds);
  const entries: LedgerEntry[] = [];
  let dueCount = 0;
  let skippedExisting = 0;

  for (const rule of rules) {
    if (rule.startMonth && currentMonth < rule.startMonth) {
      continue;
    }
    if (rule.endMonth && currentMonth > rule.endMonth) {
      continue;
    }

    const occurrenceDate = resolveOccurrenceDate(currentMonth, rule.day);
    if (occurrenceDate > today) {
      continue;
    }

    dueCount += 1;
    const refId = buildRecurringRefId(currentMonth, rule);
    if (seenRefIds.has(refId)) {
      skippedExisting += 1;
      continue;
    }

    seenRefIds.add(refId);
    entries.push({
      date: occurrenceDate,
      storeName: rule.summary,
      majorCategory: rule.majorCategory,
      minorCategory: rule.minorCategory,
      categoryItem: rule.minorCategory || rule.majorCategory,
      purchasedItem: rule.summary,
      amount: rule.amount,
      flowType: rule.flowType,
      expenseNature: rule.expenseNature,
      source: 'recurring',
      paymentAccount: rule.paymentAccount,
      refId,
    });
  }

  return { entries, dueCount, skippedExisting };
}

/**
 * Read the `定期設定` sheet and idempotently append due recurring entries
 * for the current JST month into the corresponding `FYxx` sheet.
 */
export async function runRecurringEntries(
  options: RunRecurringOptions,
): Promise<RecurringResult> {
  const sheets = options.sheets ?? getSheetsClient();
  const today = todayInTokyo(options.now ?? new Date());
  const fiscalYear = getFiscalYear(today);

  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId: options.spreadsheetId,
    fields: 'sheets.properties.title',
  });
  const titles = new Set(
    (spreadsheet.data.sheets ?? [])
      .map((sheet) => sheet.properties?.title)
      .filter((title): title is string => !!title),
  );

  if (!titles.has(RECURRING_SHEET_NAME)) {
    log('INFO', 'Recurring sheet not found; skipping', {
      sheetName: RECURRING_SHEET_NAME,
    });
    return {
      sheetFound: false,
      totalRules: 0,
      dueRules: 0,
      appended: 0,
      skippedExisting: 0,
      fiscalYear,
      refIds: [],
    };
  }

  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: options.spreadsheetId,
    range: `${RECURRING_SHEET_NAME}!A2:K`,
    valueRenderOption: 'UNFORMATTED_VALUE',
    dateTimeRenderOption: 'SERIAL_NUMBER',
  });

  const rules = parseRecurringRules(
    (response.data.values ?? []) as unknown[][],
  );
  const existingRefIds = titles.has(fiscalYear)
    ? await fetchExistingRefIds({
        spreadsheetId: options.spreadsheetId,
        sheetName: fiscalYear,
        sheets,
      })
    : new Set<string>();

  const { entries, dueCount, skippedExisting } = selectDueRecurringEntries(
    rules,
    today,
    existingRefIds,
  );

  if (entries.length > 0) {
    await getOrCreateSheet({
      spreadsheetId: options.spreadsheetId,
      sheetName: fiscalYear,
      sheets,
    });
    await appendTransactions(entries, {
      spreadsheetId: options.spreadsheetId,
      sheetName: fiscalYear,
      sheets,
    });
  }

  return {
    sheetFound: true,
    totalRules: rules.length,
    dueRules: dueCount,
    appended: entries.length,
    skippedExisting,
    fiscalYear,
    refIds: entries.map((entry) => entry.refId ?? ''),
  };
}
