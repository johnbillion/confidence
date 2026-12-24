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
import { CALLER_GONE_MS, shellQuote, Tail } from '../src/secrets.ts';
import { newId } from '../src/util.ts';
import { deviceHeaders, FakeClock, script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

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

test('a value in an environment variable is stored nowhere when the command fails, times out or cannot start', async () => {
  const marker = `Marker-${newId()}`;
  const token = { secrets: [{ name: 'TOKEN', label: 'Token', deliver: 'env' as const }] };
  const failed = await runWith(marker, ask(['sh', '-c', 'echo "$TOKEN"; echo "$TOKEN" >&2; exit 2'], token));
  assert.deepEqual([failed.exitCode, failed.stdout, failed.stderr], [2, '[redacted]\n', '[redacted]\n']);
  const late = await runWith(marker, ask([process.execPath, '-e', 'process.stdout.write("a " + process.env.TOKEN.slice(0, 14)); setInterval(() => {}, 1000)'], { ...token, timeoutSeconds: 1 }));
  assert.deepEqual([late.timedOut, late.stdout], [true, 'a [redacted]']);
  assert.equal((await runWith(marker, ask(['no-such-program-here'], token))).status, 'failed');
  for (const f of files(server.dir)) assert.ok(!readFileSync(f, 'latin1').includes(marker), `found in ${f}`);
  assert.ok(!JSON.stringify([phone.messages, server.push]).includes(marker));
});

test('output is withheld when a value is too short to redact', async () => {
  const r = await runWith('4821', ask(['seq', '4818', '4824']));
  assert.deepEqual([r.status, r.exitCode, r.stdout, r.stderr], ['ran', 0, undefined, undefined]);
  assert.match(r.message!, /withheld/);
  assert.equal((await runWith('482100', ask(['seq', '482098', '482102']))).stdout, undefined);
  assert.equal((await runWith('  4821  ', ask(['cat']))).stdout, undefined);
  assert.equal((await runWith('482100482', ask(['cat']))).stdout, '[redacted]\n');
});

test('a value with spaces around it is redacted when the program trims it', async () => {
  assert.equal((await runWith('s3cretvalue ', ask(['sh', '-c', 'read -r p; echo "got $p"']))).stdout, 'got [redacted]\n');
  const token = { secrets: [{ name: 'TOKEN', label: 'Token', deliver: 'env' as const }] };
  assert.equal((await runWith(' s3cret  value', ask(['sh', '-c', 'echo $TOKEN'], token))).stdout, '[redacted]\n');
  const r = new Redactor([' s3cret  value ']);
  assert.equal(r.redact(`a=${encodeURIComponent('s3cret  value')}`), 'a=[redacted]');
  assert.match(r.redact(Buffer.from('s3cret value').toString('base64')), /^\[redacted\]=?$/);
});

test('a value broken over lines, or cut in the middle of a character, is redacted', () => {
  const long = Array.from({ length: 6 }, () => newId()).join('.');
  assert.equal(new Redactor([long]).redact(`error: ${long.replace(/(.{76})/g, '$1\n    ')} end`), 'error: [redacted] end');
  const accented = 'correct horse é battery';
  const cut = Buffer.from(`x ${accented}`).subarray(0, 'x correct horse '.length + 1).toString('utf8');
  assert.ok(cut.endsWith('\ufffd'));
  assert.equal(new Redactor([accented]).redact(cut, true), 'x [redacted]');
});

test('kept output is limited in memory, however small the writes are', () => {
  const tail = new Tail();
  const before = process.memoryUsage().rss;
  for (let i = 0; i < 5_000_000; i++) tail.add(Buffer.from([97 + (i % 26)]));
  assert.ok(tail.cut);
  assert.ok(tail.size <= 4 * 1024 * 1024 + 64 * 1024);
  assert.ok(process.memoryUsage().rss - before < 200 * 1024 * 1024);
  const { text } = tail.text(new Redactor([]), false);
  assert.equal(text.at(-1), String.fromCharCode(97 + (4_999_999 % 26)));
  const small = new Tail();
  assert.equal(small.text(new Redactor([]), false).text, '');
  small.add(Buffer.from('ab'));
  small.add(Buffer.alloc(200_000, 'c'));
  assert.equal(small.size, 200_002);
});

test('the redactor finds a value as other programs print it', () => {
  const secret = `it's/a "b" & <é> \\ value`;
  const r = new Redactor([secret]);
  const printed = {
    'set -x': spawnSync('bash', ['-c', 'set -x; : "$S"'], { env: { ...process.env, S: secret, LC_ALL: 'C.UTF-8' }, encoding: 'utf8' }).stderr,
    'printf %q': spawnSync('bash', ['-c', 'printf %q "$S"'], { env: { ...process.env, S: secret, LC_ALL: 'C.UTF-8' }, encoding: 'utf8' }).stdout,
    'ascii JSON': JSON.stringify(secret).replace('é', '\\u00e9'),
    'PHP JSON': JSON.stringify(secret).replace('é', '\\u00e9').replace('/', '\\/'),
    'Go JSON': JSON.stringify(secret).replace('&', '\\u0026').replace('<', '\\u003c').replace('>', '\\u003e'),
    'Python repr': `'it\\'s/a "b" & <é> \\\\ value'`,
    'Python bytes': `b'it\\'s/a "b" & <\\xc3\\xa9> \\\\ value'`,
    HTML: 'it&#039;s/a &quot;b&quot; &amp; &lt;é&gt; \\ value',
    hex: Buffer.from(secret).toString('hex'),
    od: Buffer.from(secret).toString('hex').replace(/(..)/g, ' $1').replace(/(.{48})/g, '$1\n'),
  };
  for (const [name, text] of Object.entries(printed)) {
    const out = r.redact(`before ${text} after`);
    assert.match(out, /\[redacted\]/, name);
    assert.ok(!/value|b&quot;|\\"b|c3/.test(out), `${name}: ${out}`);
  }
});

test('the redactor finds base64 broken over lines, and the start of a value where output was cut off', () => {
  const secret = `${newId()}-${newId()}-${newId()}-${newId()}`;
  const r = new Redactor([secret]);
  for (const prefix of ['', 'me:']) {
    const lines = Buffer.from(prefix + secret).toString('base64').replace(/(.{76})/g, '$1\n');
    assert.ok(lines.includes('\n'));
    const out = r.redact(`a: ${lines}\nend`);
    assert.match(out, /^a: .{0,5}\[redacted\].{0,5}\nend$/s);
  }
  assert.equal(r.redact(`x ${secret.slice(0, 14)}`, true), 'x [redacted]');
  assert.equal(r.redact(`x ${Buffer.from(secret).toString('base64').slice(0, 90)}`, true), 'x [redacted]');
  assert.equal(r.redact('x done', true), 'x done');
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
  const spaces = await runWith('  two three  ', ask(['wc', '-c']));
  assert.equal(spaces.stdout!.trim(), '14');
  const env = await runWith('abcdef', ask(['sh', '-c', 'printf %s "$TOKEN" | wc -c; env | grep -c ^CONFIDENCE_; cat | wc -c'], { secrets: [{ name: 'TOKEN', label: 'Token', deliver: 'env' }] }));
  assert.deepEqual(env.stdout!.split('\n').map((l) => l.trim()), ['6', '0', '0', '']);
});

test('a failing command, one that cannot start and one that takes too long are told apart', async () => {
  const failing = await runWith('x1y2z3w4', ask(['sh', '-c', 'cat >/dev/null; exit 3']));
  assert.deepEqual([failing.status, failing.exitCode], ['ran', 3]);
  assert.equal((await runWith('x1y2z3w4', ask(['no-such-program-here']))).status, 'failed');
  const slow = await runWith('x1y2z3w4', ask(['sh', '-c', 'sleep 30 & sleep 30'], { timeoutSeconds: 1 }));
  assert.deepEqual([slow.status, slow.timedOut, slow.signal], ['ran', true, 'SIGTERM']);
});

test('a process left in the background does not hold up the result', async () => {
  const started = Date.now();
  const r = await runWith('x1y2z3w4', ask(['sh', '-c', 'sleep 20 & echo done']));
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
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2z3w4' } });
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
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2z3w4' } });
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

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Answers the session's card and returns the process id the command writes to `file`. */
async function startedCommand(sessionId: string, file: string): Promise<number> {
  const { requestId } = await card(sessionId);
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2z3w4' } });
  await waitUntil(() => existsSync(file) && readFileSync(file, 'utf8').trim() !== '');
  return Number(readFileSync(file, 'utf8'));
}

test('stopping ends what ignores the first signal, before the agent hears of it', async () => {
  const { sessionId, agent } = await agentSession(server, script([{ hang: true }]));
  const file = join(server.dir, 'stubborn.pid');
  const done = agent.run('secrets.run', ask(['sh', '-c', `sh -c 'trap "" TERM; echo $$ > "$0"; while :; do sleep 0.1; done' "$0" & wait`, file]));
  const child = await startedCommand(sessionId, file);
  await phone.run('sessions.stop', { sessionId });
  assert.equal((await done).status, 'cancelled');
  assert.ok(!alive(child));
  agent.close();
});

test('a command still running after the turn is shown, and can be stopped', async () => {
  const { sessionId, agent } = await agentSession();
  const file = join(server.dir, 'after-turn.pid');
  const done = agent.run('secrets.run', ask(['sh', '-c', 'echo $$ > "$0"; exec sleep 60', file]));
  const { requestId } = await card(sessionId);
  const child = await startedCommand(sessionId, file);
  const { session } = await phone.run('sessions.get', { sessionId });
  assert.deepEqual([session.status, session.runningSecrets, session.waitingFor], ['background', [requestId], 'a command']);
  await phone.run('sessions.stop', { sessionId });
  assert.equal((await done).status, 'cancelled');
  assert.ok(!alive(child));
  const after = (await phone.run('sessions.get', { sessionId })).session;
  assert.deepEqual([after.status, after.runningSecrets], ['idle', undefined]);

  const open = agent.run('secrets.run', ask(['true']));
  await card(sessionId);
  await phone.run('sessions.stop', { sessionId });
  assert.equal((await open).status, 'cancelled');
  assert.equal(server.app.store.getSession(sessionId)?.status, 'idle');
  agent.close();
});

for (const op of ['sessions.stop', 'sessions.settle', 'sessions.delete']) {
  test(`${op} right behind the answer keeps the command from starting`, async () => {
    const { sessionId, agent } = await agentSession();
    const file = join(server.dir, `${op}.ran`);
    const done = agent.run('secrets.run', ask(['touch', file]));
    const { requestId } = await card(sessionId);
    const caller = { kind: 'device' as const, deviceId: 'nPhone1CNTRL', deviceName: 'phone', login: 'me@example.com' };
    // In one tick, as when both messages arrive in one network read.
    const answered = server.app.dispatcher.dispatch(caller, newId(), 'secrets.answer', { sessionId, requestId, values: { password: 'x1y2z3w4' } });
    const stopped = server.app.dispatcher.dispatch(caller, newId(), op, { sessionId });
    assert.deepEqual([(await answered).ok, (await stopped).ok], [true, true]);
    const r = await done.catch(() => undefined);
    if (r) assert.equal(r.status, 'cancelled');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.ok(!existsSync(file));
    assert.deepEqual(server.app.secrets.runningRequests(sessionId), []);
    agent.close();
  });
}

test('the agent is told when something the command started is left running', async () => {
  const file = join(server.dir, 'left.pid');
  const r = await runWith('x1y2z3w4', ask(['sh', '-c', 'sleep 60 >/dev/null 2>&1 & echo $! > "$0"', file]));
  assert.deepEqual([r.status, r.exitCode], ['ran', 0]);
  assert.match(r.message!, /still running/);
  process.kill(Number(readFileSync(file, 'utf8')), 'SIGKILL');
});

test('a running command is not started a second time', async () => {
  const { sessionId, agent } = await agentSession();
  const file = join(server.dir, 'once.pid');
  const input = ask(['sh', '-c', 'echo $$ > "$0"; exec sleep 60', file]);
  const done = agent.run('secrets.run', input);
  await startedCommand(sessionId, file);
  assert.equal((await agent.command('secrets.run', input)).error?.code, 'busy');
  await phone.run('sessions.stop', { sessionId });
  await done;
  const again = agent.run('secrets.run', input);
  await card(sessionId);
  await phone.run('sessions.stop', { sessionId });
  assert.equal((await again).status, 'cancelled');
  agent.close();
});

test('a question the agent asked is still open after a card is answered', async () => {
  const { sessionId, agent } = await agentSession(server, script([{ sleep: 100 }, { text: 'Shall I go on?' }]));
  await waitForEvent(server.app, sessionId, turnEnded);
  const status = () => server.app.store.getSession(sessionId)?.status;
  await waitUntil(() => status() === 'waiting');
  const done = agent.run('secrets.run', ask(['true']));
  const { requestId } = await card(sessionId);
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2z3w4' } });
  await done;
  assert.equal(status(), 'waiting');
  assert.match(server.app.runtime.pendingQuestion(sessionId)!, /Shall I go on/);
  agent.close();
});

test('a command that cannot be stopped is reported to the agent and the user', async () => {
  const { sessionId, agent } = await agentSession();
  const file = join(server.dir, 'refused.pid');
  const done = agent.run('secrets.run', ask(['sh', '-c', 'echo $$ > "$0"; exec sleep 60', file]));
  const child = await startedCommand(sessionId, file);
  const kill = process.kill;
  process.kill = () => {
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  };
  try {
    await phone.run('sessions.stop', { sessionId });
    const r = await done;
    assert.equal(r.status, 'cancelled');
    assert.match(r.message!, /couldn't stop/);
    await waitForEvent(server.app, sessionId, (b) => b.type === 'notice' && /Couldn't stop the command for "Test password"/.test(b.text));
  } finally {
    process.kill = kill;
    process.kill(child, 'SIGKILL');
  }
  agent.close();

  const purged = await agentSession();
  const file2 = join(server.dir, 'refused2.pid');
  const done2 = purged.agent.run('secrets.run', ask(['sh', '-c', 'echo $$ > "$0"; exec sleep 60', file2]));
  const child2 = await startedCommand(purged.sessionId, file2);
  process.kill = () => {
    throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
  };
  try {
    await server.app.purgeSession(purged.sessionId);
    assert.equal((await done2).status, 'cancelled');
    assert.equal(server.app.events.read(purged.sessionId, 0).length, 0, 'nothing is saved for a session that is gone');
  } finally {
    process.kill = kill;
    process.kill(child2, 'SIGKILL');
  }
  purged.agent.close();
});

test('running out of file descriptors fails the command, not the server', () => {
  const src = (f: string) => JSON.stringify(new URL(`../src/${f}`, import.meta.url).href);
  const code = `
    import { openSync } from 'node:fs';
    import { SecretCommands } from ${src('secrets.ts')};
    import { systemClock } from ${src('util.ts')};
    const app = {
      clock: systemClock, changed() {}, cwdFor: () => '/',
      store: { getSession: () => ({ status: 'running' }), putReceipt() {} },
      runtime: {
        refreshWorkflowStatus() {}, closeRequest() {},
        async requestApproval() {
          try { for (;;) openSync('/dev/null', 'r'); } catch {}
          return { optionId: 'run', answers: { password: 'x1y2z3w4' } };
        },
      },
    };
    const r = await new SecretCommands(app).run('s', 'c', { label: 'x', reason: 'x', command: ['cat'], secrets: [{ name: 'password', label: 'P', deliver: 'stdin' }] });
    console.log(JSON.stringify(r));
  `;
  const r = spawnSync('bash', ['-c', 'ulimit -n 64; exec "$0" --input-type=module -e "$1"', process.execPath, code], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as SecretsRunOutput;
  assert.equal(out.status, 'failed');
  assert.match(out.message!, /EMFILE/);
});

test('a card closes when nobody waits for its result any more', async () => {
  const clock = new FakeClock();
  const s = await startServer({ clock });
  try {
    const { sessionId, agent } = await agentSession(s);
    const input = ask(['true']);
    const id = newId('c-');
    void agent.command('secrets.run', input, id).catch(() => {});
    const { requestId } = await card(sessionId, s);
    const isOpen = () => s.app.runtime.pendingApprovals(sessionId) > 0;
    agent.close();
    await new Promise((r) => setTimeout(r, 100));
    clock.advance(CALLER_GONE_MS - 1000);
    assert.ok(isOpen());
    // The agent's MCP server reconnected and sent the command again.
    const back = await agentOf(s, sessionId);
    void back.command('secrets.run', input, id).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    clock.advance(CALLER_GONE_MS * 2);
    assert.ok(isOpen());
    back.close();
    await new Promise((r) => setTimeout(r, 100));
    clock.advance(CALLER_GONE_MS);
    assert.ok(!isOpen());
    await waitForEvent(s.app, sessionId, (b) => b.type === 'approvalResolved' && b.requestId === requestId && b.by === 'system');
    assert.equal(s.app.store.getSession(sessionId)?.status, 'idle');
  } finally {
    await s.close();
  }
});

test('asking again for the same command replaces its card, and changing the agent closes it', async () => {
  const { sessionId, agent } = await agentSession();
  const first = agent.run('secrets.run', ask(['true']));
  const old = await card(sessionId);
  const second = agent.run('secrets.run', ask(['true']));
  assert.match((await first).message!, /newer request/);
  assert.notEqual((await card(sessionId)).requestId, old.requestId);
  // Another command, or the same one with another secret, keeps its own card.
  const other = agent.run('secrets.run', ask(['false']));
  const third = agent.run('secrets.run', ask(['true'], { secrets: [{ ...PASSWORD, name: 'pin' }] }));
  await waitUntil(() => server.app.runtime.pendingApprovals(sessionId) === 3);

  await phone.run('sessions.configure', { sessionId, config: { agent: 'fake-steer' } });
  await phone.run('sessions.send', { sessionId, messageId: newId(), text: 'hello' });
  assert.deepEqual((await Promise.all([second, other, third])).map((r) => r.status), ['cancelled', 'cancelled', 'cancelled']);
  agent.close();
});

test('a session with an open card still waits for the user after a new message', async () => {
  const { sessionId, agent } = await agentSession();
  const done = agent.run('secrets.run', ask(['true']));
  const { requestId } = await card(sessionId);
  await phone.run('sessions.send', { sessionId, messageId: newId(), text: script([{ hang: true }]) });
  assert.equal(server.app.store.getSession(sessionId)?.status, 'waiting');
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2z3w4' } });
  assert.equal(server.app.store.getSession(sessionId)?.status, 'running');
  assert.equal((await done).status, 'ran');
  await phone.run('sessions.stop', { sessionId });
  agent.close();
});

test('a dropped connection while the command runs does not run it twice', async () => {
  const { sessionId, agent } = await agentSession();
  const runs = join(server.dir, 'runs.txt');
  const input = ask(['sh', '-c', 'echo run >> "$0"; sleep 0.5; echo done', runs]);
  const commandId = newId('c-');
  const lost = agent.command('secrets.run', input, commandId).catch(() => {});
  const { requestId } = await card(sessionId);
  await phone.run('secrets.answer', { sessionId, requestId, values: { password: 'x1y2z3w4' } });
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
    await (await s.device()).run('secrets.answer', { sessionId: started.sessionId, requestId: running.requestId, values: { password: 'x1y2z3w4' } });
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
    await (await s.device()).run('secrets.answer', { sessionId: waiting.sessionId, requestId: fresh.requestId, values: { password: 'x1y2z3w4' } });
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
  for (const c of ['\u061c', '\u00ad', '\u034f', '\u115f', '\u180e', '\u2800', '\u3164', '\ufe0f', '\u{e0041}', '\u200b', '\u2028', '\ufeff']) {
    assert.equal(shellQuote([`a${c}b`]), `'a\\u{${c.codePointAt(0)!.toString(16)}}b'`);
  }
  assert.equal(shellQuote(['a\tb\nc é 日本']), "'a\tb\nc é 日本'");
});

test('the other text on the card is cleaned too, and the link is only a link', async () => {
  const { sessionId, agent } = await agentSession();
  const secrets = [{ ...PASSWORD, label: 'Pass\u202eword' }];
  const done = agent.run('secrets.run', ask(['true'], { label: 'svn\u202e\npassword', reason: 'For\u2066 svn', url: 'https://good.example/ Checked \u202e https://evil.example/', secrets }));
  const { title, secret } = await card(sessionId);
  assert.equal(title, 'svn\\u{202e} password');
  assert.equal(secret!.reason, 'For\\u{2066} svn');
  assert.equal(secret!.secrets[0]!.label, 'Pass\\u{202e}word');
  assert.match(secret!.url!, /^https:\/\/good\.example\/%20Checked%20%E2%80%AE%20https:\S+$/);
  await phone.run('sessions.stop', { sessionId });
  await done;
  assert.equal((await agent.command('secrets.run', ask(['true'], { url: 'https://bank.example@evil.example/' }))).error?.code, 'invalid_input');
  agent.close();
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
