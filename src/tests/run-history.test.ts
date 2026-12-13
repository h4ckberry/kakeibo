import { describe, expect, test } from 'bun:test';
import type { FileOutcome } from '../services/batch';
import { summarizeFile } from '../services/batch';
import { buildRunObjectName, buildRunRecord } from '../services/run-history';
import type { KakeiboBatchResult } from '../types';

const RESULT: KakeiboBatchResult = {
  found: 0,
  files: [],
  analyzed: 0,
  appended: 0,
  appendedByFy: {},
  reviewed: 0,
  moved: 0,
  errors: [],
  exitCode: 0,
};

describe('buildRunRecord', () => {
  test('records a successful run', () => {
    const record = buildRunRecord({
      executionName: 'kakeibo-job-abcde',
      userId: 'family',
      startedAt: new Date('2026-12-13T16:00:12Z'),
      finishedAt: new Date('2026-12-13T16:01:00Z'),
      result: RESULT,
    });
    expect(record).toMatchObject({
      schemaVersion: 1,
      executionName: 'kakeibo-job-abcde',
      outcome: 'success',
      startedAt: '2026-12-13T16:00:12.000Z',
    });
    expect(record.failure).toBeUndefined();
  });

  test('marks system errors and thrown batches as failed', () => {
    const base = {
      executionName: undefined,
      userId: 'kota',
      startedAt: new Date(),
      finishedAt: new Date(),
    };
    expect(
      buildRunRecord({ ...base, result: { ...RESULT, exitCode: 1 } }).outcome,
    ).toBe('failed');
    const thrown = buildRunRecord({ ...base, failure: 'Sheets down' });
    expect(thrown).toMatchObject({
      outcome: 'failed',
      failure: 'Sheets down',
      executionName: 'local',
    });
    expect(thrown.result).toBeUndefined();
  });
});

describe('buildRunObjectName', () => {
  test('uses Tokyo date and time in a Hive-style path', () => {
    const record = buildRunRecord({
      executionName: 'kakeibo-job-abcde',
      userId: 'family',
      startedAt: new Date('2026-12-13T16:00:12Z'),
      finishedAt: new Date('2026-12-13T16:01:00Z'),
      result: RESULT,
    });
    expect(buildRunObjectName(record)).toBe(
      'runs/user=family/date=2026-12-14/010012_kakeibo-job-abcde.json',
    );
  });
});

describe('summarizeFile', () => {
  test('counts rows, amount, review and skipped pages', () => {
    const row = {
      date: '2026-12-01',
      storeName: 's',
      majorCategory: 'a',
      minorCategory: 'b',
      categoryItem: 'c',
      purchasedItem: 'x',
    };
    const outcome: FileOutcome = {
      pageCount: 4,
      transactions: [
        { ...row, amount: 300 },
        { ...row, amount: -50 },
      ],
      reviewEntries: [],
      errors: [
        { page: 2, stage: 'review', message: 'm' },
        { page: 3, stage: 'analyze', message: 'm', unreadable: true },
        { page: 4, stage: 'analyze', message: 'api' },
      ],
      settled: false,
    };
    expect(
      summarizeFile(
        { id: 'f1', name: 'scan.pdf', mimeType: 'application/pdf' },
        outcome,
      ),
    ).toEqual({
      fileId: 'f1',
      fileName: 'scan.pdf',
      pageCount: 4,
      appendedRows: 2,
      amount: 250,
      reviewPages: [2],
      skippedPages: [3],
    });
  });
});
