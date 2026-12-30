/**
 * A pairing link from `confidence pair`:
 * `confidence://pair?v=1&url=https%3A%2F%2Fbox.tail1234.ts.net&name=box&id=srv-abc`.
 * It is not a secret: the server still checks every connection with Tailscale.
 */
export interface PairingLink {
  /** The server's tailnet HTTPS address, for example `https://box.tail1234.ts.net:7443`. */
  url: string;
  name: string;
  serverId: string;
}

export const PAIRING_VERSION = 1;

export type PairingResult = { ok: true; link: PairingLink } | { ok: false; reason: string };

const NOT_A_LINK = "That isn't a Confidence pairing link or web app address. It should start with confidence://pair or https://.";

/** Splits `confidence://<host>?<query>`. Null when it isn't one. */
function confidenceUrl(text: string | null | undefined, host: string): Map<string, string> | null {
  const raw = (text ?? '').trim();
  const m = /^confidence:\/\/([^/?#]*)\/?(?:\?([^#]*))?(?:#.*)?$/i.exec(raw);
  if (!m || m[1]!.toLowerCase() !== host) return null;
  const params = new Map<string, string>();
  for (const part of (m[2] ?? '').split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    params.set(decode(i === -1 ? part : part.slice(0, i)), i === -1 ? '' : decode(part.slice(i + 1)));
  }
  return params;
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return '';
  }
}

export function parsePairingLink(text: string | null | undefined): PairingResult {
  if (!(text ?? '').trim()) return { ok: false, reason: "That's empty. Paste the link from confidence pair, or the server's web app address." };
  const params = confidenceUrl(text, 'pair');
  if (!params) return { ok: false, reason: NOT_A_LINK };
  const v = Number.parseInt(params.get('v') ?? '', 10);
  if ((Number.isNaN(v) ? PAIRING_VERSION : v) > PAIRING_VERSION) return { ok: false, reason: 'This link is from a newer server. Update the app, then try again.' };
  const url = serverUrl(params.get('url'));
  if (!url) return { ok: false, reason: 'The link has no valid server address. Run confidence pair on the server again.' };
  const serverId = (params.get('id') ?? '').trim();
  if (!serverId) return { ok: false, reason: 'The link has no server id. Run confidence pair on the server again.' };
  const name = (params.get('name') ?? '').trim() || new URL(url).hostname.split('.')[0]!;
  return { ok: true, link: { url, name, serverId } };
}

/** Only https addresses with a host and nothing after the port. Returns `https://host[:port]`. */
export function serverUrl(value: string | undefined): string | null {
  if (!value) return null;
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
  if ((u.pathname !== '' && u.pathname !== '/') || u.search || u.hash) return null;
  return `https://${u.hostname.toLowerCase()}${u.port && u.port !== '443' ? `:${u.port}` : ''}`;
}

/**
 * A server's web app URL, as copied from the browser: `https://box.tail1234.ts.net:7443/`.
 * Any path is allowed, since it may be a page in the app. Returns `https://host[:port]`, or null.
 */
export function webAppUrl(text: string | null | undefined): string | null {
  const raw = (text ?? '').trim();
  if (!/^https:\/\//i.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  return u.username || u.password ? null : serverUrl(u.origin);
}

/**
 * The WebSocket address for a server's HTTPS address. `client=web` makes a browser a device of its
 * own; the Tauri app passes null to connect as the device's native app.
 */
export function socketUrl(httpsUrl: string, client: 'web' | null = 'web'): string {
  const base = `${httpsUrl.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:').replace(/\/$/, '')}/ws`;
  return client ? `${base}?client=${client}` : base;
}

/** A link that opens a folder on the server in VS Code, through its Remote - SSH extension. */
export function vscodeUrl(httpsUrl: string, sshUser: string | null, path: string): string {
  const host = new URL(httpsUrl).hostname;
  const folder = path.split('/').map(encodeURIComponent).join('/');
  return `vscode://vscode-remote/ssh-remote+${sshUser ? `${encodeURIComponent(sshUser)}@` : ''}${host}${folder}`;
}

/** A link that opens a session:`confidence://session?server=srv-abc&id=s-1`. */
export interface SessionLink {
  serverId: string;
  sessionId: string;
}

export function sessionLinkText(l: SessionLink): string {
  return `confidence://session?server=${encodeURIComponent(l.serverId)}&id=${encodeURIComponent(l.sessionId)}`;
}

/** Null when `text` isn't a session link. */
export function parseSessionLink(text: string | null | undefined): SessionLink | null {
  const params = confidenceUrl(text, 'session');
  if (!params) return null;
  const serverId = (params.get('server') ?? '').trim();
  const sessionId = (params.get('id') ?? '').trim();
  return serverId && sessionId ? { serverId, sessionId } : null;
}
