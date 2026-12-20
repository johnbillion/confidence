// Operations run by agents (through the MCP server or the CLI, with the session's agent token).
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../src/client.ts';
import { newId } from '../src/util.ts';
import type { EventBody } from '../src/generated/protocol.ts';
import { script, startServer, turnEnded, waitForEvent, type TestServer } from './helpers.ts';

let server: TestServer;
let phone: Client;

before(async () => {
  server = await startServer();
  phone = await server.device();
});
after(() => server.close());

/** A session and a client connected the way its agent's MCP server would connect. */
async function agentSession(permissions: 'ask' | 'full' = 'ask', agent = 'fake') {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: script([{ text: 'ready' }]), config: { agent, permissions } });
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

test('agents can never change guard rails or their own permissions', async () => {
  const { agentClient, sessionId } = await agentSession();
  const a = await agentClient.command('settings.set', { key: 'defaults.permissions', scope: 'server', value: 'full' });
  assert.equal(a.error?.code, 'denied');
  const b = await agentClient.command('sessions.configure', { sessionId, config: { permissions: 'full' } });
  assert.equal(b.error?.code, 'denied');
  const c = await agentClient.command('approvals.answer', { sessionId, requestId: 'x', optionId: 'allow' });
  assert.equal(c.error?.code, 'denied');
  const d = await agentClient.command('settings.set', { key: 'notifications.enabled', scope: 'device:nPhone1CNTRL', value: false });
  assert.equal(d.error?.code, 'denied');
  agentClient.close();
});

test('sessions that run without approvals (Codex, ACP) do not get the settings tools', async () => {
  const { agentClient, env } = await agentSession('full');
  assert.equal(env.CONFIDENCE_SETTINGS_TOOLS, '0');
  const r = await agentClient.command('settings.set', { key: 'push.enabled', scope: 'server', value: true });
  assert.equal(r.error?.code, 'denied');
  agentClient.close();
});
