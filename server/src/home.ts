// The "No project" folder: one hidden git repo in the data folder, shared by all project-less sessions.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) => run('git', ['-c', 'user.name=Confidence', '-c', 'user.email=confidence@localhost', ...args], { cwd });

export const HOME_AGENTS_MD = `# No project

This folder is shared by every Confidence session that has no project. Use it for notes,
plans, scratch work and anything that does not belong to a code project.

- Keep notes and memory in \`memory/\`. Read \`memory/MEMORY.md\` at the start of a session.
- Reusable skills live in \`skills/\`, one folder per skill with a \`SKILL.md\`.
- This folder is a git repository. Confidence commits after each turn, so changes can be undone
  with git.
- The \`confidence\` command and the confidence MCP tools control Confidence itself
  (projects, sessions, settings). Run \`confidence --help\` to see what they do.
`;

export async function ensureHome(path: string): Promise<void> {
  mkdirSync(join(path, 'skills'), { recursive: true });
  mkdirSync(join(path, 'memory'), { recursive: true });
  if (!existsSync(join(path, 'AGENTS.md'))) writeFileSync(join(path, 'AGENTS.md'), HOME_AGENTS_MD);
  if (!existsSync(join(path, 'memory/MEMORY.md'))) writeFileSync(join(path, 'memory/MEMORY.md'), '# Memory\n\nNothing saved yet.\n');
  if (!existsSync(join(path, 'skills/README.md'))) writeFileSync(join(path, 'skills/README.md'), '# Skills\n\nOne folder per skill, each with a SKILL.md.\n');
  if (!existsSync(join(path, '.git'))) {
    await git(path, 'init', '-q');
    await commitAll(path, 'Set up the No project folder');
  }
}

/** Commits everything if anything changed. Returns true if a commit was made. */
export async function commitAll(path: string, message: string): Promise<boolean> {
  await git(path, 'add', '-A');
  try {
    await git(path, 'diff', '--cached', '--quiet');
    return false;
  } catch {
    await git(path, 'commit', '-q', '-m', message);
    return true;
  }
}
