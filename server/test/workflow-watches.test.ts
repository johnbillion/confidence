import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '../src/client.ts';
import { CHECK_DISCOVERY_MS, MAX_READ_ERRORS, parseCommitChecks, parsePullRequestChecks, STABLE_MS, WATCH_POLL_MS,WATCH_TIMEOUT_MS, type PullRequestChecks } from '../src/workflow-watches.ts';
import { newId } from '../src/util.ts';
import { FakeClock, script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

const SHA = 'a'.repeat(40);
const input = { repo: 'example/repo', pullRequest: 1, headSha: SHA };
const snapshot = (state: 'passed' | 'failed' | 'pending' = 'pending'): PullRequestChecks =>
  ({ headSha: SHA, state: 'open', checks: [{ name: 'CI', state, url: 'https://github.com/example/repo/actions/runs/1' }] });

async function setup() {
  const clock = new FakeClock();
  let data = snapshot();
  let error = false;
  const read = async () => { if (error) throw new Error('secret should not leak'); return data; };
  const server = await startServer({ clock, workflowChecks: read });
  await server.app.workflows.stop(); // Poll deterministically; other app timers still use the fake clock.
  const phone = await server.device();
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'ready' });
  await waitForEvent(server.app, sessionId, turnEnded);
  await waitUntil(() => server.app.store.getSession(sessionId)?.status === 'idle');
  return { server, phone, sessionId, clock, read, set: (next: PullRequestChecks) => { data = next; }, fail: () => { error = true; } };
}
const notifications = (s: TestServer, id: string) => s.app.events.read(id, 0).filter(e => e.body.type === 'userMessage' && e.body.messageId.startsWith('workflow-'));

const notices = (s: TestServer, id: string) => s.app.events.read(id, 0).flatMap(e => e.body.type === 'notice' ? [{ level: e.body.level, text: e.body.text }] : []);

test('a commit without a PR is watched by its SHA, with progress and a linked result', async () => {
  const t = await setup();
  try {
    const { watch } = await t.phone.run('workflows.watch', { repo: input.repo, headSha: SHA, sessionId: t.sessionId });
    assert.ok(!('pullRequest' in watch));
    await t.server.app.workflows.poll();
    assert.deepEqual(t.server.app.workflows.progress(t.sessionId), { done: 0, total: 1, provider: 'github' });
    t.set(snapshot('failed'));
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(watch.id).state, 'failed');
    assert.deepEqual(notices(t.server, t.sessionId), [{ level: 'error', text: 'CI checks failed on example/repo@aaaaaaa (1 of 1): CI' }]);
    const body = notifications(t.server, t.sessionId)[0].body;
    assert.ok(body.type === 'userMessage');
    assert.match(body.text, new RegExp(`https://github\\.com/example/repo/commit/${SHA}\n`));
  } finally { await t.server.close(); }
});

test('watches of different commits without a PR run side by side, and one commit is watched once', async () => {
  const t = await setup();
  try {
    const { workflows } = t.server.app;
    const first = workflows.watch(t.sessionId, { repo: input.repo, headSha: SHA });
    const second = workflows.watch(t.sessionId, { repo: input.repo, headSha: 'b'.repeat(40) });
    const pullRequest = workflows.watch(t.sessionId, input);
    assert.equal(workflows.watch(t.sessionId, { repo: input.repo, headSha: SHA.toUpperCase() }).id, first.id);
    for (const w of [first, second, pullRequest]) assert.equal(workflows.get(w.id).state, 'watching');
  } finally { await t.server.close(); }
});

