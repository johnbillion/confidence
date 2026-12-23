// The Codex adapter's thread titles, with a fake app-server in place of the codex process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CodexAgent, cleanTitle } from '../src/agents/codex.ts';
import type { AgentHost } from '../src/agents/types.ts';
import type { EventBody } from '../src/generated/protocol.ts';

test('cleanTitle keeps the first line without quotes, labels or a full stop', () => {
  assert.equal(cleanTitle('"Fix the login bug."'), 'Fix the login bug');
  assert.equal(cleanTitle('\nTitle: Add dark mode\nSecond line'), 'Add dark mode');
  assert.equal(cleanTitle('**Speed up tests**'), 'Speed up tests');
  assert.equal(cleanTitle('   '), '');
});

test('a side thread writes the title before the first response, saved with thread/name/set', async () => {
  const titles: string[] = [];
  let ended = 0;
  const host = {
    emit: () => {},
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: () => { ended++; },
    backgroundWork: () => {},
    titled: (t: string) => void titles.push(t),
    exited: () => {},
    subagent: () => {},
    subagentEvent: () => {},
    log: () => {},
  } satisfies AgentHost;
  const agent = new CodexAgent(host);
  const notify = (method: string, params: unknown) => (agent as unknown as { onNotification(m: string, p: unknown): void }).onNotification(method, params);
  const calls: { method: string; params: any }[] = [];
  const rpc = {
    request: async (method: string, params: any) => {
      calls.push({ method, params });
      switch (method) {
        case 'model/list':
          return { data: [{ model: 'gpt-big', displayName: 'Big', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }, { model: 'gpt-mini', displayName: 'Mini', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'low' }] }] };
        case 'thread/start':
          return { thread: { id: 'side-1' } };
        case 'turn/start':
          if (params.threadId === 'side-1') {
            setTimeout(() => {
              notify('item/completed', { threadId: 'side-1', turnId: 't-s', item: { type: 'agentMessage', id: 'i-s', text: '"Fix the login bug."' } });
              notify('turn/completed', { threadId: 'side-1', turn: { id: 't-s', status: 'completed' } });
            }, 1);
          }
          return { turn: { id: 't-1' } };
        default:
          return {};
      }
    },
  };
  Object.assign(agent, { rpc, threadId: 'main', cwd: '/code/x', config: { agent: 'codex' } });

  await agent.startTurn('the login form fails', 'm-1');
  const deadline = Date.now() + 2000;
  while (!titles.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));

  assert.deepEqual(titles, ['Fix the login bug']);
  assert.equal(ended, 0, 'titling does not end the main turn');
  const side = calls.find((c) => c.method === 'thread/start')!.params;
  assert.equal(side.model, 'gpt-mini');
  assert.equal(side.ephemeral, true);
  assert.equal(side.sandbox, 'read-only');
  assert.equal(calls.find((c) => c.method === 'turn/start' && c.params.threadId === 'side-1')!.params.effort, 'low');
  assert.match(calls.find((c) => c.method === 'turn/start' && c.params.threadId === 'side-1')!.params.input[0].text, /the login form fails/);
  assert.deepEqual(calls.find((c) => c.method === 'thread/name/set')!.params, { threadId: 'main', name: 'Fix the login bug' });

  // Only the first turn is titled.
  notify('turn/completed', { threadId: 'main', turn: { id: 't-1', status: 'completed' } });
  await agent.startTurn('also fix logout', 'm-2');
  notify('turn/completed', { threadId: 'main', turn: { id: 't-2', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.filter((c) => c.method === 'thread/name/set').length, 1);
});

test('an MCP tool call is named as Claude names them, so the clients show it the same way', () => {
  const events: EventBody[] = [];
  const host = {
    emit: (e: EventBody) => void events.push(e),
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: () => {},
    backgroundWork: () => {},
    titled: () => {},
    exited: () => {},
    subagent: () => {},
    subagentEvent: () => {},
    log: () => {},
  } satisfies AgentHost;
  const agent = new CodexAgent(host);
  (agent as unknown as { onNotification(m: string, p: unknown): void }).onNotification('item/started', {
    turnId: 't-1',
    item: { type: 'mcpToolCall', id: 'i-1', server: 'confidence_session', tool: 'wait_for_tasks', arguments: {} },
  });
  assert.deepEqual(events.map((e) => e.type === 'toolCall' && e.name), ['mcp__confidence_session__wait_for_tasks']);
});

