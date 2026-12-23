import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

const VERBS: Record<string, string> = { Read: 'Read', Edit: 'Edit', MultiEdit: 'Edit', NotebookEdit: 'Edit', Write: 'Write' };

/** A Claude file tool's row, for example "Read server/src/app.ts". Undefined for other tools. */
export function fileToolTitle(name: string, input: Record<string, unknown>, cwd: string): string | undefined {
  const verb = Object.hasOwn(VERBS, name) ? VERBS[name] : undefined;
  const path = input.file_path ?? input.notebook_path;
  if (!verb || typeof path !== 'string' || !path) return undefined;
  return `${verb} ${shortPath(path, cwd)}`;
}

/**
 * The path within the session's folder, or within the file's own git checkout when that is a
 * different one, since agents often work in a worktree beside or inside the project. Any other
 * path stays as it is.
 */
function shortPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const root = gitRoot(path);
  if (cwd && within(cwd, path) && (!root || root === cwd || within(root, cwd))) return relative(cwd, path);
  return root ? relative(root, path) : path;
}

const within = (dir: string, path: string) => path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

function gitRoot(path: string): string | undefined {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    // A worktree's .git is a file.
    if (existsSync(join(dir, '.git'))) return dir;
    if (dir === dirname(dir)) return undefined;
  }
}
