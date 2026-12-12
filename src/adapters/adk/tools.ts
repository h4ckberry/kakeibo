import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { ENV } from '../../env';
import { errorToMessage } from '../../logger';
import { analyzeAndReview } from '../../services/analyze-page';
import { loadUserConfigs } from '../../services/config';
import { prepareKakeiboContext } from '../../services/context';
import {
  downloadImageBuffer,
  getReceiptImages,
  moveFileToProcessed,
} from '../../services/drive';
import { toReceiptPageImages } from '../../services/pdf';
import { groupTransactionsByFiscalYear } from '../../services/receipt';
import { todayInTokyo } from '../../services/review';
import { appendTransactions, getOrCreateSheet } from '../../services/sheets';
import type { ProcessedReceipt, Transaction, UserConfig } from '../../types';

const emptyInputSchema = z.object({});

async function loadAdkUserConfig(): Promise<UserConfig> {
  const configs = await loadUserConfigs(
    ENV.USER_CONFIGS_PARAMETER,
    ENV.USER_CONFIGS_VERSION,
  );
  const selected = ENV.ADK_USER_CONFIG_ID
    ? configs.find((config) => config.id === ENV.ADK_USER_CONFIG_ID)
    : configs[0];

  if (!selected) {
    throw new Error('No ADK user config is available');
  }

  return selected;
}

export const listReceiptsTool = new FunctionTool({
  name: 'list_receipts',
  description:
    'List receipt files (JPEG, PNG, or multi-page PDF) in the configured Google Drive inbox folder.',
  parameters: emptyInputSchema,
  execute: async () => {
    const config = await loadAdkUserConfig();
    return {
      receipts: await getReceiptImages(config.driveInboxFolderId),
    };
  },
});

export const prepareContextTool = new FunctionTool({
  name: 'prepare_kakeibo_context',
  description:
    'Fetch categories, recent items, and few-shot prompt context for receipt analysis.',
  parameters: emptyInputSchema,
  execute: async () => {
    const config = await loadAdkUserConfig();
    return prepareKakeiboContext({
      spreadsheetId: config.spreadsheetId,
      azureOpenAiApiKey: ENV.AZURE_OPENAI_API_KEY,
      azureOpenAiEndpoint: ENV.AZURE_OPENAI_ENDPOINT,
      volcanoAzureModel: ENV.VOLCANO_AZURE_MODEL,
      driveInboxFolderId: config.driveInboxFolderId,
      driveProcessedFolderId: config.driveProcessedFolderId,
    });
  },
});

export const analyzeReceiptTool = new FunctionTool({
  name: 'analyze_receipt',
  description:
    'Download and analyze one receipt file, returning extracted transactions. A PDF is split into pages and each page is analyzed as a separate receipt. Pages that fail the total, date or legibility checks are listed in reviewPages and are not included in transactions; failedPages lists pages that could not be read.',
  parameters: z.object({
    fileId: z.string().min(1),
    fileName: z.string().min(1),
    categories: z
      .array(
        z.object({
          majorCategory: z.string(),
          minorCategory: z.string(),
          categoryItem: z.string(),
        }),
      )
      .default([]),
    fewShotText: z.string().default(''),
  }),
  execute: async ({ fileId, fileName, categories, fewShotText }) => {
    const fileBuffer = await downloadImageBuffer(fileId);
    const pageImages = await toReceiptPageImages(fileBuffer);
    const today = todayInTokyo();
    const transactions: Transaction[] = [];
    const failedPages: { page: number; error: string }[] = [];
    const reviewPages: { page: number; reasons: string[] }[] = [];

    for (const [index, pageImage] of pageImages.entries()) {
      try {
        const { analysis, issues } = await analyzeAndReview(
          pageImage,
          {
            apiKey: ENV.AZURE_OPENAI_API_KEY,
            endpoint: ENV.AZURE_OPENAI_ENDPOINT,
            model: ENV.VOLCANO_AZURE_MODEL,
            categories,
            fewShotText,
            today,
          },
          `${fileName} p${index + 1}`,
        );
        if (issues.length > 0) {
          reviewPages.push({
            page: index + 1,
            reasons: issues.map((issue) => issue.detail),
          });
          continue;
        }
        transactions.push(...analysis.transactions);
      } catch (error) {
        failedPages.push({ page: index + 1, error: errorToMessage(error) });
      }
    }

    const processed: ProcessedReceipt = { fileId, fileName, transactions };
    return {
      ...processed,
      pageCount: pageImages.length,
      failedPages,
      reviewPages,
    };
  },
});

export const writeTransactionsTool = new FunctionTool({
  name: 'write_transactions',
  description:
    'Group transactions by fiscal year and append them to Google Sheets.',
  parameters: z.object({
    receipts: z.array(
      z.object({
        fileId: z.string(),
        fileName: z.string(),
        transactions: z.array(
          z.object({
            date: z.string(),
            storeName: z.string(),
            majorCategory: z.string(),
            minorCategory: z.string(),
            categoryItem: z.string(),
            purchasedItem: z.string(),
            amount: z.number(),
          }),
        ),
      }),
    ),
  }),
  execute: async ({ receipts }) => {
    const config = await loadAdkUserConfig();
    const transactionsByFiscalYear = groupTransactionsByFiscalYear(
      receipts as ProcessedReceipt[],
    );
    const appendedByFy: Record<string, number> = {};
    let totalAppended = 0;

    for (const [sheetName, transactions] of Object.entries(
      transactionsByFiscalYear,
    )) {
      await getOrCreateSheet({
        spreadsheetId: config.spreadsheetId,
        sheetName,
      });
      await appendTransactions(transactions as Transaction[], {
        spreadsheetId: config.spreadsheetId,
        sheetName,
      });
      appendedByFy[sheetName] = transactions.length;
      totalAppended += transactions.length;
    }

    return { appended: totalAppended, appendedByFy };
  },
});

export const moveProcessedReceiptsTool = new FunctionTool({
  name: 'move_processed_receipts',
  description:
    'Move successfully processed receipt files from inbox to processed folder.',
  parameters: z.object({
    fileIds: z.array(z.string().min(1)),
  }),
  execute: async ({ fileIds }) => {
    const config = await loadAdkUserConfig();
    const moved: string[] = [];
    for (const fileId of fileIds) {
      await moveFileToProcessed(fileId, {
        inboxFolderId: config.driveInboxFolderId,
        processedFolderId: config.driveProcessedFolderId,
      });
      moved.push(fileId);
    }

    return { moved };
  },
});

export const kakeiboAdkTools = [
  prepareContextTool,
  listReceiptsTool,
  analyzeReceiptTool,
  writeTransactionsTool,
  moveProcessedReceiptsTool,
];
