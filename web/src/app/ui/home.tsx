import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { sessionLinkText, vscodeUrl } from '../../core/links.ts';
import type { Project, Session } from '../../core/protocol.ts';
import { currentServer, decodeFiles, messageDraftKey, messageDraftFilesKey, type ServerState } from '../hub.ts';
import { ago, ConnectionBanner, copyText, Dialog, IconButton, Menu, opLabel, RenameDialog, SectionTitle, settleWarning, TopBar, useContextMenu, useSettleConfirm, type MenuItem } from './common.tsx';
import { SidebarContext, useActions, useActionsState, useAppState, useHub, useLayout, useNav, type RowMotion } from './context.ts';
import { Icon, type IconName } from './icons.tsx';
import { usePlatform } from './platform.ts';
import { ProjectBadge, ProjectIcon } from './project-icon.tsx';
import { describeAfterSettled, describeRepeat, describeTime, settleTarget } from './schedule.tsx';
import { SnoozeDialog } from './snooze.tsx';
import { UsageBar } from './usage-bar.tsx';
import { ViewSwitch } from './view-switch.tsx';

/** Stable ordering: agent output never moves a session above the user's last interaction. */
export const interactionOrder = (a: Session, b: Session) => Number(!!b.pinned) - Number(!!a.pinned) || (b.lastInteractedAt ?? b.createdAt) - (a.lastInteractedAt ?? a.createdAt) || b.createdAt - a.createdAt || a.id.localeCompare(b.id);

/** Sessions that need attention, ordered by user interaction. Snoozed ones are left out until they wake, scheduled ones until they start. */
export const activeSessions = (server: ServerState) =>
  server.sessions.filter((s) => s.trashedAt === undefined && s.status !== 'settled' && s.status !== 'scheduled' && s.snoozedUntil === undefined).sort(interactionOrder);

// With `afterSettled`, `runAt` is when the schedule was set, so it goes last.
const nextRun = (s: Session) => (s.schedule?.afterSettled !== undefined ? Infinity : (s.schedule?.runAt ?? Infinity));

/** The next to start first, then those with no start time. */
export const startOrder = (a: Session, b: Session) => nextRun(a) - nextRun(b) || interactionOrder(a, b);

/** Sessions that haven't started yet, the next to start first. */
export const scheduledSessions = (server: ServerState) =>
  server.sessions.filter((s) => s.trashedAt === undefined && s.status === 'scheduled' && s.snoozedUntil === undefined).sort(startOrder);

/** Snoozed sessions, the next to wake first. */
export const snoozedSessions = (server: ServerState) =>
  server.sessions.filter((s) => s.trashedAt === undefined && s.status !== 'settled' && s.snoozedUntil !== undefined).sort((a, b) => a.snoozedUntil! - b.snoozedUntil! || interactionOrder(a, b));

/** Only unsettled sessions show as unread. */
export const showsUnread = (s: Session) => !!s.unread && s.status !== 'settled' && s.status !== 'scheduled' && s.trashedAt === undefined;

export const settledSessions = (server: ServerState) =>
  server.sessions.filter((s) => s.trashedAt === undefined && s.status === 'settled').sort(interactionOrder);

const SESSION_LISTS = {
  active: { name: 'Active', sessions: activeSessions },
  scheduled: { name: 'Scheduled', sessions: scheduledSessions },
  snoozed: { name: 'Snoozed', sessions: snoozedSessions },
  settled: { name: 'Settled', sessions: settledSessions },
};
type SessionList = keyof typeof SESSION_LISTS;

/** The lists to offer, Active first. Scheduled and Snoozed are there only while something is in them. */
const shownLists = (server: ServerState, matches: (s: Session) => boolean = () => true) =>
  (Object.keys(SESSION_LISTS) as SessionList[])
    .map((list) => ({ list, name: SESSION_LISTS[list].name, sessions: SESSION_LISTS[list].sessions(server).filter(matches) }))
    .filter(({ list, sessions }) => list === 'active' || list === 'settled' || sessions.length > 0);

/** The short label in a session card's status tag. Unsent drafts have no tag. */
export function sessionStatusLabel(s: Session, draft: boolean): string {
  if (draft) return 'Not sent';
  return { idle: 'Unsettled', running: 'Running', waiting: 'Waiting', background: s.waitingFor ? `Waiting for ${s.waitingFor}` : 'Background work', ci: 'Waiting for CI', settled: 'Settled', error: 'Error', scheduled: s.schedule?.recurrence ? 'Repeating' : 'Scheduled' }[s.status];
}

/** The phrase under a session's title. `draft` is any session the server hasn't had yet. */
export function sessionStatusPhrase(s: Session, draft: boolean): string {
  if (draft) return 'Not sent yet';
  return {
    idle: 'Done, not settled',
    running: 'Running',
    waiting: 'Waiting for you',
    background: s.waitingFor ? `Waiting for ${s.waitingFor}` : 'Waiting on background work',
    ci: s.ciChecks ? `Waiting for CI checks · ${s.ciChecks.done}/${s.ciChecks.total}` : 'Waiting for CI checks',
    settled: 'Settled',
    error: 'Error',
    scheduled: s.schedule?.recurrence ? describeRepeat(s.schedule.recurrence) : 'Scheduled',
  }[s.status];
}

