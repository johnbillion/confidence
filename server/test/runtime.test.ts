// Session behaviour with the scripted fake agent: streaming, steering and queueing, stop and
// force stop, approvals, settling, agent switches, forks and the No project folder.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fakeAgentLog } from '../src/agents/fake.ts';
import { FORCE_STOP_MS } from '../src/runtime.ts';
import { newId } from '../src/util.ts';
import type { Client } from '../src/client.ts';
import type { EventBody } from '../src/generated/protocol.ts';
import { isEvent, PHONE_ID, script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

let server: TestServer;
let phone: Client;

before(async () => {
  server = await startServer();
  phone = await server.device();
});
after(() => server.close());

const bodies = (sessionId: string) => server.app.events.read(sessionId, 0).map((e) => e.body);
const types = (sessionId: string) => bodies(sessionId).map((b) => b.type);

async function create(prompt: string, config?: { agent?: string }) {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt, ...(config ? { config } : {}) });
  return sessionId;
}

test('a turn streams text, then a final message, with sequence numbers in order', async () => {
  const id = await create(script([{ text: 'Hello there, friend', chunks: 4 }, { tool: 'Bash', input: { command: 'ls' }, output: 'a b' }, { plan: [{ text: 'Do it', status: 'inProgress' }] }]));
  await waitForEvent(server.app, id, turnEnded);
  const t = types(id);
  assert.equal(t[0], 'userMessage');
  assert.ok(t.includes('textDelta'));
  assert.ok(t.indexOf('message') > t.indexOf('textDelta'));
  assert.ok(t.includes('toolCall') && t.includes('toolResult') && t.includes('plan'));
  assert.equal(t.at(-1), 'turnEnded');
  const seqs = server.app.events.read(id, 0).map((e) => e.sequence);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
});

test('a turn the agent starts by itself ends, and the next message starts a new turn', async () => {
  const id = await create(script([{ text: 'first' }, { later: [{ text: 'background task done' }], afterMs: 20 }]), { agent: 'fake-steer' });
  await waitUntil(() => types(id).filter((t) => t === 'turnEnded').length === 2);
  const t = types(id);
  assert.deepEqual(t.filter((x) => x === 'turnStarted' || x === 'turnEnded'), ['turnStarted', 'turnEnded', 'turnStarted', 'turnEnded']);
  assert.ok(t.lastIndexOf('turnStarted') < bodies(id).findIndex((b) => b.type === 'message' && b.text === 'background task done'));
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'idle');
  const r = await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: 'next' });
  assert.equal(r.delivery, 'started');
});

test('a session with background work rests as background, then idle when the work ends', async () => {
  const id = await create(script([{ background: true }, { text: 'watching checks' }, { later: [{ background: false }, { text: 'checks passed' }], afterMs: 50 }]), { agent: 'fake-steer' });
  await waitForEvent(server.app, id, turnEnded);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'background');
  await waitUntil(() => types(id).filter((t) => t === 'turnEnded').length === 2);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'idle');
});

test('background work that ends during a later turn leaves the session idle after it', async () => {
  const id = await create(script([{ background: true }, { text: 'started' }]), { agent: 'fake-steer' });
  await waitForEvent(server.app, id, turnEnded);
  await waitUntil(() => server.app.store.getSession(id)?.status === 'background');
  await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: script([{ background: false }, { text: 'done' }]) });
  await waitUntil(() => types(id).filter((t) => t === 'turnEnded').length === 2);
  assert.equal(server.app.store.getSession(id)?.status, 'idle');
});

test('settling a session with background work settles it', async () => {
  const id = await create(script([{ background: true }, { text: 'started' }]));
  await waitForEvent(server.app, id, turnEnded);
  await waitUntil(() => server.app.store.getSession(id)?.status === 'background');
  await phone.run('sessions.settle', { sessionId: id });
  assert.equal(server.app.store.getSession(id)?.status, 'settled');
});

test('a message sent during a turn is queued when the agent cannot steer, and runs next', async () => {
  const id = await create(script([{ sleep: 150 }, { text: 'first done' }]));
  const r = await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'second' });
  assert.equal(r.delivery, 'queued');
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'You said: second');
  assert.equal(types(id).filter((t) => t === 'turnStarted').length, 2);
});