test('commit checks are read from every page, and an unknown commit is an error, not an empty result', () => {
  const page = (object: unknown) => ({ data: { repository: { object } } });
  const nodes = (...n: unknown[]) => page({ statusCheckRollup: { contexts: { nodes: n } } });
  assert.deepEqual(parseCommitChecks([
    nodes({ __typename: 'CheckRun', name: 'Build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: 'https://github.com/a' }),
    nodes({ __typename: 'StatusContext', context: 'Legacy', state: 'SUCCESS', targetUrl: null }),
  ], SHA), { headSha: SHA, state: 'open', checks: [
    { name: 'Build', state: 'pending', url: 'https://github.com/a' },
    { name: 'Legacy', state: 'passed', url: '' },
  ] });
  assert.deepEqual(parseCommitChecks([page({ statusCheckRollup: null })], SHA).checks, []);
  for (const bad of [[], [page(null)], [page({})], [{ data: { repository: null } }]]) assert.throws(() => parseCommitChecks(bad, SHA));
});

test('the result of a watch stays in the chat once, also when it starts no turn', async () => {
  const many = (state: 'passed' | 'failed', n: number) => Array.from({ length: n }, (_, i) => ({ name: `${state} ${i + 1}`, state, url: '' }));
  const cases: [string, Partial<PullRequestChecks>, string, string][] = [
    ['merged', { state: 'merged', checks: many('passed', 3) }, 'info', 'CI checks passed on example/repo#1 (3/3)'],
    ['failed', { checks: [...many('failed', 2), ...many('passed', 1)] }, 'error', 'CI checks failed on example/repo#1 (2 of 3): failed 1, failed 2'],
    ['many failed', { checks: many('failed', 7) }, 'error', 'CI checks failed on example/repo#1 (7 of 7): failed 1, failed 2, failed 3, failed 4, failed 5 and 2 more'],
    ['closed', { state: 'closed' }, 'info', 'Stopped watching CI checks on example/repo#1: it was closed without merging'],
    ['new head', { headSha: 'b'.repeat(40) }, 'info', 'Stopped watching CI checks on example/repo#1: it has new commits'],
  ];
  const t = await setup();
  try {
    for (const [name, change, level, text] of cases) {
      await waitUntil(() => t.server.app.store.getSession(t.sessionId)?.status === 'idle');
      const before = notices(t.server, t.sessionId).length;
      const w = t.server.app.workflows.watch(t.sessionId, input);
      t.set({ ...snapshot(), ...change });
      await t.server.app.workflows.poll();
      await t.server.app.workflows.poll();
      assert.deepEqual(notices(t.server, t.sessionId).slice(before), [{ level, text }], name);
      assert.ok(!('result' in t.server.app.workflows.get(w.id)));
    }
  } finally { await t.server.close(); }
});

test('a failed check wakes a session waiting for CI once with a linked result for its commit', async () => {
  const t = await setup();
  try {
    const { watch } = await t.phone.run('workflows.watch', { ...input, sessionId: t.sessionId });
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'ci');
    t.set(snapshot('failed'));
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(watch.id).state, 'failed');
    assert.equal(notifications(t.server, t.sessionId).length, 1);
    const body = notifications(t.server, t.sessionId)[0].body;
    assert.ok(body.type === 'userMessage');
    assert.equal(body.source, 'workflowWatch');
    assert.match(body.text, /Result: failed/);
    assert.match(body.text, new RegExp(SHA));
    assert.match(body.text, /actions\/runs\/1/);
    await t.server.app.workflows.poll();
    assert.equal(notifications(t.server, t.sessionId).length, 1);
    await waitUntil(() => t.server.app.store.getSession(t.sessionId)?.status === 'idle');
    const session = t.server.app.store.getSession(t.sessionId)!;
    assert.equal(t.server.app.store.sessionPreview(session).lastPrompt, 'ready');
  } finally { await t.server.close(); }
});

test('success waits for all checks and a second stable observation', async () => {
  const t = await setup();
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    t.set({ ...snapshot('passed'), checks: [...snapshot('passed').checks, { name: 'Mac', state: 'pending', url: '' }] });
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(w.id).state, 'watching');
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'ci');
    t.set(snapshot('passed'));
    await t.server.app.workflows.poll();
    assert.equal(notifications(t.server, t.sessionId).length, 0);
    t.clock.advance(WATCH_POLL_MS);
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(w.id).state, 'watching', 'passed for too short a time');
    t.clock.advance(STABLE_MS - WATCH_POLL_MS);
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(w.id).state, 'passed');
    assert.equal(notifications(t.server, t.sessionId).length, 1);
    assert.deepEqual(notices(t.server, t.sessionId), [{ level: 'info', text: 'CI checks passed on example/repo#1 (1/1)' }]);
  } finally { await t.server.close(); }
});

