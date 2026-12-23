import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '../src/client.ts';
import { originAllowed } from '../src/web.ts';
import { newId } from '../src/util.ts';
import { deviceHeaders, PHONE_ID, script, startServer, waitForEvent, waitUntil } from './helpers.ts';

const own = 'https://box.tail1234.ts.net';

test('origins: none, own, and other hosts on the same tailnet are allowed', () => {
  assert.equal(originAllowed(undefined, own, undefined), true);
  assert.equal(originAllowed('https://box.tail1234.ts.net', own, undefined), true);
  assert.equal(originAllowed('https://laptop.tail1234.ts.net', own, undefined), true);
  assert.equal(originAllowed('https://laptop.tail1234.ts.net:7443', own, undefined), true);
  assert.equal(originAllowed('https://box.tail1234.ts.net:8443', null, 'box.tail1234.ts.net:8443'), true);
});

test('origins: the Tauri app on a Mac and on Android is allowed, but nothing that looks like it', () => {
  assert.equal(originAllowed('tauri://localhost', own, undefined), true);
  assert.equal(originAllowed('tauri://localhost', null, undefined), true);
  assert.equal(originAllowed('https://tauri.localhost', own, undefined), true);
  assert.equal(originAllowed('tauri://evil', own, undefined), false);
  // Without TLS, another app on the phone could serve this one.
  assert.equal(originAllowed('http://tauri.localhost', own, undefined), false);
  assert.equal(originAllowed('https://tauri.localhost:8443', own, undefined), false);
  assert.equal(originAllowed('https://evil.tauri.localhost', own, undefined), false);
});

test('origins: other sites, other tailnets, plain http and junk are refused', () => {
  assert.equal(originAllowed('https://evil.example.com', own, 'box.tail1234.ts.net'), false);
  assert.equal(originAllowed('https://box.tail9999.ts.net', own, undefined), false);
  assert.equal(originAllowed('https://a.b.tail1234.ts.net', own, undefined), false);
  assert.equal(originAllowed('https://tail1234.ts.net.evil.com', own, undefined), false);
  assert.equal(originAllowed('http://laptop.tail1234.ts.net', own, undefined), false);
  assert.equal(originAllowed('null', own, undefined), false);
  assert.equal(originAllowed('https://laptop.tail1234.ts.net', null, undefined), false);
});

async function get(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers });
  return { status: res.status, type: res.headers.get('content-type'), body: await res.text(), etag: res.headers.get('etag') };
}

test('the server serves the web app to tailnet devices only', async () => {
  const server = await startServer();
  try {
    const dir = join(server.dir, 'web');
    mkdirSync(join(dir, 'app'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Confidence</title>');
    writeFileSync(join(dir, 'app', 'main.js'), 'export {};');
    server.app.config.webDir = dir;
    const base = server.url.replace('ws://', 'http://').replace(/\/ws$/, '');

    const index = await get(`${base}/`, deviceHeaders);
    assert.equal(index.status, 200);
    assert.match(index.type ?? '', /text\/html/);
    assert.match(index.body, /Confidence/);

    const js = await get(`${base}/app/main.js`, deviceHeaders);
    assert.equal(js.status, 200);
    assert.match(js.type ?? '', /text\/javascript/);

    // The app's own routes load index.html.
    assert.match((await get(`${base}/settings`, deviceHeaders)).body, /Confidence/);
    assert.match((await get(`${base}/%2e%2e/%2e%2e/etc/passwd`, deviceHeaders)).body, /Confidence/);

    const cached = await fetch(`${base}/app/main.js`, { headers: { ...deviceHeaders, 'if-none-match': js.etag ?? '' } });
    assert.equal(cached.status, 304);

    assert.equal((await get(`${base}/`)).status, 401);
    assert.equal((await get(`${base}/`, { 'tailscale-user-login': 'someone-else@example.com', 'x-forwarded-for': '100.64.0.9' })).status, 403);
    assert.equal((await get(`${base}/`, { ...deviceHeaders, origin: 'https://evil.example.com' })).status, 403);
    assert.equal((await get(`${base}/healthz`)).status, 200);
  } finally {
    await server.close();
  }
});

test("a question's push carries its choices, and a device answers it with one HTTP command", async () => {
  const server = await startServer({ notificationTiming: { delayMs: 0 } });
  try {
    const base = server.url.replace('ws://', 'http://').replace(/\/ws$/, '');
    server.app.store.putPushToken(PHONE_ID, 'push-token', 'android', 1);
    const local = await server.local();
    const id = newId('s-');
    await local.run('sessions.create', { sessionId: id, prompt: script([{ question: 'Which database?', choices: ['SQLite', 'Postgres'] }]) });
    await waitUntil(() => server.push.sent.length > 0);
    const reply = server.push.sent[0]!.notification.reply!;
    assert.deepEqual({ ...reply, requestId: '' }, { requestId: '', optionId: 'answer', questionId: 'q1', choices: ['SQLite', 'Postgres'] });

    const command = (op = 'approvals.answer') => JSON.stringify({ type: 'command', commandId: 'c-1', op, input: { sessionId: id, requestId: reply.requestId, optionId: reply.optionId, answers: { [reply.questionId]: 'Postgres' } } });
    const post = (body: string, headers: Record<string, string> = deviceHeaders) => fetch(`${base}/command`, { method: 'POST', headers, body });

    const first = await post(command());
    assert.equal(first.status, 200);
    assert.deepEqual(((await first.json()) as { output: unknown }).output, { resolved: true });
    await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'Answer: Postgres');
    const again = await post(command());
    assert.equal(((await again.json()) as { ok: boolean }).ok, true, 'a resent command runs once and returns the same result');

    assert.equal((await post(command('sessions.delete'))).status, 403);
    assert.equal((await post('nope')).status, 400);
    assert.equal((await fetch(`${base}/command`, { headers: deviceHeaders })).status, 405);
    assert.equal((await post(command(), {})).status, 401);
    assert.equal((await post(command(), { ...deviceHeaders, origin: 'https://evil.example.com' })).status, 403);
    assert.equal((await post(command(), { authorization: `Bearer ${server.app.localToken}` })).status, 403);
  } finally {
    await server.close();
  }
});

test('every response has the security headers, errors included', async () => {
  const server = await startServer();
  try {
    const dir = join(server.dir, 'web');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Confidence</title>');
    server.app.config.webDir = dir;
    const base = server.url.replace('ws://', 'http://').replace(/\/ws$/, '');
    const responses = [
      await fetch(`${base}/`, { headers: deviceHeaders }),
      await fetch(`${base}/missing.js`, { headers: deviceHeaders }),
      await fetch(`${base}/`),
      await fetch(`${base}/healthz`),
    ];
    for (const res of responses) {
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'none'/, res.url);
      assert.match(csp, /script-src 'self'(;|$)/, res.url);
      assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/, res.url);
      assert.match(csp, /frame-ancestors 'none'/, res.url);
      assert.match(csp, /connect-src 'self' wss:\/\/\*\.ts\.net:\* /, res.url);
      assert.match(csp, /require-trusted-types-for 'script'/, res.url);
      assert.match(res.headers.get('strict-transport-security') ?? '', /max-age=\d{8}/, res.url);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', res.url);
      assert.equal(res.headers.get('x-frame-options'), 'DENY', res.url);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', res.url);
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin', res.url);
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin', res.url);
      assert.match(res.headers.get('permissions-policy') ?? '', /microphone=\(\)/, res.url);
      await res.arrayBuffer();
    }
  } finally {
    await server.close();
  }
});