test('a message sent during a turn steers when the agent can', async () => {
  const id = await create(script([{ sleep: 150 }, { text: 'first done' }]), { agent: 'fake-steer' });
  const r = await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'also this' });
  assert.equal(r.delivery, 'steered');
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'Steered: also this');
  assert.equal(types(id).filter((t) => t === 'turnStarted').length, 1);
});

test('a message sent during a turn with queue set is queued even when the agent can steer', async () => {
  const id = await create(script([{ sleep: 150 }, { text: 'first done' }]), { agent: 'fake-steer' });
  const r = await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'after', queue: true });
  assert.equal(r.delivery, 'queued');
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'You said: after');
  assert.equal(types(id).filter((t) => t === 'turnStarted').length, 2);
});

test('a failed turn leaves the session in error until the next message starts a turn', async () => {
  const id = await create(script([{ fail: 'You hit your spend cap' }]));
  await waitForEvent(server.app, id, turnEnded);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'error');
  await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'try again' });
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'You said: try again');
  await waitUntil(() => types(id).filter((t) => t === 'turnEnded').length === 2);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'idle');
});

test('a session shows as running while its agent is still starting', async () => {
  const fake = server.app.agents.get('fake')!;
  let release = () => {};
  server.app.agents.set('fake-slow-start', {
    info: async () => ({ ...(await fake.info()), id: 'fake-slow-start' }),
    create: (host) => {
      const adapter = fake.create(host);
      const start = adapter.start.bind(adapter);
      adapter.start = async (o) => {
        await new Promise<void>((r) => (release = r));
        await start(o);
      };
      return adapter;
    },
  });
  const starting = (b: EventBody) => b.type === 'agentState' && b.state === 'starting';
  const listed = async (id: string) => {
    const s = (await phone.run('sessions.list', { view: 'active' })).sessions.find((x) => x.id === id)!;
    return { status: s.status, activity: s.activity };
  };
  try {
    const id = newId('s-');
    const created = phone.run('sessions.create', { sessionId: id, prompt: 'hello', config: { agent: 'fake-slow-start' } });
    await waitForEvent(server.app, id, starting);
    const first = await listed(id);
    release();
    await created;
    await waitForEvent(server.app, id, turnEnded);
    assert.deepEqual(first, { status: 'running', activity: 'Working…' });

    // A later message can need a new agent process too, here after a switch of agent.
    const later = await create('hello');
    await waitForEvent(server.app, later, turnEnded);
    await phone.run('sessions.configure', { sessionId: later, config: { agent: 'fake-slow-start' } });
    const sent = phone.run('sessions.send', { sessionId: later, messageId: newId('m-'), text: 'again' });
    await waitUntil(() => bodies(later).filter(starting).length === 2);
    const second = await listed(later);
    release();
    await sent;
    await waitUntil(() => types(later).filter((t) => t === 'turnEnded').length === 2);
    assert.deepEqual(second, { status: 'running', activity: 'Working…' });
  } finally {
    release();
    server.app.agents.delete('fake-slow-start');
  }
});

test('a turn that fails on a usage limit records which window ran out', async () => {
  const usageLimit = { period: 'weekly' as const, resetsAt: 1766534400000 };
  const id = await create(script([{ fail: "You've hit your limit", usageLimit }]));
  const ended = await waitForEvent(server.app, id, turnEnded);
  assert.deepEqual(ended.body, { type: 'turnEnded', turnId: (ended.body as { turnId: string }).turnId, outcome: 'failed', error: "You've hit your limit", usageLimit });
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'error');
});

test('a tool result that arrives after its turn ended does not start a turn', async () => {
  const id = await create(script([{ fail: 'spend cap' }, { later: [{ toolResult: 'tool-old', output: 'server stopped' }], afterMs: 20 }]), { agent: 'fake-steer' });
  await waitForEvent(server.app, id, (b) => b.type === 'toolResult' && b.itemId === 'tool-old');
  assert.equal(types(id).filter((t) => t === 'turnStarted').length, 1);
  assert.equal(server.app.runtime.isTurnActive(id), false);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'error');
  const r = await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'carry on' });
  assert.equal(r.delivery, 'started');
});

