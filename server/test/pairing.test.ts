import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { publicUrlFromServeConfig } from '../src/auth/tailscale.ts';
import { printPairingIfUnpaired } from '../src/main.ts';
import { pairingLink } from '../src/pairing.ts';
import { qrMatrix, qrPng, qrText } from '../src/qr.ts';
import { startServer } from './helpers.ts';

const LINK = 'confidence://pair?v=1&url=https%3A%2F%2Fralph.taile91b83.ts.net%3A7443&name=ralph&id=srv-0123456789abcdef';

test('the link carries the version, address, name and id, percent-encoded', () => {
  const link = pairingLink({ url: 'https://ralph.tail1.ts.net:7443', serverName: 'My box', serverId: 'srv-1' });
  assert.equal(link, 'confidence://pair?v=1&url=https%3A%2F%2Fralph.tail1.ts.net%3A7443&name=My+box&id=srv-1');
  const q = new URL(link).searchParams;
  assert.equal(q.get('url'), 'https://ralph.tail1.ts.net:7443');
  assert.equal(q.get('name'), 'My box');
});

test('the public address comes from the tailscale serve entry that proxies to this port', () => {
  const config = {
    Web: {
      'ralph.t.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8000' } } },
      'ralph.t.ts.net:7443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:7420' } } },
      'ralph.t.ts.net:8444': { Handlers: { '/': {} } },
    },
  };
  assert.equal(publicUrlFromServeConfig(config, 7420), 'https://ralph.t.ts.net:7443');
  assert.equal(publicUrlFromServeConfig(config, 8000), 'https://ralph.t.ts.net');
  assert.equal(publicUrlFromServeConfig(config, 9999), null);
  assert.equal(publicUrlFromServeConfig({ Web: { 'b.t.ts.net:8443': { Handlers: { '/': { Proxy: 'localhost:7420' } } } } }, 7420), 'https://b.t.ts.net:8443');
  assert.equal(publicUrlFromServeConfig({}, 7420), null);
});

test('the QR code is square, has finder patterns, and the terminal text matches it', () => {
  const m = qrMatrix(LINK);
  assert.ok(m.length >= 21 && m.every((row) => row.length === m.length));
  // Top-left finder pattern: a dark 7x7 ring around a light ring around a dark 3x3.
  for (let i = 0; i < 7; i++) assert.ok(m[0][i] && m[6][i] && m[i][0] && m[i][6]);
  assert.ok(!m[1][1] && m[3][3]);
  const lines = qrText(LINK).trimEnd().split('\n');
  // Two rows per text line, plus a quiet zone of 2 modules (1 line) above and below.
  assert.equal(lines.length, Math.ceil((m.length + 4) / 2));
  assert.ok(lines.every((l) => [...l].length === m.length + 4));
});

test('the Android decoder test uses the same QR text the server prints', () => {
  // android/app/src/test/.../QrDecodeTest decodes this file with ZXing.
  const fixture = readFileSync(join(import.meta.dirname, '../../android/app/src/test/resources/pairing-qr.txt'), 'utf8');
  assert.equal(qrText(LINK), fixture);
});

test('the PNG is a valid greyscale image of the same QR code', () => {
  const scale = 4;
  const quiet = 4;
  const m = qrMatrix(LINK);
  const png = qrPng(LINK, scale);
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const size = (m.length + quiet * 2) * scale;
  assert.equal(png.readUInt32BE(16), size);
  assert.equal(png.readUInt32BE(20), size);
  // Gather IDAT chunks and check each module's pixel.
  const parts: Buffer[] = [];
  for (let at = 8; at < png.length; ) {
    const len = png.readUInt32BE(at);
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') parts.push(png.subarray(at + 8, at + 8 + len));
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(parts));
  const pixel = (x: number, y: number) => raw[y * (size + 1) + 1 + x];
  for (let y = 0; y < m.length; y++) {
    for (let x = 0; x < m.length; x++) assert.equal(pixel((x + quiet) * scale + 1, (y + quiet) * scale + 1), m[y][x] ? 0 : 255);
  }
  assert.equal(pixel(0, 0), 255);
});

test('the server prints the pairing link at start until a phone has connected', async () => {
  const server = await startServer();
  try {
    const out: string[] = [];
    await printPairingIfUnpaired(server.app, (s) => out.push(s));
    assert.match(out.join('\n'), /confidence:\/\/pair\?v=1&url=https%3A%2F%2Fbox\.tail1234\.ts\.net&/);

    server.tailscale.served = null;
    out.length = 0;
    await printPairingIfUnpaired(server.app, (s) => out.push(s));
    assert.match(out.join('\n'), /tailscale serve --bg --https=443 http:\/\/127\.0\.0\.1:\d+/);

    await server.device();
    out.length = 0;
    await printPairingIfUnpaired(server.app, (s) => out.push(s));
    assert.deepEqual(out, []);
  } finally {
    await server.close();
  }
});
