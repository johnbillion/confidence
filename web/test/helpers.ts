import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The repository root, found from this file whether it runs as source or compiled. */
export const repoRoot = (() => {
  let dir = dirname(fileURLToPath(import.meta.url));
  while (!existsSync(join(dir, 'scenarios', 'README.md'))) {
    const up = dirname(dir);
    if (up === dir) throw new Error('Repository root not found');
    dir = up;
  }
  return dir;
})();
