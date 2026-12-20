// The Claude adapter's mapping of SDK messages to turns, fed directly without a Claude process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClaudeAgent } from '../src/agents/claude.ts';
import type { AgentHost } from '../src/agents/types.ts';
import type { EventBody, TurnOutcome } from '../src/generated/protocol.ts';

function fakeHost() {
  const events: EventBody[] = [];
  const ended: { outcome: TurnOutcome; error?: string }[] = [];
  const host: AgentHost = {
    emit: (body) => void events.push(body),
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: (outcome, error) => void ended.push({ outcome, ...(error ? { error } : {}) }),
    exited: () => {},
    log: () => {},
  };
  return { host, events, ended };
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
