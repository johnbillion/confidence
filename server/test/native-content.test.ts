// Files sent to each agent in its own content types, and images the agent sees or makes kept in
// the events. The adapters are fed directly, with no agent process.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AcpAgent, acpPrompt } from '../src/agents/acp.ts';
import { ClaudeAgent, claudeContent } from '../src/agents/claude.ts';
import { CodexAgent, codexInput } from '../src/agents/codex.ts';
import type { AgentHost } from '../src/agents/types.ts';
import { copyAgentImage, fileKind, MAX_ATTACHMENT_BYTES, saveAgentImage } from '../src/attachments.ts';
import type { Attachment, EventBody, ToolResultEvent } from '../src/generated/protocol.ts';

const dir = mkdtempSync(join(tmpdir(), 'confidence-native-'));
after(() => rmSync(dir, { recursive: true, force: true }));

function saved(name: string, mimeType: string, bytes: Buffer | string): Attachment {
  const folder = join(dir, 'in', name);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, bytes);
  return { id: `f-${name}`, name, mimeType, size: Buffer.byteLength(bytes), path };
}

const png = saved('pic.png', 'image/png', Buffer.from('png-bytes'));
const pdf = saved('doc.pdf', 'application/pdf', Buffer.from('%PDF-1.7'));
const txt = saved('notes.txt', 'text/plain', 'hello');
const mp3 = saved('voice.mp3', 'audio/mpeg', Buffer.from('mp3'));
const mp4 = saved('clip.mp4', 'video/mp4', Buffer.from('mp4'));
const zip = saved('code.zip', 'application/zip', Buffer.from('zip'));
const svg = saved('logo.svg', 'image/svg+xml', '<svg/>');
const gone: Attachment = { id: 'f-gone', name: 'gone.png', mimeType: 'image/png', size: 1, path: join(dir, 'nowhere.png') };
const all = [png, pdf, txt, mp3, mp4, zip, svg];

function fakeHost() {
  const events: EventBody[] = [];
  const host: AgentHost = {
    emit: (body) => void events.push(body),
    requestApproval: () => Promise.reject(new Error('not used')),
    turnEnded: () => {},
    backgroundWork: () => {},
    titled: () => {},
    subagent: () => {},
    subagentEvent: () => {},
    exited: () => {},
    log: () => {},
  };
  const results = () => events.filter((e): e is ToolResultEvent => e.type === 'toolResult');
  return { host, events, results };
}

test('file kinds: raster images, audio, video, PDFs and text; other images are other files', () => {
  assert.deepEqual(
    ['image/png', 'IMAGE/JPEG', 'image/webp; q=1', 'image/svg+xml', 'audio/ogg', 'video/quicktime', 'application/pdf', 'text/markdown', 'application/zip'].map(fileKind),
    ['image', 'image', 'image', 'other', 'audio', 'video', 'pdf', 'text', 'other'],
  );
});

test('Claude gets images as image blocks and PDFs and text files as documents, after the text', () => {
  const content = claudeContent('look', all);
  assert.ok(Array.isArray(content));
  assert.deepEqual(content, [
    { type: 'text', text: 'look' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('png-bytes').toString('base64') } },
    { type: 'document', title: 'doc.pdf', source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from('%PDF-1.7').toString('base64') } },
    { type: 'document', title: 'notes.txt', source: { type: 'text', media_type: 'text/plain', data: 'hello' } },
  ]);
});

test('Claude gets plain text when no file has a block, and a missing or too large image is left to its path', () => {
  assert.equal(claudeContent('look', undefined), 'look');
  assert.equal(claudeContent('look', [mp4, zip, gone]), 'look');
  const big = saved('big.png', 'image/png', Buffer.alloc(4 * 1024 * 1024));
  assert.equal(claudeContent('look', [big]), 'look');
});

test('Claude steering sends the files too', async () => {
  const { host } = fakeHost();
  const agent = new ClaudeAgent(host);
  const pushed: any[] = [];
  Object.assign(agent, { inbox: { push: (m: unknown) => pushed.push(m) } });
  await agent.startTurn('first', 'm-1', [png]);
  await agent.steer('second', 'm-2', [txt]);
  await agent.steer('third', 'm-3');
  assert.equal(pushed[0].message.content[1].type, 'image');
  assert.equal(pushed[1].message.content[1].type, 'document');
  assert.equal(pushed[2].message.content, 'third');
});

