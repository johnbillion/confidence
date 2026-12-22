import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endingQuestion, lastReply } from '../src/questions.ts';
import type { EventBody, StoredEvent } from '../src/generated/protocol.ts';

test('a reply that ends with a question', () => {
  assert.equal(endingQuestion('Both PRs are open. Install the #52 build on your phone and restart the server on that branch now?'), 'Install the #52 build on your phone and restart the server on that branch now?');
  assert.equal(endingQuestion('Done.\n\nWhich do you want?\n'), 'Which do you want?');
  assert.equal(endingQuestion('**Should I merge it?**'), 'Should I merge it?');
  assert.equal(endingQuestion('> Ready to go?'), 'Ready to go?');
  assert.equal(endingQuestion('Shall I go on (yes/no?)'), 'Shall I go on (yes/no?)');
  assert.equal(endingQuestion('You said "ship it?"'), 'You said "ship it?"');
});

test('a question followed by a list of choices', () => {
  const reply = 'I asked an either-or question. Which one?\n\n1. **Install now:** put the build on the phone.\n2. **Wait:** do nothing until you merge.';
  assert.equal(endingQuestion(reply), 'Which one?');
  assert.equal(endingQuestion('Pick a name:\n\n- alpha\n- beta'), undefined, 'a list after a statement is not a question');
});

test('replies that ask nothing', () => {
  assert.equal(endingQuestion('All tests pass.'), undefined);
  assert.equal(endingQuestion('Why did it fail? The cache was stale, so I cleared it.'), undefined, 'a question answered later in the reply');
  assert.equal(endingQuestion('Here is the fix:\n\n```js\nconst ok = a ?? b ? 1 : 2; // why?\n```'), undefined, 'a question mark in code');
  assert.equal(endingQuestion(''), undefined);
});

test('a long question is cut short', () => {
  const q = endingQuestion(`${'word '.repeat(60)}ok?`)!;
  assert.equal(q.length, 200);
  assert.ok(q.endsWith('…'));
});

const event = (sequence: number, body: EventBody): StoredEvent => ({ sessionId: 's-1', sequence, at: sequence, body });

test('the last reply is the final message of the latest turn', () => {
  const events = [
    event(1, { type: 'turnStarted', turnId: 't-1' }),
    event(2, { type: 'message', itemId: 'm-1', text: 'Old question?' }),
    event(3, { type: 'turnEnded', turnId: 't-1', outcome: 'completed' }),
    event(4, { type: 'turnStarted', turnId: 't-2' }),
    event(5, { type: 'message', itemId: 'm-2', text: 'Looking.' }),
    event(6, { type: 'toolCall', itemId: 'tool-1', name: 'Bash' }),
    event(7, { type: 'textDelta', itemId: 'm-3', delta: 'Shall I ' }),
    event(8, { type: 'textDelta', itemId: 'm-3', delta: 'go on?' }),
    event(9, { type: 'turnEnded', turnId: 't-2', outcome: 'completed' }),
  ];
  assert.equal(lastReply(events), 'Shall I go on?');
  assert.equal(lastReply(events.slice(3, 6)), 'Looking.');
  assert.equal(lastReply([event(1, { type: 'turnStarted', turnId: 't-3' })]), undefined);
});
