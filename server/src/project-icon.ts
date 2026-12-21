// Finds a project's icon: a favicon, app icon or logo in one of the places projects usually keep one.
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';

/** Larger than this is not an icon. */
export const MAX_ICON_BYTES = 512 * 1024;

const types: Record<string, string> = {
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
};

const densities = ['xxxhdpi', 'xxhdpi', 'xhdpi', 'hdpi', 'mdpi'];

// Most specific and largest first. SVG is left out: the apps draw bitmaps only.
const candidates: string[] = [
  'icon.png',
  'logo.png',
  'app-icon.png',
  '.github/icon.png',
  '.github/logo.png',
  '.wordpress-org/icon-256x256.png',
  '.wordpress-org/icon-128x128.png',
  'assets/icon-256x256.png',
  'assets/icon-128x128.png',
  'assets/icon.png',
  'assets/logo.png',
  'build/icon.png',
  'resources/icon.png',
  'public/apple-touch-icon.png',
  'public/icon.png',
  'public/logo512.png',
  'public/logo192.png',
  'public/logo.png',
  'public/favicon.png',
  'public/favicon.ico',
  'static/apple-touch-icon.png',
  'static/favicon.png',
  'static/favicon.ico',
  'src/app/icon.png',
  'src/app/apple-icon.png',
  'src/app/favicon.ico',
  'app/icon.png',
  'app/apple-icon.png',
  'app/favicon.ico',
  'web/icons/Icon-512.png',
  'web/favicon.png',
  'src/favicon.png',
  'src/favicon.ico',
  'apple-touch-icon.png',
  'favicon.png',
  'favicon.ico',
  ...['app/src/main/res', 'android/app/src/main/res'].flatMap((res) =>
    densities.flatMap((d) => [`${res}/mipmap-${d}/ic_launcher.png`, `${res}/mipmap-${d}/ic_launcher.webp`]),
  ),
];

export interface ProjectIcon {
  path: string;
  mimeType: string;
  /** Changes when the file does, so clients can cache by it. */
  hash: string;
}

/** Looks only at file metadata, so listing projects stays cheap. */
export function findProjectIcon(dir: string): ProjectIcon | null {
  for (const rel of candidates) {
    const path = join(dir, rel);
    let size: number;
    let mtime: number;
    try {
      const s = statSync(path);
      if (!s.isFile()) continue;
      size = s.size;
      mtime = s.mtimeMs;
    } catch {
      continue;
    }
    if (size === 0 || size > MAX_ICON_BYTES) continue;
    const hash = createHash('sha256').update(`${rel}\0${size}\0${mtime}`).digest('hex').slice(0, 16);
    return { path, mimeType: types[extname(path).toLowerCase()]!, hash };
  }
  return null;
}

export function readProjectIcon(icon: ProjectIcon): string {
  return readFileSync(icon.path).toString('base64');
}