test('a session waiting for CI counts finished checks over all its watches and tells clients when that changes', async () => {
  const t = await setup();
  const checks = (...states: ('passed' | 'pending')[]) => ({ ...snapshot(), checks: states.map((state, i) => ({ name: `Job ${i}`, state, url: '' })) });
  const session = async () => (await t.phone.run('sessions.get', { sessionId: t.sessionId })).session;
  const changes: (string | undefined)[] = [];
  try {
    t.server.app.workflows.watch(t.sessionId, input);
    assert.equal((await session()).ciChecks, undefined, 'nothing read yet');
    t.server.app.onChange((topic, id) => { if (topic === 'sessions') changes.push(id); });

    t.set(checks('passed', 'pending', 'pending'));
    await t.server.app.workflows.poll();
    assert.deepEqual((await session()).ciChecks, { done: 1, total: 3 });
    assert.equal((await session()).activity, '1/3 CI checks done');
    assert.deepEqual(changes, [t.sessionId]);
    await t.server.app.workflows.poll();
    assert.deepEqual(changes, [t.sessionId], 'an unchanged count is not announced');

    const other = t.server.app.workflows.watch(t.sessionId, { ...input, pullRequest: 2 });
    await t.server.app.workflows.poll();
    assert.deepEqual((await session()).ciChecks, { done: 2, total: 6 });
    t.server.app.workflows.cancel(other.id);
    assert.deepEqual((await session()).ciChecks, { done: 1, total: 3 });
  } finally { await t.server.close(); }
});

test('a session waiting for CI names the provider only when all its checks are on it', async () => {
  const t = await setup();
  const provider = async () => (await t.phone.run('sessions.get', { sessionId: t.sessionId })).session.ciChecks?.provider;
  const checks = (...urls: string[]): PullRequestChecks => ({ ...snapshot(), checks: urls.map((url, i) => ({ name: `Job ${i}`, state: 'pending', url })) });
  const actions = 'https://github.com/example/repo/actions/runs/1/job/2';
  const changes: (string | undefined)[] = [];
  try {
    t.server.app.workflows.watch(t.sessionId, input);
    t.set(checks(actions, actions));
    await t.server.app.workflows.poll();
    assert.equal(await provider(), 'github');

    t.server.app.onChange((topic, id) => { if (topic === 'sessions') changes.push(id); });
    for (const other of ['https://circleci.com/gh/example/repo/1', 'https://github.com.example.org/1', '']) {
      t.set(checks(actions, other));
      await t.server.app.workflows.poll();
      assert.equal(await provider(), undefined, other);
    }
    assert.deepEqual(changes, [t.sessionId], 'a new provider is announced though the count is the same');
  } finally { await t.server.close(); }
});

test('missing checks, stale heads, API errors and timeouts never become a pass', async () => {
  for (const scenario of ['missing', 'head', 'error', 'timeout'] as const) {
    const t = await setup();
    try {
      const w = t.server.app.workflows.watch(t.sessionId, input);
      if (scenario === 'missing') { t.set({ ...snapshot(), checks: [] }); t.clock.advance(CHECK_DISCOVERY_MS); }
      if (scenario === 'head') t.set({ ...snapshot('passed'), headSha: 'b'.repeat(40) });
      if (scenario === 'error') { t.fail(); for (let i = 1; i < MAX_READ_ERRORS; i++) await t.server.app.workflows.poll(); }
      if (scenario === 'timeout') t.clock.advance(WATCH_TIMEOUT_MS);
      await t.server.app.workflows.poll();
      assert.equal(t.server.app.workflows.get(w.id).state, scenario === 'head' ? 'superseded' : 'blocked', scenario);
      assert.equal(notifications(t.server, t.sessionId).length, 1, scenario);
      assert.ok(!JSON.stringify(notifications(t.server, t.sessionId)).includes('secret should not leak'));
    } finally { await t.server.close(); }
  }
});

