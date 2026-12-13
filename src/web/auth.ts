import type { UserConfig } from '../types';

const LINE_VERIFY_ENDPOINT = 'https://api.line.me/oauth2/v2.1/verify';

export class AuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'AuthError';
  }
}

export interface LineIdentity {
  /** LINE user ID (same across channels of one provider) */
  sub: string;
  name?: string;
}

/** Read the channel ID an ID token was issued for, without trusting it yet. */
export function readTokenAudience(idToken: string): string | undefined {
  const payload = idToken.split('.')[1];
  if (!payload) {
    return undefined;
  }
  try {
    const claims: unknown = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    );
    if (claims && typeof claims === 'object' && 'aud' in claims) {
      return typeof claims.aud === 'string' ? claims.aud : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Verify a LIFF ID token with LINE. LINE checks the signature, expiry and that
 * it was issued for the given channel, so the returned sub can be trusted.
 */
export async function verifyLineIdToken(
  idToken: string,
  allowedChannelIds: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<LineIdentity> {
  const audience = readTokenAudience(idToken);
  if (!audience || !allowedChannelIds.includes(audience)) {
    throw new AuthError('ID token was not issued for this app');
  }

  const response = await fetchImpl(LINE_VERIFY_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: audience }),
  });
  if (!response.ok) {
    throw new AuthError(`ID token rejected: ${response.status}`);
  }

  const claims = (await response.json()) as { sub?: unknown; name?: unknown };
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new AuthError('ID token has no subject');
  }
  return {
    sub: claims.sub,
    ...(typeof claims.name === 'string' ? { name: claims.name } : {}),
  };
}

/** Settings a LINE user may see: those that list them as a report recipient. */
export function visibleUserConfigs(
  configs: UserConfig[],
  lineUserId: string,
): UserConfig[] {
  return configs.filter((config) =>
    (config.lineUserIds ?? []).includes(lineUserId),
  );
}

export function readBearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  return match?.[1];
}