test('Codex gets images as localImage, audio as localAudio and other files as mentions, but not videos', () => {
  assert.deepEqual(codexInput('look', all), [
    { type: 'text', text: 'look', text_elements: [] },
    { type: 'localImage', path: png.path },
    { type: 'mention', name: 'doc.pdf', path: pdf.path },
    { type: 'mention', name: 'notes.txt', path: txt.path },
    { type: 'localAudio', path: mp3.path },
    { type: 'mention', name: 'code.zip', path: zip.path },
    { type: 'mention', name: 'logo.svg', path: svg.path },
  ]);
  assert.deepEqual(codexInput('look', undefined), [{ type: 'text', text: 'look', text_elements: [] }]);
});

test('Codex turns and steers send the input items', async () => {
  const { host } = fakeHost();
  const agent = new CodexAgent(host);
  const calls: { method: string; params: any }[] = [];
  const rpc = { request: async (method: string, params: any) => (calls.push({ method, params }), { turn: { id: 't-1' } }) };
  Object.assign(agent, { rpc, threadId: 'main', titling: true, config: { agent: 'codex' } });
  await agent.startTurn('first', 'm-1', [png]);
  await agent.steer('second', 'm-2', [mp3]);
  assert.deepEqual(calls.map((c) => [c.method, c.params.input.map((i: { type: string }) => i.type)]), [['turn/start', ['text', 'localImage']], ['turn/steer', ['text', 'localAudio']]]);
});

test('ACP gets only what the agent said it takes, and resource links for other files', () => {
  const uri = (a: Attachment) => pathToFileURL(a.path).href;
  const link = (a: Attachment) => ({ type: 'resource_link', uri: uri(a), name: a.name, mimeType: a.mimeType, size: a.size });
  // Every ACP agent takes text and resource links.
  assert.deepEqual(acpPrompt('look', all), [{ type: 'text', text: 'look' }, link(pdf), link(txt), link(mp3), link(zip), link(svg)]);
  assert.deepEqual(acpPrompt('look', all, { image: true, audio: true, embeddedContext: true }), [
    { type: 'text', text: 'look' },
    { type: 'image', mimeType: 'image/png', data: Buffer.from('png-bytes').toString('base64'), uri: uri(png) },
    { type: 'resource', resource: { uri: uri(pdf), mimeType: 'application/pdf', blob: Buffer.from('%PDF-1.7').toString('base64') } },
    { type: 'resource', resource: { uri: uri(txt), mimeType: 'text/plain', text: 'hello' } },
    { type: 'audio', mimeType: 'audio/mpeg', data: Buffer.from('mp3').toString('base64') },
    { type: 'resource', resource: { uri: uri(zip), mimeType: 'application/zip', blob: Buffer.from('zip').toString('base64') } },
    { type: 'resource', resource: { uri: uri(svg), mimeType: 'image/svg+xml', blob: Buffer.from('<svg/>').toString('base64') } },
  ]);
  // Audio the agent doesn't take as a block goes as another file.
  assert.deepEqual(acpPrompt('look', [mp3], { embeddedContext: true })[1], { type: 'resource', resource: { uri: uri(mp3), mimeType: 'audio/mpeg', blob: Buffer.from('mp3').toString('base64') } });
});

test('an ACP turn sends the prompt blocks for the capabilities from initialize', async () => {
  const { host } = fakeHost();
  const agent = new AcpAgent(host, { id: 'x', name: 'X', command: 'x' });
  let prompt: any[] = [];
  const rpc = { request: (_m: string, p: any) => ((prompt = p.prompt), new Promise(() => {})) };
  Object.assign(agent, { rpc, sessionId: 'acp-1', capabilities: { promptCapabilities: { image: true } } });
  await agent.startTurn('look', 'm-1', [png, zip]);
  assert.deepEqual(prompt.map((b) => b.type), ['text', 'image', 'resource_link']);
});

test('agent images are saved in the session folder, up to the size limit', () => {
  const folder = join(dir, 'session-a');
  const a = saveAgentImage(folder, Buffer.from('img'), 'image/png')!;
  assert.ok(a.path.startsWith(join(folder, a.id) + '/'));
  assert.equal(a.name, 'image.png');
  assert.equal(readFileSync(a.path, 'utf8'), 'img');
  assert.equal(saveAgentImage(undefined, Buffer.from('img'), 'image/png'), undefined);
  assert.equal(saveAgentImage(folder, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1), 'image/png'), undefined);
  const copy = copyAgentImage(folder, png.path)!;
  assert.deepEqual([copy.name, copy.mimeType, readFileSync(copy.path, 'utf8')], ['pic.png', 'image/png', 'png-bytes']);
  assert.equal(copyAgentImage(folder, gone.path), undefined);
});