test('a merged PR with passing checks ends the watch as passed at once without starting a turn', async () => {
  const t = await setup();
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    t.set({ ...snapshot('passed'), state: 'merged' });
    await t.server.app.workflows.poll();
    const done = t.server.app.workflows.get(w.id);
    assert.equal(done.state, 'passed', 'no second observation needed once merged');
    assert.match(done.detail, /merged/);
    assert.equal(notifications(t.server, t.sessionId).length, 0);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'idle');
  } finally { await t.server.close(); }
});

test('a merged PR still reports failing checks and keeps watching running ones', async () => {
  const t = await setup();
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    t.set({ ...snapshot('pending'), state: 'merged' });
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(w.id).state, 'watching');
    t.set({ ...snapshot('failed'), state: 'merged' });
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(w.id).state, 'failed');
    const body = notifications(t.server, t.sessionId)[0]?.body;
    assert.ok(body?.type === 'userMessage');
    assert.match(body.text, /merged with failing checks/);
  } finally { await t.server.close(); }
});

test('a PR closed without merging ends the watch without starting a turn', async () => {
  const t = await setup();
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    t.set({ ...snapshot('failed'), state: 'closed' });
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(w.id).state, 'cancelled');
    assert.equal(notifications(t.server, t.sessionId).length, 0);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'idle');
  } finally { await t.server.close(); }
});

test('a watch and an undelivered result survive restart while a turn is busy', async () => {
  const t = await setup();
  let current = t.server;
  try {
    const w = current.app.workflows.watch(t.sessionId, input);
    await current.stopForRestart();
    current = await startServer({ dir: t.server.dir, clock: t.clock, workflowChecks: t.read });
    await current.app.workflows.stop();
    assert.equal(current.app.workflows.get(w.id).state, 'watching');
    assert.equal(current.app.store.getSession(t.sessionId)?.status, 'ci', 'restored without an agent process');
    const phone = await current.device();
    await phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ hang: true }]) });
    await waitUntil(() => current.app.runtime.isTurnActive(t.sessionId));
    t.set(snapshot('failed'));
    await current.app.workflows.poll();
    assert.equal(current.app.workflows.get(w.id).state, 'failed');
    assert.equal(notifications(current, t.sessionId).length, 0, 'does not rely on the runtime queue');
    await current.stopForRestart();
    current = await startServer({ dir: t.server.dir, clock: t.clock, workflowChecks: t.read });
    t.clock.advance(0); // The restarted service drains its outbox without a manual poll.
    await waitUntil(() => notifications(current, t.sessionId).length === 1);
    await current.app.workflows.stop();
    assert.equal(notifications(current, t.sessionId).length, 1);
    await current.app.workflows.poll();
    assert.equal(notifications(current, t.sessionId).length, 1);
  } finally { await current.close(); }
});

test('cancellation and Undo work, and settled sessions are not reopened', async () => {
  const t = await setup();
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    const cancelled = await t.phone.command('workflows.cancel', { watchId: w.id });
    assert.equal(t.server.app.workflows.get(w.id).state, 'cancelled');
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'idle');
    await t.phone.run('undo.run', { undoId: cancelled.undo!.undoId });
    assert.equal(t.server.app.workflows.get(w.id).state, 'watching');
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'ci');
    await t.phone.run('sessions.settle', { sessionId: t.sessionId });
    t.set(snapshot('failed'));
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.workflows.get(w.id).state, 'cancelled');
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'settled');
    assert.equal(notifications(t.server, t.sessionId).length, 0);
  } finally { await t.server.close(); }
});

