import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentUpdates, compareVersions, findOnPath, parseVersion, run, type AgentUpdater } from '../src/agent-updates.ts';
import { cachedAgentInfo } from '../src/agents/info-cache.ts';
import { newerModel } from '../src/agents/model-versions.ts';
import { startServer } from './helpers.ts';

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

test('the newer model in the same line: Claude and Codex ids, snapshots, and ids with no version', () => {
  const claude = ['claude-opus-5-6', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-5-6', 'claude-sonnet-5', 'claude-opus-4-8', 'claude-haiku-4-5-20251001', 'claude-haiku-5-5', 'claude-mythos-5-2'];
  assert.equal(newerModel('claude-opus-5-5', claude), 'claude-opus-5-6');
  assert.equal(newerModel('claude-opus-4-8', claude), 'claude-opus-5-6', 'the newest, not the next');
  assert.equal(newerModel('claude-sonnet-5-5', claude), 'claude-sonnet-5-6');
  assert.equal(newerModel('claude-haiku-4-5-20251001', claude), 'claude-haiku-5-5');
  assert.equal(newerModel('claude-opus-5-6', claude), undefined, 'already the newest');
  assert.equal(newerModel('claude-fable-5-1', claude), 'claude-fable-5-2');
  assert.equal(newerModel('claude-fable-5-2', claude), undefined, 'Mythos is another line');
  const codex = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.6-luna', 'gpt-6.3'];
  assert.equal(newerModel('gpt-6-astra', codex), 'gpt-6.3-astra');
  assert.equal(newerModel('gpt-6.1-sol', codex), 'gpt-6.2-sol');
  assert.equal(newerModel('gpt-5.6-luna', codex), 'gpt-6-luna');
  assert.equal(newerModel('gpt-6.2', codex), 'gpt-6.3');
  assert.equal(newerModel('sonnet', ['sonnet-5']), undefined);
  assert.equal(newerModel('claude-opus-5-5', []), undefined);
});

test('cached agent info is read again once forgotten', async () => {
  let reads = 0;
  const info = cachedAgentInfo(async () => ({ id: 'a', name: 'A', available: true, models: [], efforts: [], canSteer: false, canFork: false, defaultModel: `m${++reads}` }));
  assert.equal((await info()).defaultModel, 'm1');
  assert.equal((await info()).defaultModel, 'm1');
  info.clear();
  assert.equal((await info()).defaultModel, 'm2');
});

test('after an update the agent’s models are read again and the default model moves to the newest of its line', async () => {
  const a = fakeUpdater({ installed: '1.0.0', latest: '1.1.0', installs: '1.1.0' });
  const s = await startServer({ agentUpdaters: new Map([['fake', a.updater]]) });
  try {
    let models = ['fake-opus-5-5', 'fake-sonnet-5-5'];
    let forgotten = 0;
    const fake = s.app.agents.get('fake')!;
    s.app.agents.set('fake', {
      ...fake,
      info: async () => ({ ...(await fake.info()), models: models.map((id) => ({ id, name: id })) }),
      forgetInfo: () => { forgotten++; },
    });
    s.app.settings.set('defaults.model', 'server', 'fake-opus-5-5');
    const settingsChanged: string[] = [];
    s.app.onChange((topic, id) => { if (topic === 'settings' && id) settingsChanged.push(id); });

    await s.app.updates.check('fake');
    models = ['fake-opus-5-6', 'fake-opus-5-5', 'fake-sonnet-5-6', 'fake-sonnet-5-5'];
    s.app.updates.update('fake');
    await s.app.updates.idle();
    assert.equal(forgotten, 1);
    assert.equal(s.app.settings.get('defaults.model'), 'fake-opus-5-6');
    assert.deepEqual(settingsChanged, ['server:defaults.model']);

    // A failed update keeps the cache and the default.
    const failing = fakeUpdater({ installed: '1.1.0', latest: '1.2.0', fail: 'no' });
    const other = new AgentUpdates({ updaters: new Map([['fake', failing.updater]]), agentIds: () => ['fake'], changed: () => {}, installed: async () => { forgotten++; } });
    await other.checkAll();
    other.update('fake');
    await other.idle();
    assert.equal(forgotten, 1);
  } finally {
    await s.close();
  }
});

test('an update leaves the default model alone when it is the agent default or belongs to another agent', async () => {
  const a = fakeUpdater({ installed: '1.0.0', latest: '1.1.0', installs: '1.1.0' });
  const s = await startServer({ agentUpdaters: new Map([['fake', a.updater]]) });
  try {
    const fake = s.app.agents.get('fake')!;
    s.app.agents.set('fake', { ...fake, info: async () => ({ ...(await fake.info()), models: [{ id: 'fake-opus-5-6', name: 'Opus' }] }) });
    await s.app.updates.check('fake');
    s.app.updates.update('fake');
    await s.app.updates.idle();
    assert.equal(s.app.settings.get('defaults.model'), '', 'empty follows the agent’s own default');

    a.installed = '1.0.0';
    s.app.settings.set('defaults.agent', 'server', 'fake-steer');
    s.app.settings.set('defaults.model', 'server', 'fake-opus-5-5');
    await s.app.updates.check('fake');
    s.app.updates.update('fake');
    await s.app.updates.idle();
    assert.equal(s.app.settings.get('defaults.model'), 'fake-opus-5-5');
  } finally {
    await s.close();
  }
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
