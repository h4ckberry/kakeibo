import { describe, expect, test } from 'bun:test';
import type { UserConfig } from '../types';
import {
  fiscalYearsFor,
  monthRange,
  toIsoDate,
  toLedgerRows,
  toReviewItems,
  totalsByCategory,
  totalsByMonth,
} from '../web/aggregate';
import {
  AuthError,
  readBearerToken,
  readTokenAudience,
  verifyLineIdToken,
  visibleUserConfigs,
} from '../web/auth';
import type { Dashboard } from '../web/dashboard';
import { loadWebEnv } from '../web/env';
import { createWebApi } from '../web/server';

const ME = `U${'a'.repeat(32)}`;
const OTHER = `U${'b'.repeat(32)}`;

function fakeToken(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'HS256' })}.${encode(claims)}.sig`;
}

describe('aggregate', () => {
  test('reads Sheets serial and string dates', () => {
    expect(toIsoDate(46368)).toBe('2026-12-12');
    expect(toIsoDate('2026/7/2')).toBe('2026-07-02');
    expect(toIsoDate('2026-07-02')).toBe('2026-07-02');
    expect(toIsoDate('不明')).toBeUndefined();
  });

  test('months and fiscal years', () => {
    expect(monthRange('2027-02', 3)).toEqual(['2026-12', '2027-01', '2027-02']);
    expect(fiscalYearsFor(monthRange('2026-12', 12))).toEqual(['FY25', 'FY26']);
  });

  test('totals by month and category', () => {
    const rows = toLedgerRows([
      [46368, 'セブン', '食費', '', '', 'おにぎり', 150],
      [46368, 'セブン', '食費', '', '', '値引: おにぎり', -30],
      ['2026-12-01', '東武', '日用品', '', '', '洗剤', '¥1,200'],
      ['2026-11-30', '東武', '食費', '', '', '鮭', 600],
      ['', '空行', '', '', '', '', ''],
    ]);
    expect(totalsByMonth(rows, ['2026-11', '2026-12'])).toEqual([
      { month: '2026-11', amount: 600, rows: 1, receipts: 1 },
      { month: '2026-12', amount: 1320, rows: 3, receipts: 2 },
    ]);
    expect(totalsByCategory(rows, '2026-12')).toEqual([
      { name: '日用品', amount: 1200 },
      { name: '食費', amount: 120 },
    ]);
  });

  test('review rows newest first with safe Drive links', () => {
    const items = toReviewItems([
      [
        '2026-12-12T13:16:00Z',
        'a.pdf',
        2,
        '差 -400',
        '東武',
        '2026-07-12',
        3050,
        2650,
        'abc_123',
      ],
      [
        '2026-12-13T13:16:00Z',
        'b.pdf',
        '',
        '判読しにくい',
        '',
        '',
        '',
        2000,
        'bad id"',
      ],
    ]);
    expect(items.map((item) => item.fileName)).toEqual(['b.pdf', 'a.pdf']);
    expect(items[1]?.url).toBe('https://drive.google.com/file/d/abc_123/view');
    expect(items[0]?.url).toBeNull();
    expect(items[0]?.receiptTotal).toBeNull();
  });
});

describe('auth', () => {
  const configs = [
    { id: 'family', lineUserIds: [ME, OTHER] },
    { id: 'kota', lineUserIds: [ME] },
    { id: 'hono' },
  ] as UserConfig[];

  test('shows only settings that list the caller', () => {
    expect(visibleUserConfigs(configs, ME).map((c) => c.id)).toEqual([
      'family',
      'kota',
    ]);
    expect(visibleUserConfigs(configs, OTHER).map((c) => c.id)).toEqual([
      'family',
    ]);
    expect(visibleUserConfigs(configs, 'Unobody')).toEqual([]);
  });

  test('reads bearer tokens and audiences', () => {
    const request = new Request('https://x/api', {
      headers: { Authorization: 'Bearer abc.def.ghi' },
    });
    expect(readBearerToken(request)).toBe('abc.def.ghi');
    expect(readBearerToken(new Request('https://x/api'))).toBeUndefined();
    expect(readTokenAudience(fakeToken({ aud: '2013162255' }))).toBe(
      '2013162255',
    );
    expect(readTokenAudience('garbage')).toBeUndefined();
  });

  test('rejects tokens for other channels without calling LINE', async () => {
    let called = false;
    const fakeFetch = (async () => {
      called = true;
      return new Response('{}');
    }) as unknown as typeof fetch;
    await expect(
      verifyLineIdToken(fakeToken({ aud: '999' }), ['2013162255'], fakeFetch),
    ).rejects.toBeInstanceOf(AuthError);
    expect(called).toBe(false);
  });

  test('trusts the subject LINE returns', async () => {
    let body = '';
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return Response.json({ sub: ME, aud: '2013162255' });
    }) as unknown as typeof fetch;
    const token = fakeToken({ aud: '2013162255', sub: 'forged' });
    expect(await verifyLineIdToken(token, ['2013162255'], fakeFetch)).toEqual({
      sub: ME,
    });
    expect(body).toContain('client_id=2013162255');

    const rejecting = (async () =>
      new Response('expired', { status: 400 })) as unknown as typeof fetch;
    await expect(
      verifyLineIdToken(token, ['2013162255'], rejecting),
    ).rejects.toBeInstanceOf(AuthError);
  });
});

describe('loadWebEnv', () => {
  test('parses channel ID lists', () => {
    const env = loadWebEnv({
      USER_CONFIGS_PARAMETER: 'p',
      USER_CONFIGS_VERSION: 'v4',
      RUN_HISTORY_BUCKET: 'b',
      LIFF_ID: '2013162255-Zp0TSiv3',
      LINE_LOGIN_CHANNEL_IDS: '2013162255, 2013162258',
    });
    expect(env.PORT).toBe(8080);
    expect(env.LINE_LOGIN_CHANNEL_IDS).toEqual(['2013162255', '2013162258']);
    expect(env.INTERNAL_API_TOKEN).toBeUndefined();
  });

  test('parses optional INTERNAL_API_TOKEN and rejects empty strings', () => {
    const base = {
      USER_CONFIGS_PARAMETER: 'p',
      USER_CONFIGS_VERSION: 'v4',
      RUN_HISTORY_BUCKET: 'b',
      LIFF_ID: '2013162255-Zp0TSiv3',
      LINE_LOGIN_CHANNEL_IDS: '2013162255',
    };
    const withToken = loadWebEnv({
      ...base,
      INTERNAL_API_TOKEN: 'secret-token-value',
    });
    expect(withToken.INTERNAL_API_TOKEN).toBe('secret-token-value');
    expect(() => loadWebEnv({ ...base, INTERNAL_API_TOKEN: '' })).toThrow();
  });
});

describe('/api/internal/summary', () => {
  const baseEnv = loadWebEnv({
    USER_CONFIGS_PARAMETER: 'p',
    USER_CONFIGS_VERSION: 'v4',
    RUN_HISTORY_BUCKET: 'history-bucket',
    LIFF_ID: '2013162255-Zp0TSiv3',
    LINE_LOGIN_CHANNEL_IDS: '2013162255',
  });

  const sampleConfigs: UserConfig[] = [
    {
      id: 'family',
      spreadsheetId: 'sheet-family',
      driveInboxFolderId: 'inbox-family',
      driveProcessedFolderId: 'proc-family',
      lineUserIds: [ME],
    },
    {
      id: 'kota',
      spreadsheetId: 'sheet-kota',
      driveInboxFolderId: 'inbox-kota',
      driveProcessedFolderId: 'proc-kota',
    },
  ];

  function makeDashboard(userId: string): Dashboard {
    return {
      userId,
      generatedAt: '2026-12-31T13:00:00.000Z',
      currentMonth: '2026-12',
      inboxWaiting: 2,
      lastRunAt: '2026-12-31T01:00:00.000Z',
      runs: [],
      reviewCount: 0,
      reviews: [],
      months: [],
      categories: {
        month: '2026-12',
        current: [],
        previousMonth: '2026-11',
        previous: [],
      },
    };
  }

  test('returns 404 when INTERNAL_API_TOKEN is not set', async () => {
    const api = createWebApi({
      env: baseEnv,
      loadConfigs: async () => sampleConfigs,
      buildDashboardData: async (user) => makeDashboard(user.id),
    });

    const response = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary', {
        headers: { Authorization: 'Bearer anything' },
      }),
    );
    expect(response.status).toBe(404);
  });

  test('returns 401 when bearer token is missing or invalid', async () => {
    const token = 'test-internal-secret-token';
    const api = createWebApi({
      env: { ...baseEnv, INTERNAL_API_TOKEN: token },
      loadConfigs: async () => sampleConfigs,
      buildDashboardData: async (user) => makeDashboard(user.id),
    });

    const missing = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary'),
    );
    expect(missing.status).toBe(401);

    const wrongLength = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary', {
        headers: { Authorization: 'Bearer short' },
      }),
    );
    expect(wrongLength.status).toBe(401);

    const wrongSameLength = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary', {
        headers: { Authorization: 'Bearer test-internal-secret-tokeX' },
      }),
    );
    expect(wrongSameLength.status).toBe(401);
  });

  test('returns 200 for default and specified user with cache', async () => {
    const token = 'test-internal-secret-token';
    const builtFor: string[] = [];
    let currentTime = 1_000_000;
    const api = createWebApi({
      env: { ...baseEnv, INTERNAL_API_TOKEN: token },
      loadConfigs: async () => sampleConfigs,
      buildDashboardData: async (user) => {
        builtFor.push(user.id);
        return makeDashboard(user.id);
      },
      now: () => currentTime,
    });

    const defaultResponse = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(defaultResponse.status).toBe(200);
    expect(defaultResponse.headers.get('Cache-Control')).toBe('no-store');
    expect((await defaultResponse.json()) as Dashboard).toEqual(
      makeDashboard('family'),
    );

    // Second call within TTL hits dashboardCache.
    currentTime += 10_000;
    const cachedResponse = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary?user=family', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(cachedResponse.status).toBe(200);
    expect((await cachedResponse.json()) as Dashboard).toEqual(
      makeDashboard('family'),
    );

    const specificResponse = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary?user=kota', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(specificResponse.status).toBe(200);
    expect((await specificResponse.json()) as Dashboard).toEqual(
      makeDashboard('kota'),
    );
    expect(builtFor).toEqual(['family', 'kota']);
  });

  test('returns 404 when requested user does not exist', async () => {
    const token = 'test-internal-secret-token';
    const api = createWebApi({
      env: { ...baseEnv, INTERNAL_API_TOKEN: token },
      loadConfigs: async () => sampleConfigs,
      buildDashboardData: async (user) => makeDashboard(user.id),
    });

    const response = await api.handleInternalSummary(
      new Request('https://x/api/internal/summary?user=unknown', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(404);
  });
});

describe('buildRichMenu', () => {
  test('four full-height buttons that open each tab', async () => {
    const { buildRichMenu } = await import('../scripts/rich-menu');
    const menu = buildRichMenu('2013162258-rOitKSR8');
    expect(menu.size).toEqual({ width: 2500, height: 843 });
    expect(menu.chatBarText.length).toBeLessThanOrEqual(14);
    expect(menu.areas.map((area) => area.action.uri)).toEqual([
      'https://miniapp.line.me/2013162258-rOitKSR8?tab=home',
      'https://miniapp.line.me/2013162258-rOitKSR8?tab=review',
      'https://miniapp.line.me/2013162258-rOitKSR8?tab=ingest',
      'https://miniapp.line.me/2013162258-rOitKSR8?tab=spend',
    ]);
    const widths = menu.areas.reduce<number>(
      (sum, area) => sum + area.bounds.width,
      0,
    );
    expect(widths).toBe(2500);
  });
});
