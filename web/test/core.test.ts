// Sync core units: session view, backoff, attachments, API version, links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../src/core/fake-clock.ts';
import { FakeServer } from '../src/core/fake-server.ts';
import { parsePairingLink, parseSessionLink, sessionLinkText, socketUrl, vscodeUrl, webAppUrl, type PairingLink } from '../src/core/links.ts';
import { Network } from '../src/core/platform.ts';
import { PROTOCOL_VERSION, type AgentInfo, type AgentUsageWindow, type EventBody, type StoredEvent } from '../src/core/protocol.ts';
import { accountUsage, left, modelWindow, pace, paceName, resumePeriod, timeUntil, usageLevel, windowName } from '../src/core/usage.ts';
import { buildSessionView } from '../src/core/session-view.ts';
import { openLink } from '../src/app/native.ts';
import { InMemoryCache, InMemoryOutbox, type OutboxItem, type OutboxStatus } from '../src/core/stores.ts';
import { SyncEngine } from '../src/core/sync-engine.ts';

const event = (sequence: number, at: number, body: EventBody): StoredEvent => ({ sessionId: 's-1', sequence, at, body });

const send = (messageId: string, status: OutboxStatus, createdAt: number, order: number): OutboxItem => ({
  commandId: `c-${messageId}`,
  serverKey: 's',
  lane: 's-1',
  op: 'sessions.send',
  input: { sessionId: 's-1', messageId, text: messageId },
  status,
  createdAt,
  order,
});

test('session view: a failed message stays where it was sent and later messages show below it', () => {
  const events = [
    event(1, 100, { type: 'userMessage', messageId: 'first', text: 'first' }),
    event(2, 110, { type: 'message', itemId: 'a1', text: 'reply one' }),
    event(3, 300, { type: 'userMessage', messageId: 'later', text: 'later' }),
    event(4, 310, { type: 'message', itemId: 'a2', text: 'reply two' }),
  ];
  const outbox = [send('broken', 'failed', 200, 1), send('waiting', 'queued', 400, 2)];
  assert.deepEqual(
    buildSessionView(events, outbox, 's-1').items.map((i) => i.key),
    ['u:first', 'a:a1', 'u:broken', 'u:later', 'a:a2', 'u:waiting'],
  );
});

test('session view: a message Confidence wrote to the agent is left out of the chat', () => {
  const events = [
    event(1, 100, { type: 'userMessage', messageId: 'first', text: 'first' }),
    event(2, 110, { type: 'message', itemId: 'a1', text: 'reply one' }),
    event(3, 300, { type: 'userMessage', messageId: 'workflow-ww-1', text: '[Confidence workflow watch ww-1]', source: 'workflowWatch' }),
    event(4, 310, { type: 'message', itemId: 'a2', text: 'CI passed' }),
  ];
  assert.deepEqual(
    buildSessionView(events, [], 's-1').items.map((i) => i.key),
    ['u:first', 'a:a1', 'a:a2'],
  );
});

test("session view: a failed message carries the server's reason", () => {
  const failed = { ...send('bad', 'failed', 1, 1), error: { code: 'invalid_input', message: 'The message is empty' } };
  const [user] = buildSessionView([], [failed], 's-1').items;
  assert.equal(user?.kind === 'user' && user.error, 'The message is empty');
});

test('session view: a failed message from before any event goes first', () => {
  const events = [event(1, 500, { type: 'message', itemId: 'a1', text: 'hi' })];
  assert.deepEqual(
    buildSessionView(events, [send('early', 'failed', 100, 1)], 's-1').items.map((i) => i.key),
    ['u:early', 'a:a1'],
  );
});

