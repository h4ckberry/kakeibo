import { google } from 'googleapis';
import type { KakeiboBatchResult } from '../types';

const STORAGE_SCOPES = [
  'https://www.googleapis.com/auth/devstorage.read_write',
];

export const RUN_RECORD_SCHEMA_VERSION = 1;

/**
 * One user's part of one job execution. Stored as JSON in GCS so the mini app
 * can show recent runs and BigQuery can later read them as an external table.
 */
export interface RunRecord {
  schemaVersion: typeof RUN_RECORD_SCHEMA_VERSION;
  /** Cloud Run execution name, or "local" outside Cloud Run */
  executionName: string;
  userId: string;
  startedAt: string;
  finishedAt: string;
  outcome: 'success' | 'failed';
  /** Present when the batch returned; absent when it threw */
  result?: Omit<KakeiboBatchResult, 'exitCode'> & { exitCode: 0 | 1 };
  /** Why the batch stopped, when it threw */
  failure?: string;
}

function tokyoParts(iso: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
    .format(new Date(iso))
    .split(' ');
  return {
    date: parts[0] ?? '',
    time: (parts[1] ?? '').replaceAll(':', ''),
  };
}

/**
 * Hive-style path (user=/date=) so BigQuery can partition on it later:
 * runs/user=family/date=2026-12-14/010012_kakeibo-job-abcde.json
 */
export function buildRunObjectName(record: RunRecord): string {
  const { date, time } = tokyoParts(record.startedAt);
  return `runs/user=${record.userId}/date=${date}/${time}_${record.executionName}.json`;
}

export function buildRunRecord(input: {
  executionName: string | undefined;
  userId: string;
  startedAt: Date;
  finishedAt: Date;
  result?: KakeiboBatchResult;
  failure?: string;
}): RunRecord {
  const failed = input.failure !== undefined || input.result?.exitCode === 1;
  return {
    schemaVersion: RUN_RECORD_SCHEMA_VERSION,
    executionName: input.executionName ?? 'local',
    userId: input.userId,
    startedAt: input.startedAt.toISOString(),
    finishedAt: input.finishedAt.toISOString(),
    outcome: failed ? 'failed' : 'success',
    ...(input.result ? { result: input.result } : {}),
    ...(input.failure !== undefined ? { failure: input.failure } : {}),
  };
}

export async function saveRunRecord(
  bucket: string,
  record: RunRecord,
): Promise<string> {
  const auth = new google.auth.GoogleAuth({ scopes: STORAGE_SCOPES });
  const storage = google.storage({ version: 'v1', auth });
  const name = buildRunObjectName(record);

  await storage.objects.insert({
    bucket,
    name,
    media: {
      mimeType: 'application/json',
      body: JSON.stringify(record),
    },
    requestBody: { contentType: 'application/json' },
  });

  return name;
}
