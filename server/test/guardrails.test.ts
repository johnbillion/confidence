// Operations run by agents (through the MCP server or the CLI, with the session's agent token).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../src/client.ts';
import { newId } from '../src/util.ts';
import type { EventBody } from '../src/generated/protocol.ts';
import { script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

let server: TestServer;
let phone: Client;

before(async () => {
  server = await startServer();
  phone = await server.device();
});
after(() => server.close());

/** A session and a client connected the way its agent's MCP server would connect. */
async function agentSession(agent = 'fake') {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: script([{ text: 'ready' }]), config: { agent } });
  await waitForEvent(server.app, sessionId, turnEnded);
  const launch = (server.app as unknown as { launch(s: unknown, c: unknown): { env: Record<string, string> } }).launch(server.app.store.getSession(sessionId), server.app.store.getSession(sessionId)!.config);
  const agentClient = await Client.connect(server.url, { authorization: `Bearer ${launch.env.CONFIDENCE_TOKEN}` });
  return { sessionId, agentClient, env: launch.env };
}

async function answerNext(sessionId: string, optionId: string) {
  const e = await waitForEvent(server.app, sessionId, (b) => b.type === 'approvalRequested' && !server.app.events.read(sessionId, 0).some((x) => x.body.type === 'approvalResolved' && x.body.requestId === b.requestId));
  const body = e.body as Extract<EventBody, { type: 'approvalRequested' }>;
  await phone.run('approvals.answer', { sessionId, requestId: body.requestId, optionId });
  return body;
}

test('reads run freely', async () => {
  const { agentClient } = await agentSession();
  const r = await agentClient.run('projects.list', {});
  assert.ok(r.projects.length > 0);
  agentClient.close();
});

test('reversible operations run without approval and come with Undo', async () => {
  const { agentClient, sessionId } = await agentSession();
  const r = await agentClient.command('sessions.rename', { sessionId, title: 'Renamed by agent' });
  assert.equal(r.ok, true);
  assert.equal(r.undo?.actor, 'agent');
  assert.ok(!server.app.events.read(sessionId, 0).some((e) => e.body.type === 'approvalRequested'));
  agentClient.close();
});

test('setting changes always ask first, and run when allowed', async () => {
  const { agentClient, sessionId } = await agentSession();
  const pending = agentClient.command('settings.set', { key: 'push.enabled', scope: 'server', value: false });
  const req = await answerNext(sessionId, 'allow');
  assert.equal(req.kind, 'setting');
  const r = await pending;
  assert.equal(r.ok, true);
  assert.equal(server.app.settings.get('push.enabled'), false);
  const audit = await phone.run('audit.list', { sessionId });
  assert.equal(audit.entries[0].outcome, 'approved');
  agentClient.close();
});

test('a denied setting change does not run', async () => {
  const { agentClient, sessionId } = await agentSession();
  const pending = agentClient.command('settings.set', { key: 'server.name', scope: 'server', value: 'hacked' });
  await answerNext(sessionId, 'deny');
  const r = await pending;
  assert.equal(r.error?.code, 'rejected');
  assert.notEqual(server.app.settings.get('server.name'), 'hacked');
  assert.equal((await phone.run('audit.list', { sessionId })).entries[0].outcome, 'rejected');
  agentClient.close();
});

test('permanent operations always ask for confirmation; cancelling changes nothing', async () => {
  const { agentClient, sessionId } = await agentSession();
  const victim = newId('s-');
  await phone.run('sessions.create', { sessionId: victim, prompt: 'x' });
  await waitForEvent(server.app, victim, turnEnded);
  await phone.run('sessions.delete', { sessionId: victim });
  const pending = agentClient.command('sessions.purge', { sessionId: victim });
  const req = await answerNext(sessionId, 'cancel');
  assert.equal(req.title, 'Are you sure? This deletes the session and its history for good.');
  assert.equal((await pending).error?.code, 'rejected');
  assert.ok(server.app.store.getSession(victim));
  agentClient.close();
});

test('agents can never change guard rails or answer approvals', async () => {
  const { agentClient, sessionId } = await agentSession();
  const c = await agentClient.command('approvals.answer', { sessionId, requestId: 'x', optionId: 'allow' });
  assert.equal(c.error?.code, 'denied');
  const d = await agentClient.command('settings.set', { key: 'notifications.enabled', scope: 'device:nPhone1CNTRL', value: false });
  assert.equal(d.error?.code, 'denied');
  agentClient.close();
});

