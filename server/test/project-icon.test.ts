import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { findProjectIcon, MAX_ICON_BYTES } from '../src/project-icon.ts';

function project(files: Record<string, number>): string {
  const dir = mkdtempSync(join(tmpdir(), 'icon-'));
  for (const [rel, size] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), Buffer.alloc(size, 1));
  }
  return dir;
}

test('no icon in an empty folder', () => {
  assert.equal(findProjectIcon(project({})), null);
});

test('prefers an app icon to a favicon', () => {
  const dir = project({ 'public/favicon.ico': 10, 'public/apple-touch-icon.png': 10 });
  assert.equal(findProjectIcon(dir)?.path, join(dir, 'public/apple-touch-icon.png'));
});

test('finds an Android launcher icon, largest density first', () => {
  const dir = project({ 'app/src/main/res/mipmap-hdpi/ic_launcher.png': 10, 'app/src/main/res/mipmap-xxxhdpi/ic_launcher.webp': 10 });
  const icon = findProjectIcon(dir);
  assert.equal(icon?.path, join(dir, 'app/src/main/res/mipmap-xxxhdpi/ic_launcher.webp'));
  assert.equal(icon?.mimeType, 'image/webp');
});

test('skips files too large or empty to be an icon', () => {
  const dir = project({ 'icon.png': MAX_ICON_BYTES + 1, 'logo.png': 0, 'favicon.ico': 10 });
  assert.equal(findProjectIcon(dir)?.mimeType, 'image/x-icon');
});

test('the hash changes when the file does', () => {
  const dir = project({ 'favicon.png': 10 });
  const before = findProjectIcon(dir)!.hash;
  writeFileSync(join(dir, 'favicon.png'), Buffer.alloc(20, 1));
  assert.notEqual(findProjectIcon(dir)!.hash, before);
});