test('session view: streamed text, tools, approvals and turn state', () => {
  const v = buildSessionView(
    [
      event(1, 1, { type: 'turnStarted', turnId: 't' }),
      event(2, 2, { type: 'textDelta', itemId: 'a', delta: 'Hel' }),
      event(3, 3, { type: 'textDelta', itemId: 'a', delta: 'lo' }),
      event(4, 4, { type: 'toolCall', itemId: 'x', name: 'Bash', title: 'ls' }),
      event(5, 5, { type: 'toolResult', itemId: 'x', output: 'a.txt' }),
      event(6, 6, { type: 'approvalRequested', requestId: 'r', kind: 'command', title: 'rm', options: [] }),
    ],
    [],
    's-1',
  );
  assert.equal(v.turnRunning, true);
  assert.equal(v.waitingForYou, true);
  assert.deepEqual(
    v.items.map((i) => (i.kind === 'assistant' ? `${i.text}:${i.streaming}` : i.kind === 'tool' ? `${i.name}:${i.title}:${i.output}:${i.done}` : i.kind)),
    ['Hello:true', 'Bash:ls:a.txt:true', 'approval'],
  );
});

test('session view: a command call keeps its command, before and after its result', () => {
  const events = [
    event(1, 1, { type: 'toolCall', itemId: 'claude', name: 'Bash', title: 'List files', input: { command: 'ls -la', description: 'List files' } }),
    event(2, 2, { type: 'toolCall', itemId: 'acp', name: 'execute', input: { command: ['git', 'status'] } }),
    event(3, 3, { type: 'toolCall', itemId: 'none', name: 'Bash', title: 'No input' }),
    event(4, 4, { type: 'toolCall', itemId: 'other', name: 'mcp__a__b', input: { command: 'not shown' } }),
  ];
  const commands = (extra: typeof events = []) => buildSessionView([...events, ...extra], [], 's-1').items.map((i) => (i.kind === 'tool' ? i.command : i.kind));
  const expected = ['ls -la', 'git status', undefined, undefined];
  assert.deepEqual(commands(), expected);
  assert.deepEqual(commands([event(5, 5, { type: 'toolResult', itemId: 'claude', output: 'a.txt' })]), expected);
});

function engine(random: () => number = Math.random) {
  const clock = new FakeClock();
  const server = new FakeServer(clock);
  const outbox = new InMemoryOutbox();
  const files = new Map<string, Uint8Array>();
  const e = new SyncEngine({ serverKey: 's', url: 'wss://fake', transport: server, clock, outbox, cache: new InMemoryCache(), random, attachments: (id) => files.get(id) ?? null });
  return { e, clock, server, outbox, files };
}

test('backoff: jitter stays between half and full delay', () => {
  const { e } = engine();
  for (let n = 1; n <= 12; n++) {
    const full = Math.min(30_000, 1_000 * 2 ** (n - 1));
    const seen = Array.from({ length: 200 }, () => e.backoffDelay(n));
    assert.ok(seen.every((d) => d >= full / 2 && d <= full), `attempt ${n}: ${seen}`);
    assert.ok(new Set(seen).size > 1, `attempt ${n} is not jittered`);
  }
});

test('backoff: the background cap is five minutes', () => {
  const { e } = engine();
  e.onForeground(false);
  const seen = Array.from({ length: 200 }, () => e.backoffDelay(30));
  assert.ok(seen.every((d) => d >= 150_000 && d <= 300_000));
});

const createInput = (sessionId: string, ...ids: string[]) => ({
  sessionId,
  prompt: '',
  messageId: `m-${sessionId}`,
  attachments: ids.map((id) => ({ id, name: `${id}.txt`, mimeType: 'text/plain' })),
});

test('attachments: a file queued offline is read and sent when the server is reachable', () => {
  const { e, clock, server, outbox, files } = engine();
  e.start(Network.offline);
  files.set('f-1', new TextEncoder().encode('hello'));
  const id = e.submit('sessions.create', createInput('s-1', 'f-1'));
  // The outbox keeps only the reference, never the bytes.
  assert.ok(!('data' in (outbox.get(id)!.input.attachments as object[])[0]!));
  const [item] = buildSessionView([], outbox.all('s'), 's-1').items;
  assert.deepEqual(item?.kind === 'user' && item.attachments, [{ id: 'f-1', name: 'f-1.txt', mimeType: 'text/plain' }]);

  e.onNetworkChanged(Network.online);
  clock.runDue();
  assert.equal(outbox.get(id)!.status, 'sent');
  const sent = server.received.find((m) => m.op === 'sessions.create')!.input as { attachments: { data: string }[] };
  assert.equal(atob(sent.attachments[0]!.data), 'hello');
});

