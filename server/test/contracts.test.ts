// Contract tests generated from the operation registry: every operation must have at least one
// case here, and each case runs over a real WebSocket and checks the output against the schema.
// The cases double as the unit tests for each operation's behaviour.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { operations, type OperationMap, type OperationName } from '../src/generated/protocol.ts';
import { validate } from '../src/protocol/validate.ts';
import type { Client } from '../src/client.ts';
import { newId } from '../src/util.ts';
import { PHONE_ID, script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

let server: TestServer;
let phone: Client;

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63f8cfc0f01f00050001ff89993d1d0000000049454e44ae426082', 'hex');

before(async () => {
  server = await startServer();
  phone = await server.device();
});
after(() => server.close());

interface Ctx {
  server: TestServer;
  phone: Client;
  run<N extends OperationName>(op: N, input: OperationMap[N]['input']): Promise<OperationMap[N]['output']>;
  /** A session that has finished one turn. */
  session(prompt?: string): Promise<string>;
  folder(name: string): string;
}

interface Case<N extends OperationName> {
  name: string;
  input: (ctx: Ctx) => Promise<OperationMap[N]['input']> | OperationMap[N]['input'];
  expect?: (output: OperationMap[N]['output'], ctx: Ctx, input: OperationMap[N]['input']) => Promise<void> | void;
  error?: string;
}

type Contracts = { [N in OperationName]: Case<N>[] };

const ctx = (): Ctx => ({
  server,
  phone,
  run: (op, input) => phone.run(op, input),
  async session(prompt = 'hello') {
    const sessionId = newId('s-');
    await phone.run('sessions.create', { sessionId, prompt });
    await waitForEvent(server.app, sessionId, turnEnded);
    return sessionId;
  },
  folder(name) {
    const p = join(server.dir, 'code', name);
    mkdirSync(p, { recursive: true });
    return p;
  },
});

const contracts: Contracts = {
  'workflows.watch': [
    { name: 'persists a check watch', input: async c => ({ sessionId: await c.session(), repo: 'example/repo', pullRequest: 1, headSha: 'a'.repeat(40) }), expect: o => assert.equal(o.watch.state, 'watching') },
    { name: 'watches a commit without a PR', input: async c => ({ sessionId: await c.session(), repo: 'example/repo', headSha: 'a'.repeat(40) }), expect: o => { assert.equal(o.watch.state, 'watching'); assert.ok(!('pullRequest' in o.watch)); } },
    { name: 'requires a session for local callers', input: () => ({ repo: 'example/repo', pullRequest: 1, headSha: 'a'.repeat(40) }), error: 'invalid_input' },
    { name: 'rejects a repo containing shell options', input: async c => ({ sessionId: await c.session(), repo: '--help', pullRequest: 1, headSha: 'a'.repeat(40) }), error: 'invalid_input' },
  ],
  'workflows.list': [{ name: 'lists this session watches', input: async c => ({ sessionId: await c.session() }), expect: o => assert.deepEqual(o.watches, []) }],
  'workflows.cancel': [{ name: 'cancels a pending watch with Undo', input: async c => {
    const { watch } = await c.run('workflows.watch', { sessionId: await c.session(), repo: 'example/repo', pullRequest: 2, headSha: 'b'.repeat(40) });
    return { watchId: watch.id };
  }, expect: o => assert.equal(o.watch.state, 'cancelled') }],
  'workflows.resume': [{ name: 'restores a cancelled watch', input: async c => {
    const { watch } = await c.run('workflows.watch', { sessionId: await c.session(), repo: 'example/repo', pullRequest: 3, headSha: 'c'.repeat(40) });
    await c.run('workflows.cancel', { watchId: watch.id });
    return { watchId: watch.id };
  }, expect: o => assert.equal(o.watch.state, 'watching') }],
  'server.info': [{ name: 'describes the server', input: () => ({}), expect: (o) => assert.equal(o.user, 'me@example.com') }],
  'server.storage': [{ name: 'reads the temporary folder', input: () => ({}), expect: (o) => assert.ok(o.temp.totalBytes > 0 && o.temp.usedBytes <= o.temp.totalBytes) }],
  'server.pair': [
    {
      name: 'links to the address tailscale serve publishes',
      input: () => ({}),
      expect: (o, c) => {
        assert.equal(o.url, 'https://box.tail1234.ts.net');
        assert.equal(o.serverId, c.server.app.serverId);
        assert.ok(o.link.startsWith('confidence://pair?v=1&url=https%3A%2F%2Fbox.tail1234.ts.net&'));
        assert.ok(o.qr.length > 100);
      },
    },
    { name: 'takes another address', input: () => ({ url: 'https://box.tail1234.ts.net:7443/' }), expect: (o) => assert.equal(o.url, 'https://box.tail1234.ts.net:7443') },
    { name: 'refuses an address that is not https', input: () => ({ url: 'http://box.tail1234.ts.net' }), error: 'invalid_input' },
  ],
  'agents.list': [{ name: 'lists the fake agents in test mode', input: () => ({}), expect: (o) => assert.ok(o.agents.some((a) => a.id === 'fake')) }],
  'agents.update': [
    {
      name: 'starts the update the hourly check found',
      input: async (c) => {
        await c.server.app.updates.check('fake');
        assert.equal((await c.run('agents.list', {})).agents.find((a) => a.id === 'fake')?.update?.state, 'available');
        return { agent: 'fake' };
      },
      expect: async (o, c) => {
        assert.deepEqual(o.update, { installed: '1.0.0', latest: '1.1.0', state: 'updating' });
        assert.equal((await c.run('agents.list', {})).agents.find((a) => a.id === 'fake')?.update?.state, 'updating');
      },
    },
    { name: 'refuses an agent it has no updater for', input: () => ({ agent: 'fake-steer' }), error: 'invalid_input' },
  ],
  'fs.list': [
    { name: 'starts in the home folder', input: () => ({}), expect: (o, c) => assert.equal(o.path, c.server.dir) },
    { name: 'lists folders first and marks git repos', input: (c) => { const p = c.folder('repo'); execFileSync('git', ['init', '-q'], { cwd: p }); return { path: join(c.server.dir, 'code') }; }, expect: (o) => assert.ok(o.entries.find((e) => e.name === 'repo')?.isGitRepo) },
    { name: 'refuses a missing folder', input: () => ({ path: '/does/not/exist' }), error: 'invalid_input' },
  ],
  'projects.list': [{ name: 'always includes No project', input: () => ({}), expect: (o) => assert.ok(o.projects.some((p) => p.kind === 'home' && p.name === 'No project')) }],
  'projects.icon': [
    {
      name: 'returns the favicon found in the project folder',
      input: async (c) => {
        const p = c.folder('iconic');
        mkdirSync(join(p, 'public'));
        writeFileSync(join(p, 'public', 'favicon.png'), PNG);
        const { project } = await c.run('projects.add', { path: p });
        assert.deepEqual(Object.keys(project.icon ?? {}).sort(), ['hash', 'mimeType']);
        return { projectId: project.id };
      },
      expect: (o) => {
        assert.equal(o.mimeType, 'image/png');
        assert.deepEqual(Buffer.from(o.data, 'base64'), PNG);
      },
    },
    {
      name: 'reports a project with no icon',
      input: async (c) => ({ projectId: (await c.run('projects.add', { path: c.folder('plain') })).project.id }),
      error: 'not_found',
    },
  ],
  'projects.create': [
    { name: 'creates an empty folder with git init', input: (c) => ({ parentPath: c.folder(''), name: 'fresh', gitInit: true }), expect: (o) => assert.ok(existsSync(join(o.project.path, '.git'))) },
    { name: 'refuses an existing folder', input: (c) => ({ parentPath: c.folder(''), name: 'fresh' }), error: 'duplicate' },
  ],
  'projects.clone': [
    {
      name: 'clones a repository',
      input: (c) => {
        const src = c.folder('origin-repo');
        execFileSync('git', ['init', '-q'], { cwd: src });
        execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: src });
        return { url: src, parentPath: c.folder('clones') };
      },
      expect: (o) => {
        assert.equal(o.project.name, 'origin-repo');
        assert.ok(existsSync(join(o.project.path, '.git')));
      },
    },
    { name: 'reports a failed clone', input: (c) => ({ url: join(c.server.dir, 'missing-repo'), parentPath: c.folder('clones') }), error: 'clone_failed' },
  ],
  'projects.add': [
    { name: 'adds an existing folder', input: (c) => ({ path: c.folder('existing') }), expect: (o) => assert.equal(o.project.name, 'existing') },
    { name: 'never adds the same folder twice', input: (c) => ({ path: c.folder('existing') }), error: 'duplicate' },
  ],
  'projects.rename': [
    { name: 'renames', input: async (c) => ({ projectId: (await c.run('projects.add', { path: c.folder('to-rename') })).project.id, name: 'Renamed' }), expect: (o) => assert.equal(o.project.name, 'Renamed') },
    { name: 'cannot rename No project', input: () => ({ projectId: 'home', name: 'x' }), error: 'invalid_input' },
  ],
  'projects.remove': [
    { name: 'moves to the trash', input: async (c) => ({ projectId: (await c.run('projects.add', { path: c.folder('to-remove') })).project.id }), expect: (o) => assert.ok(o.project.trashedAt && o.project.purgeAt) },
    { name: 'cannot remove No project', input: () => ({ projectId: 'home' }), error: 'invalid_input' },
  ],
  'projects.restore': [
    {
      name: 'brings a project back',
      input: async (c) => {
        const p = (await c.run('projects.add', { path: c.folder('to-restore') })).project;
        await c.run('projects.remove', { projectId: p.id });
        return { projectId: p.id };
      },
      expect: (o) => assert.equal(o.project.trashedAt, undefined),
    },
  ],
  'sessions.list': [
    {
      name: 'active lists unsettled sessions, newest activity first',
      input: async (c) => {
        await c.session('first');
        await c.session('second');
        return { view: 'active' };
      },
      expect: (o) => {
        assert.ok(o.sessions.length >= 2);
        for (let i = 1; i < o.sessions.length; i++) assert.ok(o.sessions[i - 1].lastActivityAt >= o.sessions[i].lastActivityAt);
        assert.ok(o.sessions.every((s) => s.status !== 'settled'));
      },
    },
    { name: 'filters sessions with no project', input: () => ({ view: 'all', noProject: true }), expect: (o) => assert.ok(o.sessions.every((s) => !s.projectId)) },
  ],
  'sessions.get': [
    {
      name: 'gets a session and its link',
      input: async (c) => ({ sessionId: await c.session() }),
      expect: (o) => {
        assert.equal(o.session.title, 'hello');
        const u = new URL(o.link);
        assert.equal(u.protocol, 'confidence:');
        assert.equal(u.host, 'session');
        assert.equal(u.searchParams.get('id'), o.session.id);
        assert.ok(u.searchParams.get('server')?.startsWith('srv-'));
      },
    },
    { name: 'reports a missing session', input: () => ({ sessionId: 'nope' }), error: 'not_found' },
  ],
  'sessions.events': [
    {
      name: 'returns events after a cursor',
      input: async (c) => ({ sessionId: await c.session(), afterSequence: 1 }),
      expect: (o) => {
        assert.equal(o.snapshot, false);
        assert.ok(o.events.every((e) => e.sequence > 1));
        assert.ok(o.events.some((e) => e.body.type === 'message'));
      },
    },
  ],
  'sessions.subagents': [
    {
      name: 'lists the subagents a session started',
      input: async (c) => ({ sessionId: await c.session(script([{ subagent: { description: 'Look around', result: 'Seen' } }])) }),
      expect: (o) => assert.deepEqual(o.subagents.map((s) => [s.description, s.status, s.result]), [['Look around', 'completed', 'Seen']]),
    },
    { name: 'reports a missing session', input: () => ({ sessionId: 'nope' }), error: 'not_found' },
  ],
  'sessions.subagentEvents': [
    {
      name: 'returns what a subagent did after a cursor',
      input: async (c) => {
        const events = ['one', 'two', 'three'].map((text) => ({ type: 'message', itemId: text, text }));
        const sessionId = await c.session(script([{ subagent: { description: 'Look around' }, events }]));
        const { subagents } = await c.run('sessions.subagents', { sessionId });
        return { sessionId, subagentId: subagents[0].id, afterSequence: 1, limit: 1 };
      },
      expect: (o) => {
        assert.deepEqual(o.events.map((e) => [e.sequence, e.body.type === 'message' && e.body.text]), [[2, 'two']]);
        assert.equal(o.more, true);
      },
    },
    { name: 'reports a missing subagent', input: async (c) => ({ sessionId: await c.session(), subagentId: 'nope', afterSequence: 0 }), error: 'not_found' },
  ],
  'sessions.attachment': [
    {
      name: 'returns a file sent with a message',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: '', attachments: [{ id: 'f-png', name: 'dot.png', mimeType: 'image/png', data: PNG.toString('base64') }] });
        await waitForEvent(c.server.app, sessionId, turnEnded);
        return { sessionId, attachmentId: 'f-png' };
      },
      expect: (o) => {
        assert.deepEqual({ ...o, data: undefined }, { attachmentId: 'f-png', name: 'dot.png', mimeType: 'image/png', size: PNG.length, data: undefined });
        assert.deepEqual(Buffer.from(o.data, 'base64'), PNG);
      },
    },
    {
      name: 'returns a file waiting in a schedule',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: 'Later', attachments: [{ id: 'f-later', name: 'a.txt', mimeType: 'text/plain', data: 'aGk=' }], schedule: { runAt: c.server.app.clock.now() + 3_600_000 } });
        return { sessionId, attachmentId: 'f-later' };
      },
      expect: (o) => assert.equal(Buffer.from(o.data, 'base64').toString(), 'hi'),
    },
    {
      name: 'does not return a file from another session',
      input: async (c) => {
        const other = newId('s-');
        await c.run('sessions.create', { sessionId: other, prompt: '', attachments: [{ id: 'f-other', name: 'a.txt', mimeType: 'text/plain', data: 'aGk=' }] });
        await waitForEvent(c.server.app, other, turnEnded);
        return { sessionId: await c.session(), attachmentId: 'f-other' };
      },
      error: 'not_found',
    },
    {
      name: 'refuses a path outside the attachments folder',
      input: async (c) => {
        const sessionId = await c.session();
        const outside = join(c.server.dir, 'secret.txt');
        writeFileSync(outside, 'secret');
        c.server.app.runtime.emit(sessionId, { type: 'userMessage', messageId: newId('m-'), text: '', attachments: [{ id: 'f-evil', name: 'secret.txt', mimeType: 'text/plain', size: 6, path: outside }] });
        return { sessionId, attachmentId: 'f-evil' };
      },
      error: 'not_found',
    },
    { name: 'reports a missing session', input: () => ({ sessionId: 'nope', attachmentId: 'f-1' }), error: 'not_found' },
  ],
  'sessions.file': [
    {
      name: 'returns an image the session links to',
      input: async (c) => {
        const sessionId = await c.session();
        const path = join(c.server.dir, 'shot.png');
        writeFileSync(path, PNG);
        c.server.app.runtime.emit(sessionId, { type: 'message', itemId: newId('i-'), text: `Here it is: ![shot](${path})` });
        return { sessionId, path };
      },
      expect: (o, c) => {
        assert.deepEqual({ ...o, data: undefined }, { path: join(c.server.dir, 'shot.png'), name: 'shot.png', mimeType: 'image/png', size: PNG.length, data: undefined });
        assert.deepEqual(Buffer.from(o.data, 'base64'), PNG);
      },
    },
    {
      name: 'refuses a path the session does not mention',
      input: async (c) => {
        const path = join(c.server.dir, 'unmentioned.png');
        writeFileSync(path, PNG);
        return { sessionId: await c.session(), path };
      },
      error: 'not_found',
    },
    {
      name: 'refuses a file that is not an image or video',
      input: async (c) => {
        const sessionId = await c.session();
        const path = join(c.server.dir, 'notes.txt');
        writeFileSync(path, 'secret');
        c.server.app.runtime.emit(sessionId, { type: 'message', itemId: newId('i-'), text: `See ${path}` });
        return { sessionId, path };
      },
      error: 'not_found',
    },
    { name: 'reports a missing session', input: () => ({ sessionId: 'nope', path: '/tmp/a.png' }), error: 'not_found' },
  ],
  'sessions.create': [
    {
      name: 'starts a session in No project with a title from the prompt',
      input: () => ({ sessionId: newId('s-'), prompt: 'Plan the garden\nwith details' }),
      expect: async (o, c) => {
        assert.equal(o.session.title, 'Plan the garden');
        assert.equal(o.session.projectId, undefined);
        await waitForEvent(c.server.app, o.session.id, turnEnded);
        assert.equal(c.server.app.homeProject().lastUsedAt !== undefined, true);
      },
    },
    {
      name: 'starts a session in a project with a chosen config',
      input: async (c) => ({ sessionId: newId('s-'), projectId: (await c.run('projects.add', { path: c.folder('proj-session') })).project.id, prompt: 'Go', config: { model: 'fake-large', effort: 'high' } }),
      expect: (o) => assert.deepEqual(o.session.config, { agent: 'fake', model: 'fake-large', effort: 'high' }),
    },
    { name: 'refuses an unknown agent', input: () => ({ sessionId: newId('s-'), prompt: 'x', config: { agent: 'nope' } }), error: 'invalid_input' },
    {
      name: 'waits for a scheduled time without starting the agent',
      input: (c) => ({ sessionId: newId('s-'), prompt: 'Later', schedule: { runAt: c.server.app.clock.now() + 3_600_000, recurrence: { every: 1, unit: 'day', timeZone: 'Europe/London' } } }),
      expect: (o, c) => {
        assert.equal(o.session.status, 'scheduled');
        assert.equal(o.session.lastSequence, 0);
        assert.deepEqual(o.session.schedule && { prompt: o.session.schedule.prompt, repeat: o.session.schedule.repeat }, { prompt: 'Later', repeat: 'newSession' });
        assert.equal(c.server.app.events.read(o.session.id, 0).length, 0);
      },
    },
    {
      name: 'starts at once when the scheduled time has passed, and keeps a repeat',
      input: (c) => ({ sessionId: newId('s-'), prompt: 'Now', schedule: { runAt: c.server.app.clock.now() - 1000, recurrence: { every: 1, unit: 'hour', timeZone: 'UTC' }, repeat: 'sameSession' } }),
      expect: async (o, c) => {
        assert.notEqual(o.session.status, 'scheduled');
        assert.ok(o.session.schedule && o.session.schedule.runAt > c.server.app.clock.now());
        await waitForEvent(c.server.app, o.session.id, turnEnded);
      },
    },
    { name: 'refuses a bad time zone', input: () => ({ sessionId: newId('s-'), prompt: 'x', schedule: { recurrence: { every: 1, unit: 'day', timeZone: 'Mars/Olympus' } } }), error: 'invalid_input' },
    {
      name: 'waits for another session to be settled',
      input: async (c) => ({ sessionId: newId('s-'), prompt: 'Review', schedule: { afterSettled: await c.session() } }),
      expect: (o) => {
        assert.equal(o.session.status, 'scheduled');
        assert.ok(o.session.schedule?.afterSettled);
      },
    },
    {
      name: 'refuses to wait for a session in another project',
      input: async (c) => ({
        sessionId: newId('s-'),
        projectId: (await c.run('projects.add', { path: c.folder('proj-after-settled') })).project.id,
        prompt: 'Review',
        schedule: { afterSettled: await c.session() },
      }),
      error: 'invalid_input',
    },
    { name: 'refuses a time with a session to wait for', input: async (c) => ({ sessionId: newId('s-'), prompt: 'x', schedule: { afterSettled: await c.session(), runAt: c.server.app.clock.now() + 60_000 } }), error: 'invalid_input' },
  ],
  'sessions.send': [
    {
      name: 'starts a turn',
      input: async (c) => ({ sessionId: await c.session(), messageId: newId('c-'), text: 'again' }),
      expect: async (o, c, input) => {
        assert.equal(o.delivery, 'started');
        await waitForEvent(c.server.app, input.sessionId, (b) => b.type === 'message' && b.text.includes('again'));
      },
    },
    {
      name: 'sends attached files with no text',
      input: async (c) => ({ sessionId: await c.session(), messageId: newId('c-'), text: '', attachments: [{ id: 'f-1', name: 'a.txt', mimeType: 'text/plain', data: 'aGk=' }] }),
      expect: async (o, c, input) => {
        assert.equal(o.delivery, 'started');
        await waitForEvent(c.server.app, input.sessionId, (b) => b.type === 'message' && b.text.includes('a.txt'));
      },
    },
    { name: 'refuses an empty message', input: async (c) => ({ sessionId: await c.session(), messageId: newId('c-'), text: ' ' }), error: 'invalid_input' },
  ],
  'sessions.stop': [
    { name: 'does nothing when idle', input: async (c) => ({ sessionId: await c.session() }), expect: (o) => assert.equal(o.forced, false) },
    {
      name: 'force stops when asked',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: script([{ hang: true, ignoreInterrupt: true }]) });
        return { sessionId, force: true };
      },
      expect: (o) => assert.equal(o.forced, true),
    },
  ],
  'sessions.configure': [
    {
      name: 'applies from the next turn',
      input: async (c) => ({ sessionId: await c.session(), config: { model: 'fake-small' } }),
      expect: (o) => {
        assert.equal(o.session.config.model, undefined);
        assert.equal(o.session.nextConfig?.model, 'fake-small');
      },
    },
  ],
  'sessions.rename': [{ name: 'renames', input: async (c) => ({ sessionId: await c.session(), title: 'New title' }), expect: (o) => assert.equal(o.session.title, 'New title') }],
  'sessions.runNow': [
    { name: 'runs a scheduled prompt immediately', input: async c => {
      const sessionId = newId('s-');
      await c.run('sessions.create', { sessionId, prompt: 'Run early', schedule: { runAt: c.server.app.clock.now() + 60_000 } });
      return { sessionId };
    }, expect: o => { assert.notEqual(o.session.status, 'scheduled'); assert.equal(o.session.schedule, undefined); } },
    { name: 'refuses a session with no schedule', input: async c => ({ sessionId: await c.session() }), error: 'invalid_input' },
    { name: 'refuses a trashed schedule', input: async c => {
      const sessionId = newId('s-');
      await c.run('sessions.create', { sessionId, prompt: 'Later', schedule: { runAt: c.server.app.clock.now() + 60_000 } });
      await c.run('sessions.delete', { sessionId });
      return { sessionId };
    }, error: 'invalid_input' },
  ],
  'sessions.schedule': [
    {
      name: 'repeats a prompt in a session that has started',
      input: async (c) => ({ sessionId: await c.session(), prompt: 'Check again', schedule: { runAt: c.server.app.clock.now() + 3_600_000, recurrence: { every: 2, unit: 'week', weekdays: [1, 5], timeZone: 'UTC' } } }),
      expect: (o) => {
        assert.equal(o.session.status, 'idle');
        assert.equal(o.session.schedule?.repeat, 'sameSession');
        assert.equal(o.session.schedule?.prompt, 'Check again');
      },
    },
    {
      name: 'moves a session that has not started yet and keeps its prompt',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: 'Tomorrow', schedule: { runAt: c.server.app.clock.now() + 3_600_000 } });
        return { sessionId, schedule: { runAt: c.server.app.clock.now() + 7_200_000 } };
      },
      expect: (o, c) => {
        assert.equal(o.session.status, 'scheduled');
        assert.equal(o.session.schedule?.prompt, 'Tomorrow');
        assert.ok(o.session.schedule!.runAt > c.server.app.clock.now() + 3_600_000);
      },
    },
    {
      name: 'stops a repeat',
      input: async (c) => {
        const sessionId = await c.session();
        await c.run('sessions.schedule', { sessionId, prompt: 'x', schedule: { runAt: c.server.app.clock.now() + 60_000 } });
        return { sessionId };
      },
      expect: (o) => assert.equal(o.session.schedule, undefined),
    },
    {
      name: 'refuses to clear the schedule of a session that has not started',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: 'Later', schedule: { runAt: c.server.app.clock.now() + 3_600_000 } });
        return { sessionId };
      },
      error: 'invalid_input',
    },
    {
      name: 'refuses a new session per run for a session that has started',
      input: async (c) => ({ sessionId: await c.session(), prompt: 'x', schedule: { recurrence: { every: 1, unit: 'day', timeZone: 'UTC' }, repeat: 'newSession' } }),
      error: 'invalid_input',
    },
    { name: 'needs a prompt for a new schedule', input: async (c) => ({ sessionId: await c.session(), schedule: { runAt: c.server.app.clock.now() + 60_000 } }), error: 'invalid_input' },
    {
      name: 'sends a message in this session when another one is settled',
      input: async (c) => ({ sessionId: await c.session(), prompt: 'Carry on', schedule: { afterSettled: await c.session() } }),
      expect: (o) => {
        assert.equal(o.session.status, 'idle');
        assert.ok(o.session.schedule?.afterSettled);
      },
    },
    { name: "refuses to wait for the session's own settling", input: async (c) => { const sessionId = await c.session(); return { sessionId, prompt: 'x', schedule: { afterSettled: sessionId } }; }, error: 'invalid_input' },
    { name: 'refuses a repeat that waits for a session', input: async (c) => ({ sessionId: await c.session(), prompt: 'x', schedule: { afterSettled: await c.session(), recurrence: { every: 1, unit: 'day', timeZone: 'UTC' } } }), error: 'invalid_input' },
  ],
  'sessions.pin': [{ name: 'pins a session and returns synced state', input: async c => ({ sessionId: await c.session(), pinned: true }), expect: o => assert.equal(o.session.pinned, true) }],
  'sessions.unread': [
    {
      name: 'marks a read session unread',
      input: async (c) => {
        const sessionId = await c.session();
        await waitUntil(() => c.server.app.store.getSession(sessionId)!.unread === true);
        await c.run('sessions.unread', { sessionId, unread: false });
        return { sessionId, unread: true };
      },
      expect: (o) => assert.equal(o.session.unread, true),
    },
    {
      name: 'refuses to mark a settled session unread',
      input: async (c) => {
        const sessionId = await c.session();
        await c.run('sessions.settle', { sessionId });
        return { sessionId, unread: true };
      },
      error: 'invalid_input',
    },
  ],
  'sessions.snooze': [
    { name: 'snoozes a session out of the active list', input: async (c) => ({ sessionId: await c.session(), until: c.server.app.clock.now() + 3_600_000 }), expect: (o, c) => { assert.ok(o.session.snoozedUntil); assert.ok(!c.server.app.store.listSessions({ view: 'active' }).some((s) => s.id === o.session.id)); } },
    {
      name: 'wakes a snoozed session',
      input: async (c) => {
        const sessionId = await c.session();
        await c.run('sessions.snooze', { sessionId, until: c.server.app.clock.now() + 3_600_000 });
        return { sessionId };
      },
      expect: (o) => assert.equal(o.session.snoozedUntil, undefined),
    },
    { name: 'refuses a time that has passed', input: async (c) => ({ sessionId: await c.session(), until: c.server.app.clock.now() - 1000 }), error: 'invalid_input' },
  ],
  'sessions.settle': [
    { name: 'settles and keeps history', input: async (c) => ({ sessionId: await c.session() }), expect: (o) => { assert.equal(o.session.status, 'settled'); assert.ok(o.session.lastSequence > 0); } },
    {
      name: 'refuses a session that has not started yet',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: 'Later', schedule: { runAt: c.server.app.clock.now() + 3_600_000 } });
        return { sessionId };
      },
      error: 'invalid_input',
    },
  ],
  'sessions.reopen': [
    {
      name: 'reopens a settled session',
      input: async (c) => {
        const sessionId = await c.session();
        await c.run('sessions.settle', { sessionId });
        return { sessionId };
      },
      expect: (o) => assert.equal(o.session.status, 'idle'),
    },
  ],
  'sessions.delete': [{ name: 'moves to the trash with a purge date 30 days on', input: async (c) => ({ sessionId: await c.session() }), expect: (o) => assert.equal(o.session.purgeAt! - o.session.trashedAt!, 30 * 86400000) }],
  'sessions.restore': [
    {
      name: 'brings a session back',
      input: async (c) => {
        const sessionId = await c.session();
        await c.run('sessions.delete', { sessionId });
        return { sessionId };
      },
      expect: (o) => assert.equal(o.session.trashedAt, undefined),
    },
  ],
  'sessions.purge': [
    {
      name: 'deletes a trashed session for good',
      input: async (c) => {
        const sessionId = await c.session();
        await c.run('sessions.delete', { sessionId });
        return { sessionId };
      },
      expect: async (o, c) => assert.equal(c.server.app.store.getSession(o.sessionId), undefined),
    },
    { name: 'refuses a session that is not in the trash', input: async (c) => ({ sessionId: await c.session() }), error: 'invalid_input' },
  ],
  'sessions.fork': [
    {
      name: 'forks natively when the agent can',
      input: async (c) => {
        const sessionId = await c.session('fork me');
        return { sessionId, atSequence: c.server.app.events.currentSequence(sessionId), newSessionId: newId('s-') };
      },
      expect: (o) => {
        assert.equal(o.session.forkedFrom?.method, 'native');
        assert.match(o.session.title, /\(fork\)$/);
      },
    },
    {
      name: 'sends a first message in the fork',
      input: async (c) => {
        const sessionId = await c.session('fork and send');
        return { sessionId, atSequence: c.server.app.events.currentSequence(sessionId), newSessionId: newId('s-'), messageId: newId('c-'), text: 'in the fork' };
      },
      expect: async (o, c) => {
        await waitForEvent(c.server.app, o.session.id, (b) => b.type === 'message' && b.text.includes('in the fork'));
      },
    },
    {
      name: 'replays when there is no agent message at the fork point yet',
      input: async (c) => ({ sessionId: await c.session('fork early'), atSequence: 1, newSessionId: newId('s-') }),
      expect: (o) => assert.equal(o.session.forkedFrom?.method, 'replay'),
    },
    {
      name: 'says why it cannot fork during a turn',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: script([{ hang: true }]) });
        return { sessionId, atSequence: 1, newSessionId: newId('s-') };
      },
      error: 'busy',
    },
  ],
  'secrets.run': [
    {
      name: 'runs the command with the value and redacts it from the output',
      input: async (c) => {
        const sessionId = await c.session();
        void waitForEvent(c.server.app, sessionId, (b) => b.type === 'approvalRequested').then((e) =>
          c.run('secrets.answer', { sessionId, requestId: (e.body as { requestId: string }).requestId, values: { password: 'correct horse' } }),
        );
        return { sessionId, label: 'Test password', reason: 'To test', command: ['cat'], secrets: [{ name: 'password', label: 'Password', deliver: 'stdin' }] };
      },
      expect: (o) => assert.deepEqual(o, { status: 'ran', exitCode: 0, stdout: '[redacted]\n', stderr: '' }),
    },
    { name: 'needs a command', input: async (c) => ({ sessionId: await c.session(), label: 'x', reason: 'x', command: [], secrets: [{ name: 'p', label: 'P', deliver: 'stdin' }] }), error: 'invalid_input' },
    { name: 'opens only web pages', input: async (c) => ({ sessionId: await c.session(), label: 'x', reason: 'x', url: 'javascript:alert(1)', command: ['true'], secrets: [{ name: 'p', label: 'P', deliver: 'stdin' }] }), error: 'invalid_input' },
  ],
  'secrets.answer': [
    {
      name: 'answers a request for a secret',
      input: async (c) => {
        const sessionId = await c.session();
        void c.run('secrets.run', { sessionId, label: 'Token', reason: 'To test', command: ['true'], secrets: [{ name: 'TOKEN', label: 'Token', deliver: 'env' }] });
        const e = await waitForEvent(c.server.app, sessionId, (b) => b.type === 'approvalRequested');
        return { sessionId, requestId: (e.body as { requestId: string }).requestId, values: { TOKEN: 't' } };
      },
      expect: (o) => assert.equal(o.resolved, true),
    },
    { name: 'fails for a request that is gone', input: async (c) => ({ sessionId: await c.session(), requestId: 'nope', values: {} }), error: 'not_found' },
  ],
  'approvals.answer': [
    {
      name: 'answers an approval',
      input: async (c) => {
        const sessionId = newId('s-');
        await c.run('sessions.create', { sessionId, prompt: script([{ approval: 'rm -rf build' }]) });
        const e = await waitForEvent(c.server.app, sessionId, (b) => b.type === 'approvalRequested');
        return { sessionId, requestId: (e.body as { requestId: string }).requestId, optionId: 'allow' };
      },
      expect: async (o, c, input) => {
        assert.equal(o.resolved, true);
        await waitForEvent(c.server.app, input.sessionId, (b) => b.type === 'message' && b.text.startsWith('Approved'));
      },
    },
    { name: 'reports an unknown request', input: async (c) => ({ sessionId: await c.session(), requestId: 'nope', optionId: 'allow' }), error: 'not_found' },
  ],
  'terminal.open': [{ name: 'opens one terminal per session', input: async (c) => ({ sessionId: await c.session() }), expect: async (o, c, input) => assert.equal((await c.run('terminal.open', input)).terminal.terminalId, o.terminal.terminalId) }],
  'terminal.close': [
    { name: 'closes a terminal', input: async (c) => ({ terminalId: (await c.run('terminal.open', { sessionId: await c.session() })).terminal.terminalId }), expect: (o) => assert.equal(o.closed, true) },
  ],
  'terminal.list': [{ name: 'lists terminals', input: async (c) => { const sessionId = await c.session(); await c.run('terminal.open', { sessionId }); return { sessionId }; }, expect: (o) => assert.equal(o.terminals.length, 1) }],
  'settings.list': [
    { name: 'lists typed, self-describing settings', input: () => ({ scope: 'server' }), expect: (o) => assert.ok(o.settings.find((s) => s.key === 'defaults.agent')?.allowed?.includes('fake')) },
  ],
  'settings.set': [
    { name: 'changes a server setting', input: () => ({ key: 'push.enabled', scope: 'server', value: false }), expect: (o) => assert.equal(o.setting.value, false) },
    { name: 'checks the value type', input: () => ({ key: 'push.enabled', scope: 'server', value: 'yes' }), error: 'invalid_input' },
    { name: 'checks allowed values', input: () => ({ key: 'defaults.agent', scope: 'server', value: 'everything' }), error: 'invalid_input' },
  ],
  'devices.report': [
    {
      name: 'stores the actual state next to the desired state',
      input: () => ({ actual: { 'notifications.enabled': false } }),
      expect: (o) => {
        const s = o.settings.find((x) => x.key === 'notifications.enabled')!;
        assert.equal(s.scope, `device:${PHONE_ID}`);
        assert.equal(s.value, true);
        assert.equal(s.actual, false);
        assert.equal(s.systemScreen, 'appNotificationSettings');
      },
    },
    {
      name: 'lists a setting only one kind of device has once the device reports it',
      input: () => ({ actual: { 'notifications.enabled': true, 'app.launchAtLogin': false } }),
      expect: (o) => {
        const keys = o.settings.map((x) => x.key);
        assert.ok(keys.includes('app.launchAtLogin'));
        assert.ok(!keys.includes('notifications.alertStyle'));
        assert.ok(!keys.includes('battery.unrestricted'));
      },
    },
  ],
  'push.register': [{ name: 'registers a token', input: () => ({ token: 'tok-1', platform: 'android' }), expect: (o, c) => { assert.equal(o.registered, true); assert.equal(c.server.app.store.pushTokens()[0].token, 'tok-1'); } }],
  'push.test': [
    {
      name: 'says push is not set up when the server has no key',
      input: () => ({}),
      expect: async (o, c) => {
        assert.deepEqual({ ...o, devices: 0 }, { configured: false, devices: 0, sent: 0, errors: [] });
        const entry = (await c.run('settings.list', { scope: 'server' })).settings.find((e) => e.key === 'push.enabled')!;
        assert.match(entry.note!, /isn’t set up.*confidence push-key/);
      },
    },
    {
      name: 'sends a test notification to every registered device, and drops a dead token',
      input: (c) => {
        writeFileSync(join(c.server.app.config.dataDir, 'firebase-service-account.json'), JSON.stringify({ type: 'service_account', project_id: 'proj-1', client_email: 'a@proj-1.iam.gserviceaccount.com', private_key: 'unused by the fake sender' }));
        c.server.app.store.putPushToken('dev-live', 'live-token', 'android', 1);
        c.server.app.store.putPushToken('dev-dead', 'dead-token', 'android', 1);
        c.server.push.invalid.add('dead-token');
        return {};
      },
      expect: async (o, c) => {
        assert.equal(o.configured, true);
        assert.equal(o.projectId, 'proj-1');
        assert.ok(c.server.push.sent.some((p) => p.token === 'live-token' && p.notification.body === 'Push notifications work.'));
        assert.equal(o.errors.filter((e) => e.startsWith('Device dev-dead')).length, 1);
        assert.ok(!c.server.app.store.pushTokens().some((t) => t.deviceId === 'dev-dead'));
        const entry = (await c.run('settings.list', { scope: 'server' })).settings.find((e) => e.key === 'push.enabled')!;
        assert.equal(entry.note, 'Push to phones goes through Firebase project proj-1.');
        rmSync(join(c.server.app.config.dataDir, 'firebase-service-account.json'));
      },
    },
  ],
  'undo.list': [{ name: 'lists undo history', input: async (c) => { await c.run('settings.set', { key: 'server.name', scope: 'server', value: 'box' }); return {}; }, expect: (o) => assert.ok(o.entries.length > 0) }],
  'undo.run': [
    {
      name: 'undoes an earlier action',
      input: async (c) => {
        const r = await c.phone.command('settings.set', { key: 'server.name', scope: 'server', value: 'other' });
        return { undoId: r.undo!.undoId };
      },
      expect: async (o, c) => {
        assert.equal(o.entry.undone, true);
        assert.equal(c.server.app.settings.get('server.name'), 'box');
      },
    },
    { name: 'refuses to undo twice', input: async (c) => { const r = await c.phone.command('settings.set', { key: 'server.name', scope: 'server', value: 'x' }); await c.run('undo.run', { undoId: r.undo!.undoId }); return { undoId: r.undo!.undoId }; }, error: 'already_undone' },
  ],
  'commands.receipts': [
    {
      name: 'says which commands arrived',
      input: async (c) => {
        await c.phone.command('sessions.rename', { sessionId: await c.session(), title: 'x' }, 'cmd-known');
        return { commandIds: ['cmd-known', 'cmd-unknown'] };
      },
      expect: (o) => {
        assert.deepEqual(o.received.map((r) => r.commandId), ['cmd-known']);
        assert.deepEqual(o.missing, ['cmd-unknown']);
      },
    },
    {
      name: 'gives the error of a command that failed',
      input: async (c) => {
        await c.phone.command('sessions.send', { sessionId: await c.session(), messageId: newId('c-'), text: ' ' }, 'cmd-failed');
        return { commandIds: ['cmd-failed'] };
      },
      expect: (o) => {
        assert.equal(o.received[0].ok, false);
        assert.deepEqual(o.received[0].error, { code: 'invalid_input', message: 'The message is empty' });
      },
    },
  ],
  'audit.list': [{ name: 'lists agent-run operations', input: () => ({}), expect: (o) => assert.ok(Array.isArray(o.entries)) }],
};

test('every operation has a contract test', () => {
  const missing = Object.keys(operations).filter((op) => !(contracts as Record<string, unknown[]>)[op]?.length);
  assert.deepEqual(missing, []);
});

for (const op of Object.keys(operations) as OperationName[]) {
  for (const c of (contracts[op] ?? []) as Case<OperationName>[]) {
    test(`${op}: ${c.name}`, async () => {
      const context = ctx();
      const input = await c.input(context);
      assert.deepEqual(validate(operations[op].inputType, input), [], 'the test input matches the schema');
      const result = await phone.command(op, input);
      if (c.error) {
        assert.equal(result.ok, false, `expected ${c.error}, got ${JSON.stringify(result.output)}`);
        assert.equal(result.error?.code, c.error, result.error?.message);
        return;
      }
      assert.equal(result.ok, true, JSON.stringify(result.error));
      assert.deepEqual(validate(operations[op].outputType, result.output), []);
      if (operations[op].kind === 'reversible') assert.ok(result.undo, 'reversible operations return an undo entry');
      if (operations[op].kind === 'create') assert.equal(result.undo, undefined, 'create operations offer no undo');
      await c.expect?.(result.output as never, context, input as never);
    });
  }
}
