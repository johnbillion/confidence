import { createSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { NotificationKind } from './generated/protocol.ts';

export interface PushNotification {
  title: string;
  body: string;
  sessionId?: string;
  /** Lets a device with several servers open the session on the right one. */
  serverId?: string;
  kind: NotificationKind;
}

/** Firebase says this token will never work again, so the server forgets it. */
export class InvalidTokenError extends Error {}

/** Sends push notifications. FcmSender sends through Firebase Cloud Messaging; FakeFcmSender records. */
export interface PushSender {
  send(token: string, notification: PushNotification): Promise<void>;
}

export class FakeFcmSender implements PushSender {
  readonly sent: { token: string; notification: PushNotification }[] = [];
  /** Tokens that fail as Firebase fails an unregistered one. */
  readonly invalid = new Set<string>();

  async send(token: string, notification: PushNotification): Promise<void> {
    if (this.invalid.has(token)) throw new InvalidTokenError(token);
    this.sent.push({ token, notification });
  }
}

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';

const base64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/**
 * Sends FCM data messages with the HTTP v1 API, signed in with the owner's service account key.
 * The key file is read on each send, so adding or replacing it needs no restart. With no key
 * file, sending does nothing.
 */
export class FcmSender implements PushSender {
  private access: { token: string; expiresAt: number; email: string } | null = null;
  private readonly keyFile: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(keyFile: string, fetchFn: typeof fetch = fetch, now: () => number = Date.now) {
    this.keyFile = keyFile;
    this.fetchFn = fetchFn;
    this.now = now;
  }

  configured(): boolean {
    return existsSync(this.keyFile);
  }

  async send(token: string, n: PushNotification): Promise<void> {
    if (!this.configured()) return;
    const account = JSON.parse(readFileSync(this.keyFile, 'utf8')) as ServiceAccount;
    const bearer = await this.accessToken(account);
    const data: Record<string, string> = { kind: n.kind, title: n.title, body: n.body };
    if (n.sessionId) data.sessionId = n.sessionId;
    if (n.serverId) data.serverId = n.serverId;
    const res = await this.fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      // Data only, at high priority, so the app wakes and decides what to show.
      // Android registers a Firebase installation ID (FID), which goes in `fid` rather than `token`.
      body: JSON.stringify({ message: { fid: token, data, android: { priority: 'high', ttl: '3600s' } } }),
    });
    if (res.ok) return;
    const err = ((await res.json().catch(() => ({}))) as { error?: { message?: string; details?: { errorCode?: string }[] } }).error;
    const code = err?.details?.find((d) => d.errorCode)?.errorCode;
    // SENDER_ID_MISMATCH: the token belongs to another Firebase project, such as one used before.
    if (code === 'UNREGISTERED' || code === 'SENDER_ID_MISMATCH') throw new InvalidTokenError(token);
    if (res.status === 401) this.access = null;
    throw new Error(`FCM send failed (${res.status}${code ? ` ${code}` : ''}): ${err?.message ?? res.statusText}`);
  }

  private async accessToken(account: ServiceAccount): Promise<string> {
    const now = this.now();
    if (this.access && this.access.email === account.client_email && this.access.expiresAt > now + 60_000) return this.access.token;
    const tokenUri = account.token_uri ?? DEFAULT_TOKEN_URI;
    const iat = Math.floor(now / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(JSON.stringify({ iss: account.client_email, scope: SCOPE, aud: tokenUri, iat, exp: iat + 3600 }))}`;
    const signature = createSign('RSA-SHA256').update(unsigned).sign(account.private_key);
    const res = await this.fetchFn(tokenUri, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${base64url(signature)}` }).toString(),
    });
    if (!res.ok) throw new Error(`Firebase sign-in failed (${res.status}): ${await res.text().catch(() => '')}`);
    const body = (await res.json()) as { access_token: string; expires_in: number };
    this.access = { token: body.access_token, expiresAt: now + body.expires_in * 1000, email: account.client_email };
    return body.access_token;
  }
}
