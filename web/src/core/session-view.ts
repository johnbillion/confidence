import { isCommand } from './activity.ts';
import type { SearchResult, ApprovalOption, FileChange, NoticeLevel, PlanEntry, Question, SecretRequest, StoredEvent, UsageLimitHit } from './protocol.ts';
import type { OutboxItem, OutboxStatus } from './stores.ts';

/** A file shown on a message. `size` is unknown for a message still in the outbox. */
export interface AttachedFile {
  /** The attachment id, for fetching the file. */
  id?: string;
  name: string;
  mimeType: string;
  size?: number;
}

/** What the session screen shows, built from cached events plus queued outbox items. */
export type ChatItem =
  | { kind: 'user'; key: string; sequence: number | null; text: string; status: OutboxStatus; delivery?: string; attachments: AttachedFile[]; error?: string }
  | { kind: 'assistant'; key: string; sequence: number; text: string; streaming: boolean }
  | { kind: 'reasoning'; key: string; sequence: number; text: string }
  | { kind: 'tool'; key: string; sequence: number; name: string; title?: string; command?: string; output?: string; searchMode?: string; searchResults?: SearchResult[]; images?: AttachedFile[]; isError: boolean; done: boolean }
  | { kind: 'files'; key: string; sequence: number; changes: FileChange[] }
  | { kind: 'plan'; key: string; sequence: number; entries: PlanEntry[] }
  | {
      kind: 'approval';
      key: string;
      sequence: number;
      requestId: string;
      title: string;
      detail?: string;
      options: ApprovalOption[];
      questions: Question[];
      /** Set for a request of kind `secret`. */
      secret?: SecretRequest;
      resolvedWith?: string;
      /** It ended without the user, for example because the turn was stopped. */
      closed?: true;
      answers?: Record<string, string>;
    }
  | { kind: 'notice'; key: string; sequence: number; text: string; level: NoticeLevel };

export interface SessionView {
  items: ChatItem[];
  turnRunning: boolean;
  agentStopped: boolean;
  waitingForYou: boolean;
  settled: boolean;
  title: string | null;
  /** Set while the latest turn is one that failed because the agent's account ran out of usage. */
  usageLimit?: UsageLimitHit;
}

const str = (o: Record<string, unknown>, k: string) => (typeof o[k] === 'string' ? (o[k] as string) : undefined);

/** The command in a command tool's input. Some ACP agents send it as a list of arguments. */
function commandText(input: unknown): string | undefined {
  const command = (input as { command?: unknown } | null | undefined)?.command;
  if (Array.isArray(command)) return command.join(' ');
  return typeof command === 'string' ? command : undefined;
}

