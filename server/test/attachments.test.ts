// Files attached to messages: saved under the data folder, recorded on the user's message event,
// passed to the agent as paths and as the files themselves, and removed when no session refers
// to them any more.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { newId } from '../src/util.ts';
import type { Client } from '../src/client.ts';
import type { UserMessageEvent } from '../src/generated/protocol.ts';
import { MAX_ATTACHMENT_BYTES, promptWithAttachments, safeFileName, saveAgentImage } from '../src/attachments.ts';
import { fakeAgentLog } from '../src/agents/fake.ts';
import { transcript } from '../src/protocol/compact.ts';
import { script, startServer, turnEnded, waitForEvent, waitUntil, type TestServer } from './helpers.ts';

let server: TestServer;
let phone: Client;

before(async () => {
  server = await startServer();
  phone = await server.device();
});
after(() => server.close());

const file = (id: string, name: string, text: string, mimeType = 'text/plain') => ({ id, name, mimeType, data: Buffer.from(text).toString('base64') });
const userMessages = (sessionId: string) =>
  server.app.events.read(sessionId, 0).map((e) => e.body).filter((b): b is UserMessageEvent => b.type === 'userMessage');

test('a new session saves its attached files and tells the agent where they are', async () => {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: '', attachments: [file('f-1', 'notes.txt', 'hello'), file('f-2', 'pic.png', 'png', 'image/png')] });
  await waitForEvent(server.app, sessionId, turnEnded);
  const [m] = userMessages(sessionId);
  assert.equal(m.text, '');
  assert.deepEqual(m.attachments?.map((a) => [a.name, a.mimeType, a.size]), [['notes.txt', 'text/plain', 5], ['pic.png', 'image/png', 3]]);
  const path = m.attachments![0].path;
  assert.equal(path, join(server.app.attachmentsPath, sessionId, 'f-1', 'notes.txt'));
  assert.equal(readFileSync(path, 'utf8'), 'hello');
  const session = await phone.run('sessions.get', { sessionId });
  assert.equal(session.session.title, 'notes.txt, pic.png');
  // The fake agent echoes only the end of its prompt.
  await waitForEvent(server.app, sessionId, (b) => b.type === 'message' && b.text.includes(m.attachments![1].path));
});

test('a message keeps its text and the agent gets the text and the paths', async () => {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'start' });
  await waitForEvent(server.app, sessionId, turnEnded);
  await phone.run('sessions.send', { sessionId, messageId: 'm-1', text: 'Look at this', attachments: [file('f-9', 'log.txt', 'boom')] });
  const m = userMessages(sessionId).find((u) => u.messageId === 'm-1')!;
  assert.equal(m.text, 'Look at this');
  const reply = await waitForEvent(server.app, sessionId, (b) => b.type === 'message' && b.text.includes('Look at this'));
  assert.ok(reply.body.type === 'message' && reply.body.text.includes(m.attachments![0].path));
});

test('a queued message keeps its attachments for the next turn', async () => {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: script([{ sleep: 150 }, { text: 'first done' }]) });
  const r = await phone.run('sessions.send', { sessionId, messageId: 'm-q', text: 'later', attachments: [file('f-q', 'q.txt', 'q')] });
  assert.equal(r.delivery, 'queued');
  await waitForEvent(server.app, sessionId, (b) => b.type === 'message' && b.text.includes('q.txt'));
});

test('the agent gets the saved files with the message, started, steered or queued', async () => {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'first', attachments: [file('f-s1', 'one.png', 'one', 'image/png')], config: { agent: 'fake-steer' } });
  await waitForEvent(server.app, sessionId, turnEnded);
  const sent = (id: string) => fakeAgentLog.find((l) => l.attachments?.some((a) => a.id === id));
  assert.deepEqual(sent('f-s1')!.attachments!.map((a) => [a.name, a.mimeType, readFileSync(a.path, 'utf8')]), [['one.png', 'image/png', 'one']]);

  await phone.run('sessions.send', { sessionId, messageId: 'm-run', text: script([{ sleep: 150 }, { text: 'done' }]) });
  const steered = await phone.run('sessions.send', { sessionId, messageId: 'm-s', text: 'now', attachments: [file('f-s2', 'two.txt', 'two')] });
  const queued = await phone.run('sessions.send', { sessionId, messageId: 'm-q2', text: 'after', attachments: [file('f-s3', 'three.txt', 'three')], queue: true });
  assert.deepEqual([steered.delivery, queued.delivery], ['steered', 'queued']);
  assert.equal(sent('f-s2')!.steered, true);
  await waitUntil(() => !!sent('f-s3'));
  assert.ok(sent('f-s3')!.prompt.includes(sent('f-s3')!.attachments![0]!.path), 'the text still lists the path');
});

test('sessions.attachment reads an image the agent saw or made', async () => {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'p' });
  await waitForEvent(server.app, sessionId, turnEnded);
  const image = saveAgentImage(join(server.app.attachmentsPath, sessionId), Buffer.from('made'), 'image/png')!;
  server.app.events.append(sessionId, { type: 'toolResult', itemId: 'gen-1', images: [image] });
  const got = await phone.run('sessions.attachment', { sessionId, attachmentId: image.id });
  assert.deepEqual([got.name, got.mimeType, Buffer.from(got.data, 'base64').toString()], ['image.png', 'image/png', 'made']);
});