test('agent tools default to their own session and reject cross-session access', async () => {
  const t = await setup();
  try {
    const launch = (t.server.app as unknown as { launch(s: unknown, c: unknown): { env: Record<string, string>; instructions: string } }).launch(t.server.app.store.getSession(t.sessionId), { agent: 'fake' });
    assert.match(launch.instructions, /workflows_watch/);
    for (const provider of ['claude', 'codex', 'acp:example']) {
      const options = (t.server.app as unknown as { launch(s: unknown, c: unknown): { instructions: string } }).launch(t.server.app.store.getSession(t.sessionId), { agent: provider });
      assert.match(options.instructions, /workflows_watch/, provider);
    }
    const agent = await Client.connect(t.server.url, { authorization: `Bearer ${launch.env.CONFIDENCE_TOKEN}` });
    try {
      const { watch } = await agent.run('workflows.watch', input);
      assert.equal(watch.sessionId, t.sessionId);
      assert.equal((await agent.run('workflows.list', {})).watches.length, 1);
      const otherId = newId('s-');
      await t.phone.run('sessions.create', { sessionId: otherId, prompt: 'ready' });
      await waitForEvent(t.server.app, otherId, turnEnded);
      const otherWatch = t.server.app.workflows.watch(otherId, input);
      assert.equal((await agent.command('workflows.list', { sessionId: otherId })).error?.code, 'denied');
      assert.equal((await agent.command('workflows.watch', { ...input, sessionId: otherId })).error?.code, 'denied');
      assert.equal((await agent.command('workflows.cancel', { watchId: otherWatch.id })).error?.code, 'denied');
      assert.equal((await agent.command('workflows.resume', { watchId: watch.id })).error?.code, 'denied');
    } finally { agent.close(); }
  } finally { await t.server.close(); }
});


test('GitHub check runs and legacy statuses retain pending, failure and skipped outcomes', () => {
  const checks = parsePullRequestChecks({ headRefOid: SHA, state: 'OPEN', statusCheckRollup: [
    { __typename: 'CheckRun', name: 'Build', status: 'IN_PROGRESS', conclusion: null, detailsUrl: 'https://example.com/build' },
    { __typename: 'CheckRun', name: 'Optional', status: 'COMPLETED', conclusion: 'SKIPPED' },
    { __typename: 'CheckRun', name: 'Cancelled', status: 'COMPLETED', conclusion: 'CANCELLED' },
    { __typename: 'CheckRun', name: 'Timed out', status: 'COMPLETED', conclusion: 'TIMED_OUT' },
    { __typename: 'StatusContext', context: 'Deploy', state: 'PENDING', targetUrl: 'https://example.com/deploy' },
    { __typename: 'StatusContext', context: 'Lint', state: 'SUCCESS' },
    { __typename: 'StatusContext', context: 'Test', state: 'ERROR' },
  ] }).checks;
  assert.deepEqual(checks.map(c => c.state), ['pending', 'passed', 'failed', 'failed', 'pending', 'passed', 'failed']);
  assert.equal(checks[4].url, 'https://example.com/deploy');
  for (const [state, expected] of [['OPEN', 'open'], ['MERGED', 'merged'], ['CLOSED', 'closed']]) {
    assert.equal(parsePullRequestChecks({ headRefOid: SHA, state, statusCheckRollup: [] }).state, expected);
  }
  assert.throws(() => parsePullRequestChecks({}), /Invalid GitHub response/);
});

test('a turn does not hide or stop a CI wait, and clients hear when the wait ends during it', async () => {
  const t = await setup();
  const session = async () => (await t.phone.run('sessions.get', { sessionId: t.sessionId })).session;
  const changes: (string | undefined)[] = [];
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    await t.server.app.workflows.poll();
    assert.equal((await session()).stillWaitingOn, undefined, 'the ci status says it');
    await t.phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ hang: true }]) });
    await waitUntil(() => t.server.app.runtime.isTurnActive(t.sessionId));
    const busy = await session();
    assert.deepEqual([busy.status, busy.stillWaitingOn, busy.ciChecks?.total], ['running', 'ci', 1]);
    assert.equal(t.server.app.workflows.get(w.id).state, 'watching');

    t.server.app.onChange((topic, id) => { if (topic === 'sessions') changes.push(id); });
    t.server.app.workflows.cancel(w.id);
    assert.deepEqual(changes, [t.sessionId]);
    assert.equal((await session()).stillWaitingOn, undefined);
  } finally { await t.server.close(); }
});