test('a message the agent refuses to steer shows an error and is queued for the next turn', async () => {
  const id = await create(script([{ refuseSteer: 'no active turn to steer' }, { sleep: 150 }, { text: 'first done' }]), { agent: 'fake-steer' });
  await waitUntil(() => server.app.runtime.isTurnActive(id));
  const r = await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'carry on' });
  assert.equal(r.delivery, 'queued');
  assert.ok(bodies(id).some((b) => b.type === 'notice' && b.level === 'error' && b.text.includes('no active turn to steer')));
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'You said: carry on');
  assert.equal(types(id).filter((t) => t === 'turnStarted').length, 2);
});

test('stop interrupts the turn', async () => {
  const id = await create(script([{ hang: true }]));
  await waitUntil(() => server.app.runtime.isTurnActive(id));
  const r = await phone.run('sessions.stop', { sessionId: id });
  assert.equal(r.forced, false);
  const e = await waitForEvent(server.app, id, turnEnded);
  assert.equal((e.body as { outcome: string }).outcome, 'interrupted');
});

test('stop force stops an agent that does not confirm within about 2 seconds', async () => {
  const id = await create(script([{ hang: true, ignoreInterrupt: true }]));
  await waitUntil(() => server.app.runtime.isTurnActive(id));
  const started = Date.now();
  await phone.run('sessions.stop', { sessionId: id });
  await waitForEvent(server.app, id, turnEnded, FORCE_STOP_MS + 2000);
  const took = Date.now() - started;
  assert.ok(took >= FORCE_STOP_MS - 50 && took < FORCE_STOP_MS + 1000, `force stop took ${took} ms`);
  assert.ok(bodies(id).some((b) => b.type === 'notice' && b.text.startsWith('Force stopped')));
  // The next message starts a fresh agent.
  await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'still there?' });
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'You said: still there?');
});

test('questions are answered from the client', async () => {
  const id = await create(script([{ question: 'Which database?', choices: ['SQLite', 'Postgres'] }]));
  const req = await waitForEvent(server.app, id, (b) => b.type === 'approvalRequested');
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'waiting');
  const body = req.body as Extract<EventBody, { type: 'approvalRequested' }>;
  assert.deepEqual(body.questions?.[0].choices, ['SQLite', 'Postgres']);
  assert.notEqual(body.title, body.questions?.[0].prompt);
  await assert.rejects(phone.run('approvals.answer', { sessionId: id, requestId: body.requestId, optionId: 'answer' }), /Answer every question/);
  await assert.rejects(phone.run('approvals.answer', { sessionId: id, requestId: body.requestId, optionId: 'answer', answers: { q1: ' ' } }), /Answer every question/);
  await phone.run('approvals.answer', { sessionId: id, requestId: body.requestId, optionId: 'answer', answers: { q1: 'SQLite' } });
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'Answer: SQLite');
});

test('a question can be skipped without an answer', async () => {
  const id = await create(script([{ question: 'Which database?', choices: ['SQLite', 'Postgres'] }]));
  const req = await waitForEvent(server.app, id, (b) => b.type === 'approvalRequested');
  const body = req.body as Extract<EventBody, { type: 'approvalRequested' }>;
  await phone.run('approvals.answer', { sessionId: id, requestId: body.requestId, optionId: 'skip' });
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'Answer: (skipped)');
});

test('several questions, with one that takes more than one choice, are answered together', async () => {
  const id = await create(script([{
    questions: [
      { id: 'db', header: 'Database', prompt: 'Which database?', choices: ['SQLite', 'Postgres'] },
      { id: 'features', header: 'Features', prompt: 'Which features?', choices: ['Search', 'Export', 'Sync'], multiSelect: true },
    ],
  }]));
  const req = await waitForEvent(server.app, id, (b) => b.type === 'approvalRequested');
  const body = req.body as Extract<EventBody, { type: 'approvalRequested' }>;
  assert.equal(body.questions?.length, 2);
  assert.equal(body.questions?.[1].multiSelect, true);
  assert.equal(body.questions?.[1].header, 'Features');
  await phone.run('approvals.answer', { sessionId: id, requestId: body.requestId, optionId: 'answer', answers: { db: 'SQLite', features: 'Search, Sync' } });
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'Answer: SQLite\nAnswer: Search, Sync');
});

