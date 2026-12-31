import { timingSafeEqual } from 'node:crypto';
import { errorToMessage, log } from '../logger';
import { loadUserConfigs } from '../services/config';
import type { UserConfig } from '../types';
import type { LineIdentity } from './auth';
import {
  AuthError,
  readBearerToken,
  verifyLineIdToken,
  visibleUserConfigs,
} from './auth';
import type { Dashboard } from './dashboard';
import { buildDashboard } from './dashboard';
import type { WebEnv } from './env';
import { loadWebEnv } from './env';

const CONFIG_TTL_MS = 5 * 60_000;
const DASHBOARD_TTL_MS = 60_000;

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: SECURITY_HEADERS });
}

function isMatchingToken(
  actual: string | undefined,
  expected: string,
): boolean {
  if (!actual) {
    return false;
  }
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
}

interface Caller {
  lineUserId: string;
  configs: UserConfig[];
}

export interface WebApiDependencies {
  env: WebEnv;
  loadConfigs?: () => Promise<UserConfig[]>;
  buildDashboardData?: (user: UserConfig, bucket: string) => Promise<Dashboard>;
  verifyToken?: (token: string, channelIds: string[]) => Promise<LineIdentity>;
  now?: () => number;
}

export function createWebApi(deps: WebApiDependencies) {
  const { env } = deps;
  const loadConfigs =
    deps.loadConfigs ??
    (() =>
      loadUserConfigs(env.USER_CONFIGS_PARAMETER, env.USER_CONFIGS_VERSION));
  const buildDashboardData = deps.buildDashboardData ?? buildDashboard;
  const verifyToken = deps.verifyToken ?? verifyLineIdToken;
  const now = deps.now ?? Date.now;

  let configCache: { at: number; configs: UserConfig[] } | undefined;
  const dashboardCache = new Map<string, { at: number; data: Dashboard }>();

  async function userConfigs(): Promise<UserConfig[]> {
    const current = now();
    if (!configCache || current - configCache.at > CONFIG_TTL_MS) {
      configCache = {
        at: current,
        configs: await loadConfigs(),
      };
    }
    return configCache.configs;
  }

  async function getDashboard(user: UserConfig): Promise<Dashboard> {
    const current = now();
    const cached = dashboardCache.get(user.id);
    if (cached && current - cached.at < DASHBOARD_TTL_MS) {
      return cached.data;
    }
    const data = await buildDashboardData(user, env.RUN_HISTORY_BUCKET);
    dashboardCache.set(user.id, { at: current, data });
    return data;
  }

  /** Resolve the caller's LINE identity and the settings they may see. */
  async function authorize(request: Request): Promise<Caller> {
    const token = readBearerToken(request);
    if (!token) {
      throw new AuthError('missing token');
    }
    const identity = await verifyToken(token, env.LINE_LOGIN_CHANNEL_IDS);
    return {
      lineUserId: identity.sub,
      configs: visibleUserConfigs(await userConfigs(), identity.sub),
    };
  }

  async function withAuth(
    request: Request,
    handler: (caller: Caller) => Promise<Response>,
  ): Promise<Response> {
    try {
      return await handler(await authorize(request));
    } catch (error) {
      if (error instanceof AuthError) {
        return json({ error: 'unauthorized' }, 401);
      }
      log('ERROR', 'Request failed', {
        path: new URL(request.url).pathname,
        error: errorToMessage(error),
      });
      return json({ error: 'internal' }, 500);
    }
  }

  return {
    // An unregistered family member sees their own ID to pass on for setup.
    handleMe: (request: Request) =>
      withAuth(request, async ({ lineUserId, configs }) =>
        json({
          lineUserId,
          users: configs.map((config) => config.id),
        }),
      ),

    handleDashboard: (request: Request) =>
      withAuth(request, async ({ configs }) => {
        const userId = new URL(request.url).searchParams.get('user');
        const user = configs.find((config) => config.id === userId);
        if (!user) {
          return json({ error: 'forbidden' }, 403);
        }
        return json(await getDashboard(user));
      }),

    handleInternalSummary: async (request: Request): Promise<Response> => {
      const expectedToken = env.INTERNAL_API_TOKEN;
      if (!expectedToken) {
        return json({ error: 'not found' }, 404);
      }
      const token = readBearerToken(request);
      if (!isMatchingToken(token, expectedToken)) {
        return json({ error: 'unauthorized' }, 401);
      }

      try {
        const configs = await userConfigs();
        const requestedUserId = new URL(request.url).searchParams.get('user');
        const user =
          requestedUserId === null
            ? configs[0]
            : configs.find((config) => config.id === requestedUserId);
        if (!user) {
          return json({ error: 'not found' }, 404);
        }
        return json(await getDashboard(user));
      } catch (error) {
        log('ERROR', 'Request failed', {
          path: new URL(request.url).pathname,
          error: errorToMessage(error),
        });
        return json({ error: 'internal' }, 500);
      }
    },
  };
}

if (import.meta.main) {
  const env = loadWebEnv();
  const api = createWebApi({ env });
  const publicDir = new URL('./public/', import.meta.url);
  const indexHtml = (
    await Bun.file(new URL('index.html', publicDir)).text()
  ).replaceAll('{{LIFF_ID}}', env.LIFF_ID);

  const server = Bun.serve({
    port: env.PORT,
    routes: {
      '/': () =>
        new Response(indexHtml, {
          headers: {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/html; charset=utf-8',
          },
        }),
      '/app.js': () =>
        new Response(Bun.file(new URL('app.js', publicDir)), {
          headers: SECURITY_HEADERS,
        }),
      '/style.css': () =>
        new Response(Bun.file(new URL('style.css', publicDir)), {
          headers: SECURITY_HEADERS,
        }),
      '/healthz': () => new Response('ok'),
      '/api/me': (request) => api.handleMe(request),
      '/api/dashboard': (request) => api.handleDashboard(request),
      '/api/internal/summary': {
        GET: (request) => api.handleInternalSummary(request),
      },
    },
    fetch: () => new Response('Not Found', { status: 404 }),
  });

  log('INFO', 'Web server started', { port: server.port });
}
