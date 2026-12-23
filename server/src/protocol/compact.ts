import type { StoredEvent } from '../generated/protocol.ts';
import { promptWithAttachments } from '../attachments.ts';

/**
 * Merges streamed text into as few events as possible: deltas for an item that has a final
 * message are dropped, and runs of deltas for the same item are joined into one.
 */
export function compactEvents(events: StoredEvent[]): StoredEvent[] {
  const finished = new Set<string>();
  for (const e of events) {
    if (e.body.type === 'message' || e.body.type === 'reasoning') finished.add(`${e.body.type}:${e.body.itemId}`);
  }
  const out: StoredEvent[] = [];
  const openDelta = new Map<string, number>(); // item key -> index in out
  for (const e of events) {
    const b = e.body;
    if (b.type === 'textDelta' || b.type === 'reasoningDelta') {
      const finalType = b.type === 'textDelta' ? 'message' : 'reasoning';
      if (finished.has(`${finalType}:${b.itemId}`)) continue;
      const key = `${b.type}:${b.itemId}`;
      const at = openDelta.get(key);
      if (at !== undefined) {
        const prev = out[at];
        const prevBody = prev.body as typeof b;
        out[at] = { ...prev, sequence: e.sequence, at: e.at, body: { ...prevBody, delta: prevBody.delta + b.delta } };
        continue;
      }
      openDelta.set(key, out.length);
      out.push(e);
      continue;
    }
    out.push(e);
  }
  return out.sort((a, b) => a.sequence - b.sequence);
}

/** Plain-text transcript used to continue a chat on another agent, or to fork by replay. */
export function transcript(events: StoredEvent[]): string {
  const lines: string[] = [];
  const texts = new Map<string, string>();
  for (const e of compactEvents(events)) {
    const b = e.body;
    switch (b.type) {
      case 'userMessage':
        lines.push(`${b.source ? 'Confidence' : 'User'}: ${promptWithAttachments(b.text, b.attachments)}`);
        break;
      case 'message':
        lines.push(`Assistant: ${b.text}`);
        break;
      case 'textDelta':
        texts.set(b.itemId, (texts.get(b.itemId) ?? '') + b.delta);
        lines.push(`Assistant: ${texts.get(b.itemId)}`);
        break;
      case 'toolCall': {
        // The title's path is shortened for people; the next agent needs the full one.
        const path = (b.input as { file_path?: unknown } | null | undefined)?.file_path;
        const what = b.title && typeof path === 'string' ? path : b.title;
        lines.push(`Assistant used tool ${b.name}${what ? `: ${what}` : ''}`);
        break;
      }
      case 'fileChange':
        lines.push(`Files changed: ${b.changes.map((c) => c.path).join(', ')}`);
        break;
    }
  }
  return lines.join('\n\n');
}

export function replayPrompt(history: string, text: string): string {
  return [
    'This conversation started earlier with another agent session. Here is the conversation so far, for context:',
    '<conversation>',
    history,
    '</conversation>',
    'Continue from there. The new message is:',
    text,
  ].join('\n\n');
}