/** What `text` says after `title`, which is usually its start. All of it when the title is something else or was cut mid-word. */
export function afterTitle(text: string, title: string): string {
  const all = text.replace(/\s+/g, ' ').trim();
  // The server ends a long title at a word, without the punctuation after it, and adds "…".
  const start = title.replace(/\s+/g, ' ').trim().replace(/…$/, '');
  const end = all.startsWith(start) ? /^[,.;:]*(\s|$)/.exec(all.slice(start.length)) : null;
  return end ? all.slice(start.length + end[0].length) : all;
}

/** The prompt and activity lines of a session's card. Before it starts, the prompt leaves out what the title says. */
function previewLines(s: Session, server: ServerState): { prompt?: string; activity?: string } {
  const unsent = server.sessionDrafts.get(s.id);
  if (unsent) return { prompt: afterTitle(unsent.text, s.title) };
  const draft = server.draftIds.has(s.id);
  const phrase = sessionStatusPhrase(s, draft);
  if (s.status === 'scheduled' && s.schedule) {
    const { prompt: text, attachments, afterSettled, recurrence } = s.schedule;
    const prompt = afterTitle(text.trim() || (attachments ?? []).map((a) => a.name).join(', '), s.title);
    if (draft || recurrence) return { prompt, activity: phrase };
    // The icon and date already say all there is about a single run.
    return afterSettled !== undefined ? { prompt, activity: describeAfterSettled(settleTarget(server.sessions, afterSettled), false) } : { prompt };
  }
  return { prompt: s.lastPrompt ? `You: ${s.lastPrompt}` : 'No prompt yet', activity: s.activity ?? phrase };
}

/** The colour tone for a status, from the design spec. Drafts and settled sessions are neutral. */
export function statusTone(s: Session, draft: boolean, unsent = false): string {
  if (draft || unsent) return 'neutral';
  return { idle: 'unsettled', running: 'running', waiting: 'waiting', background: 'background', ci: 'ci', settled: 'neutral', error: 'error', scheduled: 'scheduled' }[s.status];
}

export const ciIcon = (s: Session): IconName => (s.ciChecks?.provider === 'github' ? 'github' : 'checks');

function statusIcon(s: Session, draft: boolean, unsent: boolean): IconName {
  if (unsent) return 'editNote';
  if (draft) return 'cloudUpload';
  return ({ idle: 'checkCircleOutline', running: 'play', waiting: 'bell', background: 'hourglass', ci: ciIcon(s), settled: 'checkCircle', error: 'error', scheduled: s.schedule?.recurrence ? 'repeat' : 'schedule' } as const)[s.status];
}

/** The status icon in its shape. The shape differs by status, so it reads without colour. */
export function StatusBlob({ s, draft, unsent }: { s: Session; draft: boolean; unsent: boolean }) {
  const shape = unsent || draft ? 'draft' : s.status;
  return (
    <span class={`status-blob shape-${shape}`} data-testid="session-status" aria-hidden="true">
      <Icon name={statusIcon(s, draft, unsent)} size={22} class={!unsent && !draft && s.status === 'waiting' ? 'shake' : undefined} />
    </span>
  );
}

export const sortedProjects = (server: ServerState) =>
  server.projects
    .filter((p) => p.trashedAt === undefined)
    .sort((a, b) => Number(a.kind !== 'home') - Number(b.kind !== 'home') || a.name.toLowerCase().localeCompare(b.name.toLowerCase()));

const projectSessionCount = (server: ServerState, p: Project) =>
  server.sessions.filter((s) => s.trashedAt === undefined && (s.projectId === p.id || (p.kind === 'home' && !s.projectId))).length;

/** "Confidence", or the server picker once there is more than one server. */
export function HomeTitle() {
  const state = useAppState();
  const hub = useHub();
  const server = currentServer(state)!;
  // Only with more than one server does the UI mention servers at all.
  if (state.servers.length < 2) return <>Confidence</>;
  return (
    <Menu
      align="left"
      items={state.servers.map((s) => ({ label: s.name, selected: s.key === server.key, onClick: () => hub.setCurrentServer(s.key) }))}
      trigger={(open) => (
        <button type="button" class="text-button server-switch" data-testid="server-switch" onClick={open}>
          {server.name}
          <Icon name="dropDown" size={20} />
        </button>
      )}
    />
  );
}

const inProject = (s: Session, p: Project) => (p.kind === 'home' ? !s.projectId : s.projectId === p.id);