test('settle stops the agent, closes terminals, keeps history; a message reopens it', async () => {
  const id = await create('hi');
  await waitForEvent(server.app, id, turnEnded);
  await phone.run('terminal.open', { sessionId: id });
  const before = server.app.events.currentSequence(id);
  const r = await phone.run('sessions.settle', { sessionId: id });
  assert.equal(r.session.status, 'settled');
  assert.equal(server.app.runtime.hasAgent(id), false);
  assert.equal(server.app.terminals.list(id).length, 0);
  assert.ok(server.app.events.currentSequence(id) > before);
  const active = await phone.run('sessions.list', { view: 'active' });
  assert.ok(!active.sessions.some((s) => s.id === id));
  await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'back again' });
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'You said: back again');
  assert.notEqual((await phone.run('sessions.get', { sessionId: id })).session.status, 'settled');
});

test('undoing a settle reopens the session; settling a settled session offers no undo', async () => {
  const id = await create('hi');
  await waitForEvent(server.app, id, turnEnded);
  const r = await phone.command('sessions.settle', { sessionId: id });
  assert.ok(r.undo);
  await phone.run('undo.run', { undoId: r.undo.undoId });
  const s = (await phone.run('sessions.get', { sessionId: id })).session;
  assert.equal(s.status, 'idle');
  await waitForEvent(server.app, id, (b) => b.type === 'reopened');
  const active = await phone.run('sessions.list', { view: 'active' });
  assert.ok(active.sessions.some((x) => x.id === id));

  await phone.run('sessions.settle', { sessionId: id });
  assert.equal((await phone.command('sessions.settle', { sessionId: id })).undo, undefined);
});

test('changing agent mid-session continues on the new agent by replaying history', async () => {
  const id = await create('remember the word banana');
  await waitForEvent(server.app, id, turnEnded);
  await phone.run('sessions.configure', { sessionId: id, config: { agent: 'fake-steer' } });
  await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'what was the word?' });
  await waitForEvent(server.app, id, (b) => b.type === 'turnEnded' && server.app.events.read(id, 0).filter((e) => e.body.type === 'turnEnded').length === 2);
  const prompt = fakeAgentLog.at(-1)!.prompt;
  assert.match(prompt, /remember the word banana/);
  assert.match(prompt, /what was the word\?$/);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.config.agent, 'fake-steer');
});

test('model changes apply from the next turn', async () => {
  const id = await create(script([{ sleep: 100 }, { text: 'one' }]));
  await phone.run('sessions.configure', { sessionId: id, config: { model: 'fake-large' } });
  assert.equal(fakeAgentLog.at(-1)!.config.model, undefined);
  await waitForEvent(server.app, id, turnEnded);
  await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'two' });
  await waitUntil(() => fakeAgentLog.at(-1)!.prompt === 'two');
  assert.equal(fakeAgentLog.at(-1)!.config.model, 'fake-large');
});

test('fork falls back to replay when the agent cannot fork, and says so', async () => {
  const id = await create('the code word is kiwi', { agent: 'fake-steer' });
  await waitForEvent(server.app, id, turnEnded);
  const fork = await phone.run('sessions.fork', { sessionId: id, atSequence: server.app.events.currentSequence(id), newSessionId: newId('s-') });
  assert.equal(fork.session.forkedFrom?.method, 'replay');
  assert.ok(bodies(fork.session.id).some((b) => b.type === 'notice' && /Forked by replay/.test(b.text)));
  await phone.run('sessions.send', { sessionId: fork.session.id, messageId: newId('c-'), text: 'say it' });
  await waitUntil(() => fakeAgentLog.at(-1)!.prompt.endsWith('say it'));
  assert.match(fakeAgentLog.at(-1)!.prompt, /kiwi/);
});

