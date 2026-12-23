// Subagents and what they did: saved apart from the session's events, read by the clients, kept
// through a fork and a restart, and ended with the agent that ran them.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '../src/client.ts';
import type { ServerMessage } from '../src/generated/protocol.ts';
import { newId } from '../src/util.ts';
import { script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

let server: TestServer;
let phone: Client;

before(async () => {
  server = await startServer();
  phone = await server.device();
});
after(() => server.close());

const message = (n: number) => ({ type: 'message', itemId: `m-${n}`, text: `Step ${n}` });
const image = { id: 'img-sub', name: 'image.png', mimeType: 'image/png', size: 1, path: '/nowhere/image.png' };

async function create(prompt: string, s = server, c = phone) {
  const sessionId = newId('s-');
  await c.run('sessions.create', { sessionId, prompt });
  await waitForEvent(s.app, sessionId, turnEnded);
  return sessionId;
}

const list = async (sessionId: string, c = phone) => (await c.run('sessions.subagents', { sessionId })).subagents;

test("a subagent's activity is saved apart from the session's events and read in pages", async () => {
  const events = Array.from({ length: 205 }, (_, i) => message(i + 1));
  const sessionId = await create(script([{ subagent: { description: 'Check the docs', agentType: 'Explore', result: 'All good' }, events }, { text: 'done' }]));
  const [subagent] = await list(sessionId);
  assert.deepEqual([subagent.status, subagent.agentType, subagent.result], ['completed', 'Explore', 'All good']);
  const main = server.app.events.read(sessionId, 0).map((e) => e.body);
  assert.ok(main.some((b) => b.type === 'toolCall' && b.itemId === subagent.toolCallId));
  assert.ok(!main.some((b) => b.type === 'message' && b.text.startsWith('Step')));

  const read = (afterSequence: number) => phone.run('sessions.subagentEvents', { sessionId, subagentId: subagent.id, afterSequence });
  const first = await read(0);
  assert.deepEqual([first.events.length, first.events[0].sequence, first.more], [200, 1, true]);
  const rest = await read(200);
  assert.deepEqual([rest.events.map((e) => e.sequence), rest.more], [[201, 202, 203, 204, 205], false]);
});

test('clients are told when a subagent changes, and at most once a second when it does something', async () => {
  const topics: string[] = [];
  const watcher = await server.device();
  let sessionId = '';
  watcher.on((m: ServerMessage) => {
    if (m.type === 'changed' && m.id === sessionId && m.topic.startsWith('subagent')) topics.push(m.topic);
  });
  sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: script([{ subagent: { description: 'Busy' }, events: [message(1), message(2), message(3)] }]) });
  await waitForEvent(server.app, sessionId, turnEnded);
  await waitUntil(() => topics.includes('subagentEvents'));
  assert.deepEqual(topics, ['subagents', 'subagents', 'subagentEvents']);
});

test('a background subagent outlives the turn, and settling the session stops it', async () => {
  const sessionId = await create(script([{ subagent: { description: 'Slow', background: true }, events: [message(1)], afterMs: 60_000 }]));
  assert.equal((await list(sessionId))[0].status, 'running');
  await phone.run('sessions.settle', { sessionId });
  const [stopped] = await list(sessionId);
  assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.endedAt);
});

test('a fork keeps the subagents started before it, and purging one session leaves the other its copy', async () => {
  const sessionId = await create(script([{ subagent: { description: 'Early' }, events: [message(1), { type: 'toolResult', itemId: 't', images: [image] }] }, { text: 'middle' }]));
  const atSequence = server.app.events.currentSequence(sessionId);
  await phone.run('sessions.send', { sessionId, messageId: newId('m-'), text: script([{ subagent: { description: 'Late' } }, { text: 'end' }]) });
  await waitUntil(() => server.app.subagents.list(sessionId).length === 2 && !server.app.runtime.isTurnActive(sessionId));
  // Started by the first subagent, so its call is in that one's events.
  const early = server.app.subagents.list(sessionId).find((s) => s.description === 'Early')!;
  server.app.subagents.save(sessionId, { id: 'nested', parentId: early.id, toolCallId: 't-n', description: 'Nested', background: false, status: 'completed', startedAt: early.startedAt + 1 });

  const fork = newId('s-');
  await phone.run('sessions.fork', { sessionId, atSequence, newSessionId: fork });
  assert.deepEqual((await list(fork)).map((s) => s.description), ['Early', 'Nested']);
  // The attachment is found through the subagent's events; only its file is missing.
  await assert.rejects(phone.run('sessions.attachment', { sessionId: fork, attachmentId: 'img-sub' }), /no longer on the server/);

  await server.app.purgeSession(sessionId);
  assert.deepEqual(server.app.subagents.list(sessionId), []);
  assert.equal(server.app.subagents.events(sessionId, early.id, 0).events.length, 0);
  assert.equal(server.app.subagents.events(fork, early.id, 0).events.length, 2);
});

test('a subagent resumed after a restart keeps the call that started it and its model', () => {
  const base = { id: 'r', description: 'Resumed', background: true, startedAt: 1 } as const;
  server.app.subagents.save('s-resume', { ...base, toolCallId: 'first', model: 'large', status: 'completed', endedAt: 2, result: 'one' });
  server.app.subagents.save('s-resume', { ...base, toolCallId: 'second', status: 'running', startedAt: 3 });
  assert.deepEqual(server.app.subagents.list('s-resume'), [{ ...base, toolCallId: 'first', model: 'large', status: 'running', startedAt: 3 }]);
});

test('a subagent carries on through a server restart', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(script([{ subagent: { description: 'Long', background: true, result: 'Finished' }, events: [message(1)], afterMs: 1500 }]), s, await s.device());
    assert.equal(s.app.subagents.list(id)[0].status, 'running');
    const { dir } = s;
    await s.stopForRestart();
    s = await startServer({ agentHosts: true, dir });
    await waitUntil(() => s.app.subagents.list(id)[0].status === 'completed');
    assert.equal(s.app.subagents.list(id)[0].result, 'Finished');
    assert.equal(s.app.subagents.events(id, s.app.subagents.list(id)[0].id, 0).events.length, 1);
  } finally {
    await s.close();
  }
});
