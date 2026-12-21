// Files sent with a message. They are saved under the data folder, one folder per session, and
// the agent is told their paths. They never go into the project, so they are not committed.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import type { Attachment, AttachmentInput } from './generated/protocol.ts';
import { invalid, OpError } from './util.ts';

export const MAX_ATTACHMENTS = 10;
/** Keep in step with the WebSocket payload limit in ws.ts and the app's limit. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Keeps the name readable but makes it a single safe path segment. */
export function safeFileName(name: string): string {
  const clean = name
    .replace(/[\\/]/g, '_')
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, 200);
  return clean && clean !== '.' && clean !== '..' ? clean : 'file';
}

export function sessionAttachmentsDir(root: string, sessionId: string): string {
  if (!SAFE_ID.test(sessionId)) throw invalid('A session with attachments needs an id made of letters, digits, - and _');
  return join(root, sessionId);
}

/** Checks the inputs and decodes them, before anything is written or any session is made. */
export function decodeAttachments(inputs: AttachmentInput[] | undefined): { input: AttachmentInput; bytes: Buffer }[] {
  if (!inputs?.length) return [];
  if (inputs.length > MAX_ATTACHMENTS) throw invalid(`Attach at most ${MAX_ATTACHMENTS} files to one message`);
  const ids = new Set<string>();
  let total = 0;
  return inputs.map((input) => {
    if (!SAFE_ID.test(input.id)) throw invalid(`Attachment id "${input.id}" may only use letters, digits, - and _`);
    if (ids.has(input.id)) throw invalid(`Attachment id "${input.id}" is used twice`);
    ids.add(input.id);
    if (!BASE64.test(input.data) || input.data.length % 4 !== 0) throw invalid(`"${input.name}" is not valid base64`);
    const bytes = Buffer.from(input.data, 'base64');
    total += bytes.length;
    if (total > MAX_ATTACHMENT_BYTES) throw invalid(`Attached files can be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB in total`);
    return { input, bytes };
  });
}

export function saveAttachments(root: string, sessionId: string, decoded: { input: AttachmentInput; bytes: Buffer }[]): Attachment[] {
  if (!decoded.length) return [];
  const dir = sessionAttachmentsDir(root, sessionId);
  return decoded.map(({ input, bytes }) => {
    const name = safeFileName(input.name);
    const folder = join(dir, input.id);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, name);
    writeFileSync(path, bytes);
    return { id: input.id, name, mimeType: input.mimeType || 'application/octet-stream', size: bytes.length, path };
  });
}

/** Copies saved files into another session's folder, so each keeps its own copy. */
export function copyAttachments(root: string, sessionId: string, attachments: Attachment[]): Attachment[] {
  if (!attachments.length) return [];
  const dir = sessionAttachmentsDir(root, sessionId);
  return attachments.flatMap((a) => {
    if (!existsSync(a.path)) return [];
    const folder = join(dir, a.id);
    mkdirSync(folder, { recursive: true });
    const path = join(folder, basename(a.path));
    copyFileSync(a.path, path);
    return [{ ...a, path }];
  });
}

/**
 * Reads a saved file. The path comes from an event, so it is checked to be a file inside the
 * attachments folder (a fork's events point at its parent's folder) before it is read.
 */
export function readAttachment(root: string, attachment: Attachment): Buffer {
  const gone = () => new OpError('not_found', `"${attachment.name}" is no longer on the server`);
  let real: string;
  let realRoot: string;
  try {
    real = realpathSync(attachment.path);
    realRoot = realpathSync(root);
  } catch {
    throw gone();
  }
  if (!real.startsWith(realRoot + sep)) throw gone();
  const stat = statSync(real);
  if (!stat.isFile()) throw gone();
  if (stat.size > MAX_ATTACHMENT_BYTES) throw invalid(`"${attachment.name}" is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
  return readFileSync(real);
}

export function removeSessionAttachments(root: string, sessionId: string): void {
  if (!SAFE_ID.test(sessionId)) return;
  rmSync(join(root, sessionId), { recursive: true, force: true });
}

/** The message the agent gets: the user's text followed by the paths of the attached files. */
export function promptWithAttachments(text: string, attachments: Attachment[] | undefined): string {
  if (!attachments?.length) return text;
  const list = attachments.map((a) => `- ${a.path} (${a.mimeType}, ${formatSize(a.size)})`).join('\n');
  const note = `The user attached ${attachments.length === 1 ? 'this file' : 'these files'}. Read ${attachments.length === 1 ? 'it' : 'them'} from disk:\n${list}`;
  return text.trim() ? `${text}\n\n${note}` : note;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