test('attachments: a file that is gone fails the message instead of sending it without the file', () => {
  const { e, clock, server, outbox } = engine();
  e.start(Network.online);
  clock.runDue();
  const id = e.submit('sessions.create', createInput('s-2', 'missing'));
  clock.runDue();
  assert.equal(outbox.get(id)!.status, 'failed');
  assert.equal(outbox.get(id)!.error?.code, 'attachment_missing');
  assert.equal(server.received.find((m) => m.op === 'sessions.create'), undefined);
});

test("attachments: sent files show on the message from the server's event", () => {
  const { e, clock, outbox, files } = engine();
  e.start(Network.online);
  clock.runDue();
  files.set('f-3', new Uint8Array(42));
  e.submit('sessions.create', createInput('s-3', 'f-3'));
  e.subscribe('s-3');
  clock.runDue();
  const users = buildSessionView(e.cache.events('s', 's-3'), outbox.all('s'), 's-3').items.filter((i) => i.kind === 'user');
  assert.equal(users.length, 1);
  assert.deepEqual(users[0]!.kind === 'user' && users[0]!.attachments, [{ id: 'f-3', name: 'f-3.txt', mimeType: 'text/plain', size: 42 }]);
});

test("new session: the agent's first reply shows on the screen that was open before the session existed", () => {
  const { e, clock } = engine();
  e.start(Network.online);
  clock.runDue();
  e.subscribe('s-4');
  clock.runDue();
  e.submit('sessions.create', { sessionId: 's-4', prompt: 'hello', messageId: 'm-s-4' });
  clock.runDue();
  const replies = buildSessionView(e.cache.events('s', 's-4'), [], 's-4').items.filter((i) => i.kind === 'assistant');
  assert.equal(replies.length, 1);
});

for (const [name, version, newer] of [
  ['the same major version is not newer', PROTOCOL_VERSION, false],
  ['an older major version is not newer', PROTOCOL_VERSION - 1, false],
  ['a newer major version is newer, and the client still connects', PROTOCOL_VERSION + 1, true],
] as const) {
  test(`API version: a server with ${name}`, () => {
    const { e, clock, server } = engine();
    server.protocol = version;
    e.start(Network.online);
    clock.runDue();
    assert.equal(e.connection.status, 'connected');
    assert.equal(e.serverNewer, newer);
  });
}

test('API version: nothing is known before the first welcome', () => {
  const { e, server } = engine();
  server.protocol = PROTOCOL_VERSION + 1;
  assert.equal(e.serverNewer, false);
});

const ok = (s: string): PairingLink => {
  const r = parsePairingLink(s);
  assert.ok(r.ok, `expected ok: ${s}`);
  return r.link;
};
const bad = (s: string | null) => {
  const r = parsePairingLink(s);
  assert.ok(!r.ok, `expected bad: ${s}`);
  return r.reason;
};

test('web app URL: keeps the origin of an https address', () => {
  assert.equal(webAppUrl('https://ralph.taile91b83.ts.net:7443/'), 'https://ralph.taile91b83.ts.net:7443');
  assert.equal(webAppUrl('  https://Box.t.ts.net:443/session/srv-1/s-1?x=1#y \n'), 'https://box.t.ts.net');
  for (const s of [null, '', 'box.t.ts.net', 'http://box.t.ts.net', 'https://user@box.t.ts.net', 'https://', 'confidence://pair?url=x&id=s', 'not a url']) {
    assert.equal(webAppUrl(s), null, `expected null: ${s}`);
  }
});

test('pairing link: parses a link from the server', () => {
  assert.deepEqual(ok('confidence://pair?v=1&url=https%3A%2F%2Fralph.taile91b83.ts.net%3A7443&name=ralph&id=srv-abc'), {
    url: 'https://ralph.taile91b83.ts.net:7443',
    name: 'ralph',
    serverId: 'srv-abc',
  });
});

