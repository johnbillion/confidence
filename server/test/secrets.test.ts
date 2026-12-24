// Commands run with a secret the user types into a card. The value must reach the command and nothing else.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '../src/client.ts';
import type { EventBody, SecretsRunInput, SecretsRunOutput } from '../src/generated/protocol.ts';
import { Redactor } from '../src/redact.ts';
import { shellQuote } from '../src/secrets.ts';
import { newId } from '../src/util.ts';
import { deviceHeaders, script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

type Requested = Extract<EventBody, { type: 'approvalRequested' }>;

const PASSWORD = { name: 'password', label: 'Password', deliver: 'stdin' as const };
const ask = (command: string[], more: Partial<SecretsRunInput> = {}): SecretsRunInput => ({ label: 'Test password', reason: 'To test', command, secrets: [PASSWORD], ...more });

let server: TestServer;
let phone: Client;
before(async () => {
  server = await startServer();
  phone = await server.device();
});
after(() => server.close());

const tokenOf = (s: TestServer, sessionId: string) => [...s.app.agentTokens].find(([, id]) => id === sessionId)![0];
const agentOf = (s: TestServer, sessionId: string) => Client.connect(s.url, { authorization: `Bearer ${tokenOf(s, sessionId)}` });

async function agentSession(s = server, prompt = 'hello') {
  const sessionId = newId('s-');
  const device = await s.device();
  await device.run('sessions.create', { sessionId, prompt });
  if (prompt === 'hello') await waitForEvent(s.app, sessionId, turnEnded);
  else await waitUntil(() => [...s.app.agentTokens.values()].includes(sessionId));
  return { sessionId, agent: await agentOf(s, sessionId) };
}

/** The session's open request for a secret. */
async function card(sessionId: string, s = server): Promise<Requested> {
  const open = () => {
    const bodies = s.app.events.read(sessionId, 0).map((e) => e.body);
    return bodies.find((b): b is Requested => b.type === 'approvalRequested' && b.kind === 'secret' && !bodies.some((r) => r.type === 'approvalResolved' && r.requestId === b.requestId));
  };
  await waitUntil(() => !!open());
  return open()!;
}

async function runWith(value: string, input: SecretsRunInput): Promise<SecretsRunOutput> {
  const { sessionId, agent } = await agentSession();
  const done = agent.run('secrets.run', input);
  const { requestId } = await card(sessionId);
  await phone.run('secrets.answer', { sessionId, requestId, values: Object.fromEntries(input.secrets.map((s) => [s.name, value])) });
  const out = await done;
  agent.close();
  return out;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

test('the value reaches the command and is stored and sent nowhere else', async () => {
  const marker = `Marker ${newId()} "&`;
  const printed: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(original) as (keyof typeof original)[]) console[k] = (...a: unknown[]) => void printed.push(a.map(String).join(' '));
  try {
    const { sessionId, agent } = await agentSession();
    const watcher = await server.device();
    watcher.send({ type: 'subscribe', sessionId, afterSequence: 0 });
    const copy = join(server.dir, 'copy.txt');
    const done = agent.run('secrets.run', ask(['sh', '-c', 'tee "$0"; cat "$0" >&2', copy]));
    const { requestId, options, title, detail } = await card(sessionId);
    assert.equal(server.app.store.getSession(sessionId)?.status, 'waiting');
    assert.equal(title, 'Test password');
    assert.match(detail!, /^sh -c 'tee/);
    assert.deepEqual(options.map((o) => o.kind), ['deny'], 'an older client can only decline');
    await phone.run('secrets.answer', { sessionId, requestId, values: { password: marker } });
    assert.deepEqual(await done, { status: 'ran', exitCode: 0, stdout: '[redacted]\n', stderr: '[redacted]\n' });
    assert.equal(readFileSync(copy, 'utf8'), `${marker}\n`);
    rmSync(copy);
    // Events are written in batches.
    server.app.events.sync(sessionId);
    assert.ok(files(join(server.dir, 'data')).some((f) => readFileSync(f, 'latin1').includes('Test password')), 'the request itself was saved');

    const forms = [marker, JSON.stringify(marker).slice(1, -1), Buffer.from(marker).toString('base64').slice(0, 30)];
    const has = (text: string) => forms.some((f) => text.includes(f));
    for (const f of files(server.dir)) assert.ok(!has(readFileSync(f, 'latin1')), `found in ${f}`);
    for (const c of [phone, watcher, agent]) assert.ok(!has(JSON.stringify(c.messages)), 'found in a message');
    assert.ok(!has(JSON.stringify(server.push)), 'found in a push');
    assert.ok(!has(printed.join('\n')), 'found in the server output');
    agent.close();
  } finally {
    Object.assign(console, original);
  }
});

test('the redactor finds a value in every form, wherever it sits', () => {
  const secret = "p@ss/w+rd 'é\"!";
  const r = new Redactor([secret, 'p@ss']);
  const encoded = [
    secret,
    JSON.stringify(secret),
    encodeURIComponent(secret),
    encodeURIComponent(secret).toLowerCase(),
    new URLSearchParams({ a: secret }).toString(),
    Buffer.from(secret).toString('base64'),
    Buffer.from(secret).toString('base64url'),
  ];
  for (const text of encoded) assert.match(r.redact(`before ${text} after`), /^before .{0,3}\[redacted\].{0,4} after$/, text);
  for (const user of ['a', 'ab', 'abc']) {
    const header = r.redact(Buffer.from(`${user}:${secret}`).toString('base64'));
    assert.match(header, /\[redacted\]/);
    assert.ok(header.replace('[redacted]', '').length <= 12, header);
  }
  assert.equal(new Redactor([]).redact('unchanged'), 'unchanged');
});

test('a value split across writes, or by the output limit, is still redacted', async () => {
  const value = 'split-secret-value';
  const split = await runWith(value, ask([process.execPath, '-e', `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{s=s.trim();process.stdout.write(s.slice(0,7));setTimeout(()=>process.stdout.write(s.slice(7)),60)})`]));
  assert.equal(split.stdout, '[redacted]');
  const long = await runWith(value, ask([process.execPath, '-e', `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(s.trim().repeat(400000)+'end'))`]));
  assert.equal(long.truncated, true);
  assert.ok(long.stdout!.endsWith('[redacted]end'));
  assert.equal(long.stdout!.length, 30_000);
  assert.ok(!/split|secret|value/.test(long.stdout!));
});

test('spaces are kept, stdin closes, and the environment gets named values only', async () => {
  const spaces = await runWith('  two  ', ask(['wc', '-c']));
  assert.equal(spaces.stdout!.trim(), '8');
  const env = await runWith('abc', ask(['sh', '-c', 'printf %s "$TOKEN" | wc -c; env | grep -c ^CONFIDENCE_; cat | wc -c'], { secrets: [{ name: 'TOKEN', label: 'Token', deliver: 'env' }] }));
  assert.deepEqual(env.stdout!.split('\n').map((l) => l.trim()), ['3', '0', '0', '']);
});

test('a failing command, one that cannot start and one that takes too long are told apart', async () => {
  const failing = await runWith('x1y2', ask(['sh', '-c', 'cat >/dev/null; exit 3']));
  assert.deepEqual([failing.status, failing.exitCode], ['ran', 3]);
  assert.equal((await runWith('x1y2', ask(['no-such-program-here']))).status, 'failed');
  const slow = await runWith('x1y2', ask(['sh', '-c', 'sleep 30 & sleep 30'], { timeoutSeconds: 1 }));
  assert.deepEqual([slow.status, slow.timedOut, slow.signal], ['ran', true, 'SIGTERM']);
});

test('a process left in the background does not hold up the result', async () => {
  const started = Date.now();
  const r = await runWith('x1y2', ask(['sh', '-c', 'sleep 20 & echo done']));
  assert.equal(r.stdout, 'done\n');
  assert.ok(Date.now() - started < 10_000);
});

test('only a device can answer, and only with the values that were asked for', async () => {
  const { sessionId, agent } = await agentSession();
  const done = agent.run('secrets.run', ask(['true']));
  const { requestId } = await card(sessionId);
  const input = { sessionId, requestId, values: { password: 'hunter2' } };
  assert.equal((await agent.command('secrets.answer', input)).error?.code, 'denied');
  assert.equal((await (await server.local()).command('secrets.answer', input)).error?.code, 'denied');
  const http = await fetch(`${server.url.replace('ws:', 'http:').replace('/ws', '')}/command`, { method: 'POST', headers: deviceHeaders, body: JSON.stringify({ type: 'command', commandId: newId(), op: 'secrets.answer', input }) });
  assert.equal(http.status, 403);
  assert.equal((await phone.command('approvals.answer', { sessionId, requestId, optionId: 'run', answers: input.values })).error?.code, 'invalid_input');
  for (const values of [{}, { password: '' }, { password: 'a\nb' }, { other: 'x' }, { password: 'hunter2', other: 'x' }, { password: 'x'.repeat(5000) }]) {
    const r = await phone.command('secrets.answer', { sessionId, requestId, values });
    assert.equal(r.error?.code, 'invalid_input');
    assert.ok(!r.error!.message.includes('hunter2'));
  }
  // A decline that carries values, as from a faulty client, doesn't store them.
  await phone.run('approvals.answer', { sessionId, requestId, optionId: 'decline', answers: { password: 'hunter2' } });
  const out = await done;
  assert.equal(out.status, 'declined');
  assert.match(out.message!, /Don't ask/);
  assert.ok(!JSON.stringify(server.app.events.read(sessionId, 0)).includes('hunter2'));
  agent.close();
});

test('an agent can only ask in its own session', async () => {
  const { agent } = await agentSession();
  const other = await agentSession();
  assert.equal((await agent.command('secrets.run', ask(['true'], { sessionId: other.sessionId }))).error?.code, 'denied');
  agent.close();
  other.agent.close();
});

test('the first of two devices to answer wins', async () => {
  const { sessionId, agent } = await agentSession();
  const done = agent.run('secrets.run', ask(['cat']));
  const { requestId } = await card(sessionId);
  const second = await server.device();
  const answers = await Promise.all([phone, second].map((c, i) => c.command('secrets.answer', { sessionId, requestId, values: { password: `value-${i}` } })));
  assert.deepEqual(answers.map((r) => r.ok).sort(), [false, true]);
  assert.equal(answers.find((r) => !r.ok)?.error?.code, 'not_found');
  assert.equal((await done).status, 'ran');
  agent.close();
});

test('a card outlives a finished turn, and stopping the turn closes it', async () => {
  const { sessionId, agent } = await agentSession(server, script([{ sleep: 200 }]));
  const kept = agent.run('secrets.run', ask(['true']));
  const { requestId } = await card(sessionId);
  await waitForEvent(server.app, sessionId, turnEnded);
  await waitUntil(() => server.app.store.getSession(sessionId)?.status === 'waiting');
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2' } });
  assert.equal((await kept).status, 'ran');

  await phone.run('sessions.send', { sessionId, messageId: newId(), text: script([{ hang: true }]) });
  const stopped = agent.run('secrets.run', ask(['true']));
  await card(sessionId);
  await phone.run('sessions.stop', { sessionId });
  assert.equal((await stopped).status, 'cancelled');

  const settled = agent.run('secrets.run', ask(['true']));
  await card(sessionId);
  await phone.run('sessions.settle', { sessionId });
  assert.equal((await settled).status, 'cancelled');
  agent.close();
});

test('stopping the turn stops the running command and what it started', async () => {
  const { sessionId, agent } = await agentSession(server, script([{ hang: true }]));
  const pidFile = join(server.dir, 'child.pid');
  const done = agent.run('secrets.run', ask(['sh', '-c', 'sleep 60 & echo $! > "$0"; wait', pidFile]));
  const { requestId } = await card(sessionId);
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2' } });
  await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
  await phone.run('sessions.stop', { sessionId });
  const r = await done;
  assert.equal(r.status, 'cancelled');
  assert.match(r.message!, /part of its work/);
  const child = Number(readFileSync(pidFile, 'utf8'));
  await waitUntil(() => {
    try {
      process.kill(child, 0);
      return false;
    } catch {
      return true;
    }
  });
  agent.close();
});

test('a dropped connection while the command runs does not run it twice', async () => {
  const { sessionId, agent } = await agentSession();
  const runs = join(server.dir, 'runs.txt');
  const input = ask(['sh', '-c', 'echo run >> "$0"; sleep 0.5; echo done', runs]);
  const commandId = newId('c-');
  const lost = agent.command('secrets.run', input, commandId).catch(() => {});
  const { requestId } = await card(sessionId);
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2' } });
  await waitUntil(() => existsSync(runs));
  agent.close();
  await lost;
  const again = await agentOf(server, sessionId);
  const r = await again.command('secrets.run', input, commandId);
  assert.equal((r.output as SecretsRunOutput).stdout, 'done\n');
  assert.equal(readFileSync(runs, 'utf8'), 'run\n');
  again.close();
});

test('after a restart a pending request opens a new card, and a started command is not run again', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const waiting = await agentSession(s, script([{ hang: true }]));
    const started = await agentSession(s, script([{ hang: true }]));
    const runs = join(s.dir, 'runs.txt');
    const slow = ask(['sh', '-c', 'echo run >> "$0"; sleep 30', runs]);
    const ids = { waiting: newId('c-'), started: newId('c-') };
    void waiting.agent.command('secrets.run', ask(['true']), ids.waiting).catch(() => {});
    void started.agent.command('secrets.run', slow, ids.started).catch(() => {});
    const old = await card(waiting.sessionId, s);
    const running = await card(started.sessionId, s);
    await (await s.device()).run('secrets.answer', { sessionId: started.sessionId, requestId: running.requestId, values: { password: 'x1y2' } });
    await waitUntil(() => existsSync(runs));
    waiting.agent.close();
    started.agent.close();

    await s.stopForRestart();
    s = await startServer({ agentHosts: true, dir: s.dir });
    await waitForEvent(s.app, waiting.sessionId, (b) => b.type === 'approvalResolved' && b.requestId === old.requestId && b.by === 'system');

    const agent = await agentOf(s, waiting.sessionId);
    const resent = agent.command('secrets.run', ask(['true']), ids.waiting);
    const fresh = await card(waiting.sessionId, s);
    assert.notEqual(fresh.requestId, old.requestId);
    await (await s.device()).run('secrets.answer', { sessionId: waiting.sessionId, requestId: fresh.requestId, values: { password: 'x1y2' } });
    assert.equal(((await resent).output as SecretsRunOutput).status, 'ran');
    agent.close();

    const other = await agentOf(s, started.sessionId);
    const r = await other.command('secrets.run', slow, ids.started);
    assert.equal(r.error?.code, 'interrupted');
    assert.match(r.error!.message, /may or may not have finished/);
    assert.equal(readFileSync(runs, 'utf8'), 'run\n');
    other.close();
  } finally {
    await s.close();
  }
});

test('the card shows the command exactly, with hidden characters made visible', () => {
  assert.equal(shellQuote(['svn', 'commit', '-m', "it's done", '.']), "svn commit -m 'it'\\''s done' .");
  assert.equal(shellQuote(['echo', 'a\u202eb\u0007']), "echo 'a\\u{202e}b\\u{7}'");
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });

test('an svn commit with a prompted password', { skip: spawnSync('svnserve', ['--version']).error ? 'svn is not installed' : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'confidence-svn-'));
  const port = await freePort();
  execFileSync('svnadmin', ['create', join(dir, 'repo')]);
  writeFileSync(join(dir, 'repo/conf/svnserve.conf'), '[general]\nanon-access = read\nauth-access = write\npassword-db = passwd\n');
  writeFileSync(join(dir, 'repo/conf/passwd'), '[users]\nme = the right password\n');
  const daemon = spawn('svnserve', ['-d', '--foreground', '--listen-host', '127.0.0.1', '--listen-port', String(port), '-r', join(dir, 'repo')]);
  try {
    const config = join(dir, 'config');
    const wc = join(dir, 'wc');
    mkdirSync(config);
    await waitUntil(() => spawnSync('svn', ['--config-dir', config, '--non-interactive', 'co', `svn://127.0.0.1:${port}/`, wc]).status === 0);
    writeFileSync(join(wc, 'a.txt'), 'hello\n');
    execFileSync('svn', ['add', '-q', join(wc, 'a.txt')]);
    const commit = ask(['svn', '--config-dir', config, 'commit', '--username', 'me', '--non-interactive', '--no-auth-cache', '--password-from-stdin', '-m', 'Add a file', wc]);
    const wrong = await runWith('the wrong password', commit);
    assert.equal(wrong.exitCode, 1);
    assert.match(wrong.stderr!, /Password incorrect/);
    const right = await runWith('the right password', commit);
    assert.equal(right.exitCode, 0, right.stderr);
    assert.match(right.stdout!, /Committed revision 1/);
    for (const f of files(config)) assert.ok(!readFileSync(f, 'latin1').includes('right password'), f);
  } finally {
    daemon.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
