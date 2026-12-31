import { errorToMessage, log } from '../logger';
import type { BatchError, KakeiboBatchResult } from '../types';

const LINE_PUSH_ENDPOINT = 'https://api.line.me/v2/bot/message/push';
/** LINE allows 5,000 characters per text message; stay well under it. */
const MAX_MESSAGE_LENGTH = 4500;
const MAX_LISTED_ITEMS = 10;

export class LineNotifyError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'LineNotifyError';
  }
}

export type UserRunReport =
  | { userId: string; result: KakeiboBatchResult }
  | { userId: string; failure: string };

/** Only runs that touched receipts or hit a problem are worth a message. */
export function shouldNotify(report: UserRunReport): boolean {
  if ('failure' in report) {
    return true;
  }

  return (
    report.result.found > 0 ||
    (report.result.recurringAppended ?? 0) > 0 ||
    report.result.errors.length > 0
  );
}

function formatTokyoDateTime(now: Date): string {
  return new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(now);
}

function shortFileName(fileName: string | undefined): string {
  if (!fileName) {
    return '';
  }
  // "スキャン 2026/12/12 22:36:08.pdf" -> "22:36:08.pdf"
  return fileName.replace(/^スキャン \d{4}\/\d{1,2}\/\d{1,2} /, '');
}

function formatErrorLine(error: BatchError): string {
  const where = [
    shortFileName(error.fileName),
    error.page ? `p${error.page}` : '',
  ]
    .filter((part) => part.length > 0)
    .join(' ');
  return where ? `・${where}: ${error.message}` : `・${error.message}`;
}

function formatList(errors: BatchError[]): string[] {
  const lines = errors.slice(0, MAX_LISTED_ITEMS).map(formatErrorLine);
  const rest = errors.length - MAX_LISTED_ITEMS;
  return rest > 0 ? [...lines, `・ほか ${rest} 件`] : lines;
}

function formatAppended(appendedByFy: Record<string, number>): string {
  const parts = Object.entries(appendedByFy).map(
    ([fiscalYear, count]) => `${fiscalYear} ${count}`,
  );
  return parts.length > 0 ? `（${parts.join('・')}）` : '';
}

export function buildReportMessage(report: UserRunReport, now: Date): string {
  const header = `📒 取り込み結果 [${report.userId}] ${formatTokyoDateTime(now)}`;

  if ('failure' in report) {
    return [header, '❌ 処理が途中で失敗しました', report.failure].join('\n');
  }

  const { result } = report;
  const reviews = result.errors.filter((error) => error.stage === 'review');
  const skipped = result.errors.filter((error) => error.unreadable);
  const failures = result.errors.filter(
    (error) => error.stage !== 'review' && !error.unreadable,
  );

  const recurringAppended = result.recurringAppended ?? 0;
  const lines = [header];
  if (result.found > 0 || result.appended > 0 || recurringAppended === 0) {
    lines.push(
      `✅ ${result.found}ファイル → ${result.appended}行${formatAppended(result.appendedByFy)}`,
    );
  }
  if (recurringAppended > 0) {
    lines.push(`🔁 定期計上 ${recurringAppended}件`);
  }
  if (reviews.length > 0) {
    lines.push(
      `🟡 要確認 ${reviews.length}件（要確認シート）`,
      ...formatList(reviews),
    );
  }
  if (skipped.length > 0) {
    lines.push(`⚪ レシート以外 ${skipped.length}件`, ...formatList(skipped));
  }
  if (failures.length > 0) {
    lines.push(`❌ エラー ${failures.length}件`, ...formatList(failures));
  }
  if (result.moved < result.found) {
    lines.push(
      `📥 inbox に残したファイル ${result.found - result.moved}件（次回再処理）`,
    );
  }

  const message = lines.join('\n');
  return message.length > MAX_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_MESSAGE_LENGTH)}…`
    : message;
}

export async function pushLineMessage(
  token: string,
  to: string,
  text: string,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const response = await fetchImpl(LINE_PUSH_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      // Lets LINE drop a duplicate if this request is retried.
      'X-Line-Retry-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({ to, messages: [{ type: 'text', text }] }),
  });

  if (!response.ok) {
    throw new LineNotifyError(
      `LINE push failed: ${response.status} ${await response.text()}`,
    );
  }
}

/**
 * Send each report to its recipients. Returns false if any message could not
 * be sent, so the job can surface the failure.
 */
export async function notifyReports(
  reports: { report: UserRunReport; recipients: string[] }[],
  token: string | undefined,
  now = new Date(),
): Promise<boolean> {
  const targets = reports.filter(
    ({ report, recipients }) => recipients.length > 0 && shouldNotify(report),
  );
  if (targets.length === 0) {
    return true;
  }
  if (!token) {
    log('WARN', 'LINE_CHANNEL_ACCESS_TOKEN is not set; skipping reports');
    return true;
  }

  let ok = true;
  for (const { report, recipients } of targets) {
    const text = buildReportMessage(report, now);
    for (const recipient of recipients) {
      try {
        await pushLineMessage(token, recipient, text);
        log('INFO', 'Sent LINE report', { userId: report.userId });
      } catch (error) {
        log('ERROR', 'Failed to send LINE report', {
          userId: report.userId,
          error: errorToMessage(error),
        });
        ok = false;
      }
    }
  }
  return ok;
}