test('pairing link: drops the default port, trailing slash and spaces', () => {
  assert.equal(ok('  confidence://pair?url=https://Box.tail1.ts.net:443/&id=srv-1&name=box \n').url, 'https://box.tail1.ts.net');
});

test('pairing link: decodes names and falls back to the host', () => {
  assert.equal(ok('confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s&name=My+box').name, 'My box');
  assert.equal(ok('confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s&name=My%20box').name, 'My box');
  assert.equal(ok('confidence://pair?url=https%3A%2F%2Fbox.t.ts.net&id=s').name, 'box');
});

test('pairing link: rejects bad links', () => {
  for (const s of [
    null,
    '',
    'https://box.t.ts.net',
    'box.t.ts.net',
    'confidence://other?url=https%3A%2F%2Fbox&id=s',
    'confidence://pair?id=s',
    'confidence://pair?url=http%3A%2F%2Fbox.t.ts.net&id=s',
    'confidence://pair?url=https%3A%2F%2Fbox.t.ts.net%2Fws&id=s',
    'confidence://pair?url=https%3A%2F%2Fuser%40box.t.ts.net&id=s',
    'confidence://pair?url=https%3A%2F%2Fbox.t.ts.net',
    'confidence://pair?url=%zz&id=s',
    'not a link at all',
  ]) {
    bad(s);
  }
});

test('pairing link: says when the link is too new', () => {
  assert.match(bad('confidence://pair?v=2&url=https%3A%2F%2Fbox.t.ts.net&id=s'), /Update the app/);
});

test('session link: parses, round-trips ids that need encoding, and rejects other links', () => {
  assert.deepEqual(parseSessionLink('confidence://session?server=srv-abc&id=s-1'), { serverId: 'srv-abc', sessionId: 's-1' });
  const link = { serverId: 'srv-a b', sessionId: 's/1&x=2' };
  assert.deepEqual(parseSessionLink(sessionLinkText(link)), link);
  for (const s of ['confidence://pair?url=https%3A%2F%2Fbox&id=srv', 'confidence://session?server=srv-abc', 'https://session?server=a&id=b', 'not a link', null]) {
    assert.equal(parseSessionLink(s), null);
  }
});

test('VS Code link: opens the folder over SSH, without the server port and with the path encoded', () => {
  assert.equal(vscodeUrl('https://box.t.ts.net:7443', 'me', '/home/me/my app#1'), 'vscode://vscode-remote/ssh-remote+me@box.t.ts.net/home/me/my%20app%231');
  assert.equal(vscodeUrl('https://box.t.ts.net', null, '/srv/app'), 'vscode://vscode-remote/ssh-remote+box.t.ts.net/srv/app');
});

test('socket address: the web app connects as a web client, the desktop app as a native one', () => {
  assert.equal(socketUrl('https://box.t.ts.net:7443'), 'wss://box.t.ts.net:7443/ws?client=web');
  assert.equal(socketUrl('https://box.t.ts.net:7443', null), 'wss://box.t.ts.net:7443/ws');
});

test('app links: a session link opens the session, confidence://new a new session, a pairing link pairs, anything else is ignored', () => {
  const seen: string[] = [];
  const target = {
    pair: (t: string) => seen.push(`pair ${t}`),
    openSession: (s: string, id: string) => seen.push(`open ${s} ${id}`),
    newSession: (text?: string) => seen.push(text === undefined ? 'new' : `new ${text}`),
  };
  const pairLink = 'confidence://pair?v=1&url=https%3A%2F%2Fbox.t.ts.net&name=box&id=srv-abc';
  openLink('confidence://session?server=srv-abc&id=s-1', target);
  openLink(pairLink, target);
  openLink('confidence://new', target);
  openLink('confidence://new?text=' + encodeURIComponent('A URL https://example.com/?a=1&b=2\nMore + # text'), target);
  openLink('confidence://pair?v=1', target);
  openLink('https://example.com', target);
  assert.deepEqual(seen, ['open srv-abc s-1', `pair ${pairLink}`, 'new', 'new A URL https://example.com/?a=1&b=2\nMore + # text']);
});

