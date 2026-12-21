// Pairing links: what a phone opens or scans to add this server. The link is not a secret.
// Tailscale whois still decides who may connect.
import type { App } from './app.ts';
import { OpError } from './util.ts';

export const PAIRING_VERSION = 1;

export interface Pairing {
  link: string;
  url: string;
  serverId: string;
  serverName: string;
}

export function pairingLink(p: Omit<Pairing, 'link'>): string {
  const q = new URLSearchParams({ v: String(PAIRING_VERSION), url: p.url, name: p.serverName, id: p.serverId });
  return `confidence://pair?${q.toString()}`;
}

/** A link that opens a session in the app. */
export function sessionLink(serverId: string, sessionId: string): string {
  return `confidence://session?${new URLSearchParams({ server: serverId, id: sessionId }).toString()}`;
}

/** `https://host[:port]`, without the default port or a trailing slash. Anything else is refused. */
export function normalizeServerUrl(value: string): string {
  let u: URL;
  try {
    u = new URL(value.trim());
  } catch {
    throw new OpError('invalid_input', `${value} is not a URL`);
  }
  if (u.protocol !== 'https:') throw new OpError('invalid_input', 'The server address must start with https://');
  if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) {
    throw new OpError('invalid_input', 'The server address must be just https://host or https://host:port');
  }
  return `https://${u.host}`;
}

export async function pairing(app: App, url?: string): Promise<Pairing> {
  const found = url ?? (await app.tailscale.publicUrl(app.port));
  if (!found) {
    throw new OpError(
      'not_published',
      `This server is not published on your tailnet. Run: tailscale serve --bg --https=443 http://127.0.0.1:${app.port}`,
    );
  }
  const p = {
    url: normalizeServerUrl(found),
    serverId: app.serverId,
    serverName: app.settings.get<string>('server.name') || app.config.serverName,
  };
  return { ...p, link: pairingLink(p) };
}
