// Images and videos shown inline in the chat: sent files, files from other devices, tool result
// images and files an agent's message links to, with the full-screen viewer and the offline cache.
import { fireEvent, screen } from './ui.tsx';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { Network } from '../src/core/platform.ts';
import { MemoryPersistence } from '../src/app/persist.ts';
import { absent, allTestIds, byTestId, eventually, gone, launch, run, type, type Launched } from './ui.tsx';

const PNG = 'iVBORw0KGgo=';

async function openSession(t: Launched, prompt = 'hi') {
  await eventually(() => byTestId('new-session'));
  fireEvent.click(byTestId('new-session'));
  await eventually(() => byTestId('message-input'));
  type('message-input', prompt);
  fireEvent.click(byTestId('send'));
  await eventually(() => screen.getByText(`You said: ${prompt}`));
  return [...t.server.sessions.keys()][0]!;
}

const fetched = (t: Launched, op: string) => t.server.ran.filter((c) => c.op === op).length;

await run('an image sent from this device shows from its own copy, and a text file keeps its chip', async (t) => {
  await openSession(t);
  const input = byTestId('file-input') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['png'], 'shot.png', { type: 'image/png' }), new File(['hello'], 'notes.txt', { type: 'text/plain' })] });
  fireEvent.change(input);
  await eventually(() => assert.equal(allTestIds('draft-attachment').length, 2));
  fireEvent.click(byTestId('send'));
  const img = await eventually(() => byTestId('media-image'));
  assert.equal(img.getAttribute('aria-label'), 'Open shot.png');
  assert.ok(img.querySelector('img')?.getAttribute('src')?.startsWith('blob:'));
  assert.equal(allTestIds('message-attachment').length, 1, 'the text file is still a chip');
  assert.ok(byTestId('message-attachment').textContent?.includes('notes.txt'));
  // The bytes move to the media cache once the message is sent, instead of being deleted.
  await eventually(() => assert.equal((t.persistence as MemoryPersistence).data.get('media')!.size, 1));
  assert.equal(fetched(t, 'sessions.attachment'), 0);
});

await run("another device's image and video are fetched once, and the image opens full screen", async (t) => {
  const sessionId = await openSession(t);
  t.server.attachmentData.set('f-img', { name: 'phone.jpg', mimeType: 'image/jpeg', data: PNG });
  t.server.attachmentData.set('f-vid', { name: 'clip.mp4', mimeType: 'video/mp4', data: PNG });
  t.server.emit(sessionId, {
    type: 'userMessage',
    messageId: 'm-other',
    text: 'from my phone',
    attachments: [
      { id: 'f-img', name: 'phone.jpg', mimeType: 'image/jpeg', size: 8, path: '/a/f-img/phone.jpg' },
      { id: 'f-vid', name: 'clip.mp4', mimeType: 'video/mp4', size: 8, path: '/a/f-vid/clip.mp4' },
    ],
  });
  const video = await eventually(() => byTestId('media-video') as HTMLVideoElement);
  assert.equal(video.hasAttribute('controls'), true);
  fireEvent.click(await eventually(() => byTestId('media-image')));
  const viewer = await eventually(() => byTestId('media-viewer') as HTMLDialogElement);
  assert.equal(viewer.open, true);
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  await eventually(() => gone('media-viewer'));
  assert.equal(fetched(t, 'sessions.attachment'), 2);
});

await run('a file that is gone keeps its chip', async (t) => {
  const sessionId = await openSession(t);
  t.server.emit(sessionId, { type: 'userMessage', messageId: 'm-gone', text: 'old', attachments: [{ id: 'f-gone', name: 'old.png', mimeType: 'image/png', size: 8, path: '/a/f-gone/old.png' }] });
  await eventually(() => assert.equal(fetched(t, 'sessions.attachment'), 1));
  await eventually(() => assert.ok(byTestId('message-attachment').textContent?.includes('old.png')));
  absent(screen.queryByTestId('media-image'), 'image preview');
});

await run('images from tool results show under the tool', async (t) => {
  const sessionId = await openSession(t);
  t.server.attachmentData.set('img-1', { name: 'image.png', mimeType: 'image/png', data: PNG });
  t.server.emit(sessionId, { type: 'toolCall', itemId: 'gen', name: 'imageGeneration', title: 'A red fox' });
  t.server.emit(sessionId, { type: 'toolResult', itemId: 'gen', images: [{ id: 'img-1', name: 'image.png', mimeType: 'image/png', size: 8, path: '/a/img-1/image.png' }] });
  const img = await eventually(() => byTestId('media-image'));
  assert.ok(img.closest('.row')?.querySelector('[data-testid="tool"]'), 'in the tool row');
});

