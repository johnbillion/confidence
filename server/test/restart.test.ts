// Agents in their own processes (agent hosts) and sessions that keep going through a server restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import type { RemoteAgent } from '../src/agents/hosted.ts';
import type { EventBody } from '../src/generated/protocol.ts';
import { newId } from '../src/util.ts';
import { script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

const bodies = (s: TestServer, id: string) => s.app.events.read(id, 0).map((e) => e.body);

async function create(s: TestServer, prompt: string, agent = 'fake') {
  const sessionId = newId('s-');
  const phone = await s.device();
  await phone.run('sessions.create', { sessionId, prompt, config: { agent } });
  return sessionId;
}

function remote(s: TestServer, id: string): RemoteAgent {
  return (s.app.runtime as unknown as { runs: Map<string, { adapter: RemoteAgent }> }).runs.get(id)!.adapter;
}

async function restart(s: TestServer): Promise<TestServer> {
  await s.stopForRestart();
  return startServer({ agentHosts: true, dir: s.dir });
}

test('a turn in an agent host streams, steers and can be stopped', async () => {
  const s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ text: 'Hello there', chunks: 3 }, { sleep: 150 }, { text: 'done' }]), 'fake-steer');
    const phone = await s.device();
    const r = await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: 'also this' });
    assert.equal(r.delivery, 'steered');
    await waitForEvent(s.app, id, (b) => b.type === 'message' && b.text === 'Steered: also this');
    await waitForEvent(s.app, id, turnEnded);
    assert.ok(existsSync(s.app.hosts!.socketPath(id)));

    await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: script([{ hang: true }]) });
    await waitUntil(() => s.app.runtime.isTurnActive(id));
    await phone.run('sessions.stop', { sessionId: id });
    await waitUntil(() => bodies(s, id).filter((b) => b.type === 'turnEnded').length === 2);
    assert.equal((bodies(s, id).at(-1) as { outcome: string }).outcome, 'interrupted');
  } finally {
    await s.close();
  }
});

test('a session whose last turn failed is still in error after a restart', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ fail: 'spend cap' }]));
    await waitForEvent(s.app, id, turnEnded);
    s = await restart(s);
    const phone = await s.device();
    assert.equal((await phone.run('sessions.get', { sessionId: id })).session.status, 'error');
  } finally {
    await s.close();
  }
});

test('settling a session stops its agent host', async () => {
  const s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, 'hi');
    await waitForEvent(s.app, id, turnEnded);
    const socket = s.app.hosts!.socketPath(id);
    assert.ok(existsSync(socket));
    const phone = await s.device();
    await phone.run('sessions.settle', { sessionId: id });
    assert.ok(!existsSync(socket));
  } finally {
    await s.close();
  }
});

test('a running turn and a pending approval keep going through a server restart', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const running = await create(s, script([{ text: 'before' }, { sleep: 400 }, { text: 'after the restart' }]));
    const asking = await create(s, script([{ approval: 'deploy' }]));
    await waitForEvent(s.app, running, (b) => b.type === 'message' && b.text === 'before');
    const req = await waitForEvent(s.app, asking, (b) => b.type === 'approvalRequested');
    const requestId = (req.body as Extract<EventBody, { type: 'approvalRequested' }>).requestId;
    const token = [...s.app.agentTokens].find(([, sid]) => sid === running)![0];

    s = await restart(s);
    assert.equal(s.app.store.getSession(asking)?.status, 'waiting');
    assert.ok(s.app.agentTokens.get(token) === running, 'the agent keeps its token');

    const end = await waitForEvent(s.app, running, turnEnded);
    assert.equal((end.body as { outcome: string }).outcome, 'completed');
    const started = bodies(s, running).find((b) => b.type === 'turnStarted') as { turnId: string };
    assert.equal((end.body as { turnId: string }).turnId, started.turnId);
    assert.ok(bodies(s, running).some((b) => b.type === 'message' && b.text === 'after the restart'));
    assert.equal(bodies(s, running).filter((b) => b.type === 'turnStarted').length, 1);
    await waitUntil(() => s.app.store.getSession(running)?.status === 'idle');

    const phone = await s.device();
    await phone.run('approvals.answer', { sessionId: asking, requestId, optionId: 'allow' });
    await waitForEvent(s.app, asking, (b) => b.type === 'message' && b.text === 'Approved: deploy');
    const answered = await waitForEvent(s.app, asking, turnEnded);
    assert.equal((answered.body as { outcome: string }).outcome, 'completed');

    // The agent is still there for the next message.
    await phone.run('sessions.send', { sessionId: running, messageId: newId('m-'), text: 'still with me?' });
    await waitForEvent(s.app, running, (b) => b.type === 'message' && b.text === 'You said: still with me?');
  } finally {
    await s.close();
  }
});

test('events from while the server was down are replayed in order', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ text: 'one' }, { sleep: 100 }, { text: 'two' }, { text: 'three' }]));
    await waitForEvent(s.app, id, (b) => b.type === 'message' && b.text === 'one');
    await s.stopForRestart();
    await new Promise((r) => setTimeout(r, 300));
    s = await startServer({ agentHosts: true, dir: s.dir });
    await waitForEvent(s.app, id, turnEnded);
    const texts = bodies(s, id).filter((b) => b.type === 'message').map((b) => (b as { text: string }).text);
    assert.deepEqual(texts, ['one', 'two', 'three']);
    const seqs = s.app.events.read(id, 0).map((e) => e.sequence);
    assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
  } finally {
    await s.close();
  }
});

