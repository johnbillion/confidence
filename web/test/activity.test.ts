// Grouping the agent's activity between messages into one chat entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupActivity, type ActivityGroup } from '../src/core/activity.ts';
import type { EventBody, StoredEvent } from '../src/core/protocol.ts';
import { buildSessionView } from '../src/core/session-view.ts';
import type { OutboxItem } from '../src/core/stores.ts';

const started: EventBody = { type: 'turnStarted', turnId: 't' };
const message = (itemId: string, text = itemId): EventBody => ({ type: 'message', itemId, text });
const thinking = (itemId: string): EventBody => ({ type: 'reasoning', itemId, text: 'hmm' });
const call = (itemId: string, name: string, title?: string): EventBody => ({ type: 'toolCall', itemId, name, ...(title ? { title } : {}) });
const result = (itemId: string, isError = false): EventBody => ({ type: 'toolResult', itemId, ...(isError ? { isError } : {}) });
const changed = (itemId: string, ...paths: string[]): EventBody => ({ type: 'fileChange', itemId, changes: paths.map((path) => ({ path, kind: 'update' as const })) });

function entries(bodies: EventBody[], outbox: OutboxItem[] = []) {
  const events: StoredEvent[] = bodies.map((body, i) => ({ sessionId: 's', sequence: i + 1, at: i + 1, body }));
  const view = buildSessionView(events, outbox, 's');
  return groupActivity(view.items, view.turnRunning);
}

const groups = (...args: Parameters<typeof entries>) => entries(...args).filter((e): e is ActivityGroup => e.kind === 'activity');
const summary = (...bodies: EventBody[]) => groups(bodies)[0]?.summary;

test('activity: messages, approvals and notices end a group', () => {
  const kinds = entries([
    thinking('r1'),
    call('a', 'Read', 'a.ts'),
    message('m1'),
    call('b', 'Bash', 'ls'),
    { type: 'approvalRequested', requestId: 'q', kind: 'command', title: 'rm', options: [] },
    call('c', 'Bash', 'ls'),
    { type: 'notice', level: 'info', text: 'note' },
    call('d', 'Bash', 'ls'),
    { type: 'userMessage', messageId: 'u', text: 'hi' },
    thinking('r2'),
  ]).map((e) => e.kind);
  assert.deepEqual(kinds, ['activity', 'assistant', 'activity', 'approval', 'activity', 'notice', 'activity', 'user', 'activity']);
});

test('activity: the summary counts every subagent started, even with the same description', () => {
  assert.equal(summary(call('a', 'Agent', 'Look'), call('b', 'Agent', 'Look'), call('c', 'Skill')), 'Started 2 subagents, used 1 other tool');
});

test('activity: a blank agent message is left out and does not split a group', () => {
  const all = entries([call('a', 'Read', 'a.ts'), message('blank', '\n '), call('b', 'Read', 'b.ts')]);
  assert.deepEqual(all.map((e) => e.kind), ['activity']);
});

test('activity: the summary counts each file once', () => {
  assert.equal(
    summary(
      call('a', 'Read', 'a.ts'),
      call('b', 'Read', 'a.ts'),
      call('c', 'Read', 'b.ts'),
      call('d', 'Edit', 'a.ts'),
      changed('d:files', 'a.ts'),
      call('e', 'Write', 'a.ts'),
      changed('e:files', 'a.ts'),
    ),
    'Read 2 files, edited 1 file',
  );
});

test("activity: the summary knows each agent's tool names", () => {
  assert.equal(summary(call('a', 'command', 'ls'), changed('f', 'a.ts', 'b.ts'), call('w', 'webSearch', 'cats')), 'Edited 2 files, ran 1 command, ran 1 search');
  assert.equal(summary(call('a', 'read', 'a.ts'), call('b', 'execute', 'ls'), call('c', 'fetch', 'x')), 'Read 1 file, ran 1 command, fetched 1 page');
  assert.equal(summary(call('a', 'mcp__x__y'), call('b', 'mcp__x__y')), 'Used 1 tool');
  assert.equal(summary(call('a', 'Bash', 'ls'), call('b', 'constructor')), 'Ran 1 command, used 1 other tool');
  assert.equal(summary(thinking('r')), 'Thought');
  assert.equal(summary({ type: 'plan', entries: [] }), 'Updated the plan');
});

test('activity: only the latest plan is kept, and the key stays the same as the group grows', () => {
  const plan = (status: 'pending' | 'completed'): EventBody => ({ type: 'plan', entries: [{ text: 'One', status }, { text: 'Two', status: 'pending' }] });
  const before = groups([plan('pending')])[0]!;
  const after = groups([plan('pending'), call('a', 'Bash', 'ls'), plan('completed')])[0]!;
  assert.equal(after.key, before.key);
  assert.deepEqual(after.items.map((i) => i.kind), ['tool', 'plan']);
  assert.deepEqual(after.plan, { done: 1, total: 2 });
});

test('activity: failures are counted and tool result images collected', () => {
  const image = { id: 'i', name: 'shot.png', mimeType: 'image/png', size: 1, path: '/shot.png' };
  const [g] = groups([call('a', 'Bash', 'x'), result('a', true), call('b', 'imageView'), { type: 'toolResult', itemId: 'b', images: [image] }]);
  assert.equal(g!.failed, 1);
  assert.deepEqual(g!.media.map((m) => m.id), ['i']);
});

test('activity: a working group names the running call, else thinking, until something follows it', () => {
  const working = (bodies: EventBody[], outbox?: OutboxItem[]) => groups(bodies, outbox).map((g) => (typeof g.working === 'object' ? g.working.title : g.working));
  assert.deepEqual(working([started, thinking('r')]), ['thinking']);
  assert.deepEqual(working([started, thinking('r'), call('a', 'Bash', 'ls')]), ['ls']);
  assert.deepEqual(working([started, call('a', 'Bash', 'ls'), result('a')]), ['thinking']);
  assert.deepEqual(working([started, call('a', 'Bash', 'ls'), result('a'), message('m')]), [undefined]);
  assert.deepEqual(working([started, call('a', 'Bash', 'ls'), { type: 'turnEnded', turnId: 't', outcome: 'interrupted' }]), [undefined]);
  const queued: OutboxItem = { commandId: 'c', serverKey: 'k', lane: 's', op: 'sessions.send', input: { sessionId: 's', messageId: 'm', text: 'next' }, status: 'queued', createdAt: 9, order: 1 };
  assert.deepEqual(working([started, thinking('r')], [queued]), ['thinking']);
});
