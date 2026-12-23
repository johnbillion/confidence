// Autolinks, small UI helpers, restored schedules and the build's import rewriting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autolinks } from '../src/app/ui/markdown.tsx';
import { daysLeft, mcpToolLabel } from '../src/app/ui/common.tsx';
import { plainTerminalText } from '../src/app/ui/terminal.tsx';
import { restoredChoice, type ScheduleChoice } from '../src/app/ui/schedule.tsx';
import { rewriteImports } from '../scripts/build.ts';

const day = 24 * 60 * 60 * 1000;

test('a restored schedule never runs at a past time', () => {
  const once: ScheduleChoice = { runAt: 1_000, every: 1, weekdays: [], repeat: 'newSession', timeZone: 'UTC' };
  assert.equal(restoredChoice(once, 1_000), once);
  assert.equal(restoredChoice(once, 1_001), null);
  const repeat: ScheduleChoice = { ...once, unit: 'day' };
  assert.deepEqual(restoredChoice(repeat, 2_000), { ...repeat, startNow: true });
});

test('autolinks link bare URLs and leave the rest', () => {
  assert.deepEqual(autolinks('See https://example.com/a?b=1 now'), [
    ['See ', null],
    ['https://example.com/a?b=1', 'https://example.com/a?b=1'],
    [' now', null],
  ]);
});

test('www URLs get https', () => {
  assert.deepEqual(autolinks('www.example.com'), [['www.example.com', 'https://www.example.com']]);
});

test('trailing punctuation is not part of the URL', () => {
  assert.deepEqual(autolinks('Go to http://example.com/path.'), [
    ['Go to ', null],
    ['http://example.com/path', 'http://example.com/path'],
    ['.', null],
  ]);
  assert.deepEqual(autolinks('(https://example.com/a),'), [
    ['(', null],
    ['https://example.com/a', 'https://example.com/a'],
    ['),', null],
  ]);
  assert.deepEqual(autolinks('https://example.com/wiki/A_(b)'), [['https://example.com/wiki/A_(b)', 'https://example.com/wiki/A_(b)']]);
});

test('a URL inside JSON stops at the quote, brace or escape', () => {
  assert.deepEqual(autolinks('{"url":"https://example.com/a"},{"b":"https://example.com/b\\n"}'), [
    ['{"url":"', null],
    ['https://example.com/a', 'https://example.com/a'],
    ['"},{"b":"', null],
    ['https://example.com/b', 'https://example.com/b'],
    ['\\n"}', null],
  ]);
});

test('text without URLs is one plain run', () => {
  assert.deepEqual(autolinks('no links: http:// or www.'), [['no links: http:// or www.', null]]);
});

test('days left rounds up', () => {
  assert.equal(daysLeft(undefined, 0), '');
  assert.equal(daysLeft(30 * day, 0), '30 days left');
  assert.equal(daysLeft(day + 1, 0), '2 days left');
  assert.equal(daysLeft(day, 0), '1 day left');
  assert.equal(daysLeft(0, 5), 'Deleted today');
});

test('terminal text drops escape codes', () => {
  assert.equal(plainTerminalText('\u001B[32mok\u001B[0m\r\nnext'), 'ok\nnext');
  assert.equal(plainTerminalText('\u001B]0;tab\u0007title gone'), 'title gone');
});

test("an MCP tool's name splits into the server's first word and the rest, with underscores as spaces", () => {
  assert.deepEqual(mcpToolLabel('mcp__confidence_session__wait_for_tasks'), ['confidence', ' session: wait for tasks']);
  assert.deepEqual(mcpToolLabel('mcp__github__create_issue'), ['github', ': create issue']);
  assert.equal(mcpToolLabel('Bash'), null);
  assert.equal(mcpToolLabel('mcp__broken'), null);
});

test('the build points bare preact and uqr imports at the served files', () => {
  assert.equal(
    rewriteImports(`import { h } from "preact";\nimport{useState as u}from"preact/hooks";\nimport { jsx } from 'preact/jsx-runtime';\nimport { encode } from "uqr";\nimport x from "./preact.js";\nconst s = "from preact";`),
    `import { h } from "/vendor/preact.mjs";\nimport{useState as u}from"/vendor/preact-hooks.mjs";\nimport { jsx } from '/vendor/preact-jsx-runtime.mjs';\nimport { encode } from "/vendor/uqr.mjs";\nimport x from "./preact.js";\nconst s = "from preact";`,
  );
});

test('usage reset choices survive a restored draft and send only their reset condition', async () => {
  const { choiceInput, describeChoice } = await import('../src/app/ui/schedule.tsx');
  const choice: ScheduleChoice = { runAt: 1, every: 1, weekdays: [], repeat: 'newSession', timeZone: 'UTC', afterUsageReset: 'weekly' };
  assert.equal(restoredChoice(choice, 2000), choice);
  assert.deepEqual(choiceInput(choice), { afterUsageReset: 'weekly', repeat: 'newSession' });
  assert.match(describeChoice(choice), /weekly usage limit resets/);
});
