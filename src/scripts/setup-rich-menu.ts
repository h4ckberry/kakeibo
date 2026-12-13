// Create the rich menu and make it the default for every friend, replacing any
// earlier one. Run inside the Cloud Run Job so the token never leaves GCP:
//   gcloud run jobs execute kakeibo-job --args="bun,run,src/scripts/setup-rich-menu.ts,<LIFF ID>"
import { errorToMessage, log } from '../logger';
import { buildRichMenu } from './rich-menu';

const API = 'https://api.line.me/v2/bot';
const DATA_API = 'https://api-data.line.me/v2/bot';

const token = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const liffId = process.argv[2];
if (!token || !liffId || !/^\d+-\w+$/.test(liffId)) {
  throw new Error(
    'usage: setup-rich-menu.ts <LIFF ID> (needs LINE_CHANNEL_ACCESS_TOKEN)',
  );
}
const auth = { Authorization: `Bearer ${token}` };

async function call(url: string, init: RequestInit = {}): Promise<unknown> {
  const response = await fetch(url, {
    ...init,
    headers: { ...auth, ...(init.headers ?? {}) },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `${init.method ?? 'GET'} ${url} -> ${response.status} ${text}`,
    );
  }
  return text ? JSON.parse(text) : {};
}

try {
  const existing = (await call(`${API}/richmenu/list`)) as {
    richmenus: { richMenuId: string }[];
  };

  const { richMenuId } = (await call(`${API}/richmenu`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildRichMenu(liffId)),
  })) as { richMenuId: string };

  const image = Bun.file(
    new URL('../../assets/rich-menu.png', import.meta.url),
  );
  await call(`${DATA_API}/richmenu/${richMenuId}/content`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png' },
    body: await image.arrayBuffer(),
  });
  await call(`${API}/user/all/richmenu/${richMenuId}`, { method: 'POST' });

  for (const old of existing.richmenus) {
    await call(`${API}/richmenu/${old.richMenuId}`, { method: 'DELETE' });
  }

  log('INFO', 'Rich menu set as default', {
    richMenuId,
    replaced: existing.richmenus.length,
  });
} catch (error) {
  log('ERROR', 'Rich menu setup failed', { error: errorToMessage(error) });
  process.exitCode = 1;
}
