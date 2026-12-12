import type { ReceiptAnalysis, ReviewIssue } from '../types';

/** Receipts dated earlier than this many years before today are flagged. */
export const MAX_RECEIPT_AGE_YEARS = 2;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Today's date (YYYY-MM-DD) in Japan, regardless of the runtime's time zone. */
export function todayInTokyo(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(
    now,
  );
}

/**
 * Allowed gap between the sum of rows and the receipt total.
 * Covers per-item tax rounding without hiding misread prices.
 */
export function totalTolerance(receiptTotal: number): number {
  return Math.max(3, Math.ceil(Math.abs(receiptTotal) * 0.01));
}

export function sumAmounts(analysis: ReceiptAnalysis): number {
  return analysis.transactions.reduce<number>(
    (sum, transaction) => sum + transaction.amount,
    0,
  );
}

function isValidDate(date: string): boolean {
  const match = DATE_PATTERN.exec(date);
  if (!match) {
    return false;
  }

  const [, year, month, day] = match.map(Number);
  const parsed = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day ?? 0));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === day
  );
}

function yearsBefore(date: string, years: number): string {
  const year = Number(date.slice(0, 4)) - years;
  return `${year.toString().padStart(4, '0')}${date.slice(4)}`;
}

function reviewDates(dates: string[], today: string): ReviewIssue[] {
  const uniqueDates = [...new Set(dates)];
  if (uniqueDates.length > 1) {
    return [
      {
        reason: 'date_inconsistent',
        detail: `同じレシート内で日付が異なる（${uniqueDates.join(', ')}）`,
      },
    ];
  }

  const [date] = uniqueDates;
  if (!date) {
    return [];
  }

  if (!isValidDate(date)) {
    return [{ reason: 'date_invalid', detail: `存在しない日付（${date}）` }];
  }

  if (date > today) {
    return [
      {
        reason: 'date_future',
        detail: `処理日（${today}）より未来の日付（${date}）`,
      },
    ];
  }

  // YYYY-MM-DD strings compare correctly as text.
  const oldest = yearsBefore(today, MAX_RECEIPT_AGE_YEARS);
  if (date < oldest) {
    return [
      {
        reason: 'date_too_old',
        detail: `${MAX_RECEIPT_AGE_YEARS}年以上前の日付（${date}）`,
      },
    ];
  }

  return [];
}

function reviewTotal(analysis: ReceiptAnalysis): ReviewIssue[] {
  if (analysis.receiptTotal < 0) {
    return [{ reason: 'total_unreadable', detail: '合計金額が読み取れない' }];
  }

  const itemsTotal = sumAmounts(analysis);
  const gap = itemsTotal - analysis.receiptTotal;
  if (Math.abs(gap) > totalTolerance(analysis.receiptTotal)) {
    return [
      {
        reason: 'total_mismatch',
        detail: `品目の合計 ¥${itemsTotal.toLocaleString('ja-JP')} がレシートの合計 ¥${analysis.receiptTotal.toLocaleString('ja-JP')} と一致しない（差 ${gap > 0 ? '+' : ''}${gap.toLocaleString('ja-JP')}）`,
      },
    ];
  }

  return [];
}

/**
 * Decide whether an analyzed receipt can be written to the ledger.
 * An empty result means it passed every check.
 */
export function reviewReceipt(
  analysis: ReceiptAnalysis,
  today: string,
): ReviewIssue[] {
  const legibility: ReviewIssue[] = analysis.legible
    ? []
    : [
        {
          reason: 'illegible',
          detail: `判読しにくい画像${analysis.legibilityNote ? `（${analysis.legibilityNote}）` : ''}`,
        },
      ];

  return [
    ...legibility,
    ...reviewTotal(analysis),
    ...reviewDates(
      analysis.transactions.map((transaction) => transaction.date),
      today,
    ),
  ];
}
