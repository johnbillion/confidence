// Finds a question an agent asked in plain text, rather than through its question tool.
import type { StoredEvent } from './generated/protocol.ts';
import { compactEvents } from './protocol/compact.ts';

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)]|[a-z][.)])\s+/i;
/** Notification text is cut here: a notification shows a few lines, and an FCM message holds 4 KB. */
const MAX_LENGTH = 300;

export function shorten(text: string, max = MAX_LENGTH): string {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

/** What a notification says for an approval: the question itself when the agent asked one with its tool. */
export function approvalText(request: { title: string; questions?: { prompt: string }[] }): string {
  const [first, ...rest] = request.questions ?? [];
  if (!first?.prompt.trim()) return shorten(request.title);
  const more = rest.length ? ` (and ${rest.length} more)` : '';
  return shorten(first.prompt, MAX_LENGTH - more.length) + more;
}

/** The choices of a question simple enough to answer from a notification's buttons. */
export interface QuickReply {
  requestId: string;
  optionId: string;
  questionId: string;
  choices: string[];
}

/** Android shows at most three notification actions. */
const MAX_REPLY_CHOICES = 3;
/** Longer labels are cut off when three buttons share a row. */
const MAX_REPLY_LABEL = 20;

/**
 * A request with one single-choice question of at most three short choices can be answered from
 * its notification. Anything else is answered in the app.
 */
export function quickReply(requestId: string, request: { options: { id: string; kind: string }[]; questions?: { id: string; choices?: string[]; multiSelect?: boolean }[] }): QuickReply | undefined {
  const [q, ...rest] = request.questions ?? [];
  const send = request.options.find((o) => o.kind === 'allow');
  if (!q || rest.length || q.multiSelect || !send) return undefined;
  const choices = q.choices ?? [];
  if (!choices.length || choices.length > MAX_REPLY_CHOICES) return undefined;
  if (choices.some((c) => !c.trim() || [...c].length > MAX_REPLY_LABEL)) return undefined;
  return { requestId, optionId: send.id, questionId: q.id, choices };
}

/** The agent's last message in the latest turn, or undefined if it sent none. */
export function lastReply(events: StoredEvent[]): string | undefined {
  let start = 0;
  events.forEach((e, i) => {
    if (e.body.type === 'turnStarted') start = i;
  });
  let reply: string | undefined;
  for (const e of compactEvents(events.slice(start))) {
    if (e.body.type === 'message') reply = e.body.text;
    else if (e.body.type === 'textDelta') reply = e.body.delta;
  }
  return reply;
}

/**
 * The question a reply ends with, or undefined. It counts when the last paragraph ends with "?",
 * or when the reply ends with a list of choices right after a paragraph that does. Code blocks
 * don't count, and neither does a question earlier in the reply.
 */
export function endingQuestion(reply: string): string | undefined {
  const text = reply.replace(/```[\s\S]*?(?:```|$)/g, '').trim();
  const blocks = text.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  let i = blocks.length - 1;
  if (i >= 0 && isList(blocks[i]!)) i--;
  const block = blocks[i];
  if (!block) return undefined;
  const lines = block.split('\n').map(plain).filter(Boolean);
  const last = lines.at(-1);
  if (!last?.replace(/["'”’)\]]+$/, '').endsWith('?')) return undefined;
  return shorten(last.split(/(?<=[.!?:])\s+(?=\S)/).at(-1)!);
}

function isList(block: string) {
  return block.split('\n').every((line) => !line.trim() || LIST_ITEM.test(line) || /^\s{2,}\S/.test(line));
}

/** A line without its Markdown: quote and heading marks, and emphasis. */
function plain(line: string) {
  return line
    .replace(/^\s*(?:>\s*)+/, '')
    .replace(/^#+\s+/, '')
    .replace(/[*_`]+/g, '')
    .trim();
}
