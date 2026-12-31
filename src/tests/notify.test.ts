import { describe, expect, test } from 'bun:test';
import {
  buildReportMessage,
  LineNotifyError,
  pushLineMessage,
  shouldNotify,
} from '../services/notify';
import type { KakeiboBatchResult } from '../types';

const NOW = new Date('2026-12-12T16:00:00Z'); // 12/13 01:00 JST

function result(
  overrides: Partial<KakeiboBatchResult> = {},
): KakeiboBatchResult {
  return {
    found: 1,
    files: [],
    analyzed: 1,
    appended: 38,
    appendedByFy: { FY26: 38 },
    reviewed: 0,
    moved: 1,
    errors: [],
    exitCode: 0,
    ...overrides,
  };
}

describe('shouldNotify', () => {
  test('stays quiet on empty runs', () => {
    expect(shouldNotify({ userId: 'u', result: result({ found: 0 }) })).toBe(
      false,
    );
    expect(
      shouldNotify({
        userId: 'u',
        result: result({ found: 0, appended: 0, recurringAppended: 2 }),
      }),
    ).toBe(true);
    expect(shouldNotify({ userId: 'u', result: result() })).toBe(true);
    expect(shouldNotify({ userId: 'u', failure: 'boom' })).toBe(true);
  });
});

describe('buildReportMessage', () => {
  test('summarizes appended rows and review holds', () => {
    const text = buildReportMessage(
      {
        userId: 'family',
        result: result({
          reviewed: 1,
          errors: [
            {
              fileName: 'スキャン 2026/12/12 22:36:08.pdf',
              page: 2,
              stage: 'review',
              message:
                '品目の合計 ¥3,200 がレシートの合計 ¥2,934 と一致しない（差 +266）',
            },
            {
              fileName: 'a.pdf',
              page: 5,
              stage: 'analyze',
              message: 'no items',
              unreadable: true,
            },
          ],
        }),
      },
      NOW,
    );
    expect(text).toContain('[family] 12/13 01:00');
    expect(text).toContain('✅ 1ファイル → 38行（FY26 38）');
    expect(text).toContain('🟡 要確認 1件');
    expect(text).toContain('・22:36:08.pdf p2: 品目の合計');
    expect(text).toContain('⚪ レシート以外 1件');
    expect(text).not.toContain('❌');
  });

  test('reports system errors, leftovers and whole-batch failures', () => {
    const text = buildReportMessage(
      {
        userId: 'kota',
        result: result({
          found: 2,
          moved: 1,
          errors: [
            { fileName: 'b.pdf', stage: 'download', message: 'timeout' },
          ],
        }),
      },
      NOW,
    );
    expect(text).toContain('❌ エラー 1件');
    expect(text).toContain('📥 inbox に残したファイル 1件');
    expect(
      buildReportMessage({ userId: 'kota', failure: 'Sheets down' }, NOW),
    ).toContain('❌ 処理が途中で失敗しました\nSheets down');
  });

  test('reports recurring auto-posted count', () => {
    const recurringOnly = buildReportMessage(
      {
        userId: 'family',
        result: result({
          found: 0,
          appended: 0,
          appendedByFy: {},
          recurringAppended: 2,
        }),
      },
      NOW,
    );
    expect(recurringOnly).toContain('🔁 定期計上 2件');
    expect(recurringOnly).not.toContain('0ファイル');

    const withReceipts = buildReportMessage(
      {
        userId: 'family',
        result: result({ recurringAppended: 1 }),
      },
      NOW,
    );
    expect(withReceipts).toContain('✅ 1ファイル → 38行（FY26 38）');
    expect(withReceipts).toContain('🔁 定期計上 1件');
  });

  test('caps long lists', () => {
    const errors = Array.from({ length: 13 }, (_, i) => ({
      fileName: 'c.pdf',
      page: i + 1,
      stage: 'review' as const,
      message: 'x',
    }));
    const text = buildReportMessage(
      { userId: 'u', result: result({ errors }) },
      NOW,
    );
    expect(text).toContain('・ほか 3 件');
  });
});

describe('pushLineMessage', () => {
  test('posts a text message with bearer auth', async () => {
    let captured: { url: string; init: RequestInit } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      captured = { url, init };
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    await pushLineMessage('tok', 'U1', 'hello', fakeFetch);
    expect(captured?.url).toBe('https://api.line.me/v2/bot/message/push');
    const headers = captured?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(String(captured?.init.body))).toEqual({
      to: 'U1',
      messages: [{ type: 'text', text: 'hello' }],
    });
  });

  test('throws on API errors', async () => {
    const fakeFetch = (async () =>
      new Response('bad', { status: 400 })) as unknown as typeof fetch;
    expect(
      pushLineMessage('tok', 'U1', 'hi', fakeFetch),
    ).rejects.toBeInstanceOf(LineNotifyError);
  });
});
