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
 * CLI or an old native app, which are not browsers. The Tauri app's origins are a native app too.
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
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'self'; connect-src 'self' wss://*.ts.net https://*.ts.net; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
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
