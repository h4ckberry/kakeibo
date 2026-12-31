import { errorToMessage, log } from '../logger';
import type {
  BatchError,
  KakeiboBatchConfig,
  KakeiboBatchResult,
  ProcessedReceipt,
  ReceiptImage,
  ReviewEntry,
  RunFileSummary,
  Transaction,
} from '../types';
import { analyzeAndReview } from './analyze-page';
import type { KakeiboContext } from './context';
import { prepareKakeiboContext } from './context';
import {
  downloadImageBuffer,
  getReceiptImages,
  moveFileToProcessed,
} from './drive';
import { toReceiptPageImages, UnsupportedPdfError } from './pdf';
import {
  groupTransactionsByFiscalYear,
  UnreadableReceiptError,
} from './receipt';
import { sumAmounts, todayInTokyo } from './review';
import {
  appendReviewEntries,
  appendTransactions,
  getOrCreateSheet,
  REVIEW_SHEET_NAME,
} from './sheets';

/** Outcome of reading one receipt file (an image or a multi-page PDF). */
export interface FileOutcome {
  pageCount: number;
  transactions: Transaction[];
  reviewEntries: ReviewEntry[];
  errors: BatchError[];
  /**
   * True when every page reached a final result (written, held for review, or
   * unreadable). Files with a transient failure such as an API error stay in
   * the inbox so the next run can retry them.
   */
  settled: boolean;
}

async function processReceiptFile(
  receiptImage: ReceiptImage,
  config: KakeiboBatchConfig,
  context: KakeiboContext,
  today: string,
): Promise<FileOutcome> {
  const fileRef = { fileId: receiptImage.id, fileName: receiptImage.name };

  let pageImages: Buffer[];
  try {
    pageImages = await toReceiptPageImages(
      await downloadImageBuffer(receiptImage.id),
    );
  } catch (error) {
    const stage = error instanceof UnsupportedPdfError ? 'extract' : 'download';
    log('ERROR', `${stage === 'extract' ? 'Extract' : 'Download'} failed`, {
      ...fileRef,
      error: errorToMessage(error),
    });
    return {
      pageCount: 0,
      transactions: [],
      reviewEntries: [],
      errors: [{ ...fileRef, stage, message: errorToMessage(error) }],
      // A PDF that cannot be split will never succeed; a download may.
      settled: stage === 'extract',
    };
  }

  const pageCount = pageImages.length;
  const outcome: FileOutcome = {
    pageCount,
    transactions: [],
    reviewEntries: [],
    errors: [],
    settled: true,
  };

  for (const [index, pageImage] of pageImages.entries()) {
    const page = pageCount > 1 ? index + 1 : undefined;
    const label = page
      ? `${receiptImage.name} p${page}/${pageCount}`
      : receiptImage.name;

    try {
      log('INFO', `Analyzing ${label}...`);
      const { analysis, issues, attempts } = await analyzeAndReview(
        pageImage,
        {
          apiKey: config.azureOpenAiApiKey,
          endpoint: config.azureOpenAiEndpoint,
          model: config.volcanoAzureModel,
          categories: context.categories,
          fewShotText: context.fewShotText,
          today,
        },
        label,
      );

      if (issues.length > 0) {
        const first = analysis.transactions[0];
        const entry: ReviewEntry = {
          ...fileRef,
          page,
          issues,
          storeName: first?.storeName ?? '',
          date: first?.date ?? '',
          receiptTotal: analysis.receiptTotal,
          itemsTotal: sumAmounts(analysis),
        };
        log('WARN', `Held for review: ${label}`, {
          ...fileRef,
          page,
          reasons: issues.map((issue) => issue.reason),
          attempts,
          detail: issues.map((issue) => issue.detail).join(' / '),
        });
        outcome.reviewEntries.push(entry);
        outcome.errors.push({
          ...fileRef,
          page,
          stage: 'review',
          message: issues.map((issue) => issue.detail).join(' / '),
        });
        continue;
      }

      log('INFO', `Analyzed ${label}`, {
        itemCount: analysis.transactions.length,
        receiptTotal: analysis.receiptTotal,
        attempts,
      });
      outcome.transactions.push(...analysis.transactions);
    } catch (error) {
      const unreadable = error instanceof UnreadableReceiptError;
      log(unreadable ? 'WARN' : 'ERROR', 'Analyze failed', {
        ...fileRef,
        page,
        error: errorToMessage(error),
      });
      outcome.errors.push({
        ...fileRef,
        page,
        stage: 'analyze',
        message: errorToMessage(error),
        ...(unreadable ? { unreadable: true } : {}),
      });
      if (!unreadable) {
        outcome.settled = false;
      }
    }
  }

  return outcome;
}

