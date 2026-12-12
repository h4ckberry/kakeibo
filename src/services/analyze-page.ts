import { log } from '../logger';
import type { ReceiptAnalysis, ReviewIssue } from '../types';
import { type AnalyzeReceiptOptions, analyzeReceipt } from './receipt';
import { reviewReceipt } from './review';

/** Total attempts per page; readings vary run to run, so one retry recovers most misreads. */
export const MAX_ANALYSIS_ATTEMPTS = 2;

export interface ReviewedAnalysis {
  analysis: ReceiptAnalysis;
  /** Empty when the page can be written to the ledger */
  issues: ReviewIssue[];
  attempts: number;
}

/**
 * Analyze one receipt image and check it. A page that fails the checks is read
 * again, and the first reading that passes is used; otherwise the last one is
 * returned with its issues so it can be held for review.
 */
export async function analyzeAndReview(
  image: Buffer,
  options: AnalyzeReceiptOptions & { today: string },
  label = '',
): Promise<ReviewedAnalysis> {
  let latest: ReviewedAnalysis | undefined;

  for (let attempt = 1; attempt <= MAX_ANALYSIS_ATTEMPTS; attempt += 1) {
    const analysis = await analyzeReceipt(image, options);
    const issues = reviewReceipt(analysis, options.today);
    latest = { analysis, issues, attempts: attempt };

    if (issues.length === 0) {
      return latest;
    }

    if (attempt < MAX_ANALYSIS_ATTEMPTS) {
      log('INFO', `Re-reading ${label} after failed checks`, {
        attempt,
        reasons: issues.map((issue) => issue.reason),
      });
    }
  }

  // The loop always runs at least once, so latest is set here.
  return latest as ReviewedAnalysis;
}
