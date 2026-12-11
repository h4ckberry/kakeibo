import { errorToMessage, log } from '../logger';
import type {
  BatchError,
  KakeiboBatchConfig,
  KakeiboBatchResult,
  ProcessedReceipt,
  Transaction,
} from '../types';
import { prepareKakeiboContext } from './context';
import {
  downloadImageBuffer,
  getReceiptImages,
  moveFileToProcessed,
} from './drive';
import { toReceiptPageImages } from './pdf';
import {
  analyzeReceipt,
  groupTransactionsByFiscalYear,
  UnreadableReceiptError,
} from './receipt';
import { appendTransactions, getOrCreateSheet } from './sheets';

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

  const processedReceipts: ProcessedReceipt[] = [];

  for (const receiptImage of receiptImages) {
    let fileBuffer: Buffer;

    try {
      fileBuffer = await downloadImageBuffer(receiptImage.id);
    } catch (error) {
      errors.push({
        fileId: receiptImage.id,
        fileName: receiptImage.name,
        stage: 'download',
        message: errorToMessage(error),
      });
      continue;
    }

    let pageImages: Buffer[];
    try {
      pageImages = await toReceiptPageImages(fileBuffer);
    } catch (error) {
      log('ERROR', 'Extract failed', {
        fileId: receiptImage.id,
        fileName: receiptImage.name,
        error: errorToMessage(error),
      });
      errors.push({
        fileId: receiptImage.id,
        fileName: receiptImage.name,
        stage: 'extract',
        message: errorToMessage(error),
      });
      continue;
    }

    const pageCount = pageImages.length;
    const fileTransactions: Transaction[] = [];

    for (const [index, pageImage] of pageImages.entries()) {
      const page = pageCount > 1 ? index + 1 : undefined;
      const label = page
        ? `${receiptImage.name} p${page}/${pageCount}`
        : receiptImage.name;

      try {
        log('INFO', `Analyzing ${label}...`);
        const transactions = await analyzeReceipt(pageImage, {
          apiKey: config.azureOpenAiApiKey,
          endpoint: config.azureOpenAiEndpoint,
          model: config.volcanoAzureModel,
          categories: context.categories,
          fewShotText: context.fewShotText,
        });

        log('INFO', `Analyzed ${label}`, { itemCount: transactions.length });
        fileTransactions.push(...transactions);
      } catch (error) {
        log(
          error instanceof UnreadableReceiptError ? 'WARN' : 'ERROR',
          'Analyze failed',
          {
            fileId: receiptImage.id,
            fileName: receiptImage.name,
            page,
            error: errorToMessage(error),
          },
        );
        errors.push({
          fileId: receiptImage.id,
          fileName: receiptImage.name,
          page,
          stage: 'analyze',
          message: errorToMessage(error),
        });
      }
    }

    // A file is moved once at least one page was analyzed, so that re-running the
    // job never appends the same receipts twice. Failed pages stay in `errors`
    // with their page number for manual follow-up.
    if (fileTransactions.length > 0) {
      processedReceipts.push({
        fileId: receiptImage.id,
        fileName: receiptImage.name,
        transactions: fileTransactions,
      });
    }
  }

  if (processedReceipts.length === 0) {
    log('WARN', 'No receipts could be analyzed', {
      found: receiptImages.length,
      errorCount: errors.length,
    });
    return buildResult(
      receiptImages.length,
      processedReceipts,
      0,
      {},
      0,
      errors,
    );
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

  let moved = 0;
  for (const processedReceipt of processedReceipts) {
    try {
      await moveFileToProcessed(processedReceipt.fileId, {
        inboxFolderId: config.driveInboxFolderId,
        processedFolderId: config.driveProcessedFolderId,
      });
      moved += 1;
    } catch (error) {
      errors.push({
        fileId: processedReceipt.fileId,
        fileName: processedReceipt.fileName,
        stage: 'move',
        message: errorToMessage(error),
      });
    }
  }

  const result = buildResult(
    receiptImages.length,
    processedReceipts,
    totalAppended,
    appendedByFy,
    moved,
    errors,
  );

  log('INFO', 'Batch job completed', {
    found: result.found,
    analyzed: result.analyzed,
    appended: result.appended,
    appendedByFy: result.appendedByFy,
    moved: result.moved,
    errorCount: result.errors.length,
  });

  if (result.errors.length > 0) {
    log('WARN', 'Completed with errors', { errors: result.errors });
  }

  return result;
}

function emptyResult(exitCode: 0 | 1): KakeiboBatchResult {
  return {
    found: 0,
    analyzed: 0,
    appended: 0,
    appendedByFy: {},
    moved: 0,
    errors: [],
    exitCode,
  };
}

function buildResult(
  found: number,
  processedReceipts: ProcessedReceipt[],
  appended: number,
  appendedByFy: Record<string, number>,
  moved: number,
  errors: BatchError[],
): KakeiboBatchResult {
  return {
    found,
    analyzed: processedReceipts.length,
    appended,
    appendedByFy,
    moved,
    errors,
    exitCode: errors.length > 0 ? 1 : 0,
  };
}
