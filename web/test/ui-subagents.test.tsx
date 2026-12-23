// Subagents in the chat: the row of the call that started one shows its status, details and result,
// and opening its activity reads what it did and keeps up with it.
import { fireEvent, screen, within } from './ui.tsx';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Subagent } from '../src/core/protocol.ts';
import { duration, subagentFacts } from '../src/core/subagents.ts';
import { allTestIds, byTestId, eventually, gone, run, settle, type, type Launched } from './ui.tsx';

const START = Date.now() - 180_000;
const running: Subagent = { id: 'sub', toolCallId: 'call', description: 'Check the docs', agentType: 'Explore', background: true, status: 'running', startedAt: START };

async function openSession(t: Launched) {
  await eventually(() => byTestId('new-session'));
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', 'hi');
  fireEvent.click(byTestId('send'));
  await eventually(() => screen.getByText('You said: hi'));
  const sessionId = [...t.server.sessions.keys()][0]!;
  t.server.emit(sessionId, { type: 'toolCall', itemId: 'call', name: 'Agent', title: 'Check the docs' });
  t.server.emit(sessionId, { type: 'toolResult', itemId: 'call', output: 'Async agent launched' });
  await eventually(() => byTestId('activity'));
  return sessionId;
}

function openDetails(el: HTMLElement) {
  (el as HTMLDetailsElement).open = true;
  fireEvent(el, new Event('toggle'));
}

const reads = (t: Launched, op: string) => t.server.ran.filter((c) => c.op === op);
const status = () => byTestId('subagent-status').textContent;

await run("a subagent's row shows its own status and result in place of the launch message", async (t) => {
  const sessionId = await openSession(t);
  assert.equal(byTestId('activity-text').textContent, 'Started 1 subagent');
  assert.ok(byTestId('tool').textContent?.includes('Async agent launched'), 'a plain tool row until the server lists it');

  t.server.setSubagent(sessionId, running);
  await eventually(() => assert.equal(status(), 'Running'));
  gone('tool');
  assert.ok(byTestId('subagent').querySelector('.spinner'));
  assert.ok(!byTestId('subagent').textContent?.includes('Async agent launched'));
  assert.match(byTestId('subagent-facts').textContent!, /^Explore · In the background · Started today/);

  t.server.setSubagent(sessionId, { ...running, status: 'completed', model: 'claude-x', endedAt: START + 180_000, result: 'All **good**' });
  await eventually(() => assert.equal(status(), 'Completed'));
  assert.match(byTestId('subagent-facts').textContent!, /claude-x.*Finished .*after 3 minutes$/);
  assert.equal(byTestId('subagent-result').querySelector('strong')?.textContent, 'good');
});

await run('a subagent that failed says why', async (t) => {
  const sessionId = await openSession(t);
  t.server.setSubagent(sessionId, { ...running, status: 'failed', endedAt: START + 1000, error: 'Out of tokens' });
  await eventually(() => assert.equal(status(), 'Failed'));
  assert.ok(byTestId('subagent').textContent?.includes('Out of tokens'));
});

await run("a subagent's activity is read when it is opened, in pages, and followed", async (t) => {
  const sessionId = await openSession(t);
  t.server.subagentPage = 2;
  t.server.setSubagent(sessionId, running);
  t.server.emitSubagent(
    sessionId,
    'sub',
    { type: 'userMessage', messageId: 'p', text: 'Read them all' },
    { type: 'toolCall', itemId: 'r1', name: 'Read', title: 'a.md' },
    { type: 'toolResult', itemId: 'r1', output: 'text' },
  );
  await eventually(() => byTestId('subagent'));
  await settle();
  assert.equal(reads(t, 'sessions.subagentEvents').length, 0);

  openDetails(byTestId('subagent-activity'));
  const activity = await eventually(() => {
    const a = within(byTestId('subagent-activity'));
    assert.ok(a.getByTestId('tool').textContent?.includes('a.md'));
    return a;
  });
  assert.ok(activity.getByTestId('subagent-prompt').textContent?.includes('Read them all'));
  await eventually(() => assert.deepEqual(reads(t, 'sessions.subagentEvents').map((c) => (c.input as { afterSequence: number }).afterSequence), [0, 2]));

  const lists = reads(t, 'sessions.list').length;
  t.server.emitSubagent(sessionId, 'sub', { type: 'message', itemId: 'm', text: 'Halfway' }, { type: 'message', itemId: 'end', text: 'Done' });
  await eventually(() => assert.equal(allTestIds('subagent-message').length, 2));
  assert.equal(reads(t, 'sessions.list').length, lists, 'the session list is left alone');
  t.server.setSubagent(sessionId, { ...running, status: 'completed', endedAt: START + 5000, result: 'Done' });
  // The final reply shows once, as the result.
  await eventually(() => assert.deepEqual(allTestIds('subagent-message').map((e) => e.textContent), ['Halfway']));
});

await run('a subagent started by a subagent shows inside its activity', async (t) => {
  const sessionId = await openSession(t);
  t.server.setSubagent(sessionId, running);
  t.server.setSubagent(sessionId, { ...running, id: 'inner', parentId: 'sub', toolCallId: 'inner-call', description: 'Look deeper' });
  t.server.emitSubagent(sessionId, 'sub', { type: 'toolCall', itemId: 'inner-call', name: 'Agent', title: 'Look deeper' });
  openDetails(await eventually(() => byTestId('subagent-activity')));
  await eventually(() => assert.ok(within(allTestIds('subagent-activity')[0]!).getByTestId('subagent').textContent?.includes('Look deeper')));
});

await run('subagents and an open activity are read again after a reconnect', async (t) => {
  const sessionId = await openSession(t);
  t.server.setSubagent(sessionId, running);
  t.server.emitSubagent(sessionId, 'sub', { type: 'message', itemId: 'm1', text: 'One' });
  openDetails(await eventually(() => byTestId('subagent-activity')));
  await eventually(() => assert.equal(allTestIds('subagent-message').length, 1));
  t.server.cutAll();
  t.server.emitSubagent(sessionId, 'sub', { type: 'message', itemId: 'm2', text: 'Two' });
  t.server.setSubagent(sessionId, { ...running, status: 'stopped', endedAt: START + 1000 });
  await eventually(() => assert.deepEqual([status(), ...allTestIds('subagent-message').map((e) => e.textContent)], ['Stopped', 'One', 'Two']), 10_000);
});

test('durations are rounded to what is worth knowing', () => {
  assert.deepEqual([200, 45_000, 60_000, 180_000, 3_600_000, 3_900_000].map(duration), ['1 second', '45 seconds', '1 minute', '3 minutes', '1 hour', '1 hour 5 minutes']);
});

test('a running subagent has no end', () => {
  assert.deepEqual(subagentFacts({ ...running, background: false }, (id) => id, () => 'then'), ['Explore', 'Started then']);
});