test("Claude tool results keep their images as well as their text", () => {
  const { host, results } = fakeHost();
  const agent = new ClaudeAgent(host);
  Object.assign(agent, { filesDir: join(dir, 'claude') });
  const data = Buffer.from('shot').toString('base64');
  (agent as unknown as { handle(m: unknown): void }).handle({
    type: 'user',
    parent_tool_use_id: null,
    message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: [{ type: 'text', text: 'Read the image' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }] }] },
  });
  const [r] = results();
  assert.equal(r!.output, 'Read the image');
  assert.equal(r!.images?.length, 1);
  assert.equal(r!.images![0]!.mimeType, 'image/jpeg');
  assert.equal(readFileSync(r!.images![0]!.path, 'utf8'), 'shot');
});

test('Codex image views, generated images and MCP images are kept as tool results', () => {
  const { host, events, results } = fakeHost();
  const agent = new CodexAgent(host);
  Object.assign(agent, { filesDir: join(dir, 'codex'), threadId: 'main' });
  const notify = (method: string, item: unknown) => (agent as unknown as { onNotification(m: string, p: unknown): void }).onNotification(method, { threadId: 'main', turnId: 't-1', item });
  notify('item/started', { type: 'imageView', id: 'v-1', path: png.path });
  notify('item/completed', { type: 'imageView', id: 'v-1', path: png.path });
  notify('item/started', { type: 'imageGeneration', id: 'g-1', status: 'inProgress', revisedPrompt: 'A red fox', failure: null });
  notify('item/completed', { type: 'imageGeneration', id: 'g-1', status: 'completed', revisedPrompt: 'A red fox', failure: null, result: Buffer.from('fox').toString('base64') });
  notify('item/completed', { type: 'imageGeneration', id: 'g-2', status: 'completed', failure: null, savedPath: png.path, result: '' });
  notify('item/completed', { type: 'imageGeneration', id: 'g-3', status: 'failed', failure: { type: 'usageLimitExceeded', limitId: 'images', resetsAt: null } });
  notify('item/completed', { type: 'mcpToolCall', id: 'mcp-1', result: { content: [{ type: 'text', text: 'chart' }, { type: 'image', data: Buffer.from('chart').toString('base64'), mimeType: 'image/png' }] } });

  const calls = events.filter((e) => e.type === 'toolCall');
  assert.deepEqual(calls.map((c) => c.type === 'toolCall' && [c.name, c.title]), [['imageView', png.path], ['imageGeneration', 'A red fox']]);
  const byId = new Map(results().map((r) => [r.itemId, r]));
  const bytes = (id: string) => readFileSync(byId.get(id)!.images![0]!.path, 'utf8');
  assert.equal(bytes('v-1'), 'png-bytes');
  assert.notEqual(byId.get('v-1')!.images![0]!.path, png.path, 'the viewed image is copied, so it outlives the original');
  assert.equal(bytes('g-1'), 'fox');
  assert.equal(bytes('g-2'), 'png-bytes');
  assert.deepEqual([byId.get('g-3')!.isError, byId.get('g-3')!.images], [true, undefined]);
  assert.equal(byId.get('mcp-1')!.output, 'chart');
  assert.equal(bytes('mcp-1'), 'chart');
});

test('ACP tool call images are kept as tool results', () => {
  const { host, results } = fakeHost();
  const agent = new AcpAgent(host, { id: 'x', name: 'X', command: 'x' });
  Object.assign(agent, { filesDir: join(dir, 'acp') });
  (agent as unknown as { onUpdate(u: unknown): void }).onUpdate({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tc-1',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'done' } }, { type: 'content', content: { type: 'image', mimeType: 'image/webp', data: Buffer.from('webp').toString('base64') } }],
  });
  const [r] = results();
  assert.equal(r!.output, 'done');
  assert.equal(r!.images![0]!.mimeType, 'image/webp');
  assert.equal(readFileSync(r!.images![0]!.path, 'utf8'), 'webp');
});
