import { test } from 'node:test';
import assert from 'node:assert/strict';
import { titleFromPrompt } from '../src/util.ts';

test('a title from the first prompt keeps a long first line for the client to truncate', () => {
  const line = 'in a worktree from trunk, open a PR to implement the thing we talked about earlier today';
  assert.equal(titleFromPrompt(`${line}\n\nMore detail.`), line);
});

test('a title from a very long first prompt is cut at a word boundary', () => {
  const title = titleFromPrompt('word '.repeat(100));
  assert.ok(title.length <= 201);
  assert.ok(title.endsWith('word…'));
});

test('a title from a blank first line uses the next line', () => {
  assert.equal(titleFromPrompt('\n  \nFix the build'), 'Fix the build');
});
