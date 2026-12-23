// Uses Chromium's real IndexedDB rather than the screen tests' MemoryPersistence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const dist = new URL('../dist/', import.meta.url);

test('IndexedDB survives a page restart and restores offline data, updates and deletions', async () => {
  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url, 'http://localhost').pathname;
      if (path === '/') { res.end('<!doctype html><title>Persistence test</title>'); return; }
      if (!/^\/js\/[a-zA-Z0-9/_.-]+\.js$/.test(path) || path.includes('..')) { res.writeHead(404).end(); return; }
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await readFile(new URL(path.slice(1), dist)));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : {});
    const context = await browser.newContext();
    const url = `http://127.0.0.1:${server.address().port}`;
    let page = await context.newPage();
    await page.goto(url);
    await page.evaluate(async () => {
      const { IndexedDbPersistence, PersistentCache, PersistentOutbox } = await import('/js/web/src/app/persist.js');
      const p = new IndexedDbPersistence('persistence-test');
      const initial = await p.load();
      const cache = new PersistentCache(p, initial);
      const outbox = new PersistentOutbox(p, initial.outbox);
      p.put('servers', 'box', { key: 'box', url: 'https://box.ts.net', name: 'Box', position: 0 });
      p.put('prefs', 'draft', 'old');
      p.put('prefs', 'draft', 'unsent text');
      p.put('prefs', 'discard', 'gone');
      p.delete('prefs', 'discard');
      p.put('files', 'attachment', new Uint8Array([0, 128, 255]));
      p.put('media', 'box\u0000session\u0000a:img', { mimeType: 'image/png', bytes: new Uint8Array([1, 2, 3]) });
      cache.putProjects('box', [{ id: 'project', name: 'Project' }]);
      cache.putSessions('box', [{ id: 'session', title: 'Before' }]);
      cache.putSession('box', { id: 'session', title: 'After' });
      cache.appendEvent('box', { sessionId: 'session', sequence: 7, event: { type: 'userMessage', text: 'hello' } });
      cache.flush();
      outbox.put({ commandId: 'send', serverKey: 'box', op: 'sessions.send', input: { text: 'hello' }, status: 'queued' });
      outbox.put({ commandId: 'discard', serverKey: 'box', op: 'sessions.send', input: {}, status: 'queued' });
      outbox.remove('discard');
      // A subsequent read transaction waits for all prior writes to commit.
      await p.load();
    });
    // A database from before the media store, at version 1, keeps its data and gains the store.
    const upgraded = await page.evaluate(async () => {
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('upgrade-test', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('prefs').put('kept', 'draft');
        req.onsuccess = () => { req.result.close(); resolve(); };
        req.onerror = () => reject(req.error);
      });
      const { IndexedDbPersistence } = await import('/js/web/src/app/persist.js');
      const p = new IndexedDbPersistence('upgrade-test');
      const snapshot = await p.load();
      p.put('media', 'k', { mimeType: 'video/mp4', bytes: new Uint8Array([9]) });
      const media = await p.get('media', 'k');
      return { prefs: snapshot.prefs, media: [...media.bytes] };
    });
    assert.deepEqual(upgraded, { prefs: [['draft', 'kept']], media: [9] });
    await page.close();
    page = await context.newPage();
    await page.goto(url);
    // Load modules while online, then restore all application state with the network disconnected.
    await page.evaluate(async () => { window.persistenceModule = await import('/js/web/src/app/persist.js'); });
    await context.setOffline(true);
    const restored = await page.evaluate(async () => {
      const { IndexedDbPersistence, PersistentCache, PersistentOutbox } = window.persistenceModule;
      const p = new IndexedDbPersistence('persistence-test');
      const snapshot = await p.load();
      const cache = new PersistentCache(p, snapshot);
      const outbox = new PersistentOutbox(p, snapshot.outbox);
      const media = await p.get('media', 'box\u0000session\u0000a:img');
      return {
        snapshot: { ...snapshot, files: snapshot.files.map(([k, v]) => [k, [...v]]) },
        title: cache.sessions('box')[0].title,
        cursor: cache.cursor('box', 'session'),
        queued: outbox.all('box'),
        media: { mimeType: media.mimeType, bytes: [...media.bytes] },
        missingMedia: await p.get('media', 'nothing'),
      };
    });
    assert.deepEqual(restored.media, { mimeType: 'image/png', bytes: [1, 2, 3] });
    assert.equal(restored.missingMedia, undefined);
    assert.equal('media' in restored.snapshot, false, 'media is read when shown, not at start');
    assert.equal(restored.title, 'After');
    assert.equal(restored.cursor, 7);
    assert.deepEqual(restored.snapshot.prefs, [['draft', 'unsent text']]);
    assert.deepEqual(restored.snapshot.files, [['attachment', [0, 128, 255]]]);
    assert.equal(restored.snapshot.servers[0].name, 'Box');
    assert.equal(restored.snapshot.projects[0][1][0].name, 'Project');
    assert.equal(restored.snapshot.events[0][0].event.text, 'hello');
    assert.equal(restored.queued.length, 1);
    assert.equal(restored.queued[0].commandId, 'send');
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
});