test('sessions.file reads only images and videos the session mentions, by path or file URL', async () => {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'p' });
  await waitForEvent(server.app, sessionId, turnEnded);
  const clip = join(server.dir, 'my clip.mp4');
  writeFileSync(clip, 'mp4');
  const disguised = join(server.dir, 'disguised.png');
  const secret = join(server.dir, 'secret.txt');
  writeFileSync(secret, 'secret');
  symlinkSync(secret, disguised);
  const gone = join(server.dir, 'gone.png');
  server.app.runtime.emit(sessionId, { type: 'message', itemId: 'i-1', text: `[clip](${pathToFileURL(clip).href}) ![x](${disguised}) ![y](${gone})` });

  const got = await phone.run('sessions.file', { sessionId, path: clip });
  assert.deepEqual([got.name, got.mimeType, Buffer.from(got.data, 'base64').toString()], ['my clip.mp4', 'video/mp4', 'mp4']);
  await assert.rejects(phone.run('sessions.file', { sessionId, path: disguised }), /not an image or video/);
  await assert.rejects(phone.run('sessions.file', { sessionId, path: gone }), /not an image or video/);
  await assert.rejects(phone.run('sessions.file', { sessionId, path: 'shot.png' }), /doesn't mention/);
});

test('a resent command saves its files once', async () => {
  const sessionId = newId('s-');
  await phone.run('sessions.create', { sessionId, prompt: 'start' });
  const input = { sessionId, messageId: 'm-r', text: 'once', attachments: [file('f-r', 'r.txt', 'r')] };
  await phone.run('sessions.send', input, 'cmd-resend');
  const again = await phone.command('sessions.send', input, 'cmd-resend');
  assert.equal(again.duplicate, true);
  assert.equal(userMessages(sessionId).filter((u) => u.messageId === 'm-r').length, 1);
});

test('bad attachments are refused before anything is made', async () => {
  const refuse = async (attachments: ReturnType<typeof file>[], sessionId = newId('s-')) => {
    await assert.rejects(phone.run('sessions.create', { sessionId, prompt: 'x', attachments }), { code: 'invalid_input' });
    assert.equal(server.app.store.getSession(sessionId), undefined);
    assert.equal(existsSync(join(server.app.attachmentsPath, sessionId)), false);
  };
  await refuse([{ ...file('f-1', 'a.txt', 'a'), data: 'not base64!' }]);
  await refuse([file('../up', 'a.txt', 'a')]);
  await refuse([file('f-1', 'a.txt', 'a'), file('f-1', 'b.txt', 'b')]);
  await refuse(Array.from({ length: 11 }, (_, i) => file(`f-${i}`, 'a.txt', 'a')));
  await refuse([{ id: 'f-big', name: 'big.bin', mimeType: 'application/octet-stream', data: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64') }]);
  await refuse([file('f-1', 'a.txt', 'a')], 'bad/session');
});

test('file names cannot leave their folder', () => {
  assert.equal(safeFileName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeFileName('..'), 'file');
  assert.equal(safeFileName('a\nb.txt'), 'ab.txt');
  assert.equal(safeFileName('  '), 'file');
});

test('a replayed history lists the attached files', () => {
  const a = { id: 'f', name: 'x.txt', mimeType: 'text/plain', size: 1, path: '/data/attachments/s/f/x.txt' };
  const t = transcript([{ sessionId: 's', sequence: 1, at: 0, body: { type: 'userMessage', messageId: 'm', text: 'see', attachments: [a] } }]);
  assert.ok(t.includes('see') && t.includes(a.path));
  assert.equal(promptWithAttachments('see', []), 'see');
});

test('sessions.attachment reads only files inside the attachments folder', async () => {
  const parent = newId('s-');
  await phone.run('sessions.create', { sessionId: parent, prompt: '', attachments: [file('f-a', 'a.txt', 'aaa'), file('f-b', 'b.txt', 'bbb')] });
  await waitForEvent(server.app, parent, turnEnded);
  const fork = newId('s-');
  await phone.run('sessions.fork', { sessionId: parent, atSequence: server.app.events.currentSequence(parent), newSessionId: fork });
  const got = await phone.run('sessions.attachment', { sessionId: fork, attachmentId: 'f-a' });
  assert.equal(Buffer.from(got.data, 'base64').toString(), 'aaa');

  const [m] = userMessages(parent);
  const outside = join(server.dir, 'outside.txt');
  writeFileSync(outside, 'secret');
  rmSync(m.attachments![0].path);
  symlinkSync(outside, m.attachments![0].path);
  await assert.rejects(phone.run('sessions.attachment', { sessionId: parent, attachmentId: 'f-a' }), /no longer on the server/);
  rmSync(m.attachments![1].path);
  await assert.rejects(phone.run('sessions.attachment', { sessionId: parent, attachmentId: 'f-b' }), /no longer on the server/);
});

test('deleting a session for good removes its files, unless a fork still refers to them', async () => {
  const parent = newId('s-');
  await phone.run('sessions.create', { sessionId: parent, prompt: 'p', attachments: [file('f-p', 'p.txt', 'p')] });
  await waitForEvent(server.app, parent, turnEnded);
  const dir = join(server.app.attachmentsPath, parent);
  const fork = newId('s-');
  await phone.run('sessions.fork', { sessionId: parent, atSequence: server.app.events.currentSequence(parent), newSessionId: fork });
  await phone.run('sessions.delete', { sessionId: parent });
  await phone.run('sessions.purge', { sessionId: parent });
  assert.ok(existsSync(dir));

  const lone = newId('s-');
  await phone.run('sessions.create', { sessionId: lone, prompt: 'l', attachments: [file('f-l', 'l.txt', 'l')] });
  await waitForEvent(server.app, lone, turnEnded);
  await phone.run('sessions.delete', { sessionId: lone });
  await phone.run('sessions.purge', { sessionId: lone });
  assert.equal(existsSync(join(server.app.attachmentsPath, lone)), false);
});