test('Codex and ACP sessions do not get the settings tools', async () => {
  const { agentClient, sessionId, env } = await agentSession();
  assert.equal(env.CONFIDENCE_SETTINGS_TOOLS, '1');
  for (const agent of ['codex', 'acp:gemini']) {
    server.app.store.updateSession(sessionId, { config: { agent } });
    const launch = (server.app as unknown as { launch(s: unknown, c: unknown): { env: Record<string, string> } }).launch(server.app.store.getSession(sessionId), { agent });
    assert.equal(launch.env.CONFIDENCE_SETTINGS_TOOLS, '0');
    const r = await agentClient.command('settings.set', { key: 'push.enabled', scope: 'server', value: true });
    assert.equal(r.error?.code, 'denied');
  }
  agentClient.close();
});

test('an agent can settle its own session with Undo, but not another session', async () => {
  const { agentClient, sessionId } = await agentSession();
  const other = await agentSession();
  try {
    const refused = await agentClient.command('sessions.settle', { sessionId: other.sessionId });
    assert.equal(refused.ok, false);
    assert.equal(refused.error?.code, 'denied');
    assert.notEqual(server.app.store.getSession(other.sessionId)?.status, 'settled');
    const settled = await agentClient.command('sessions.settle', { sessionId });
    assert.equal(settled.ok, true);
    assert.equal(server.app.store.getSession(sessionId)?.status, 'settled');
    assert.equal(settled.undo?.actor, 'agent');
    assert.ok(!server.app.events.read(sessionId, 0).some(e => e.body.type === 'approvalRequested'));
    await phone.run('undo.run', { undoId: settled.undo!.undoId });
    assert.equal(server.app.store.getSession(sessionId)?.status, 'idle');
  } finally {
    agentClient.close();
    other.agentClient.close();
  }
});

test('an agent that settles itself during a turn finishes the turn, then stops', async () => {
  const { agentClient, sessionId } = await agentSession();
  try {
    await phone.run('sessions.send', { sessionId, messageId: newId(), text: script([{ hang: true }]) });
    const result = await agentClient.command('sessions.settle', { sessionId });
    assert.equal(result.ok, true);
    assert.equal(server.app.store.getSession(sessionId)?.status, 'settled');
    assert.equal(server.app.runtime.isTurnActive(sessionId), true, 'the turn keeps going');
    assert.ok(!server.app.events.read(sessionId, 0).some((e) => e.body.type === 'notice' && /Force stopped/.test(e.body.text)));
    await phone.run('sessions.stop', { sessionId });
    await waitUntil(() => !server.app.runtime.hasAgent(sessionId));
    assert.equal(server.app.store.getSession(sessionId)?.status, 'settled');
  } finally { agentClient.close(); }
});

test("the last turn's follow-up work ending late doesn't stop a new turn that settled itself", async () => {
  const { agentClient, sessionId } = await agentSession();
  const { runtime, store } = server.app;
  const deps = (runtime as unknown as { deps: { onTurnEnded: (...a: unknown[]) => unknown } }).deps;
  const original = deps.onTurnEnded;
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  let holding = false;
  try {
    await waitUntil(() => !runtime.isTurnActive(sessionId));
    deps.onTurnEnded = () => {
      holding = true;
      return held;
    };
    await phone.run('sessions.send', { sessionId, messageId: newId(), text: script([{ text: 'first' }]) });
    await waitUntil(() => holding);
    deps.onTurnEnded = original;
    await phone.run('sessions.send', { sessionId, messageId: newId(), text: script([{ hang: true }]) });
    await agentClient.command('sessions.settle', { sessionId });
    release();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(runtime.isTurnActive(sessionId), true, 'the new turn keeps going');
    await phone.run('sessions.stop', { sessionId });
    await waitUntil(() => !runtime.hasAgent(sessionId));
    assert.equal(store.getSession(sessionId)?.status, 'settled');
  } finally {
    deps.onTurnEnded = original;
    release();
    agentClient.close();
  }
});

test('undoing a self-settle before the turn ends keeps the agent running', async () => {
  const { agentClient, sessionId } = await agentSession();
  try {
    await phone.run('sessions.send', { sessionId, messageId: newId(), text: script([{ hang: true }]) });
    const settled = await agentClient.command('sessions.settle', { sessionId });
    await phone.run('undo.run', { undoId: settled.undo!.undoId });
    assert.equal(server.app.store.getSession(sessionId)?.status, 'running');
    await phone.run('sessions.stop', { sessionId });
    await waitUntil(() => !server.app.runtime.isTurnActive(sessionId));
    assert.notEqual(server.app.store.getSession(sessionId)?.status, 'settled');
    assert.ok(server.app.runtime.hasAgent(sessionId));
  } finally { agentClient.close(); }
});