test("the app's paths get index.html, without hiding files, the WebSocket or health checks", async () => {
  const server = await startServer();
  try {
    const dir = join(server.dir, 'web');
    mkdirSync(join(dir, 'js'), { recursive: true });
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Confidence</title>');
    writeFileSync(join(dir, 'styles.css'), 'body {}');
    writeFileSync(join(dir, 'js', 'main.js'), 'export {};');
    server.app.config.webDir = dir;
    const base = server.url.replace('ws://', 'http://').replace(/\/ws$/, '');

    for (const path of ['/session/server-1/session-1', '/session/s1', '/new?project=p1', '/project/p1', '/settings', '/terminal/s1', '/add-server']) {
      const res = await get(`${base}${path}`, deviceHeaders);
      assert.equal(res.status, 200, path);
      assert.match(res.type ?? '', /text\/html/, path);
      assert.match(res.body, /Confidence/, path);
    }

    const css = await get(`${base}/styles.css`, deviceHeaders);
    assert.match(css.type ?? '', /text\/css/);
    assert.equal(css.body, 'body {}');
    assert.equal((await get(`${base}/js/main.js`, deviceHeaders)).body, 'export {};');
    // A missing file is a 404, not the page, so a stale script reference fails plainly.
    const missing = await get(`${base}/js/gone.js`, deviceHeaders);
    assert.equal(missing.status, 404);
    assert.doesNotMatch(missing.body, /Confidence/);
    assert.equal((await get(`${base}/session/server-1/%E0%A4%A`, deviceHeaders)).status, 400);

    assert.equal((await get(`${base}/healthz`)).body, 'ok\n');
    const ws = await Client.connect(server.url, deviceHeaders);
    ws.close();
  } finally {
    await server.close();
  }
});

test('a missing web build says how to build it', async () => {
  const server = await startServer();
  try {
    server.app.config.webDir = join(server.dir, 'nothing-here');
    const base = server.url.replace('ws://', 'http://').replace(/\/ws$/, '');
    const res = await get(`${base}/`, deviceHeaders);
    assert.equal(res.status, 404);
    assert.match(res.body, /npm run build -w web/);
  } finally {
    await server.close();
  }
});

test('WebSocket connections from other web origins are refused', async () => {
  const server = await startServer();
  try {
    await assert.rejects(Client.connect(server.url, { ...deviceHeaders, origin: 'https://evil.example.com' }), /403/);
    const fromTailnet = await Client.connect(server.url, { ...deviceHeaders, origin: 'https://laptop.tail1234.ts.net' });
    fromTailnet.close();
  } finally {
    await server.close();
  }
});

test('a browser connecting with client=web is a device of its own', async () => {
  const server = await startServer();
  try {
    const web = await Client.connect(`${server.url}?client=web`, { ...deviceHeaders, origin: 'https://box.tail1234.ts.net' });
    assert.equal(web.welcome.deviceId, `${PHONE_ID}:web`);
    web.close();
    const phone = await server.device();
    assert.equal(phone.welcome.deviceId, PHONE_ID);
  } finally {
    await server.close();
  }
});
