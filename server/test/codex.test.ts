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

test('after the first turn a side thread on a small model writes the title, saved with thread/name/set', async () => {
  const titles: string[] = [];
  const host = {
    emit: () => {},
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: () => {},
    backgroundWork: () => {},
    titled: (t: string) => void titles.push(t),
    exited: () => {},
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
  Object.assign(agent, { rpc, threadId: 'main', cwd: '/code/x', config: { agent: 'codex', permissions: 'ask' } });

  await agent.startTurn('the login form fails', 'm-1');
  notify('item/completed', { threadId: 'main', turnId: 't-1', item: { type: 'agentMessage', id: 'i-1', text: 'Fixed the form.' } });
  notify('turn/completed', { threadId: 'main', turn: { id: 't-1', status: 'completed' } });
  const deadline = Date.now() + 2000;
  while (!titles.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));

  assert.deepEqual(titles, ['Fix the login bug']);
  const side = calls.find((c) => c.method === 'thread/start')!.params;
  assert.equal(side.model, 'gpt-mini');
  assert.equal(side.ephemeral, true);
  assert.equal(side.sandbox, 'read-only');
  assert.equal(calls.find((c) => c.method === 'turn/start' && c.params.threadId === 'side-1')!.params.effort, 'low');
  assert.match(calls.find((c) => c.method === 'turn/start' && c.params.threadId === 'side-1')!.params.input[0].text, /the login form fails[\s\S]*Fixed the form/);
  assert.deepEqual(calls.find((c) => c.method === 'thread/name/set')!.params, { threadId: 'main', name: 'Fix the login bug' });

  // Only the first turn is titled.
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
    log: () => {},
  } satisfies AgentHost;
  const agent = new CodexAgent(host);
  (agent as unknown as { onNotification(m: string, p: unknown): void }).onNotification('item/started', {
    turnId: 't-1',
    item: { type: 'mcpToolCall', id: 'i-1', server: 'confidence_session', tool: 'wait_for_tasks', arguments: {} },
  });
  assert.deepEqual(events.map((e) => e.type === 'toolCall' && e.name), ['mcp__confidence_session__wait_for_tasks']);
});