test('an error that ends the turn shows once, as the failed turn, not also as a notice', () => {
  const events: EventBody[] = [];
  const ended: [string, string | undefined][] = [];
  const host = {
    emit: (e: EventBody) => void events.push(e),
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: (outcome: string, error?: string) => void ended.push([outcome, error]),
    backgroundWork: () => {},
    titled: () => {},
    exited: () => {},
    subagent: () => {},
    subagentEvent: () => {},
    log: () => {},
  } satisfies AgentHost;
  const agent = new CodexAgent(host);
  const notify = (method: string, params: unknown) => (agent as unknown as { onNotification(m: string, p: unknown): void }).onNotification(method, params);
  const cap = 'You hit your spend cap set by the owner of your workspace.';

  notify('error', { turnId: 't-1', error: { message: 'Reconnecting 1/5' }, willRetry: true });
  notify('error', { turnId: 't-1', error: { message: cap }, willRetry: false });
  notify('turn/completed', { turn: { id: 't-1', status: 'failed', error: { message: cap } } });
  assert.deepEqual(events, [{ type: 'notice', level: 'error', text: 'Reconnecting 1/5' }]);
  assert.deepEqual(ended, [['failed', cap]]);

  // A failed turn without its own message takes the held one.
  events.length = 0;
  ended.length = 0;
  notify('error', { turnId: 't-2', error: { message: cap }, willRetry: false });
  notify('turn/completed', { turn: { id: 't-2', status: 'failed' } });
  assert.deepEqual(events, []);
  assert.deepEqual(ended, [['failed', cap]]);
});

test('a turn Codex ends for usage reports the exhausted window from its latest rate limits', () => {
  const ended: [string, string | undefined, unknown][] = [];
  const host = {
    emit: () => {},
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: (outcome: string, error?: string, usageLimit?: unknown) => void ended.push([outcome, error, usageLimit]),
    backgroundWork: () => {},
    titled: () => {},
    exited: () => {},
    subagent: () => {},
    subagentEvent: () => {},
    log: () => {},
  } satisfies AgentHost;
  const agent = new CodexAgent(host);
  const notify = (method: string, params: unknown) => (agent as unknown as { onNotification(m: string, p: unknown): void }).onNotification(method, params);
  const message = "You've hit your usage limit.";

  notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1000 }, secondary: { usedPercent: 40, windowDurationMins: 10080, resetsAt: 9000 } } });
  // A sparse update keeps the windows it leaves out; another bucket's update is ignored.
  notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', primary: null, secondary: { usedPercent: 41, windowDurationMins: 10080, resetsAt: 9000 } } });
  notify('account/rateLimits/updated', { rateLimits: { limitId: 'other', primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 5 } } });
  notify('error', { turnId: 't-1', error: { message, codexErrorInfo: 'usageLimitExceeded' }, willRetry: false });
  notify('turn/completed', { turn: { id: 't-1', status: 'failed', error: { message, codexErrorInfo: 'usageLimitExceeded' } } });
  assert.deepEqual(ended, [['failed', message, { period: 'periodic', resetsAt: 1000000 }]]);

  // Another failure is not a usage limit.
  notify('turn/completed', { turn: { id: 't-2', status: 'failed', error: { message: 'boom', codexErrorInfo: 'serverOverloaded' } } });
  assert.deepEqual(ended.at(-1), ['failed', 'boom', undefined]);
});

test('steering when Codex has no active turn starts a new turn with the message', async () => {
  const host = {
    emit: () => {},
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: () => {},
    backgroundWork: () => {},
    titled: () => {},
    exited: () => {},
    subagent: () => {},
    subagentEvent: () => {},
    log: () => {},
  } satisfies AgentHost;
  const agent = new CodexAgent(host);
  const calls: { method: string; params: any }[] = [];
  const rpc = {
    request: async (method: string, params: any) => {
      calls.push({ method, params });
      if (method === 'turn/steer') throw new Error('turn/steer: no active turn to steer');
      return { turn: { id: 't-2' } };
    },
  };
  Object.assign(agent, { rpc, threadId: 'main', turnId: 't-1', titling: true, config: { agent: 'codex' } });

  await agent.steer('carry on', 'm-2');
  assert.deepEqual(calls.map((c) => c.method), ['turn/steer', 'turn/start']);
  assert.equal(calls[1].params.input[0].text, 'carry on');
  assert.equal(calls[1].params.clientUserMessageId, 'm-2');

  rpc.request = async (method: string) => {
    throw new Error(`${method}: Invalid request`);
  };
  await assert.rejects(agent.steer('again', 'm-3'), /Invalid request/);
});
