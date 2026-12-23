// Files sent with a message. They are saved under the data folder, one folder per session, and
// the agent is told their paths. They never go into the project, so they are not committed.
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, sep } from 'node:path';
import type { Attachment, AttachmentInput } from './generated/protocol.ts';
import { invalid, newId, OpError } from './util.ts';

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

const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

/** The image or video type of a file by its name, or undefined for any other file. */
export function mediaTypeFromName(name: string): string | undefined {
  return MEDIA_TYPES[name.split('.').pop()?.toLowerCase() ?? ''];
}

/** Reads an image or video file anywhere on the server, for `sessions.file`. */
export function readMediaFile(path: string): { name: string; mimeType: string; bytes: Buffer } {
  const gone = () => new OpError('not_found', `${path} is not an image or video on the server`);
  const mimeType = mediaTypeFromName(path);
  if (!isAbsolute(path) || !mimeType) throw gone();
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw gone();
  }
  // The link's name decides the type, so it can't be pointed at another kind of file.
  if (mediaTypeFromName(real) !== mimeType) throw gone();
  const stat = statSync(real);
  if (!stat.isFile()) throw gone();
  if (stat.size > MAX_ATTACHMENT_BYTES) throw invalid(`${basename(path)} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
  return { name: basename(path), mimeType, bytes: readFileSync(real) };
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

/** How an agent can take a file in its own content types. */
export type FileKind = 'image' | 'audio' | 'video' | 'pdf' | 'text' | 'other';

/** Image types every agent's model reads. Other images (SVG, HEIC) go as other files. */
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function fileKind(mimeType: string): FileKind {
  const type = mimeType.toLowerCase().split(';')[0]!.trim();
  if (IMAGE_TYPES.has(type)) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (type.startsWith('video/')) return 'video';
  if (type === 'application/pdf') return 'pdf';
  if (type.startsWith('text/')) return 'text';
  return 'other';
}

/** A saved file's bytes for an agent, or undefined when it is gone or too large to send. */
export function readForAgent(attachment: Attachment, maxBytes = MAX_ATTACHMENT_BYTES): Buffer | undefined {
  try {
    if (statSync(attachment.path).size > maxBytes) return undefined;
    return readFileSync(attachment.path);
  } catch {
    return undefined;
  }
}

const EXTENSION_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export function imageTypeFromName(name: string): string {
  return EXTENSION_TYPES[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/**
 * Saves an image the agent saw or made into the session's attachments folder, so it outlives the
 * agent's own copy and `sessions.attachment` can read it. Undefined when there is no folder or
 * the image is over the size limit.
 */
export function saveAgentImage(dir: string | undefined, bytes: Buffer, mimeType: string, name?: string): Attachment | undefined {
  if (!dir || !bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) return undefined;
  const id = newId('img-');
  const fileName = safeFileName(name ?? `image.${EXTENSIONS[mimeType] ?? 'bin'}`);
  const folder = join(dir, id);
  try {
    mkdirSync(folder, { recursive: true });
    const path = join(folder, fileName);
    writeFileSync(path, bytes);
    return { id, name: fileName, mimeType, size: bytes.length, path };
  } catch {
    return undefined;
  }
}

/** Saves the MCP and ACP image blocks (`{ type: 'image', data, mimeType }`) in some content. */
export function saveImageBlocks(dir: string | undefined, content: unknown[]): Attachment[] {
  return content.flatMap((c: any) => {
    if (c?.type !== 'image' || typeof c.data !== 'string') return [];
    const saved = saveAgentImage(dir, Buffer.from(c.data, 'base64'), String(c.mimeType ?? 'image/png'));
    return saved ? [saved] : [];
  });
}

/** Copies an image file the agent looked at or made, as saveAgentImage does with bytes. */
export function copyAgentImage(dir: string | undefined, path: string): Attachment | undefined {
  try {
    if (!dir || statSync(path).size > MAX_ATTACHMENT_BYTES) return undefined;
    return saveAgentImage(dir, readFileSync(path), imageTypeFromName(path), basename(path));
  } catch {
    return undefined;
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