test('session view: a usage limit shows until the next turn starts, and only on a failed turn', () => {
  const usageLimit = { period: 'periodic' as const, resetsAt: 9 };
  const events = [
    event(1, 1, { type: 'turnStarted', turnId: 't1' }),
    event(2, 2, { type: 'turnEnded', turnId: 't1', outcome: 'failed', error: 'limit', usageLimit }),
  ];
  assert.deepEqual(buildSessionView(events, [], 's-1').usageLimit, usageLimit);
  const next = [...events, event(3, 3, { type: 'turnStarted', turnId: 't2' })];
  assert.equal(buildSessionView(next, [], 's-1').usageLimit, undefined);
  const completed = [...next, event(4, 4, { type: 'turnEnded', turnId: 't2', outcome: 'completed', usageLimit })];
  assert.equal(buildSessionView(completed, [], 's-1').usageLimit, undefined);
});

test('usage pace compares what is used with the time gone in the window', () => {
  const week = 168 * 3_600_000;
  // Half way through the week.
  const w = (percent: number): AgentUsageWindow => ({ period: 'weekly', percent, resetsAt: week / 2, durationMs: week });
  assert.deepEqual(pace(w(80), 0), { expectedLeft: 50, state: 'over' });
  assert.deepEqual(pace(w(20), 0), { expectedLeft: 50, state: 'under' });
  assert.equal(pace(w(54), 0)!.state, 'on');
  assert.equal(pace(w(46), 0)!.state, 'on');
  assert.equal(left(w(80)), 20);
  assert.equal(left(w(130)), 0);
  // A reset time already passed, or further away than the window is long, is clamped.
  assert.equal(pace(w(0), week)!.expectedLeft, 0);
  assert.equal(pace(w(0), -week)!.expectedLeft, 100);
  assert.equal(pace({ period: 'weekly', percent: 10, durationMs: week }, 0), undefined);
  assert.equal(pace({ period: 'weekly', percent: 10, resetsAt: 1 }, 0), undefined);
  assert.equal(paceName('over'), 'Over pace');
});

test('usage reset times read as time from now', () => {
  const m = 60_000;
  assert.equal(timeUntil(-m, 0), 'in under a minute');
  assert.equal(timeUntil(20_000, 0), 'in under a minute');
  assert.equal(timeUntil(m, 0), 'in 1 minute');
  assert.equal(timeUntil(40 * m, 0), 'in 40 minutes');
  assert.equal(timeUntil(59.6 * m, 0), 'in 1 hour');
  assert.equal(timeUntil(150 * m, 0), 'in 3 hours');
  assert.equal(timeUntil(23.6 * 60 * m, 0), 'in 1 day');
  assert.equal(timeUntil(80 * 60 * m, 0), 'in 3 days');
});

test('usage: account and model windows, and which reset to resume at', () => {
  const agent = (windows: AgentUsageWindow[]): AgentInfo => ({ id: 'a', name: 'A', available: true, models: [], efforts: [], canSteer: true, canFork: true, usage: { windows, readAt: 0 } });
  const opus = { period: 'weekly' as const, percent: 100, label: 'Opus', models: ['opus'] };
  const a = agent([{ period: 'periodic', percent: 41.6 }, { period: 'weekly', percent: 100 }, opus]);
  assert.deepEqual(accountUsage(a), ['58% session left', '0% week left']);
  assert.equal(modelWindow(a, 'opus'), opus);
  assert.equal(modelWindow(a, 'sonnet'), undefined);
  assert.equal(usageLevel(a.usage!.windows), 'full');
  assert.equal(usageLevel([{ period: 'weekly', percent: 90 }]), 'near');
  assert.equal(windowName(opus), 'Opus week');

  // The window the agent named wins, then a used up account window, then the session window if any.
  assert.equal(resumePeriod({ period: 'periodic' }, a), 'periodic');
  assert.equal(resumePeriod({}, a), 'weekly');
  assert.equal(resumePeriod({}, agent([{ period: 'periodic', percent: 10 }])), 'periodic');
  assert.equal(resumePeriod({}, agent([{ period: 'weekly', percent: 10 }])), 'weekly');
  assert.equal(resumePeriod({}, undefined), 'periodic');
});