/** A project in the sidebar. Clicking it filters the sessions to it. */
function ProjectRow(props: { p: Project; server: ServerState; on: boolean; onToggle: () => void; onRename: () => void }) {
  const { p, on } = props;
  const nav = useNav();
  const actions = useActions();
  const items: MenuItem[] = [
    { label: 'New session', icon: <Icon name="add" size={20} />, testid: 'project-new-session', onClick: () => nav.show({ name: 'newSession', projectId: p.id }) },
  ];
  // "No project" can't be renamed or removed.
  if (p.kind !== 'home') {
    items.push(
      { label: 'Rename', icon: <Icon name="edit" size={20} />, testid: 'rename-project', onClick: props.onRename },
      {
        label: 'Remove',
        icon: <Icon name="delete" size={20} />,
        danger: true,
        testid: 'remove-project',
        onClick: () => actions.run('projects.remove', { projectId: p.id }, `Removed ${p.name}`),
      },
    );
  }
  const context = useContextMenu(() => items);
  return (
    <div class={`project-row${on ? ' selected' : ''}`} onContextMenu={context.onContextMenu}>
      <button
        type="button"
        class="project-row-main"
        data-testid="project-row"
        aria-pressed={on}
        title={p.kind === 'home' ? `Sessions without a project, in ${p.path}` : p.path}
        onClick={props.onToggle}
      >
        <ProjectBadge project={p} size={28} />
        <span class="ellipsis">{p.name}</span>
        <span class="meta">{projectSessionCount(props.server, p)}</span>
      </button>
      <Menu items={items} trigger={(open) => <IconButton icon="moreVert" label={`${p.name} actions`} testid="project-menu" size={20} class="row-menu" onClick={open} />} />
      {context.menu}
    </div>
  );
}

/**
 * Home for a wide window: sessions and projects in a column beside the open screen. The session
 * lists switch in place.
 */