test('cancelling an in-flight query cannot resurrect a watch', async () => {
  const t = await setup();
  try {
    let release!: (s: PullRequestChecks) => void;
    const { WorkflowWatches } = await import('../src/workflow-watches.ts');
    const watcher = new WorkflowWatches(t.server.app, () => new Promise(r => { release = r; }));
    const w = watcher.watch(t.sessionId, input);
    const pending = watcher.poll();
    watcher.cancel(w.id);
    release(snapshot('failed'));
    await pending;
    assert.equal(watcher.get(w.id).state, 'cancelled');
    assert.equal(notifications(t.server, t.sessionId).length, 0);
  } finally { await t.server.close(); }
});


test('purging a session while a GitHub query is in flight does not recreate its watch', async () => {
  const t = await setup();
  try {
    let release!: (s: PullRequestChecks) => void;
    const { WorkflowWatches } = await import('../src/workflow-watches.ts');
    const watcher = new WorkflowWatches(t.server.app, () => new Promise(r => { release = r; }));
    watcher.watch(t.sessionId, input);
    const pending = watcher.poll();
    await t.phone.run('sessions.delete', { sessionId: t.sessionId });
    await t.phone.run('sessions.purge', { sessionId: t.sessionId });
    release(snapshot('failed'));
    await pending;
    assert.deepEqual(watcher.list(t.sessionId), []);
  } finally { await t.server.close(); }
});


test('server watches coexist with native background work and do not deliver while it is busy', async () => {
  const t = await setup();
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    await t.phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ background: true }, { text: 'Build continues.' }]) });
    await waitUntil(() => !t.server.app.runtime.isTurnActive(t.sessionId));
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'ci');
    t.server.app.workflows.cancel(w.id);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'background');
    t.server.app.workflows.resume(w.id);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'ci');
    t.set(snapshot('failed'));
    await t.server.app.workflows.poll();
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'background', 'native work remains after CI finishes');
    assert.equal(notifications(t.server, t.sessionId).length, 0);
    await t.phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ background: false }, { text: 'Build finished.' }]) });
    await waitUntil(() => t.server.app.store.getSession(t.sessionId)?.status === 'idle');
    await t.server.app.workflows.poll();
    assert.equal(notifications(t.server, t.sessionId).length, 1);
  } finally { await t.server.close(); }
});

test('cancelling a server watch preserves a native CI wait', async () => {
  const t = await setup();
  try {
    const w = t.server.app.workflows.watch(t.sessionId, input);
    await t.phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ background: true, reason: 'ci' }, { text: 'Native check watcher continues.' }]) });
    await waitUntil(() => !t.server.app.runtime.isTurnActive(t.sessionId));
    t.server.app.workflows.cancel(w.id);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'ci');
    await t.phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ background: false }, { text: 'Checks finished.' }]) });
    await waitUntil(() => t.server.app.store.getSession(t.sessionId)?.status === 'idle');
  } finally { await t.server.close(); }
});

test('CI watch status does not replace a running turn or an approval wait', async () => {
  const t = await setup();
  try {
    await t.phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ hang: true }]) });
    const w = t.server.app.workflows.watch(t.sessionId, input);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'running');
    await t.phone.run('sessions.stop', { sessionId: t.sessionId });
    await waitUntil(() => t.server.app.store.getSession(t.sessionId)?.status === 'ci');
    await t.phone.run('sessions.send', { sessionId: t.sessionId, messageId: newId('m-'), text: script([{ approval: 'Proceed?' }]) });
    await waitUntil(() => t.server.app.store.getSession(t.sessionId)?.status === 'waiting');
    t.server.app.workflows.cancel(w.id);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'waiting');
  } finally { await t.server.close(); }
});

test('one pending watch keeps CI visible after another watch completes or is cancelled', async () => {
  const t = await setup();
  try {
    const first = t.server.app.workflows.watch(t.sessionId, input);
    const second = t.server.app.workflows.watch(t.sessionId, { ...input, pullRequest: 2 });
    t.server.app.workflows.cancel(first.id);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'ci');
    t.server.app.workflows.cancel(second.id);
    assert.equal(t.server.app.store.getSession(t.sessionId)?.status, 'idle');
  } finally { await t.server.close(); }
});