test('events the agent sends while the server is stopping go to the next server, not the stopped one', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const expected = Array.from({ length: 40 }, (_, i) => `part ${i}`);
    const id = await create(s, script(expected.flatMap((text) => [{ text }, { sleep: 5 }])));
    await waitForEvent(s.app, id, (b) => b.type === 'message' && b.text === 'part 1');
    await s.stopForRestart();
    await new Promise((r) => setTimeout(r, 100));
    s = await startServer({ agentHosts: true, dir: s.dir });
    await waitForEvent(s.app, id, turnEnded);
    const texts = bodies(s, id).filter((b) => b.type === 'message').map((b) => (b as { text: string }).text);
    assert.deepEqual(texts, expected);
  } finally {
    await s.close();
  }
});

test('a session whose agent host died during the restart ends its turn and rests idle', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ approval: 'rm -rf build' }]));
    await waitForEvent(s.app, id, (b) => b.type === 'approvalRequested');
    s = await killHostAndRestart(s, id);
    assert.equal(s.app.store.getSession(id)?.status, 'idle');
    assert.ok(!existsSync(s.app.hosts!.socketPath(id)));
    const tail = bodies(s, id).slice(-3).map((b) => b.type);
    assert.deepEqual(tail, ['approvalResolved', 'notice', 'turnEnded']);
    assert.equal((bodies(s, id).at(-1) as { outcome: string }).outcome, 'interrupted');

    const phone = await s.device();
    await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: 'again' });
    await waitForEvent(s.app, id, (b) => b.type === 'message' && b.text === 'You said: again');
  } finally {
    await s.close();
  }
});

test('a session waiting on a question asked in plain text still waits after a restart', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const kept = await create(s, script([{ text: 'Shall I deploy it?' }]));
    const died = await create(s, script([{ text: 'Which branch?' }]));
    await waitUntil(() => s.app.store.getSession(kept)?.status === 'waiting' && s.app.store.getSession(died)?.status === 'waiting');
    s = await killHostAndRestart(s, died);
    assert.equal(s.app.store.getSession(kept)?.status, 'waiting', 'its agent kept running');
    assert.equal(s.app.store.getSession(died)?.status, 'waiting', 'its agent did not survive');
  } finally {
    await s.close();
  }
});

async function killHostAndRestart(s: TestServer, id: string): Promise<TestServer> {
  const pid = remote(s, id).hello!.pid;
  await s.stopForRestart();
  process.kill(pid, 'SIGKILL');
  await waitUntil(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
  return startServer({ agentHosts: true, dir: s.dir });
}

test('an agent that reports its session id late is resumed after its host dies in the first turn', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ text: 'working' }, { hang: true }]), 'fake-late-id');
    await waitForEvent(s.app, id, (b) => b.type === 'message' && b.text === 'working');
    const native = s.app.store.getSession(id)?.native?.id;
    assert.ok(native, 'the native id is saved before the first turn ends');
    s = await killHostAndRestart(s, id);

    const phone = await s.device();
    await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: 'again' });
    await waitForEvent(s.app, id, (b) => b.type === 'message' && b.text === 'You said: again');
    assert.equal(s.app.store.getSession(id)?.native?.id, native);
    assert.ok(!bodies(s, id).some((b) => b.type === 'notice' && /replayed/.test(b.text)));
  } finally {
    await s.close();
  }
});

test('a session whose agent session was lost replays its history to the new agent session, and says so', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ hang: true }]), 'fake-late-id');
    await waitUntil(() => s.app.runtime.isTurnActive(id));
    s = await killHostAndRestart(s, id);
    // As when the server stopped before the agent reported its id.
    s.app.store.updateSession(id, { native: null });

    const phone = await s.device();
    await phone.run('sessions.send', { sessionId: id, messageId: newId('m-'), text: 'again' });
    await waitForEvent(s.app, id, turnEnded);
    await waitUntil(() => bodies(s, id).filter((b) => b.type === 'turnEnded').length === 2);
    assert.ok(bodies(s, id).some((b) => b.type === 'notice' && b.level === 'warning' && /replayed/.test(b.text)));
    assert.equal(s.app.store.getSession(id)?.needsReplay, false);
  } finally {
    await s.close();
  }
});

test('what a session waits for survives a server restart', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ background: true, waitingFor: '2 subagents' }, { text: 'Waiting for them.' }]));
    await waitUntil(() => s.app.runtime.waitingFor(id) === '2 subagents');
    s = await restart(s);
    await waitUntil(() => s.app.runtime.waitingFor(id) === '2 subagents');
  } finally {
    await s.close();
  }
});

test('a CI wait survives a server restart and settling stops its host', async () => {
  let s = await startServer({ agentHosts: true });
  try {
    const id = await create(s, script([{ background: true, reason: 'ci' }, { text: 'Waiting for checks.' }]));
    await waitUntil(() => s.app.store.getSession(id)?.status === 'ci');
    s = await restart(s);
    await waitUntil(() => s.app.store.getSession(id)?.status === 'ci');
    const phone = await s.device();
    await phone.run('sessions.settle', { sessionId: id });
    assert.equal(s.app.store.getSession(id)?.status, 'settled');
    assert.ok(!existsSync(s.app.hosts!.socketPath(id)));
  } finally {
    await s.close();
  }
});