export function Sidebar() {
  const state = useAppState();
  const nav = useNav();
  const actions = useActions();
  const layout = useLayout();
  const hub = useHub();
  const [filterId, setFilterId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<Project | null>(null);
  const server = currentServer(state);
  if (!server) return null;
  const projects = sortedProjects(server);
  // A filter on a project that was removed lapses.
  const filter = projects.find((p) => p.id === filterId);
  const tabs = shownLists(server, (s) => !filter || inProject(s, filter));
  const { list, sessions: shown } = tabs.find((t) => t.list === state.prefs.get('sessionList')) ?? tabs[0]!;
  const top = layout.top;
  const empty = list === 'settled' ? 'No settled sessions.' : 'Nothing running or waiting.';
  return (
    <div class="sidebar-inner">
      <header class="sidebar-head">
        <ViewSwitch />
        <h1 class="sidebar-title">
          <HomeTitle />
        </h1>
        <IconButton icon="delete" label="Trash" testid="open-trash" class="tonal" onClick={() => nav.show({ name: 'trash' })} />
        <IconButton icon="settings" label="Settings" testid="open-settings" class="tonal" onClick={() => nav.show({ name: 'settings' })} />
      </header>
      <div class="sidebar-actions">
        <button
          type="button"
          class="new-session-button"
          data-testid="new-session"
          onClick={() => nav.show({ name: 'newSession', ...(filter ? { projectId: filter.id } : {}) })}
        >
          <Icon name="add" />
          New session
        </button>
      </div>
      <ConnectionBanner server={server} />
      <div class="sidebar-scroll">
        <FailedActions server={server} />
        {filter && (
          <div class="filter-bar">
            <span class="filter-label" data-testid="project-filter">
              <ProjectBadge project={filter} size={18} />
              <span class="ellipsis">{filter.name}</span>
            </span>
            <IconButton icon="close" label="Show every project" testid="clear-project-filter" size={18} class="filter-clear" onClick={() => setFilterId(null)} />
          </div>
        )}
        <div class="segmented" role="tablist">
          {tabs.map((t) => (
            <button
              type="button"
              key={t.list}
              role="tab"
              aria-selected={t.list === list}
              class={t.list === list ? 'selected' : ''}
              data-testid={t.list === 'active' ? 'show-active' : `open-${t.list}`}
              onClick={() => hub.setPref('sessionList', t.list)}
            >
              {t.name} · {t.sessions.length}
            </button>
          ))}
        </div>
        {shown.length === 0 && <p class="empty-card">{filter ? `${empty.slice(0, -1)} in ${filter.name}.` : empty}</p>}
        <div class="list cards">
          {shown.map((s) => (
            <SwipeableSessionRow
              key={s.id}
              s={s}
              server={server}
              showProject={!filter}
              playsRowMotion={list === 'active'}
              selected={top.name === 'session' && top.sessionId === s.id}
            />
          ))}
        </div>
        <div class="section-row">
          <SectionTitle>Projects</SectionTitle>
          <button type="button" class="text-button" data-testid="add-project" onClick={() => nav.show({ name: 'newProject' })}>
            Add project
          </button>
        </div>
        <div class="list project-rows">
          {projects.map((p) => (
            <ProjectRow
              key={p.id}
              p={p}
              server={server}
              on={filter?.id === p.id}
              onToggle={() => setFilterId(filter?.id === p.id ? null : p.id)}
              onRename={() => setRenaming(p)}
            />
          ))}
        </div>
      </div>
      <UsageBar server={server} />
      {renaming && (
        <RenameDialog
          current={renaming.name}
          onDismiss={() => setRenaming(null)}
          onSave={(n) => actions.run('projects.rename', { projectId: renaming.id, name: n }, 'Renamed')}
        />
      )}
    </div>
  );
}

function FilterChipLabel({ name, count }: { name: string; count: number }) {
  return (
    <span class="filter-chip-label">
      {name}
      <span class="filter-chip-dot"> · </span>
      <span class="filter-chip-count">{count}</span>
    </span>
  );
}

export function HomeScreen() {
  const state = useAppState();
  const nav = useNav();
  const server = currentServer(state);
  if (!server) return null;
  const active = activeSessions(server);
  const projects = sortedProjects(server);
  return (
    <div class="screen">
      <TopBar large title={<HomeTitle />}>
        <IconButton icon="delete" label="Trash" testid="open-trash" class="tonal" onClick={() => nav.go({ name: 'trash' })} />
        <IconButton icon="settings" label="Settings" testid="open-settings" class="tonal" onClick={() => nav.go({ name: 'settings' })} />
      </TopBar>
      <ConnectionBanner server={server} />
      <main class="content">
        <FailedActions server={server} />
        <div class="filter-chips">
          {shownLists(server).map(({ list, name, sessions }) =>
            list === 'active' ? (
              <span key={list} class="filter-chip selected">
                <FilterChipLabel name={name} count={sessions.length} />
              </span>
            ) : (
              <button type="button" key={list} class="filter-chip" data-testid={`open-${list}`} onClick={() => nav.go({ name: list })}>
                <FilterChipLabel name={name} count={sessions.length} />
              </button>
            ),
          )}
        </div>
        {active.length === 0 && <p class="empty-card">Nothing running or waiting.</p>}
        <div class="list cards">
          {active.map((s) => (
            <SwipeableSessionRow key={s.id} s={s} server={server} playsRowMotion />
          ))}
        </div>
        <div class="section-row">
          <SectionTitle>Projects</SectionTitle>
          <button type="button" class="text-button" data-testid="add-project" onClick={() => nav.go({ name: 'newProject' })}>
            Add project
          </button>
        </div>
        <div class="project-tiles">
          {projects.map((p) => {
            const count = projectSessionCount(server, p);
            return (
              <button type="button" key={p.id} class="project-tile" data-testid="project-row" title={p.kind === 'home' ? 'Sessions without a project' : p.path} onClick={() => nav.go({ name: 'project', projectId: p.id })}>
                <ProjectBadge project={p} size={34} />
                <span class="card-title ellipsis">{p.name}</span>
                <span class="meta">{count === 1 ? '1 session' : `${count} sessions`}</span>
              </button>
            );
          })}
        </div>
        <UsageBar server={server} />
      </main>
      <button type="button" class="fab" data-testid="new-session" onClick={() => nav.go({ name: 'newSession' })}>
        <Icon name="add" />
        New session
      </button>
    </div>
  );
}

/** The Scheduled, Snoozed or Settled list, opened from its chip on the home screen. */
export function SessionListScreen({ list }: { list: Exclude<SessionList, 'active'> }) {
  const state = useAppState();
  const server = currentServer(state);
  if (!server) return null;
  const { name, sessions } = SESSION_LISTS[list];
  const shown = sessions(server);
  return (
    <div class="screen">
      <TopBar title={name} back />
      <ConnectionBanner server={server} />
      <main class="content">
        {shown.length === 0 && <p class="empty-card">No {list} sessions.</p>}
        <div class="list cards">
          {shown.map((s) => (
            <SwipeableSessionRow key={s.id} s={s} server={server} />
          ))}
        </div>
      </main>
    </div>
  );
}

/** Actions the server refused (for example adding a folder that is already a project), with Retry and Dismiss. */
export function FailedActions({ server }: { server: ServerState }) {
  const hub = useHub();
  const failed = server.outbox.filter((o) => o.status === 'failed' && o.op !== 'sessions.send');
  if (!failed.length) return null;
  return (
    <div class="failed-actions">
      {failed.map((f) => (
        <div class="card card-error" key={f.commandId} data-testid="failed-action">
          <p>
            {opLabel(f.op)} failed: {f.error?.message ?? 'unknown error'}
          </p>
          <button type="button" class="text-button" onClick={() => hub.retry(f.commandId, server.key)}>
            Retry
          </button>
          <button type="button" class="text-button" onClick={() => hub.dismiss(f.commandId, server.key)}>
            Dismiss
          </button>
        </div>
      ))}
    </div>
  );
}

/**
 * A session's menu, the same on its row and on its own screen, and the dialogs its items open.
 * `collapses` is for a row that plays its removal from the Active list. `onScreen` is for the
 * session's own screen, which closes when the session is put away.
 */
function useSessionMenu(s: Session, server: ServerState, { collapses = false, onScreen = false, settled = s.status === 'settled' } = {}) {
  const hub = useHub();
  const actions = useActions();
  const platform = usePlatform();
  const navigation = useNav();
  const go = useContext(SidebarContext) ? navigation.show : navigation.go;
  const settleConfirm = useSettleConfirm();
  const [snoozing, setSnoozing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const sessionId = s.id;
  const icon = (name: IconName) => <Icon name={name} size={20} />;
  const putAway = (op: string, input: Record<string, unknown>, done: string) => {
    if (collapses || onScreen) actions.runAfterCollapse(sessionId, op, input, done);
    else actions.run(op, input, done, server.key);
    if (onScreen) navigation.home();
  };
  const bringBack = (op: string, done: string) => {
    actions.run(op, { sessionId }, done, server.key);
    if (onScreen) actions.setRowMotion(sessionId, 'expand');
  };

  const items = (): MenuItem[] => {
    const draft = server.draftIds.has(sessionId);
    const scheduled = s.status === 'scheduled';
    const home = server.projects.find((p) => p.kind === 'home')?.id;
    const projectId = s.projectId ?? home;
    const folder = server.projects.find((p) => p.id === projectId)?.path;
    const list: MenuItem[] = [];
    if (!draft) {
      list.push({ label: s.pinned ? 'Unpin' : 'Pin', icon: icon('pushPin'), testid: 'pin', onClick: () => actions.run('sessions.pin', { sessionId, pinned: !s.pinned }, undefined, server.key) });
      if (!settled && !scheduled) {
        // Marking read has no Undo, like opening the session.
        if (showsUnread(s)) list.push({ label: 'Mark as read', icon: icon('markRead'), testid: 'mark-read', onClick: () => hub.perform('sessions.unread', { sessionId, unread: false }, server.key) });
        else
          list.push({
            label: 'Mark as unread',
            icon: icon('markUnread'),
            testid: 'mark-unread',
            onClick: () => {
              actions.run('sessions.unread', { sessionId, unread: true }, undefined, server.key);
              // Left on screen, it would be marked read again the next time the window gets focus.
              if (onScreen) navigation.home();
            },
          });
        if (s.snoozedUntil !== undefined) list.push({ label: 'Unsnooze', icon: icon('bell'), testid: 'unsnooze', onClick: () => bringBack('sessions.snooze', 'Unsnoozed') });
        else list.push({ label: 'Snooze…', icon: icon('snooze'), testid: 'snooze', onClick: () => setSnoozing(true) });
      }
    }
    if (settled) list.push({ label: 'Unsettle', icon: icon('refresh'), testid: 'unsettle', onClick: () => bringBack('sessions.reopen', 'Unsettled') });
    // Nothing to settle before it starts.
    else if (!scheduled) list.push({ label: 'Settle', icon: icon('check'), testid: 'settle', onClick: () => settleConfirm.ask(s.status, () => putAway('sessions.settle', { sessionId }, 'Settled')) });
    list.push(
      { label: 'Rename', icon: icon('edit'), testid: 'rename', onClick: () => setRenaming(true) },
      { label: 'New session', icon: icon('add'), testid: 'new-session-here', onClick: () => go({ name: 'newSession', ...(projectId ? { projectId } : {}) }) },
      { label: 'Terminal', icon: icon('terminal'), testid: 'open-terminal', onClick: () => go({ name: 'terminal', sessionId }) },
    );
    // There is no VS Code for Android.
    if (folder && platform.kind !== 'android')
      list.push({
        label: 'Open in VS Code',
        icon: icon('openInNew'),
        testid: 'open-vscode',
        onClick: () => {
          const url = vscodeUrl(server.url, server.sshUser, folder);
          if (platform.openUrl) platform.openUrl(url);
          else window.location.assign(url);
        },
      });
    list.push(
      {
        label: 'Copy link',
        icon: icon('link'),
        testid: 'copy-link',
        onClick: () => void copyText(sessionLinkText({ serverId: server.key, sessionId })).then((ok) => actions.tell(ok ? 'Link copied' : "Couldn't copy the link")),
      },
      {
        label: 'Delete',
        icon: icon('delete'),
        danger: true,
        testid: 'delete',
        onClick: () => {
          actions.run('sessions.delete', { sessionId }, 'Moved to the trash', server.key);
          if (onScreen) navigation.back();
        },
      },
    );
    return list;
  };

  const dialogs = (
    <>
      {settleConfirm.dialog}
      {snoozing && <SnoozeDialog onDismiss={() => setSnoozing(false)} onSave={(until) => putAway('sessions.snooze', { sessionId, until }, 'Snoozed')} />}
      {renaming && <RenameDialog current={s.title} onDismiss={() => setRenaming(false)} onSave={(title) => actions.run('sessions.rename', { sessionId, title }, 'Renamed', server.key)} />}
    </>
  );
  return { items, dialogs };
}

/** The More menu on a session's own screen. */
export function SessionMenu({ s, server, settled }: { s: Session; server: ServerState; settled: boolean }) {
  const menu = useSessionMenu(s, server, { onScreen: true, settled });
  return (
    <>
      <Menu items={menu.items()} trigger={(open) => <IconButton icon="moreVert" label="More" testid="session-menu" class="tonal" onClick={open} />} />
      {menu.dialogs}
    </>
  );
}

export function SessionRow({
  s,
  server,
  showProject = true,
  collapses = false,
  hidesActivity = false,
  selected = false,
}: {
  s: Session;
  server: ServerState;
  showProject?: boolean;
  collapses?: boolean;
  /** For a list whose heading already says it. */
  hidesActivity?: boolean;
  selected?: boolean;
}) {
  const hub = useHub();
  const state = useAppState();
  const [discarding, setDiscarding] = useState(false);
  const navigation = useNav();
  const go = useContext(SidebarContext) ? navigation.show : navigation.go;
  const menu = useSessionMenu(s, server, { collapses });
  const p = server.projects.find((x) => x.id === s.projectId);
  const draft = server.draftIds.has(s.id);
  const unsent = server.sessionDrafts.get(s.id);
  const messageDraft = !!state.prefs.get(messageDraftKey(server.key, s.id))?.trim() || decodeFiles(state.prefs.get(messageDraftFilesKey(server.key, s.id))).length > 0;
  const known = s.trashedAt === undefined && !draft && !unsent;
  const snoozedTill = known && s.status !== 'settled' && s.snoozedUntil !== undefined ? `Snoozed until ${describeTime(s.snoozedUntil)}` : null;
  // With `afterSettled`, `runAt` is only when the schedule was set.
  const startsAt = s.status === 'scheduled' && s.trashedAt === undefined && s.schedule ? (s.schedule.afterSettled !== undefined ? 'After another session' : describeTime(s.schedule.runAt)) : null;
  const rowTime = unsent ? 'Draft' : `${snoozedTill ?? startsAt ?? ago(s.lastActivityAt)}${messageDraft ? ' · Draft' : ''}`;
  const preview = previewLines(s, server);
  const unread = known && showsUnread(s);
  const open = () => go(unsent ? { name: 'newSession', draftId: unsent.id, ...(unsent.projectId ? { projectId: unsent.projectId } : {}) } : { name: 'session', sessionId: s.id });
  const items = (): MenuItem[] =>
    unsent ? [{ label: 'Discard', icon: <Icon name="delete" size={20} />, danger: true, testid: 'row-discard-draft', onClick: () => setDiscarding(true) }] : menu.items();
  const context = useContextMenu(items);
  return (
    <div
      class={`session-row tone-${statusTone(s, draft, !!unsent)}${selected ? ' selected' : ''}${unread ? ' unread' : ''}`}
      data-testid="session-row"
      data-unread={unread ? 'true' : undefined}
      aria-current={selected ? 'page' : undefined}
      onContextMenu={(e) => {
        // The dialogs are inside the row, and their text fields need the browser's own menu.
        if (!(e.target as Element).closest('dialog')) context.onContextMenu(e);
      }}
    >
      <button type="button" class="session-row-main" onClick={open}>
        <StatusBlob s={s} draft={draft} unsent={!!unsent} />
        <span class="list-item-text">
          <span class="card-title session-title" title={s.title}>
            {unread && <span class="unread-dot" data-testid="unread-dot" role="img" aria-label="Unread" />}
            {s.pinned && <Icon name="pushPin" label="Pinned" size={14} />} {s.title}
          </span>
          <small class="meta session-sub">
            {showProject && (
              <span class="session-project">
                <ProjectIcon project={p} size={14} fallback={false} />
                <span>{`${p?.name ?? 'No project'} · `}</span>
              </span>
            )}
            <span>{rowTime}</span>
          </small>
          <span class="session-foot">
            <span class="session-preview" data-testid="session-preview">
              {s.status === 'waiting' && s.question ? (
                <span class="session-question" title={s.question}>{s.question}</span>
              ) : (
                <>
                  {preview.prompt && <span class="ellipsis" title={s.lastPrompt ?? unsent?.text ?? s.schedule?.prompt ?? ''}>{preview.prompt}</span>}
                  {/* Wrapping what a running agent is doing would change the card's height as it works. */}
                  {preview.activity && !hidesActivity && <span class={s.status === 'running' ? 'ellipsis muted' : 'muted'} title={preview.activity}>{preview.activity}</span>}
                </>
              )}
            </span>
            {/* Unsettled is the common case and the green check already says it, so its tag is for screen readers only. */}
            {!unsent && <span class={!draft && s.status === 'idle' ? 'sr-only' : 'status-tag'}>{sessionStatusLabel(s, draft)}</span>}
          </span>
        </span>
      </button>
      <Menu items={items()} trigger={(o) => <IconButton icon="moreVert" label="Session actions" testid="row-menu" onClick={o} class="row-menu" />} />
      {context.menu}
      {menu.dialogs}
      {discarding && (
        <Dialog
          title="Discard draft?"
          testid="discard-draft-confirm"
          onDismiss={() => setDiscarding(false)}
          actions={
            <>
              <button type="button" class="text-button" onClick={() => setDiscarding(false)}>
                Cancel
              </button>
              <button
                type="button"
                class="text-button danger"
                data-testid="confirm-discard-draft"
                onClick={() => {
                  hub.discardSessionDraft(server.key, s.id);
                  setDiscarding(false);
                }}
              >
                Discard
              </button>
            </>
          }
        >
          <p>The unsent text and attachments in “{s.title}” will be lost.</p>
        </Dialog>
      )}
    </div>
  );
}

type Swipe = { label: string; icon: IconName; op: string; done: string; kind: 'settle' | 'unsettle' | 'delete' | 'cancel' };
const SETTLE: Swipe = { label: 'Settle', icon: 'check', op: 'sessions.settle', done: 'Settled', kind: 'settle' };
const UNSETTLE: Swipe = { label: 'Unsettle', icon: 'refresh', op: 'sessions.reopen', done: 'Unsettled', kind: 'unsettle' };
const DELETE: Swipe = { label: 'Delete', icon: 'delete', op: 'sessions.delete', done: 'Moved to the trash', kind: 'delete' };
// The server keeps a session that hasn't started scheduled, so cancelling it is the same delete as the schedule card's Cancel.
const CANCEL: Swipe = { label: 'Cancel', icon: 'close', op: 'sessions.delete', done: 'Cancelled', kind: 'cancel' };

const landed = (w: Swipe, s: Session) => (w.kind === 'settle' ? s.status === 'settled' : w.kind === 'unsettle' ? s.status !== 'settled' : s.trashedAt !== undefined);

const COLLAPSE_MS = 250;

/**
 * A SessionRow with swipe actions, by touch, mouse drag or a sideways trackpad scroll. Left to
 * right settles an active session, unsettles a settled one, or cancels a scheduled one that hasn't
 * started. Right to left deletes a settled
 * session, and springs back on an active one.
 *
 * `keptOnStatusChange` is for lists that show a session whether it's settled or not. In the
 * others a settle or unsettle swipe removes the row. `playsRowMotion` is for the Active list,
 * which plays the RowMotion the session menu leaves.
 */
export function SwipeableSessionRow(props: {
  s: Session;
  server: ServerState;
  showProject?: boolean;
  keptOnStatusChange?: boolean;
  playsRowMotion?: boolean;
  hidesActivity?: boolean;
  selected?: boolean;
}) {
  const { s, server } = props;
  const actions = useActionsState();
  const ref = useRef<HTMLDivElement>(null);
  const [dx, setDx] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [pending, setPending] = useState<Swipe | null>(null);
  const motion: RowMotion | undefined = props.playsRowMotion ? actions.rowMotions.get(s.id) : undefined;
  // Null is the natural height. Heights animate between pixel values, so a collapse starts from the measured height.
  const [h, setH] = useState<number | null>(motion === 'expand' ? 0 : null);
  const collapse = () => {
    setH(ref.current?.scrollHeight ?? 0);
    requestAnimationFrame(() => requestAnimationFrame(() => setH(0)));
  };
  const expand = () => {
    setH(ref.current?.scrollHeight ?? null);
    setTimeout(() => setH(null), COLLAPSE_MS);
  };
  const latest = useRef(s);
  latest.current = s;
  // Sessions the server doesn't know about yet have no swipe actions.
  const known = s.trashedAt === undefined && !server.draftIds.has(s.id) && !server.sessionDrafts.has(s.id);
  const settled = s.status === 'settled';
  const right = settled ? UNSETTLE : s.status === 'scheduled' ? CANCEL : SETTLE;
  const left = settled ? DELETE : null;
  const shown = dx > 0 ? (pending ?? right) : dx < 0 ? (pending ?? left) : null;

  // The row stays swiped away until the server confirms the change: lists the session no longer
  // belongs in then drop it, and the others get it back in place. If the change doesn't land soon
  // (offline, or refused), it slides back.
  useEffect(() => {
    if (!pending) return;
    if (landed(pending, s)) {
      setDx(0);
      setPending(null);
      return;
    }
    const t = setTimeout(() => {
      expand();
      setDx(0);
      setPending(null);
    }, 5_000);
    return () => clearTimeout(t);
  }, [pending, s.status, s.trashedAt]);

  // A collapse sends the settle once the row is flat. If the settle doesn't land soon, the row grows back.
  useEffect(() => {
    if (!motion) return;
    let t: ReturnType<typeof setTimeout>;
    if (motion === 'expand') {
      requestAnimationFrame(expand);
      t = setTimeout(() => actions.clearRowMotion(s.id, 'expand'), COLLAPSE_MS);
    } else {
      // Lets the row show on the home screen before it goes.
      t = setTimeout(() => {
        collapse();
        t = setTimeout(() => {
          actions.collapsed(s.id);
          t = setTimeout(() => {
            if (latest.current.status !== 'settled') expand();
            actions.clearRowMotion(s.id, 'collapse');
          }, 5_000);
        }, COLLAPSE_MS);
      }, 200);
    }
    return () => clearTimeout(t);
  }, [motion]);

  const settleConfirm = useSettleConfirm();
  const finish = (swipe: Swipe | null, asked = false) => {
    if (!swipe || !known || pending) {
      setDx(0);
      return;
    }
    if (swipe.kind === 'settle' && !asked && settleWarning(s.status)) {
      // The row springs back while the prompt is open, and is swiped away again on Settle.
      setDx(0);
      settleConfirm.ask(s.status, () => finish(swipe, true));
      return;
    }
    const width = ref.current?.offsetWidth || 400;
    setDx(swipe === left ? -width : width);
    setPending(swipe);
    const leaves = swipe.op === 'sessions.delete' || !props.keptOnStatusChange;
    // The list drops the row as soon as the change lands, so the row collapses before it is sent.
    if (leaves) {
      collapse();
      setTimeout(() => actions.run(swipe.op, { sessionId: s.id }, swipe.done, server.key), COLLAPSE_MS);
    } else {
      actions.run(swipe.op, { sessionId: s.id }, swipe.done, server.key);
    }
  };

  const start = useRef<{ x: number; y: number; id: number; horizontal: boolean | null } | null>(null);
  const onPointerDown = (e: PointerEvent) => {
    if (pending || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.row-menu, .menu, dialog')) return;
    start.current = { x: e.clientX, y: e.clientY, id: e.pointerId, horizontal: null };
  };
  const onPointerMove = (e: PointerEvent) => {
    const st = start.current;
    if (!st || st.id !== e.pointerId) return;
    const mx = e.clientX - st.x;
    const my = e.clientY - st.y;
    if (st.horizontal === null && Math.hypot(mx, my) > 8) {
      st.horizontal = Math.abs(mx) > Math.abs(my);
      if (st.horizontal) {
        ref.current?.setPointerCapture?.(e.pointerId);
        setDragging(true);
      }
    }
    if (st.horizontal) setDx(mx < 0 && !left ? mx / 4 : mx);
  };
  const onPointerUp = (e: PointerEvent) => {
    const st = start.current;
    start.current = null;
    if (!st?.horizontal) return;
    e.preventDefault();
    setDragging(false);
    const width = ref.current?.offsetWidth || 400;
    const moved = e.clientX - st.x;
    // Stops the click that ends a drag from opening the session.
    const swallow = (ev: Event) => ev.stopPropagation();
    ref.current?.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => ref.current?.removeEventListener('click', swallow, { capture: true }), 0);
    finish(Math.abs(moved) > width * 0.35 ? (moved > 0 ? right : left) : null);
  };

  // A sideways trackpad scroll moves the row; when it stops, it settles like a released drag.
  const wheel = useRef<{ total: number; timer?: ReturnType<typeof setTimeout> }>({ total: 0 });
  const onWheel = (e: WheelEvent) => {
    // A dialog shows in the top layer, but its events still bubble through the row it belongs to.
    if (pending || (e.target as HTMLElement).closest('dialog') || Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
    e.preventDefault();
    const w = wheel.current;
    w.total -= e.deltaX;
    setDx(w.total < 0 && !left ? w.total / 4 : w.total);
    if (w.timer) clearTimeout(w.timer);
    w.timer = setTimeout(() => {
      const width = ref.current?.offsetWidth || 400;
      const total = w.total;
      w.total = 0;
      finish(Math.abs(total) > width * 0.35 ? (total > 0 ? right : left) : null);
    }, 120);
  };

  const row = (
    <div
      class={`swipe${h === 0 ? ' collapsed' : ''}`}
      style={h === null ? undefined : { height: `${h}px` }}
      data-testid="session-swipe"
      ref={ref}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        start.current = null;
        setDragging(false);
        if (!pending) setDx(0);
      }}
      onWheel={onWheel}
    >
      {shown && (
        <div class={`swipe-bg swipe-${shown.kind}${dx < 0 ? ' swipe-end' : ''}`} data-testid="swipe-bg">
          <Icon name={shown.icon} />
          <span>{shown.label}</span>
        </div>
      )}
      <div class={`swipe-fg${dragging ? ' dragging' : ''}`} style={{ transform: dx ? `translateX(${dx}px)` : undefined }}>
        <SessionRow s={s} server={server} showProject={props.showProject ?? true} collapses={!!props.playsRowMotion} hidesActivity={!!props.hidesActivity} selected={!!props.selected} />
      </div>
    </div>
  );
  // Outside the row, so the click a drag leaves behind can't be swallowed by the row's handler.
  return (
    <>
      {row}
      {settleConfirm.dialog}
    </>
  );
}
