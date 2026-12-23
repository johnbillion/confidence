import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentUpdates, compareVersions, findOnPath, parseVersion, run, type AgentUpdater } from '../src/agent-updates.ts';

/** An updater whose versions and update result the test sets. */
function fakeUpdater(o: { installed?: string; latest?: string; fail?: string; installs?: string }) {
  let release: () => void = () => {};
  const u = {
    installed: o.installed,
    latest: o.latest,
    checkError: undefined as string | undefined,
    updates: 0,
    gate: Promise.resolve(),
    hold() { this.gate = new Promise<void>((r) => (release = r)); },
    release: () => release(),
    updater: {} as AgentUpdater,
  };
  u.updater = {
    installed: async () => u.installed,
    latest: async () => {
      if (u.checkError) throw new Error(u.checkError);
      return u.latest;
    },
    update: async () => {
      u.updates++;
      await u.gate;
      if (o.fail) throw new Error(o.fail);
      if (o.installs) u.installed = o.installs;
    },
  };
  return u;
}

function updates(updaters: Record<string, AgentUpdater>, agentIds = Object.keys(updaters)) {
  let changes = 0;
  const u = new AgentUpdates({ updaters: new Map(Object.entries(updaters)), agentIds: () => agentIds, changed: () => changes++ });
  return { u, changes: () => changes };
}

test('reads versions out of CLI output and compares them', () => {
  assert.equal(parseVersion('2.1.353 (Claude Code)'), '2.1.353');
  assert.equal(parseVersion('codex-cli 0.178.0'), '0.178.0');
  assert.equal(parseVersion('rust-v0.180.0-alpha.2'), '0.180.0-alpha.2');
  assert.equal(parseVersion('no version'), undefined);
  assert.equal(compareVersions('2.1.353', '2.1.357'), -1);
  assert.equal(compareVersions('2.1.10', '2.1.9'), 1);
  assert.equal(compareVersions('0.180.0', '0.180.0'), 0);
  assert.equal(compareVersions('0.180.0-alpha.1', '0.180.0'), -1);
  assert.equal(compareVersions('0.180.0', '0.180.0-alpha.1'), 1);
});

test('the check shows a newer version and hides it once up to date', async () => {
  const a = fakeUpdater({ installed: '1.0.0', latest: '1.1.0' });
  const { u, changes } = updates({ codex: a.updater });
  await u.checkAll();
  assert.deepEqual(u.status('codex'), { installed: '1.0.0', latest: '1.1.0', state: 'available' });
  assert.equal(changes(), 1);
  await u.checkAll();
  assert.equal(changes(), 1, 'an unchanged result tells no one');
  a.installed = '1.1.0';
  await u.checkAll();
  assert.equal(u.status('codex'), undefined);
  assert.equal(changes(), 2);
});

test('nothing shows for an agent that is not installed, is newer, or is not run by this server', async () => {
  const missing = fakeUpdater({ latest: '1.1.0' });
  const ahead = fakeUpdater({ installed: '1.2.0', latest: '1.1.0' });
  const other = fakeUpdater({ installed: '1.0.0', latest: '1.1.0' });
  const { u } = updates({ claude: missing.updater, codex: ahead.updater, gone: other.updater }, ['claude', 'codex']);
  await u.checkAll();
  assert.equal(u.status('claude'), undefined);
  assert.equal(u.status('codex'), undefined);
  assert.equal(u.status('gone'), undefined);
  assert.throws(() => u.update('gone'), { code: 'invalid_input' });
  assert.throws(() => u.update('acp:gemini'), { code: 'invalid_input' });
});

test('a failed check keeps what was known', async () => {
  const a = fakeUpdater({ installed: '1.0.0', latest: '1.1.0' });
  const { u } = updates({ codex: a.updater });
  await u.checkAll();
  a.checkError = 'offline';
  await u.checkAll();
  assert.equal(u.status('codex')?.state, 'available');
});

test('an update runs once, shows as updating, and clears when the new version is installed', async () => {
  const a = fakeUpdater({ installed: '1.0.0', latest: '1.1.0', installs: '1.1.0' });
  a.hold();
  const { u } = updates({ codex: a.updater });
  await u.checkAll();
  assert.equal(u.update('codex')?.state, 'updating');
  assert.equal(u.update('codex')?.state, 'updating', 'a second tap joins the running update');
  await u.checkAll();
  assert.equal(u.status('codex')?.state, 'updating', 'the hourly check leaves a running update alone');
  a.release();
  await u.idle();
  assert.equal(a.updates, 1);
  assert.equal(u.status('codex'), undefined);
  assert.equal(u.update('codex'), undefined, 'nothing to do once up to date');
});

test('a failed update says why, stays through checks, and can be tried again', async () => {
  const a = fakeUpdater({ installed: '1.0.0', latest: '1.1.0', fail: 'codex update failed: permission denied' });
  const { u } = updates({ codex: a.updater });
  await u.checkAll();
  u.update('codex');
  await u.idle();
  assert.deepEqual(u.status('codex'), { installed: '1.0.0', latest: '1.1.0', state: 'failed', error: 'codex update failed: permission denied' });
  await u.checkAll();
  assert.equal(u.status('codex')?.state, 'failed');
  assert.equal(u.update('codex')?.state, 'updating');
  await u.idle();
  assert.equal(a.updates, 2);
});

test('an updater that succeeds without installing the new version counts as failed', async () => {
  const a = fakeUpdater({ installed: '1.0.0', latest: '1.1.0' });
  const { u } = updates({ codex: a.updater });
  await u.checkAll();
  u.update('codex');
  await u.idle();
  assert.deepEqual(u.status('codex'), { installed: '1.0.0', latest: '1.1.0', state: 'failed', error: 'Still on 1.0.0 after updating.' });
  a.latest = '1.2.0';
  await u.checkAll();
  assert.equal(u.status('codex')?.state, 'available', 'a newer release replaces the failure');
});

test('running a native updater: finds it on PATH, reports its last line on failure, and stops a slow one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'confidence-updates-'));
  try {
    const tool = join(dir, 'tool');
    writeFileSync(tool, '#!/bin/sh\nif [ "$1" = fail ]; then echo "Checking..."; echo "\\033[31mError: permission denied\\033[0m" >&2; exit 1; fi\nif [ "$1" = ask ]; then read answer; echo "got [$answer]"; exit 0; fi\nif [ "$1" = slow ]; then sleep 5; fi\necho "tool 1.2.3"\n');
    chmodSync(tool, 0o755);
    assert.equal(findOnPath('tool', `/nonexistent:${dir}`), tool);
    assert.equal(findOnPath('tool', '/nonexistent'), undefined);
    assert.equal(parseVersion(await run(tool, ['--version'], { timeoutMs: 5000 })), '1.2.3');
    await assert.rejects(run(tool, ['fail'], { timeoutMs: 5000 }), { message: 'tool fail failed: Error: permission denied' });
    assert.equal(await run(tool, ['ask'], { timeoutMs: 5000 }), 'got []\n', 'a prompt gets no answer instead of hanging');
    await assert.rejects(run(tool, ['slow'], { timeoutMs: 100 }), /took longer than/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