await run('images from successive tool calls share one grid', async (t) => {
  const sessionId = await openSession(t);
  for (const id of ['one', 'two']) {
    t.server.attachmentData.set(id, { name: `${id}.png`, mimeType: 'image/png', data: PNG });
    t.server.emit(sessionId, { type: 'toolCall', itemId: id, name: 'Read', title: `/${id}.png` });
    t.server.emit(sessionId, { type: 'toolResult', itemId: id, images: [{ id, name: `${id}.png`, mimeType: 'image/png', size: 8, path: `/a/${id}.png` }] });
  }
  await eventually(() => assert.equal(allTestIds('media-image').length, 2));
  assert.equal(byTestId('media-grid').querySelectorAll('[data-testid="media-image"]').length, 2);
});

await run('the full-screen view steps through all the images in the chat, in order', async (t) => {
  const sessionId = await openSession(t);
  const attach = (id: string) => {
    t.server.attachmentData.set(id, { name: `${id}.png`, mimeType: 'image/png', data: PNG });
    return [{ id, name: `${id}.png`, mimeType: 'image/png', size: 8, path: `/a/${id}.png` }];
  };
  const shown = (name: string) => eventually(() => assert.equal(byTestId('media-viewer').getAttribute('aria-label'), name));
  const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

  t.server.emit(sessionId, { type: 'toolCall', itemId: 'read', name: 'Read', title: '/two.png' });
  t.server.emit(sessionId, { type: 'toolResult', itemId: 'read', images: attach('two') });
  fireEvent.click(await eventually(() => byTestId('media-image')));
  await shown('two.png');
  absent(screen.queryByRole('button', { name: 'Next image' }), 'next button with one image');

  // An image that arrives while the viewer is open can be stepped to.
  t.server.fileData.set('/home/me/app/three.png', { mimeType: 'image/png', data: PNG });
  t.server.emit(sessionId, { type: 'message', itemId: 'md', text: '![three](/home/me/app/three.png)' });
  await eventually(() => assert.equal(button('Next image').disabled, false));
  assert.equal(button('Previous image').disabled, true);
  fireEvent.click(button('Next image'));
  await shown('three.png');
  assert.equal(button('Next image').disabled, true);

  t.server.emit(sessionId, { type: 'userMessage', messageId: 'm-four', text: 'four', attachments: attach('four') });
  await eventually(() => assert.equal(button('Next image').disabled, false));
  fireEvent.keyDown(document.body, { key: 'ArrowRight' });
  await shown('four.png');
  fireEvent.keyDown(document.body, { key: 'ArrowRight' });
  fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
  await shown('three.png');
  fireEvent.click(button('Previous image'));
  await shown('two.png');
  fireEvent.click(button('Close'));
  await eventually(() => gone('media-viewer'));
});

await run("Markdown images and links to the server's files show inline, other paths stay text", async (t) => {
  const sessionId = await openSession(t);
  t.server.fileData.set('/home/me/app/home.png', { mimeType: 'image/png', data: PNG });
  t.server.fileData.set('/home/me/app/demo.webm', { mimeType: 'video/webm', data: PNG });
  t.server.emit(sessionId, {
    type: 'message',
    itemId: 'md-media',
    text: 'Screenshot: ![home](/home/me/app/home.png)\n\nDemo: [the demo](file:///home/me/app/demo.webm)\n\nMissing: ![lost](/home/me/app/lost.png)\n\nNotes: [notes](/home/me/app/notes.md)',
  });
  await eventually(() => byTestId('media-image'));
  await eventually(() => byTestId('media-video'));
  await eventually(() => assert.deepEqual(t.server.ran.filter((c) => c.op === 'sessions.file').map((c) => (c.input as { path: string }).path).sort(), ['/home/me/app/demo.webm', '/home/me/app/home.png', '/home/me/app/lost.png']));
  await eventually(() => screen.getByText('lost'));
  assert.ok(allTestIds('assistant-message').at(-1)!.textContent?.includes('Notes: notes'), 'a link to another kind of file is its text');
});

if (!process.env.ONLY || 'a cached image shows offline after a restart'.includes(process.env.ONLY)) {
  await test('a cached image shows offline after a restart', async () => {
    const persistence = new MemoryPersistence();
    const first = await launch({ persistence });
    let sessionId: string;
    try {
      sessionId = await openSession(first);
      first.server.attachmentData.set('f-c', { name: 'c.png', mimeType: 'image/png', data: PNG });
      first.server.emit(sessionId, { type: 'userMessage', messageId: 'm-c', text: 'cached', attachments: [{ id: 'f-c', name: 'c.png', mimeType: 'image/png', size: 8, path: '/a/f-c/c.png' }] });
      await eventually(() => byTestId('media-image'));
      await eventually(() => assert.equal(persistence.data.get('media')!.size, 1));
      // Events are written on a timer.
      await eventually(() => assert.ok(JSON.stringify([...persistence.data.get('events')!.values()]).includes('m-c')));
    } finally {
      first.close();
    }
    const serverKey = [...persistence.data.get('servers')!.keys()][0]!;
    const again = await launch({ persistence, network: Network.offline, server: first.server, path: `/session/${serverKey}/${sessionId}` });
    try {
      await eventually(() => byTestId('media-image'));
      assert.equal(fetched(first, 'sessions.attachment'), 1);
    } finally {
      again.close();
    }
  });
}