test('a native fork resumes from the forked agent session and copies history up to the message', async () => {
  const id = await create('one');
  await waitForEvent(server.app, id, turnEnded);
  const firstEnd = server.app.events.currentSequence(id);
  await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'two' });
  await waitUntil(() => bodies(id).filter((b) => b.type === 'turnEnded').length === 2);
  const fork = await phone.run('sessions.fork', { sessionId: id, atSequence: firstEnd, newSessionId: newId('s-') });
  assert.equal(fork.session.forkedFrom?.method, 'native');
  const texts = bodies(fork.session.id).filter((b) => b.type === 'userMessage').map((b) => (b as { text: string }).text);
  assert.deepEqual(texts, ['one']);
  assert.equal(server.app.cwdFor(server.app.store.getSession(fork.session.id)!), server.app.cwdFor(server.app.store.getSession(id)!));
});

test('No project sessions run in the shared home folder, which commits after each turn', async () => {
  const id = await create(script([{ text: 'noted' }]));
  await waitForEvent(server.app, id, turnEnded);
  const cwd = server.app.cwdFor(server.app.store.getSession(id)!);
  assert.equal(cwd, server.app.homeProjectPath);
  const log = execFileSync('git', ['log', '--oneline'], { cwd, encoding: 'utf8' });
  assert.match(log, /Set up the No project folder/);
});

test('a resent command runs once', async () => {
  const id = await create('x');
  await waitForEvent(server.app, id, turnEnded);
  const commandId = newId('c-');
  const a = await phone.command('sessions.send', { sessionId: id, messageId: commandId, text: 'only once' }, commandId);
  const b = await phone.command('sessions.send', { sessionId: id, messageId: commandId, text: 'only once' }, commandId);
  assert.equal(a.ok, true);
  assert.equal(b.duplicate, true);
  await waitUntil(() => bodies(id).filter((x) => x.type === 'turnEnded').length === 2);
  assert.equal(bodies(id).filter((x) => x.type === 'userMessage' && x.text === 'only once').length, 1);
});

test('subscribing from a cursor sends missed events, then live ones', async () => {
  const id = await create('catch me up');
  await waitForEvent(server.app, id, turnEnded);
  const client = await server.device();
  client.send({ type: 'subscribe', sessionId: id, afterSequence: 1 });
  await client.waitFor(isEvent(id, turnEnded));
  const got = client.messages.filter((m) => m.type === 'sessionEvent').map((m) => (m as { event: { sequence: number } }).event.sequence);
  assert.equal(got[0], 2);
  await phone.run('sessions.send', { sessionId: id, messageId: newId('c-'), text: 'live' });
  await client.waitFor(isEvent(id, (b) => b.type === 'message' && b.text === 'You said: live'));
});

test('clients are told when lists change', async () => {
  const id = await create('notify me');
  await phone.waitFor((m) => m.type === 'changed' && m.topic === 'sessions' && m.id === id);
});

test('push notifications go out, and tokens Firebase rejects are dropped', async () => {
  const s = await startServer({ notificationTiming: { delayMs: 0 } });
  try {
    const local = await s.local();
    s.app.store.putPushToken('dev', 'push-token', 'android', 1);
    s.app.store.putPushToken('old', 'dead-token', 'android', 1);
    s.push.invalid.add('dead-token');
    const id = newId('s-');
    await local.run('sessions.create', { sessionId: id, prompt: script([{ approval: 'deploy' }]) });
    await waitForEvent(s.app, id, (b) => b.type === 'approvalRequested');
    await waitUntil(() => s.push.sent.length > 0);
    assert.equal(s.push.sent[0].notification.kind, 'approval');
    assert.equal(s.push.sent[0].notification.serverId, s.app.serverId);
    assert.equal(s.push.sent[0].token, 'push-token');
    await waitUntil(() => s.app.store.pushTokens().length === 1);
    assert.deepEqual(s.app.store.pushTokens().map((t) => t.deviceId), ['dev']);
  } finally {
    await s.close();
  }
});