export function buildSessionView(events: StoredEvent[], outbox: OutboxItem[], sessionId: string): SessionView {
  const items: ChatItem[] = [];
  const index = new Map<string, number>();
  const upsert = (item: ChatItem) => {
    const at = index.get(item.key);
    if (at === undefined) {
      index.set(item.key, items.length);
      items.push(item);
    } else {
      items[at] = item;
    }
  };
  const find = <K extends ChatItem['kind']>(key: string, kind: K) => {
    const at = index.get(key);
    const it = at === undefined ? undefined : items[at];
    return it?.kind === kind ? (it as Extract<ChatItem, { kind: K }>) : undefined;
  };
  let running = false;
  let stopped = false;
  let settled = false;
  let title: string | null = null;
  let usageLimit: UsageLimitHit | undefined;
  const pendingApprovals = new Set<string>();
  const seenMessages = new Set<string>();
  // (event time, item count after it): where a failed message goes back in the chat.
  const sizeAfter: [number, number][] = [];

  for (const e of events) {
    const seq = e.sequence;
    const b = e.body;
    switch (b.type) {
      case 'userMessage': {
        seenMessages.add(b.messageId);
        settled = false;
        if (b.source) break;
        const files = (b.attachments ?? []).map((a) => ({ id: a.id, name: a.name, mimeType: a.mimeType, size: a.size }));
        upsert({ kind: 'user', key: `u:${b.messageId}`, text: b.text, status: 'sent', sequence: seq, ...(b.delivery ? { delivery: b.delivery } : {}), attachments: files });
        break;
      }
      case 'textDelta': {
        const prev = find(`a:${b.itemId}`, 'assistant')?.text ?? '';
        upsert({ kind: 'assistant', key: `a:${b.itemId}`, text: prev + b.delta, streaming: true, sequence: seq });
        break;
      }
      case 'message':
        upsert({ kind: 'assistant', key: `a:${b.itemId}`, text: b.text, streaming: false, sequence: seq });
        break;
      case 'reasoningDelta': {
        const prev = find(`r:${b.itemId}`, 'reasoning')?.text ?? '';
        upsert({ kind: 'reasoning', key: `r:${b.itemId}`, text: prev + b.delta, sequence: seq });
        break;
      }
      case 'reasoning':
        upsert({ kind: 'reasoning', key: `r:${b.itemId}`, text: b.text, sequence: seq });
        break;
      case 'toolCall': {
        const command = isCommand(b.name) ? commandText(b.input) : undefined;
        upsert({ kind: 'tool', key: `t:${b.itemId}`, name: b.name, ...(b.title ? { title: b.title } : {}), ...(command ? { command } : {}), ...(b.searchMode ? { searchMode: b.searchMode } : {}), isError: false, done: false, sequence: seq });
        break;
      }
      case 'toolResult': {
        const prev = find(`t:${b.itemId}`, 'tool');
        upsert({
          kind: 'tool',
          key: `t:${b.itemId}`,
          name: prev?.name ?? 'tool',
          ...(prev?.title ? { title: prev.title } : {}),
          ...(prev?.command ? { command: prev.command } : {}),
          ...(prev?.searchMode ? { searchMode: prev.searchMode } : {}),
          ...(b.searchResults !== undefined ? { searchResults: b.searchResults } : {}),
          ...(b.output !== undefined ? { output: b.output } : {}),
          ...(b.images?.length ? { images: b.images.map((a) => ({ id: a.id, name: a.name, mimeType: a.mimeType, size: a.size })) } : {}),
          isError: b.isError === true,
          done: true,
          sequence: seq,
        });
        break;
      }
      case 'fileChange':
        upsert({ kind: 'files', key: `f:${b.itemId}`, changes: b.changes, sequence: seq });
        break;
      case 'plan':
        upsert({ kind: 'plan', key: `plan:${seq}`, entries: b.entries, sequence: seq });
        break;
      case 'approvalRequested':
        pendingApprovals.add(b.requestId);
        upsert({
          kind: 'approval',
          key: `ap:${b.requestId}`,
          requestId: b.requestId,
          title: b.title,
          ...(b.detail ? { detail: b.detail } : {}),
          options: b.options,
          questions: b.questions ?? [],
          ...(b.kind === 'secret' && b.secret ? { secret: b.secret } : {}),
          sequence: seq,
        });
        break;
      case 'approvalResolved': {
        pendingApprovals.delete(b.requestId);
        const prev = find(`ap:${b.requestId}`, 'approval');
        if (prev) upsert({ ...prev, resolvedWith: b.optionId, ...(b.by === 'system' ? { closed: true } : {}), ...(b.answers ? { answers: b.answers } : {}) });
        break;
      }
      case 'turnStarted':
        running = true;
        stopped = false;
        usageLimit = undefined;
        break;
      case 'turnEnded':
        running = false;
        usageLimit = b.outcome === 'failed' ? b.usageLimit : undefined;
        if (b.outcome === 'failed') upsert({ kind: 'notice', key: `n:${seq}`, text: `Turn failed${b.error ? `: ${b.error}` : ''}`, level: 'error', sequence: seq });
        if (b.outcome === 'interrupted') upsert({ kind: 'notice', key: `n:${seq}`, text: 'Stopped', level: 'info', sequence: seq });
        break;
      case 'agentState':
        stopped = b.state === 'stopped' || b.state === 'crashed';
        break;
      case 'notice':
        upsert({ kind: 'notice', key: `n:${seq}`, text: b.text, level: b.level, sequence: seq });
        break;
      case 'settled':
        settled = true;
        running = false;
        break;
      case 'reopened':
        settled = false;
        break;
      case 'titleChanged':
        title = b.title;
        break;
      case 'configChanged':
        if (!b.pending) upsert({ kind: 'notice', key: `n:${seq}`, text: `Now using ${b.config.agent}${b.config.model ? ` · ${b.config.model}` : ''}`, level: 'info', sequence: seq });
        break;
    }
    sizeAfter.push([e.at, items.length]);
  }

  // Messages the server has not confirmed yet, with their outbox status. Queued and sending ones
  // go at the end; a failed one stays where it was sent, so later replies show below it.
  const failed: [number, ChatItem][] = [];
  for (const o of outbox) {
    // A scheduled start sends nothing yet.
    const scheduledStart = o.op === 'sessions.create' && o.input.schedule !== undefined;
    const messageId = o.op === 'sessions.send' ? str(o.input, 'messageId') : o.op === 'sessions.create' && !scheduledStart ? (str(o.input, 'messageId') ?? o.commandId) : undefined;
    if (messageId === undefined) continue;
    if (o.lane !== sessionId || seenMessages.has(messageId)) continue;
    const text = str(o.input, o.op === 'sessions.create' ? 'prompt' : 'text');
    if (text === undefined) continue;
    const files = (Array.isArray(o.input.attachments) ? (o.input.attachments as Record<string, unknown>[]) : []).flatMap((a) => {
      const name = str(a, 'name');
      const id = str(a, 'id');
      return name ? [{ ...(id ? { id } : {}), name, mimeType: str(a, 'mimeType') ?? 'application/octet-stream' }] : [];
    });
    const error = o.status === 'failed' && o.error?.message.trim() ? o.error.message : undefined;
    const item: ChatItem = { kind: 'user', key: `u:${messageId}`, text, status: o.status, sequence: null, attachments: files, ...(error ? { error } : {}) };
    if (o.status === 'failed') {
      let at = 0;
      for (const [time, size] of sizeAfter) if (time <= o.createdAt) at = size;
      failed.push([at, item]);
    } else {
      items.push(item);
    }
  }
  // Inserted from the end so earlier positions stay valid; equal positions keep outbox order.
  failed
    .map((f, i) => ({ f, i }))
    .sort((a, b) => b.f[0] - a.f[0] || b.i - a.i)
    .forEach(({ f }) => items.splice(f[0], 0, f[1]));

  return { items, turnRunning: running, agentStopped: stopped && !running, waitingForYou: pendingApprovals.size > 0, settled, title, ...(usageLimit ? { usageLimit } : {}) };
}
