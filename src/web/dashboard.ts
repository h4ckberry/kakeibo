import { google } from 'googleapis';
import { errorToMessage, log } from '../logger';
import { getDriveClient, getReceiptImages } from '../services/drive';
import { todayInTokyo } from '../services/review';
import type { RunRecord } from '../services/run-history';
import { getSheetsClient, REVIEW_SHEET_NAME } from '../services/sheets';
import type { UserConfig } from '../types';
import type {
  CategoryTotal,
  MonthTotal,
  ReviewItem,
  RunSummary,
} from './aggregate';
import {
  fiscalYearsFor,
  monthRange,
  previousMonth,
  toLedgerRows,
  toReviewItems,
  toRunSummary,
  totalsByCategory,
  totalsByMonth,
} from './aggregate';

const STORAGE_READ_SCOPES = [
  'https://www.googleapis.com/auth/devstorage.read_only',
];
const MONTHS_SHOWN = 12;
const RUNS_SCANNED = 30;
const RUNS_SHOWN = 5;
const REVIEWS_SHOWN = 30;

export interface Dashboard {
  userId: string;
  generatedAt: string;
  currentMonth: string;
  inboxWaiting: number | null;
  lastRunAt: string | null;
  runs: RunSummary[];
  reviewCount: number;
  reviews: ReviewItem[];
  months: MonthTotal[];
  categories: {
    month: string;
    current: CategoryTotal[];
    previousMonth: string;
    previous: CategoryTotal[];
  };
  incomeCategories: {
    month: string;
    current: CategoryTotal[];
    previousMonth: string;
    previous: CategoryTotal[];
  };
}

async function loadRecentRuns(
  bucket: string,
  userId: string,
): Promise<RunRecord[]> {
  const auth = new google.auth.GoogleAuth({ scopes: STORAGE_READ_SCOPES });
  const storage = google.storage({ version: 'v1', auth });

  const names: string[] = [];
  let pageToken: string | undefined;
  do {
    const response = await storage.objects.list({
      bucket,
      prefix: `runs/user=${userId}/`,
      fields: 'items(name),nextPageToken',
      pageToken,
    });
    names.push(
      ...(response.data.items ?? [])
        .map((item) => item.name)
        .filter((name): name is string => !!name),
    );
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken);

  // Object names sort by Tokyo date then time.
  const latest = names.sort().slice(-RUNS_SCANNED).reverse();
  const records = await Promise.all(
    latest.map(async (name) => {
      const response = await storage.objects.get(
        { bucket, object: name, alt: 'media' },
        { responseType: 'text' },
      );
      return JSON.parse(String(response.data)) as RunRecord;
    }),
  );
  return records;
}

async function loadSheetData(spreadsheetId: string, months: string[]) {
  const sheets = getSheetsClient();
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: 'sheets.properties.title',
  });
  const titles = new Set(
    (spreadsheet.data.sheets ?? [])
      .map((sheet) => sheet.properties?.title)
      .filter((title): title is string => !!title),
  );

  const fySheets = fiscalYearsFor(months).filter((name) => titles.has(name));
  const ranges = [
    ...fySheets.map((name) => `${name}!A2:L`),
    ...(titles.has(REVIEW_SHEET_NAME) ? [`${REVIEW_SHEET_NAME}!A2:I`] : []),
  ];
  if (ranges.length === 0) {
    return { ledger: [], reviewValues: [] as unknown[][] };
  }

  const response = await sheets.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges,
    valueRenderOption: 'UNFORMATTED_VALUE',
    dateTimeRenderOption: 'SERIAL_NUMBER',
  });
  const valueRanges = response.data.valueRanges ?? [];
  const ledger = valueRanges
    .slice(0, fySheets.length)
    .flatMap((range) => toLedgerRows((range.values ?? []) as unknown[][]));
  const reviewValues = titles.has(REVIEW_SHEET_NAME)
    ? ((valueRanges[fySheets.length]?.values ?? []) as unknown[][])
    : [];
  return { ledger, reviewValues };
}

async function countInbox(folderId: string): Promise<number | null> {
  try {
    return (await getReceiptImages(folderId, { drive: getDriveClient() }))
      .length;
  } catch (error) {
    log('WARN', 'Failed to count inbox', { error: errorToMessage(error) });
    return null;
  }
}

export async function buildDashboard(
  user: UserConfig,
  bucket: string,
  now = new Date(),
): Promise<Dashboard> {
  const currentMonth = todayInTokyo(now).slice(0, 7);
  const months = monthRange(currentMonth, MONTHS_SHOWN);

  const [runs, sheetData, inboxWaiting] = await Promise.all([
    loadRecentRuns(bucket, user.id),
    loadSheetData(user.spreadsheetId, months),
    countInbox(user.driveInboxFolderId),
  ]);

  const reviews = toReviewItems(sheetData.reviewValues);
  const lastMonth = previousMonth(currentMonth);

  return {
    userId: user.id,
    generatedAt: now.toISOString(),
    currentMonth,
    inboxWaiting,
    lastRunAt: runs[0]?.startedAt ?? null,
    runs: runs
      .filter(
        (run) =>
          run.outcome === 'failed' ||
          (run.result?.found ?? 0) > 0 ||
          (run.result?.recurringAppended ?? 0) > 0,
      )
      .slice(0, RUNS_SHOWN)
      .map(toRunSummary),
    reviewCount: reviews.length,
    reviews: reviews.slice(0, REVIEWS_SHOWN),
    months: totalsByMonth(sheetData.ledger, months),
    categories: {
      month: currentMonth,
      current: totalsByCategory(sheetData.ledger, currentMonth, '支出'),
      previousMonth: lastMonth,
      previous: totalsByCategory(sheetData.ledger, lastMonth, '支出'),
    },
    incomeCategories: {
      month: currentMonth,
      current: totalsByCategory(sheetData.ledger, currentMonth, '収入'),
      previousMonth: lastMonth,
      previous: totalsByCategory(sheetData.ledger, lastMonth, '収入'),
    },
  };
}