export async function runKakeiboBatch(
  config: KakeiboBatchConfig,
): Promise<KakeiboBatchResult> {
  log('INFO', 'Batch job started', { agentFramework: 'adk' });

  const errors: BatchError[] = [];
  const receiptImages = await getReceiptImages(config.driveInboxFolderId);
  log('INFO', `Found ${receiptImages.length} receipt(s)`, {
    count: receiptImages.length,
  });

  if (receiptImages.length === 0) {
    log('INFO', 'No receipts to process, exiting');
    return emptyResult(0);
  }

  const context = await prepareKakeiboContext(config);
  log('INFO', 'Prepared kakeibo context', {
    categoryCount: context.categories.length,
    recentItemCount: context.recentItems.length,
    fewShotLength: context.fewShotText.length,
  });

  const today = todayInTokyo();
  const processedReceipts: ProcessedReceipt[] = [];
  const reviewEntries: ReviewEntry[] = [];
  const filesToMove: ReceiptImage[] = [];
  const fileSummaries: Omit<RunFileSummary, 'status'>[] = [];

  for (const receiptImage of receiptImages) {
    const outcome = await processReceiptFile(
      receiptImage,
      config,
      context,
      today,
    );
    errors.push(...outcome.errors);
    reviewEntries.push(...outcome.reviewEntries);
    fileSummaries.push(summarizeFile(receiptImage, outcome));

    if (outcome.transactions.length > 0) {
      processedReceipts.push({
        fileId: receiptImage.id,
        fileName: receiptImage.name,
        transactions: outcome.transactions.map((transaction) => ({
          ...transaction,
          flowType: '支出' as const,
          expenseNature: '変動費' as const,
          source: 'receipt' as const,
          paymentAccount: '',
          refId: receiptImage.id,
        })),
      });
    }

    // Move a file once anything from it was written, so a re-run never appends
    // the same receipts twice, or once every page has reached a final result.
    if (outcome.transactions.length > 0 || outcome.settled) {
      filesToMove.push(receiptImage);
    }
  }

  const transactionsByFiscalYear =
    groupTransactionsByFiscalYear(processedReceipts);
  const appendedByFy: Record<string, number> = {};
  let totalAppended = 0;

  for (const [fiscalYear, transactions] of Object.entries(
    transactionsByFiscalYear,
  )) {
    try {
      log('INFO', `Writing ${transactions.length} items to ${fiscalYear}...`);
      const sheetName = await getOrCreateSheet({
        spreadsheetId: config.spreadsheetId,
        sheetName: fiscalYear,
      });

      await appendTransactions(transactions, {
        spreadsheetId: config.spreadsheetId,
        sheetName,
      });

      appendedByFy[fiscalYear] = transactions.length;
      totalAppended += transactions.length;
      log('INFO', `Appended to ${fiscalYear}`, { count: transactions.length });
    } catch (error) {
      const message = `${fiscalYear}: ${errorToMessage(error)}`;
      errors.push({ stage: 'append', message });
      throw new Error(`Batch failed during append: ${message}`, {
        cause: error,
      });
    }
  }

  if (reviewEntries.length > 0) {
    try {
      await appendReviewEntries(reviewEntries, new Date().toISOString(), {
        spreadsheetId: config.spreadsheetId,
        sheetName: REVIEW_SHEET_NAME,
      });
      log('INFO', `Recorded ${reviewEntries.length} page(s) for review`, {
        count: reviewEntries.length,
      });
    } catch (error) {
      // The review list also lives in the logs, so keep going and still move
      // the files: re-processing them would duplicate rows already written.
      log('ERROR', 'Failed to record review entries', {
        error: errorToMessage(error),
      });
      errors.push({
        stage: 'append',
        message: `${REVIEW_SHEET_NAME}: ${errorToMessage(error)}`,
      });
    }
  }

  let moved = 0;
  const movedIds = new Set<string>();
  for (const file of filesToMove) {
    try {
      await moveFileToProcessed(file.id, {
        inboxFolderId: config.driveInboxFolderId,
        processedFolderId: config.driveProcessedFolderId,
      });
      moved += 1;
      movedIds.add(file.id);
    } catch (error) {
      errors.push({
        fileId: file.id,
        fileName: file.name,
        stage: 'move',
        message: errorToMessage(error),
      });
    }
  }

  const result = buildResult({
    found: receiptImages.length,
    files: fileSummaries.map((summary) => ({
      ...summary,
      status: movedIds.has(summary.fileId) ? 'moved' : 'left_in_inbox',
    })),
    analyzed: processedReceipts.length,
    appended: totalAppended,
    appendedByFy,
    reviewed: reviewEntries.length,
    moved,
    errors,
  });

  log('INFO', 'Batch job completed', {
    found: result.found,
    analyzed: result.analyzed,
    appended: result.appended,
    appendedByFy: result.appendedByFy,
    reviewed: result.reviewed,
    moved: result.moved,
    errorCount: result.errors.length,
  });

  if (result.errors.length > 0) {
    log('WARN', 'Completed with errors', { errors: result.errors });
  }

  return result;
}

export function summarizeFile(
  receiptImage: ReceiptImage,
  outcome: FileOutcome,
): Omit<RunFileSummary, 'status'> {
  const pagesOf = (errors: BatchError[]): number[] =>
    errors
      .map((error) => error.page)
      .filter((page): page is number => page !== undefined);

  return {
    fileId: receiptImage.id,
    fileName: receiptImage.name,
    pageCount: outcome.pageCount,
    appendedRows: outcome.transactions.length,
    amount: outcome.transactions.reduce<number>(
      (sum, transaction) => sum + transaction.amount,
      0,
    ),
    reviewPages: pagesOf(
      outcome.errors.filter((error) => error.stage === 'review'),
    ),
    skippedPages: pagesOf(outcome.errors.filter((error) => error.unreadable)),
  };
}

function emptyResult(exitCode: 0 | 1): KakeiboBatchResult {
  return {
    found: 0,
    files: [],
    analyzed: 0,
    appended: 0,
    appendedByFy: {},
    reviewed: 0,
    moved: 0,
    errors: [],
    exitCode,
  };
}

/**
 * Pages held for review and pages without a readable receipt are reported but
 * do not fail the job; only system problems (download, API, Sheets, Drive) do,
 * so a failed execution always means something needs fixing.
 */
export function exitCodeFor(errors: BatchError[]): 0 | 1 {
  return errors.some((error) => error.stage !== 'review' && !error.unreadable)
    ? 1
    : 0;
}

function buildResult(
  result: Omit<KakeiboBatchResult, 'exitCode'>,
): KakeiboBatchResult {
  return {
    ...result,
    exitCode: exitCodeFor(result.errors),
  };
}
