import { ENV } from '../env';
import { errorToMessage, log } from '../logger';
import { runKakeiboBatch } from '../services/batch';
import { loadUserConfigs } from '../services/config';
import type { UserRunReport } from '../services/notify';
import { notifyReports } from '../services/notify';
import { runRecurringEntries } from '../services/recurring';
import type { RunRecord } from '../services/run-history';
import { buildRunRecord, saveRunRecord } from '../services/run-history';

export async function runCloudRunJob(): Promise<void> {
  try {
    const userConfigs = await loadUserConfigs(
      ENV.USER_CONFIGS_PARAMETER,
      ENV.USER_CONFIGS_VERSION,
    );
    log('INFO', 'Loaded user configs', { count: userConfigs.length });
    let finalExitCode: 0 | 1 = 0;
    const reports: { report: UserRunReport; recipients: string[] }[] = [];
    const runRecords: RunRecord[] = [];

    for (const user of userConfigs) {
      const startedAt = new Date();
      try {
        log('INFO', 'Starting user batch', { userId: user.id });
        const batchResult = await runKakeiboBatch({
          spreadsheetId: user.spreadsheetId,
          azureOpenAiApiKey: ENV.AZURE_OPENAI_API_KEY,
          azureOpenAiEndpoint: ENV.AZURE_OPENAI_ENDPOINT,
          volcanoAzureModel: ENV.VOLCANO_AZURE_MODEL,
          driveInboxFolderId: user.driveInboxFolderId,
          driveProcessedFolderId: user.driveProcessedFolderId,
        });

        let result = batchResult;
        try {
          const recurring = await runRecurringEntries({
            spreadsheetId: user.spreadsheetId,
          });
          log('INFO', 'Completed user recurring', {
            userId: user.id,
            sheetFound: recurring.sheetFound,
            fiscalYear: recurring.fiscalYear,
            dueRules: recurring.dueRules,
            appended: recurring.appended,
            skippedExisting: recurring.skippedExisting,
          });
          if (recurring.appended > 0) {
            result = {
              ...batchResult,
              recurringAppended: recurring.appended,
            };
          }
        } catch (error) {
          log('ERROR', 'Failed user recurring', {
            userId: user.id,
            error: errorToMessage(error),
          });
          result = {
            ...batchResult,
            errors: [
              ...batchResult.errors,
              { stage: 'recurring', message: errorToMessage(error) },
            ],
            exitCode: 1,
          };
        }

        log('INFO', 'Completed user batch', {
          userId: user.id,
          exitCode: result.exitCode,
          recurringAppended: result.recurringAppended ?? 0,
        });

        if (result.exitCode !== 0) {
          finalExitCode = 1;
        }
        reports.push({
          report: { userId: user.id, result },
          recipients: user.lineUserIds ?? [],
        });
        runRecords.push(
          buildRunRecord({
            executionName: ENV.CLOUD_RUN_EXECUTION,
            userId: user.id,
            startedAt,
            finishedAt: new Date(),
            result,
          }),
        );
      } catch (error) {
        log('ERROR', 'Failed user batch', {
          userId: user.id,
          error: errorToMessage(error),
        });
        finalExitCode = 1;
        reports.push({
          report: { userId: user.id, failure: errorToMessage(error) },
          recipients: user.lineUserIds ?? [],
        });
        runRecords.push(
          buildRunRecord({
            executionName: ENV.CLOUD_RUN_EXECUTION,
            userId: user.id,
            startedAt,
            finishedAt: new Date(),
            failure: errorToMessage(error),
          }),
        );
      }
    }

    if (!(await saveRunRecords(runRecords))) {
      finalExitCode = 1;
    }

    const notified = await notifyReports(
      reports,
      ENV.LINE_CHANNEL_ACCESS_TOKEN,
    );
    if (!notified) {
      finalExitCode = 1;
    }

    process.exitCode = finalExitCode;
  } catch (error) {
    log('ERROR', 'Batch job failed', { error: errorToMessage(error) });
    process.exitCode = 1;
  }
}

/** Returns false if any record could not be saved. */
async function saveRunRecords(records: RunRecord[]): Promise<boolean> {
  const bucket = ENV.RUN_HISTORY_BUCKET;
  if (!bucket) {
    log('WARN', 'RUN_HISTORY_BUCKET is not set; skipping run history');
    return true;
  }

  let ok = true;
  for (const record of records) {
    try {
      const name = await saveRunRecord(bucket, record);
      log('INFO', 'Saved run history', { userId: record.userId, name });
    } catch (error) {
      log('ERROR', 'Failed to save run history', {
        userId: record.userId,
        error: errorToMessage(error),
      });
      ok = false;
    }
  }
  return ok;
}