test('with push.onlyNeedsYou on, a finished turn sends no push, but a failed turn, an approval and a question asked in plain text do', async () => {
  const s = await startServer({ notificationTiming: { delayMs: 0 } });
  try {
    const local = await s.local();
    s.app.store.putPushToken('dev', 'push-token', 'android', 1);
    await local.run('settings.set', { key: 'push.onlyNeedsYou', scope: 'server', value: true });
    const done = newId('s-');
    await local.run('sessions.create', { sessionId: done, prompt: script([{ text: 'All done' }]) });
    await waitForEvent(s.app, done, turnEnded);
    const failed = newId('s-');
    await local.run('sessions.create', { sessionId: failed, prompt: script([{ fail: 'boom' }]) });
    await waitForEvent(s.app, failed, turnEnded);
    const asks = newId('s-');
    await local.run('sessions.create', { sessionId: asks, prompt: script([{ approval: 'deploy' }]) });
    const toolQuestion = newId('s-');
    await local.run('sessions.create', { sessionId: toolQuestion, prompt: script([{ question: 'Which database?', choices: ['SQLite', 'Postgres'] }]) });
    await waitUntil(() => s.push.sent.some((p) => p.notification.sessionId === toolQuestion));
    assert.equal(s.push.sent.find((p) => p.notification.sessionId === toolQuestion)!.notification.body, 'Which database?');
    s.push.sent.splice(s.push.sent.findIndex((p) => p.notification.sessionId === toolQuestion), 1);
    const askedInText = newId('s-');
    await local.run('sessions.create', { sessionId: askedInText, prompt: script([{ text: 'The build is ready.\n\nShall I deploy it?' }]) });
    await waitUntil(() => s.push.sent.length >= 3);
    // A turn's push waits for the home folder's commit, so they can arrive in any order.
    const sent = s.push.sent.map((p) => [p.notification.sessionId, p.notification.kind, p.notification.body]).sort();
    assert.deepEqual(sent, [
      [failed, 'turnEnded', 'Turn failed'],
      [asks, 'approval', 'deploy'],
      [askedInText, 'question', 'Shall I deploy it?'],
    ].sort());
  } finally {
    await s.close();
  }
});

test('a reply that ends with a question leaves the session waiting until you answer', async () => {
  const id = await create(script([{ text: 'The build is ready.\n\nShall I deploy it?' }]));
  await waitUntil(() => server.app.store.getSession(id)?.status === 'waiting');
  await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: 'yes' });
  await waitForEvent(server.app, id, (b) => b.type === 'message' && b.text === 'You said: yes');
  await waitUntil(() => server.app.store.getSession(id)?.status === 'idle');

  const statement = await create(script([{ text: 'Deployed. Why did it take so long? The cache was cold.' }]));
  await waitForEvent(server.app, statement, turnEnded);
  await waitUntil(() => server.app.store.getSession(statement)?.status === 'idle');
});

test('the client you are using gets a notify message on its socket, and nothing goes out by push', async () => {
  const s = await startServer();
  try {
    const local = await s.local();
    s.app.store.putPushToken('other-phone', 'push-token', 'android', 1);
    const mac = await s.device();
    mac.send({ type: 'presence', active: true });
    await waitUntil(() => s.app.notifications.current() === PHONE_ID);
    const id = newId('s-');
    await local.run('sessions.create', { sessionId: id, prompt: script([{ approval: 'deploy' }]) });
    const m = await mac.waitFor((m) => m.type === 'notify');
    assert.deepEqual(m, { type: 'notify', sessionId: id, title: (await local.run('sessions.get', { sessionId: id })).session.title, body: 'deploy', kind: 'approval' });
    assert.deepEqual(s.push.sent, []);
    mac.close();
    await waitUntil(() => s.app.notifications.current() === undefined);
  } finally {
    await s.close();
  }
});

test('a turn that ends while no device has the session open leaves it unread, and opening it marks it read', async () => {
  const s = await startServer();
  try {
    const local = await s.local();
    const mac = await s.device();
    const away = newId('s-');
    await local.run('sessions.create', { sessionId: away, prompt: 'hello' });
    await waitUntil(() => s.app.store.getSession(away)?.unread === true);
    mac.send({ type: 'presence', active: true, sessionId: away });
    await waitUntil(() => s.app.store.getSession(away)?.unread === false);

    const watched = newId('s-');
    mac.send({ type: 'presence', active: true, sessionId: watched });
    await waitUntil(() => s.app.notifications.viewing(watched));
    await local.run('sessions.create', { sessionId: watched, prompt: 'hello' });
    await waitForEvent(s.app, watched, turnEnded);
    await waitUntil(() => s.app.store.getSession(watched)?.status === 'idle');
    assert.equal(s.app.store.getSession(watched)!.unread, false);

    // A heartbeat from the device still showing the session doesn't read it again.
    await local.run('sessions.unread', { sessionId: watched, unread: true });
    mac.send({ type: 'presence', active: true, sessionId: watched });
    await mac.run('server.info', {});
    assert.equal(s.app.store.getSession(watched)!.unread, true);
  } finally {
    await s.close();
  }
});

