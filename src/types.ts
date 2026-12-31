import { z } from 'zod';

export const TransactionSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'date must be YYYY-MM-DD'),
  storeName: z.string(),
  majorCategory: z.string(),
  minorCategory: z.string(),
  categoryItem: z.string(),
  purchasedItem: z.string(),
  amount: z.number(),
});

export const TransactionsSchema = z.array(TransactionSchema).min(1);

export const FLOW_TYPES = ['支出', '収入', '振替'] as const;
export type FlowType = (typeof FLOW_TYPES)[number];
export const FlowTypeSchema = z.enum(FLOW_TYPES);

export const EXPENSE_NATURES = [
  '変動費',
  '固定費',
  '特別費',
  '定期収入',
  '臨時収入',
] as const;
export type ExpenseNature = (typeof EXPENSE_NATURES)[number];
export const ExpenseNatureSchema = z.enum(EXPENSE_NATURES);

export const ENTRY_SOURCES = ['receipt', 'recurring', 'manual'] as const;
export type EntrySource = (typeof ENTRY_SOURCES)[number];
export const EntrySourceSchema = z.enum(ENTRY_SOURCES);

export const LedgerEntrySchema = TransactionSchema.extend({
  flowType: FlowTypeSchema.optional(),
  expenseNature: ExpenseNatureSchema.optional(),
  source: EntrySourceSchema.optional(),
  paymentAccount: z.string().optional(),
  refId: z.string().optional(),
});

export const LedgerEntriesSchema = z.array(LedgerEntrySchema).min(1);

export type LedgerEntry = z.infer<typeof LedgerEntrySchema>;
export type LedgerEntries = z.infer<typeof LedgerEntriesSchema>;

/** Raw model output for one receipt image. */
export const ReceiptAnalysisSchema = z.object({
  items: z.array(TransactionSchema),
  /** Amount on the receipt's 合計 line (after discounts and add-on tax); -1 if unreadable */
  receiptTotal: z.number(),
  /** Tax printed separately and added on top of tax-exclusive prices (外税), one per rate */
  addOnTaxes: z.array(z.object({ rate: z.string(), amount: z.number() })),
  /** false when the store name, date or amounts cannot be read with confidence */
  legible: z.boolean(),
  /** Why the image is hard to read; empty when legible */
  legibilityNote: z.string(),
});

export type Transaction = z.infer<typeof TransactionSchema>;
export type Transactions = z.infer<typeof TransactionsSchema>;

export type ReceiptImageMimeType = 'image/jpeg' | 'image/png';
export type ReceiptFileMimeType = ReceiptImageMimeType | 'application/pdf';

export interface ReceiptImage {
  id: string;
  name: string;
  mimeType: ReceiptFileMimeType;
}

export interface Category {
  majorCategory: string;
  minorCategory: string;
  categoryItem: string;
}

export interface RecentItem {
  purchasedItem: string;
  majorCategory: string;
  minorCategory: string;
  categoryItem: string;
}

export interface ProcessedReceipt {
  fileId: string;
  fileName: string;
  transactions: LedgerEntry[];
}

export interface ReceiptAnalysis {
  transactions: Transaction[];
  receiptTotal: number;
  legible: boolean;
  legibilityNote: string;
}

export type ReviewReason =
  | 'illegible'
  | 'total_unreadable'
  | 'total_mismatch'
  | 'date_invalid'
  | 'date_future'
  | 'date_too_old'
  | 'date_inconsistent';

export interface ReviewIssue {
  reason: ReviewReason;
  detail: string;
}

/** A receipt page that was not written to the ledger and needs a human check. */
export interface ReviewEntry {
  fileId: string;
  fileName: string;
  /** 1-based page number for multi-page PDFs */
  page?: number;
  issues: ReviewIssue[];
  storeName: string;
  date: string;
  receiptTotal: number;
  itemsTotal: number;
}

export interface BatchError {
  fileId?: string;
  fileName?: string;
  /** 1-based page number for multi-page PDFs */
  page?: number;
  /** The page had no readable receipt (e.g. a card slip); not a system failure */
  unreadable?: boolean;
  stage:
    | 'list'
    | 'download'
    | 'extract'
    | 'analyze'
    | 'review'
    | 'append'
    | 'move'
    | 'recurring';
  message: string;
}

export interface KakeiboBatchConfig {
  spreadsheetId: string;
  azureOpenAiApiKey: string;
  azureOpenAiEndpoint: string;
  volcanoAzureModel: string;
  driveInboxFolderId: string;
  driveProcessedFolderId: string;
}

/** What happened to one inbox file in a run. */
export interface RunFileSummary {
  fileId: string;
  fileName: string;
  pageCount: number;
  appendedRows: number;
  /** Sum of the appended rows' amounts */
  amount: number;
  /** 1-based pages recorded on the 要確認 sheet */
  reviewPages: number[];
  /** 1-based pages without a readable receipt (card slips etc.) */
  skippedPages: number[];
  /** left_in_inbox: kept for the next run after a transient failure */
  status: 'moved' | 'left_in_inbox';
}

export interface KakeiboBatchResult {
  found: number;
  files: RunFileSummary[];
  analyzed: number;
  appended: number;
  appendedByFy: Record<string, number>;
  /** Number of rows appended by recurring auto-posting in this run */
  recurringAppended?: number;
  /** Receipt pages held back for human review instead of being written */
  reviewed: number;
  moved: number;
  errors: BatchError[];
  exitCode: 0 | 1;
}

// User-specific configuration payload loaded from Google Parameter Manager
export const UserConfigSchema = z
  .object({
    id: z.string().min(1),
    spreadsheetId: z.string().min(1),
    driveInboxFolderId: z.string().min(1),
    driveProcessedFolderId: z.string().min(1),
    /** LINE user IDs (U + 32 hex) that receive this user's run report */
    lineUserIds: z
      .array(z.string().regex(/^U[0-9a-f]{32}$/, 'invalid LINE user ID'))
      .optional(),
  })
  .strict();

export type UserConfig = z.infer<typeof UserConfigSchema>;
export const UserConfigArraySchema = z.array(UserConfigSchema).min(1);
