// Space left in the temporary folder. Claude Code writes every command's output there, so when it
// fills up (or the user's tmpfs quota does, which systemd sets to 80% of /tmp) every command fails.
import { execFile } from 'node:child_process';
import { statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { StorageSpace } from './generated/protocol.ts';

const run = promisify(execFile);

/** The folder Claude Code uses for command output. */
export function tempFolder(): string {
  return process.env.CLAUDE_CODE_TMPDIR || tmpdir();
}

export interface Quota {
  /** Limits in 1 KiB blocks, 0 when unset. */
  hardBlocks: number;
  softBlocks: number;
  usedBytes: number;
}

export interface VolumeSpace {
  bsize: number;
  blocks: number;
  bfree: number;
  bavail: number;
}

// Node can't make the quotactl_fd syscall (443 on every Linux architecture), and the `quota`
// tool is rarely installed, so Python's ctypes makes it. Unprivileged users may read their own
// quota. struct if_dqblk starts with bhardlimit, bsoftlimit (1 KiB blocks) and curspace (bytes).
const QUOTA_SCRIPT = `
import ctypes, json, os, struct, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY)
buf = ctypes.create_string_buffer(72)
libc = ctypes.CDLL(None, use_errno=True)
if libc.syscall(443, fd, ctypes.c_uint(0x80000700), os.getuid(), buf) != 0:
    sys.exit(1)
print(json.dumps(struct.unpack_from("QQQ", buf.raw)))
`;

/** The server user's quota on the volume holding `path`, or null when it has none or it can't be read. */
export async function readQuota(path: string): Promise<Quota | null> {
  if (process.platform !== 'linux') return null;
  try {
    const { stdout } = await run('python3', ['-I', '-c', QUOTA_SCRIPT, path], { timeout: 5000 });
    const [hardBlocks, softBlocks, usedBytes] = JSON.parse(stdout) as [number, number, number];
    return { hardBlocks, softBlocks, usedBytes };
  } catch {
    return null;
  }
}

/** Whichever runs out first: the quota or the volume. */
export function storageSpace(path: string, volume: VolumeSpace, quota: Quota | null, now: number): StorageSpace {
  const free = volume.bavail * volume.bsize;
  const quotaBlocks = quota ? quota.hardBlocks || quota.softBlocks : 0;
  if (quota && quotaBlocks) {
    const quotaBytes = quotaBlocks * 1024;
    if (quotaBytes - quota.usedBytes <= free) return { path, usedBytes: quota.usedBytes, totalBytes: quotaBytes, limit: 'quota', readAt: now };
  }
  const used = (volume.blocks - volume.bfree) * volume.bsize;
  return { path, usedBytes: used, totalBytes: used + free, limit: 'volume', readAt: now };
}

export async function readStorage(path = tempFolder()): Promise<StorageSpace> {
  const [volume, quota] = await Promise.all([statfs(path), readQuota(path)]);
  return storageSpace(path, volume, quota, Date.now());
}
