import { errorToMessage, log } from '../logger';
import { loadUserConfigs } from '../services/config';
import type { UserConfig } from '../types';
import {
  AuthError,
  readBearerToken,
  verifyLineIdToken,
  visibleUserConfigs,
} from './auth';
import type { Dashboard } from './dashboard';
import { buildDashboard } from './dashboard';
import { loadWebEnv } from './env';

const env = loadWebEnv();
const CONFIG_TTL_MS = 5 * 60_000;
const DASHBOARD_TTL_MS = 60_000;

let configCache: { at: number; configs: UserConfig[] } | undefined;
const dashboardCache = new Map<string, { at: number; data: Dashboard }>();

async function userConfigs(): Promise<UserConfig[]> {
  if (!configCache || Date.now() - configCache.at > CONFIG_TTL_MS) {
    configCache = {
      at: Date.now(),
      configs: await loadUserConfigs(
        env.USER_CONFIGS_PARAMETER,
        env.USER_CONFIGS_VERSION,
      ),
    };
  }
  return configCache.configs;
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: SECURITY_HEADERS });
}

interface Caller {
  lineUserId: string;
  configs: UserConfig[];
}

/** Resolve the caller's LINE identity and the settings they may see. */
async function authorize(request: Request): Promise<Caller> {
  const token = readBearerToken(request);
  if (!token) {
    throw new AuthError('missing token');
  }
  const identity = await verifyLineIdToken(token, env.LINE_LOGIN_CHANNEL_IDS);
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
    // An unregistered family member sees their own ID to pass on for setup.
    '/api/me': (request) =>
      withAuth(request, async ({ lineUserId, configs }) =>
        json({
          lineUserId,
          users: configs.map((config) => config.id),
        }),
      ),
    '/api/dashboard': (request) =>
      withAuth(request, async ({ configs }) => {
        const userId = new URL(request.url).searchParams.get('user');
        const user = configs.find((config) => config.id === userId);
        if (!user) {
          return json({ error: 'forbidden' }, 403);
        }
        const cached = dashboardCache.get(user.id);
        if (cached && Date.now() - cached.at < DASHBOARD_TTL_MS) {
          return json(cached.data);
        }
        const data = await buildDashboard(user, env.RUN_HISTORY_BUCKET);
        dashboardCache.set(user.id, { at: Date.now(), data });
        return json(data);
      }),
  },
  fetch: () => new Response('Not Found', { status: 404 }),
});

log('INFO', 'Web server started', { port: server.port });
