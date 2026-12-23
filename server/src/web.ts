// Serves the built web app, and decides which web origins may talk to the server.
import { createReadStream, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.map': 'application/json',
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  // Preact sets `style` props through the CSSOM, which CSP doesn't cover, so no 'unsafe-inline'.
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: mediastream:",
  // Another server's web app port is often not 443.
  "connect-src 'self' wss://*.ts.net:* https://*.ts.net:*",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  // The only script URL the app makes is jsQR's, through the `confidence` policy in ui/pairing.tsx.
  "require-trusted-types-for 'script'",
  'trusted-types confidence',
].join('; ');

/** Sent with every HTTP response, errors included. */
export const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': CSP,
  // Browsers ignore this over plain http, so it only takes effect behind `tailscale serve`.
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'origin-agent-cluster': '?1',
  'permissions-policy': 'camera=(self), clipboard-write=(self), web-share=(self), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), hid=(), midi=(), display-capture=(), browsing-topics=()',
};

/**
 * The Tauri app in tauri/: `tauri://localhost` on a Mac and Linux, `https://tauri.localhost` on
 * Android. No web page can have either: the first isn't a web scheme, and only the app's WebView
 * serves the second, since nothing else holds a certificate for it.
 */
const APP_ORIGINS = new Set(['tauri://localhost', 'https://tauri.localhost']);

/**
 * A browser sends `Origin` on WebSocket upgrades and on scripted requests. Without this check,
 * any web page open on one of your tailnet devices could reach the server, since Tailscale
 * identifies the device, not the page. Allowed: this server's own origin, and other `*.ts.net`
 * hosts on the same tailnet (another Confidence server's web app). No `Origin` header means the
 * CLI, which is not a browser. The Tauri app's origins are allowed too.
 */
export function originAllowed(origin: string | undefined, publicUrl: string | null, host: string | undefined): boolean {
  if (origin === undefined || APP_ORIGINS.has(origin)) return true;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.protocol !== 'https:') return false;
  if (host && o.host === host) return true;
  if (!publicUrl) return false;
  const own = new URL(publicUrl);
  if (o.host === own.host) return true;
  const suffix = own.hostname.slice(own.hostname.indexOf('.'));
  return own.hostname.endsWith('.ts.net') && o.hostname.endsWith(suffix) && !o.hostname.slice(0, -suffix.length).includes('.');
}

/**
 * Sends a file from the web app folder. Other paths are the app's own (`/session/<server>/<id>`)
 * and get index.html, except ones that name a file, such as a missing script, which get a 404.
 */
export function serveWeb(dir: string, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end();
    return;
  }
  let path: string;
  try {
    path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Bad path\n');
    return;
  }
  const isAppRoute = extname(path) === '';
  const file = resolveFile(dir, path) ?? (isAppRoute ? resolveFile(dir, '/index.html') : null);
  if (!file && !isAppRoute) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not found\n');
    return;
  }
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('The web app is not built. Run: npm run build -w web\n');
    return;
  }
  const etag = `"${file.size.toString(36)}-${Math.floor(file.mtimeMs).toString(36)}"`;
  const headers = {
    'content-type': TYPES[extname(file.path)] ?? 'application/octet-stream',
    // Files keep their names between builds, so the browser checks each one, and the ETag keeps that cheap.
    'cache-control': 'no-cache',
    etag,
  };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, 'content-length': file.size });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  createReadStream(file.path).pipe(res);
}

function resolveFile(dir: string, path: string): { path: string; size: number; mtimeMs: number } | null {
  const root = normalize(dir);
  const full = normalize(join(root, path === '/' ? '/index.html' : path));
  if (full !== root && !full.startsWith(root + sep)) return null;
  try {
    const s = statSync(full);
    return s.isFile() ? { path: full, size: s.size, mtimeMs: s.mtimeMs } : null;
  } catch {
    return null;
  }
}
