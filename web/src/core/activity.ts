import type { AttachedFile, ChatItem } from './session-view.ts';

export type ActivityItem = Extract<ChatItem, { kind: 'reasoning' | 'tool' | 'files' | 'plan' }>;
export type ToolItem = Extract<ChatItem, { kind: 'tool' }>;

/** Everything the agent did between two messages, shown as one bubble. */
export interface ActivityGroup {
  kind: 'activity';
  key: string;
  /** In order, with only the latest plan. */
  items: ActivityItem[];
  /** What was done, for example "Read 4 files, edited 3 files". */
  summary: string;
  /** What the agent is doing now, while it works in this group. */
  working?: ToolItem | 'thinking';
  failed: number;
  plan?: { done: number; total: number };
  media: AttachedFile[];
}

export type ChatEntry = Exclude<ChatItem, ActivityItem> | ActivityGroup;

const isActivity = (i: ChatItem): i is ActivityItem => i.kind === 'reasoning' || i.kind === 'tool' || i.kind === 'files' || i.kind === 'plan';

/** Groups each run of activity between messages, approvals and notices. */
export function groupActivity(items: ChatItem[], turnRunning: boolean): ChatEntry[] {
  // Agents send blank messages between tool calls; one must not split a group or show as an empty bubble.
  const shown = items.filter((i) => i.kind !== 'assistant' || i.text.trim() !== '');
  // Messages still in the outbox sit below the activity without ending it.
  const latest = shown.findLast((i) => i.sequence !== null);
  const runningTool = turnRunning ? shown.findLast((i): i is ToolItem => i.kind === 'tool' && !i.done) : undefined;

  const entries: ChatEntry[] = [];
  let run: ActivityItem[] = [];
  const endRun = () => {
    if (!run.length) return;
    const working = runningTool && run.includes(runningTool) ? runningTool : turnRunning && run.at(-1) === latest ? 'thinking' : undefined;
    entries.push(group(run, working));
    run = [];
  };
  for (const item of shown) {
    if (isActivity(item)) {
      run.push(item);
    } else {
      endRun();
      entries.push(item);
    }
  }
  endRun();
  return entries;
}

function group(run: ActivityItem[], working: ActivityGroup['working']): ActivityGroup {
  const plan = run.findLast((i) => i.kind === 'plan');
  const items = run.filter((i) => i.kind !== 'plan' || i === plan);
  const tools = run.filter((i) => i.kind === 'tool');
  return {
    kind: 'activity',
    key: `g:${run[0]!.key}`,
    items,
    summary: summarise(run),
    ...(working ? { working } : {}),
    failed: tools.filter((t) => t.isError).length,
    ...(plan ? { plan: { done: plan.entries.filter((e) => e.status === 'completed').length, total: plan.entries.length } } : {}),
    media: tools.flatMap((t) => t.images ?? []),
  };
}

type Action = 'read' | 'edit' | 'command' | 'search' | 'fetch' | 'subagent' | 'plan' | 'other';

/** By lower-cased name: Claude's tools, Codex's, and ACP's tool kinds. */
const ACTIONS: Record<string, Action> = {
  read: 'read',
  edit: 'edit',
  multiedit: 'edit',
  write: 'edit',
  notebookedit: 'edit',
  bash: 'command',
  command: 'command',
  execute: 'command',
  grep: 'search',
  glob: 'search',
  search: 'search',
  toolsearch: 'search',
  websearch: 'search',
  webfetch: 'fetch',
  fetch: 'fetch',
  todowrite: 'plan',
  agent: 'subagent',
  task: 'subagent',
};

export const isCommand = (toolName: string) => ACTIONS[toolName.toLowerCase()] === 'command';

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function summarise(run: ActivityItem[]): string {
  // Sets, so repeated calls on the same file or page count once.
  const seen: Record<Action, Set<string>> = { read: new Set(), edit: new Set(), command: new Set(), search: new Set(), fetch: new Set(), subagent: new Set(), plan: new Set(), other: new Set() };
  const withFiles = new Set<string>();
  for (const i of run) {
    if (i.kind === 'files') {
      withFiles.add(i.key);
      for (const c of i.changes) seen.edit.add(c.path);
    }
  }
  for (const i of run) {
    if (i.kind !== 'tool') continue;
    const action = Object.hasOwn(ACTIONS, i.name.toLowerCase()) ? ACTIONS[i.name.toLowerCase()]! : 'other';
    // The call's own file change event already counted it, under its real paths.
    if (action === 'edit' && withFiles.has(`f:${i.key.slice(2)}:files`)) continue;
    seen[action].add(action === 'other' ? i.name : action === 'command' || action === 'search' || action === 'subagent' ? i.key : (i.title ?? i.key));
  }
  const parts = [
    seen.read.size && `read ${count(seen.read.size, 'file')}`,
    seen.edit.size && `edited ${count(seen.edit.size, 'file')}`,
    seen.command.size && `ran ${count(seen.command.size, 'command')}`,
    seen.search.size && `ran ${count(seen.search.size, 'search', 'searches')}`,
    seen.fetch.size && `fetched ${count(seen.fetch.size, 'page')}`,
    seen.subagent.size && `started ${count(seen.subagent.size, 'subagent')}`,
    seen.other.size && `used ${count(seen.other.size, seen.read.size + seen.edit.size + seen.command.size + seen.search.size + seen.fetch.size + seen.subagent.size ? 'other tool' : 'tool')}`,
  ].filter((p): p is string => !!p);
  const text = parts.join(', ') || (seen.plan.size || run.some((i) => i.kind === 'plan') ? 'updated the plan' : 'thought');
  return text[0]!.toUpperCase() + text.slice(1);
}
