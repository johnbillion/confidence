import { request } from 'node:http';
import type { IncomingMessage } from 'node:http';

export interface WhoisResult {
  login: string;
  nodeId: string;
  nodeName: string;
}

/** Tailscale identity lookups. The real one uses the LocalAPI; tests use FakeTailscale. */
export interface Tailscale {
  /** Who owns the device at this tailnet address ("ip:port" or "ip"). */
  whois(addr: string): Promise<WhoisResult | null>;
  /** The login of the user who owns this server. */
  ownerLogin(): Promise<string>;
}

const SOCKET = '/var/run/tailscale/tailscaled.sock';

function localApi<T>(path: string, socketPath: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: `/localapi/v0/${path}`, headers: { Host: 'local-tailscaled.sock' } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        if (res.statusCode !== 200) reject(new Error(`LocalAPI ${path}: ${res.statusCode} ${body.trim()}`));
        else resolve(JSON.parse(body) as T);
      });
    });
    req.on('error', reject);
    req.setTimeout(3000, () => req.destroy(new Error('LocalAPI timeout')));
    req.end();
  });
}

interface WhoisResponse {
  Node: { StableID: string; Name: string; ComputedName?: string };
  UserProfile: { LoginName: string };
}

export class LocalApiTailscale implements Tailscale {
  private owner: Promise<string> | null = null;
  private readonly socketPath: string;

  constructor(socketPath = SOCKET) {
    this.socketPath = socketPath;
  }

  async whois(addr: string): Promise<WhoisResult | null> {
    const withPort = /:\d+$/.test(addr) && !addr.includes('::') ? addr : addr.includes(':') ? `[${addr}]:1` : `${addr}:1`;
    try {
      const r = await localApi<WhoisResponse>(`whois?addr=${encodeURIComponent(withPort)}`, this.socketPath);
      return { login: r.UserProfile.LoginName, nodeId: r.Node.StableID, nodeName: r.Node.ComputedName || r.Node.Name.split('.')[0] };
    } catch {
      return null;
    }
  }

  ownerLogin(): Promise<string> {
    this.owner ??= localApi<{ Self: { UserID: number }; User: Record<string, { LoginName: string }> }>('status', this.socketPath).then((s) => {
      const user = s.User[String(s.Self.UserID)];
      if (!user) throw new Error('Tailscale status has no user for this node');
      return user.LoginName;
    });
    return this.owner;
  }
}

export class FakeTailscale implements Tailscale {
  readonly owner: string;
  readonly devices = new Map<string, WhoisResult>();

  constructor(owner = 'me@example.com') {
    this.owner = owner;
  }

  addDevice(ip: string, login: string, nodeId: string, nodeName = nodeId): void {
    this.devices.set(ip, { login, nodeId, nodeName });
  }

  async whois(addr: string): Promise<WhoisResult | null> {
    const ip = addr.replace(/^\[/, '').replace(/\](:\d+)?$/, '').replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
    return this.devices.get(ip) ?? null;
  }

  async ownerLogin(): Promise<string> {
    return this.owner;
  }
}

export type Caller =
  | { kind: 'device'; deviceId: string; deviceName: string; login: string }
  | { kind: 'agent'; sessionId: string }
  | { kind: 'local' };

export interface AuthDeps {
  tailscale: Tailscale;
  localToken: string;
  agentTokens: Map<string, string>;
}

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Decides who is connecting. Local processes (the CLI and the MCP server) present a bearer token.
 * Everything else must come through `tailscale serve`, which adds Tailscale-User-Login and
 * X-Forwarded-For; the forwarded address is checked with whois and must belong to the same
 * Tailscale user as this server.
 */
export async function authenticate(req: IncomingMessage, deps: AuthDeps): Promise<Caller> {
  const remote = req.socket.remoteAddress ?? '';
  if (!isLoopback(remote)) throw new AuthError(403, 'Connections must come through tailscale serve');

  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token === deps.localToken) return { kind: 'local' };
    const sessionId = deps.agentTokens.get(token);
    if (sessionId) return { kind: 'agent', sessionId };
    throw new AuthError(401, 'Unknown token');
  }

  const headerLogin = header(req, 'tailscale-user-login');
  const forwarded = header(req, 'x-forwarded-for')?.split(',')[0]?.trim();
  if (!headerLogin || !forwarded) throw new AuthError(401, 'Missing Tailscale identity headers');
  const [who, owner] = await Promise.all([deps.tailscale.whois(forwarded), deps.tailscale.ownerLogin()]);
  if (!who) throw new AuthError(403, 'Unknown Tailscale device');
  if (who.login !== headerLogin) throw new AuthError(403, 'Tailscale identity does not match');
  if (who.login !== owner) throw new AuthError(403, 'This device belongs to another Tailscale user');
  return { kind: 'device', deviceId: who.nodeId, deviceName: who.nodeName, login: who.login };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function isLoopback(addr: string): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}
