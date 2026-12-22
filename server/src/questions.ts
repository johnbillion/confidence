// Finds a question an agent asked in plain text, rather than through its question tool.
import type { StoredEvent } from './generated/protocol.ts';
import { compactEvents } from './protocol/compact.ts';

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)]|[a-z][.)])\s+/i;
const MAX_LENGTH = 200;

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
  const sentence = last.split(/(?<=[.!?:])\s+(?=\S)/).at(-1)!;
  return sentence.length > MAX_LENGTH ? `${sentence.slice(0, MAX_LENGTH - 1)}…` : sentence;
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