test('a turn that leaves the session waiting on CI or background work leaves it read', async () => {
  const s = await startServer();
  try {
    const local = await s.local();
    for (const [step, status] of [[{ background: true }, 'background'], [{ background: true, reason: 'ci' }, 'ci']] as const) {
      const id = newId('s-');
      await local.run('sessions.create', { sessionId: id, prompt: script([step, { text: 'watching' }]), config: { agent: 'fake-steer' } });
      await waitForEvent(s.app, id, turnEnded);
      await waitUntil(() => s.app.store.getSession(id)?.status === status);
      assert.equal(s.app.store.getSession(id)!.unread, false);
    }
  } finally {
    await s.close();
  }
});

test("the agent's title replaces the one made from the prompt", async () => {
  const id = await create(script([{ text: 'Done' }, { title: '  Fix the   login bug ' }]));
  await waitForEvent(server.app, id, turnEnded);
  await waitForEvent(server.app, id, (b) => b.type === 'titleChanged');
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.title, 'Fix the login bug');
  // A later title from the agent replaces its earlier one.
  await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: script([{ title: 'Fix login and signup' }]) });
  await waitUntil(() => server.app.store.getSession(id)!.title === 'Fix login and signup');
});

test("the agent's title never replaces one the user set", async () => {
  const id = await create('hello');
  await waitForEvent(server.app, id, turnEnded);
  await phone.run('sessions.rename', { sessionId: id, title: 'Mine' });
  await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: script([{ title: 'From the agent' }]) });
  await waitUntil(() => bodies(id).filter((b) => b.type === 'turnEnded').length === 2);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.title, 'Mine');
  assert.deepEqual(bodies(id).filter((b) => b.type === 'titleChanged').map((b) => (b as { title: string }).title), ['Mine']);
});

test('a session in the background says what it waits for, and only then', async () => {
  const later = { later: [{ background: false }, { text: 'tests passed' }], afterMs: 50 };
  const id = await create(script([{ background: true, waitingFor: 'tests' }, { text: 'running them' }, later]), { agent: 'fake-steer' });
  await waitForEvent(server.app, id, turnEnded);
  const { session } = await phone.run('sessions.get', { sessionId: id });
  assert.deepEqual([session.status, session.waitingFor, session.activity], ['background', 'tests', 'Waiting for tests']);
  await waitUntil(() => types(id).filter((t) => t === 'turnEnded').length === 2);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.waitingFor, undefined);
});

test('a turn during background work still says what the session waits for, until that ends', async () => {
  const id = await create(script([{ background: true, waitingFor: 'tests' }, { text: 'running them' }]), { agent: 'fake-steer' });
  await waitUntil(() => server.app.store.getSession(id)?.status === 'background');
  await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: script([{ sleep: 300 }, { background: false }, { hang: true }]) });
  const session = async () => (await phone.run('sessions.get', { sessionId: id })).session;
  const busy = await session();
  assert.deepEqual([busy.status, busy.stillWaitingOn, busy.waitingFor], ['running', 'background', 'tests']);
  await waitUntil(() => server.app.runtime.stillWaitingOn(id) === undefined);
  const after = await session();
  assert.deepEqual([after.status, after.stillWaitingOn, after.waitingFor], ['running', undefined, undefined]);
  await phone.run('sessions.stop', { sessionId: id });
});

test('a session with CI work rests as ci, then idle when the work ends', async () => {
  const id = await create(script([{ background: true, reason: 'ci' }, { text: 'watching checks' }, { later: [{ background: false }, { text: 'checks passed' }], afterMs: 50 }]), { agent: 'fake-steer' });
  await waitForEvent(server.app, id, turnEnded);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'ci');
  await waitUntil(() => types(id).filter((t) => t === 'turnEnded').length === 2);
  assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'idle');
});
