// The Claude adapter's mapping of SDK messages to turns, fed directly without a Claude process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAgent } from '../src/agents/claude.ts';
import type { AgentHost } from '../src/agents/types.ts';
import type { EventBody, TurnOutcome } from '../src/generated/protocol.ts';

function fakeHost() {
  const events: EventBody[] = [];
  const ended: { outcome: TurnOutcome; error?: string }[] = [];
  const background: boolean[] = [];
  const host: AgentHost = {
    emit: (body) => void events.push(body),
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: (outcome, error) => void ended.push({ outcome, ...(error ? { error } : {}) }),
    backgroundWork: (active) => void background.push(active),
    exited: () => {},
    log: () => {},
  };
  return { host, events, ended, background };
}

const feed = (agent: ClaudeAgent, m: unknown) => (agent as unknown as { handle(m: unknown): void }).handle(m);

const assistant = (id: string, text: string) => ({
  type: 'assistant',
  message: { id, content: [{ type: 'text', text }] },
  parent_tool_use_id: null,
  uuid: `u-${id}`,
  session_id: 'native-1',
});

const result = (subtype = 'success') => ({ type: 'result', subtype, parent_tool_use_id: null, uuid: 'u-result', session_id: 'native-1' });

// Claude can start a turn without a prompt from Confidence, for example when a background task
// it started finishes. The turn must still end, or the session stays running and every later
// message is steered into a turn that never finishes.
test('a turn Claude starts by itself ends on its result', () => {
  const { host, events, ended } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, assistant('msg_1', 'The background task finished.'));
  feed(agent, result());
  assert.deepEqual(events.map((e) => e.type), ['message']);
  assert.deepEqual(ended, [{ outcome: 'completed' }]);
});

test('every self-started turn ends, and an earlier interrupt does not leak into the next one', async () => {
  const { host, ended } = fakeHost();
  const agent = new ClaudeAgent(host);
  await agent.interrupt();
  feed(agent, result('error_during_execution'));
  feed(agent, assistant('msg_2', 'Woke up again.'));
  feed(agent, result());
  feed(agent, assistant('msg_3', 'And once more.'));
  feed(agent, result('error_max_turns'));
  assert.deepEqual(ended, [{ outcome: 'interrupted' }, { outcome: 'completed' }, { outcome: 'failed', error: 'error_max_turns' }]);
});

const tasksChanged = (tasks: { task_id: string; ambient?: boolean }[]) => ({
  type: 'system',
  subtype: 'background_tasks_changed',
  tasks: tasks.map((t) => ({ task_type: 'local_bash', description: t.task_id, ...t })),
  uuid: 'u-tasks',
  session_id: 'native-1',
});

test('background work is reported on change, and ambient tasks do not count', () => {
  const { host, background } = fakeHost();
  const agent = new ClaudeAgent(host);
  feed(agent, tasksChanged([{ task_id: 'watch', ambient: true }]));
  feed(agent, tasksChanged([{ task_id: 'watch', ambient: true }, { task_id: 'checks' }]));
  feed(agent, tasksChanged([{ task_id: 'checks' }, { task_id: 'tests' }]));
  feed(agent, tasksChanged([]));
  assert.deepEqual(background, [true, false]);
});
