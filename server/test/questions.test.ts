import { test } from 'node:test';
import assert from 'node:assert/strict';
import { approvalText, endingQuestion, lastReply, quickReply } from '../src/questions.ts';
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
  const q = endingQuestion(`${'word '.repeat(80)}ok?`)!;
  assert.equal(q.length, 300);
  assert.ok(q.endsWith('…'));
});

test("an approval's notification text is the question the agent asked with its tool", () => {
  assert.equal(approvalText({ title: 'Claude has a question', questions: [{ prompt: 'Which  database\nshould I use?' }] }), 'Which database should I use?');
  assert.equal(approvalText({ title: 'Claude has a question', questions: [{ prompt: 'Which database?' }, { prompt: 'Which port?' }, { prompt: 'Which host?' }] }), 'Which database? (and 2 more)');
  assert.equal(approvalText({ title: 'rm -rf build' }), 'rm -rf build', 'a permission request keeps its title');
  assert.equal(approvalText({ title: 'Claude has a question', questions: [{ prompt: '  ' }] }), 'Claude has a question');
  const long = approvalText({ title: 'Claude has a question', questions: [{ prompt: `${'word '.repeat(80)}?` }, { prompt: 'Next?' }] });
  assert.equal(long.length, 300);
  assert.ok(long.endsWith('… (and 1 more)'));
});

test('a question with one pick from at most three short choices can be answered from its notification', () => {
  const options = [{ id: 'answer', label: 'Send', kind: 'allow' }, { id: 'skip', label: 'Skip', kind: 'deny' }];
  const q = (more: object = {}) => ({ id: 'q1', prompt: 'Which database?', choices: ['SQLite', 'Postgres'], ...more });
  assert.deepEqual(quickReply('a-1', { options, questions: [q()] }), { requestId: 'a-1', optionId: 'answer', questionId: 'q1', choices: ['SQLite', 'Postgres'] });
  assert.ok(quickReply('a-1', { options, questions: [q({ choices: ['A', 'B', 'C'] })] }));
  assert.ok(quickReply('a-1', { options, questions: [q({ choices: ['x'.repeat(20)] })] }));
  assert.equal(quickReply('a-1', { options, questions: [q({ choices: ['A', 'B', 'C', 'D'] })] }), undefined, 'more than three choices');
  assert.equal(quickReply('a-1', { options, questions: [q({ choices: ['A', 'x'.repeat(21)] })] }), undefined, 'a choice too long for its button');
  assert.equal(quickReply('a-1', { options, questions: [q({ multiSelect: true })] }), undefined, 'more than one choice');
  assert.equal(quickReply('a-1', { options, questions: [q(), q({ id: 'q2' })] }), undefined, 'several questions');
  assert.equal(quickReply('a-1', { options, questions: [q({ choices: [] })] }), undefined, 'a typed answer');
  assert.equal(quickReply('a-1', { options, questions: [q({ choices: undefined })] }), undefined, 'a typed answer');
  assert.equal(quickReply('a-1', { options }), undefined, 'a permission request');
  assert.equal(quickReply('a-1', { options: [options[1]!], questions: [q()] }), undefined, 'no option sends the answer');
});

const event = (sequence: number, body: EventBody): StoredEvent =>({ sessionId: 's-1', sequence, at: sequence, body });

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
