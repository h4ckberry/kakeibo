import { createOpenAI } from '@ai-sdk/openai';
import { generateObject } from 'ai';
import { errorToMessage } from '../logger';
import {
  type Category,
  type LedgerEntry,
  type ProcessedReceipt,
  type ReceiptAnalysis,
  ReceiptAnalysisSchema,
  type Transaction,
} from '../types';
import { formatCategoriesForPrompt, loadPrompt } from './prompts';
import { todayInTokyo } from './review';

const UNKNOWN_DATE = '0000-00-00';
const UNKNOWN_TEXT = 'unknown';
const UNKNOWN_AMOUNT = -1;
/** Discount and add-on tax rows; their amount may legitimately be -1. */
const ADJUSTMENT_ITEM_PREFIXES = ['値引', '消費税'];

export class UnreadableReceiptError extends Error {
  constructor(message = 'Receipt image is unreadable.') {
    super(message);
    this.name = 'UnreadableReceiptError';
  }
}

export class ReceiptAnalysisError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ReceiptAnalysisError';
  }
}

export interface AnalyzeReceiptOptions {
  apiKey: string;
  endpoint: string;
  model: string;
  categories?: Category[];
  fewShotText?: string;
  /** Processing date (YYYY-MM-DD) that anchors how the model reads years */
  today?: string;
}

function createFoundryProvider(options: AnalyzeReceiptOptions) {
  return createOpenAI({
    baseURL: options.endpoint,
    apiKey: options.apiKey,
    headers: {
      'api-key': options.apiKey,
    },
  });
}

export async function analyzeReceipt(
  imageBuffer: Buffer,
  options: AnalyzeReceiptOptions,
): Promise<ReceiptAnalysis> {
  if (!imageBuffer || imageBuffer.length === 0) {
    throw new UnreadableReceiptError('Receipt image data is empty.');
  }

  const provider = createFoundryProvider(options);
  const categories = options.categories ?? [];
  const fewShotText = options.fewShotText ?? '';

  try {
    const categoryText = formatCategoriesForPrompt(categories);
    const systemPrompt = await loadPrompt('system', {
      CATEGORIES: categoryText,
      FEW_SHOT: fewShotText,
      TODAY: options.today ?? todayInTokyo(),
    });
    const userPrompt = await loadPrompt('analyze-receipt');

    const result = await generateObject({
      model: provider(options.model),
      schema: ReceiptAnalysisSchema,
      system: systemPrompt,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'text' as const,
              text: userPrompt,
            },
            {
              type: 'image' as const,
              image: imageBuffer,
            },
          ],
        },
      ],
    });

    const validTransactions = result.object.items.filter(
      (transaction) => !isUnreadableTransaction(transaction),
    );

    if (validTransactions.length === 0) {
      throw new UnreadableReceiptError(
        'Receipt image is unclear; no readable items found.',
      );
    }

    const addOnTaxes =
      result.object.addOnTaxes.length > 0
        ? result.object.addOnTaxes
        : inferAddOnTax(validTransactions, result.object.receiptTotal);

    return {
      transactions: [
        ...validTransactions,
        ...toAddOnTaxRows(addOnTaxes, validTransactions),
      ],
      receiptTotal: result.object.receiptTotal,
      legible: result.object.legible,
      legibilityNote: result.object.legibilityNote,
    };
  } catch (error) {
    if (error instanceof UnreadableReceiptError) {
      throw error;
    }

    throw new ReceiptAnalysisError(
      `Failed to analyze receipt image: ${errorToMessage(error)}`,
      { cause: error },
    );
  }
}

export function getFiscalYear(dateStr: string): string {
  const date = new Date(dateStr);
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  const fiscalYear = month >= 4 ? year : year - 1;

  return `FY${fiscalYear.toString().slice(-2)}`;
}

export function groupTransactionsByFiscalYear(
  receipts: ProcessedReceipt[],
): Record<string, LedgerEntry[]> {
  const fiscalYearGroups: Record<string, LedgerEntry[]> = {};

  for (const receipt of receipts) {
    for (const transaction of receipt.transactions) {
      const fiscalYear = getFiscalYear(transaction.date);
      fiscalYearGroups[fiscalYear] ??= [];
      fiscalYearGroups[fiscalYear].push(transaction);
    }
  }

  return fiscalYearGroups;
}

const ADD_ON_TAX_RATES = [10, 8];

/**
 * Recover a 外税 amount the model left out. Only when the gap between the rows
 * and the receipt total is exactly one tax rate applied to the rows (allowing
 * for floor/round/ceil) is it treated as tax; any other gap stays unexplained
 * so the receipt is held for review.
 */
export function inferAddOnTax(
  transactions: Transaction[],
  receiptTotal: number,
): { rate: string; amount: number }[] {
  const itemsTotal = transactions.reduce<number>(
    (sum, transaction) => sum + transaction.amount,
    0,
  );
  const gap = receiptTotal - itemsTotal;
  if (receiptTotal <= 0 || itemsTotal <= 0 || gap <= 0) {
    return [];
  }

  const rate = ADD_ON_TAX_RATES.find((candidate) => {
    const exact = (itemsTotal * candidate) / 100;
    return [Math.floor(exact), Math.round(exact), Math.ceil(exact)].includes(
      gap,
    );
  });

  return rate ? [{ rate: `${rate}%・推定`, amount: gap }] : [];
}

/**
 * Turn 外税 amounts into ledger rows so a receipt's rows add up to what was paid.
 * Tax rows take the category of the most expensive item on the receipt.
 */
export function toAddOnTaxRows(
  addOnTaxes: { rate: string; amount: number }[],
  transactions: Transaction[],
): Transaction[] {
  const largest = transactions.reduce<Transaction | undefined>(
    (current, transaction) =>
      !current || transaction.amount > current.amount ? transaction : current,
    undefined,
  );
  if (!largest) {
    return [];
  }

  return addOnTaxes
    .filter((tax) => tax.amount > 0)
    .map((tax) => ({
      ...largest,
      purchasedItem: `消費税（外税${tax.rate.trim()}）`,
      amount: tax.amount,
    }));
}

function isAdjustmentRow(transaction: Transaction): boolean {
  return ADJUSTMENT_ITEM_PREFIXES.some((prefix) =>
    transaction.purchasedItem.trim().startsWith(prefix),
  );
}

export function isUnreadableTransaction(transaction: Transaction): boolean {
  return (
    transaction.date === UNKNOWN_DATE ||
    (transaction.amount === UNKNOWN_AMOUNT && !isAdjustmentRow(transaction)) ||
    transaction.storeName.trim().toLowerCase() === UNKNOWN_TEXT ||
    transaction.majorCategory.trim().toLowerCase() === UNKNOWN_TEXT ||
    transaction.minorCategory.trim().toLowerCase() === UNKNOWN_TEXT ||
    transaction.categoryItem.trim().toLowerCase() === UNKNOWN_TEXT ||
    transaction.purchasedItem.trim().toLowerCase() === UNKNOWN_TEXT
  );
}
