import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { sessionLinkText } from '../../core/links.ts';
import type { Project, Session } from '../../core/protocol.ts';
import { currentServer, decodeFiles, messageDraftKey, messageDraftFilesKey, type ServerState } from '../hub.ts';
import { ago, ConnectionBanner, copyText, Dialog, IconButton, Menu, opLabel, RenameDialog, SectionTitle, settleWarning, TopBar, useContextMenu, useSettleConfirm } from './common.tsx';
import { SidebarContext, useActions, useActionsState, useAppState, useHub, useLayout, useNav, type RowMotion } from './context.ts';
import { Icon, type IconName } from './icons.tsx';
import { ProjectBadge, ProjectIcon } from './project-icon.tsx';
import { describeTime } from './schedule.tsx';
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

/** Sessions that haven't started yet, the next to start first. */
export const scheduledSessions = (server: ServerState) =>
  server.sessions.filter((s) => s.trashedAt === undefined && s.status === 'scheduled' && s.snoozedUntil === undefined).sort((a, b) => nextRun(a) - nextRun(b) || interactionOrder(a, b));

/** Snoozed sessions, the next to wake first. */
export const snoozedSessions = (server: ServerState) =>
  server.sessions.filter((s) => s.trashedAt === undefined && s.status !== 'settled' && s.snoozedUntil !== undefined).sort((a, b) => a.snoozedUntil! - b.snoozedUntil! || interactionOrder(a, b));

/** Only unsettled sessions show as unread. */
export const showsUnread = (s: Session) => !!s.unread && s.status !== 'settled' && s.status !== 'scheduled' && s.trashedAt === undefined;

export const settledSessions = (server: ServerState) =>
  server.sessions.filter((s) => s.trashedAt === undefined && s.status === 'settled').sort(interactionOrder);

/** The short label in a session card's status tag. */
export function sessionStatusLabel(s: Session, draft: boolean, unsent: boolean): string {
  if (unsent) return 'Draft';
  if (draft) return 'Not sent';
  return { idle: 'Unsettled', running: 'Running', waiting: 'Waiting', background: s.waitingFor ? `Waiting for ${s.waitingFor}` : 'Background work', ci: 'Waiting for CI', settled: 'Settled', error: 'Error', scheduled: 'Scheduled' }[s.status];
}

/** The phrase under a session's title. */
export function sessionStatusPhrase(s: Session, draft: boolean): string {
  if (draft) return 'Not sent yet';
  return {
    idle: 'Done, not settled',
    running: 'Running',
    waiting: 'Waiting for you',
    background: s.waitingFor ? `Waiting for ${s.waitingFor}` : 'Waiting on background work',
    ci: 'Waiting for CI checks',
    settled: 'Settled',
    error: 'Error',
    scheduled: 'Scheduled to start',
  }[s.status];
}

/** The colour tone for a status, from the design spec. Drafts and settled sessions are neutral. */
export function statusTone(s: Session, draft: boolean, unsent = false): string {
  if (draft || unsent) return 'neutral';
  return { idle: 'unsettled', running: 'running', waiting: 'waiting', background: 'background', ci: 'ci', settled: 'neutral', error: 'error', scheduled: 'scheduled' }[s.status];
}

function statusIcon(s: Session, draft: boolean, unsent: boolean): IconName {
  if (unsent) return 'editNote';
  if (draft) return 'cloudUpload';
  return ({ idle: 'checkCircleOutline', running: 'play', waiting: 'bell', background: 'hourglass', ci: 'checks', settled: 'checkCircle', error: 'error', scheduled: 'schedule' } as const)[s.status];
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

/**
 * Home for a wide window: sessions and projects in a column beside the open screen. Active and
 * Settled switch in place, and clicking a project filters the sessions to it.
 */
function ProjectRow(props: { p: Project; server: ServerState; on: boolean; onToggle: () => void; onRename: () => void }) {
  const { p, on } = props;
  const nav = useNav();
  const actions = useActions();
  // "No project" can't be renamed or removed.
  const edits =
    p.kind === 'home'
      ? []
      : [
          { label: 'Rename', testid: 'rename-project', onClick: props.onRename },
          { label: 'Remove', testid: 'remove-project', onClick: () => actions.run('projects.remove', { projectId: p.id }, `Removed ${p.name}`) },
        ];
  const context = useContextMenu(() => [{ label: 'New session here', testid: 'project-new-session', onClick: () => nav.show({ name: 'newSession', projectId: p.id }) }, ...edits]);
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
      {edits.length > 0 && (
        <Menu items={edits} trigger={(open) => <IconButton icon="moreVert" label={`${p.name} actions`} testid="project-menu" size={20} class="row-menu" onClick={open} />} />
      )}
      {context.menu}
    </div>
  );
}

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
  const matches = (s: Session) => !filter || inProject(s, filter);
  const active = activeSessions(server).filter(matches);
  const settled = settledSessions(server).filter(matches);
  const snoozed = snoozedSessions(server).filter(matches);
  const scheduled = scheduledSessions(server).filter(matches);
  const pref = state.prefs.get('sessionList');
  // The Scheduled and Snoozed tabs are there only while something is in them.
  const list = pref === 'settled' ? 'settled' : pref === 'snoozed' && snoozed.length > 0 ? 'snoozed' : pref === 'scheduled' && scheduled.length > 0 ? 'scheduled' : 'active';
  const showSettled = list === 'settled';
  const setList = (l: 'active' | 'settled' | 'snoozed' | 'scheduled') => hub.setPref('sessionList', l);
  const shown = list === 'settled' ? settled : list === 'snoozed' ? snoozed : list === 'scheduled' ? scheduled : active;
  const top = layout.top;
  const empty = showSettled ? 'No settled sessions.' : 'Nothing running or waiting.';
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
          <button type="button" role="tab" aria-selected={list === 'active'} class={list === 'active' ? 'selected' : ''} data-testid="show-active" onClick={() => setList('active')}>
            Active · {active.length}
          </button>
          {scheduled.length > 0 && (
            <button type="button" role="tab" aria-selected={list === 'scheduled'} class={list === 'scheduled' ? 'selected' : ''} data-testid="open-scheduled" onClick={() => setList('scheduled')}>
              Scheduled · {scheduled.length}
            </button>
          )}
          {snoozed.length > 0 && (
            <button type="button" role="tab" aria-selected={list === 'snoozed'} class={list === 'snoozed' ? 'selected' : ''} data-testid="open-snoozed" onClick={() => setList('snoozed')}>
              Snoozed · {snoozed.length}
            </button>
          )}
          <button type="button" role="tab" aria-selected={showSettled} class={showSettled ? 'selected' : ''} data-testid="open-settled" onClick={() => setList('settled')}>
            Settled · {settled.length}
          </button>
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

export function HomeScreen() {
  const state = useAppState();
  const nav = useNav();
  const server = currentServer(state);
  if (!server) return null;
  const active = activeSessions(server);
  const snoozed = snoozedSessions(server).length;
  const scheduled = scheduledSessions(server).length;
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
          <span class="filter-chip selected">Active · {active.length}</span>
          {scheduled > 0 && (
            <button type="button" class="filter-chip" data-testid="open-scheduled" onClick={() => nav.go({ name: 'scheduled' })}>
              Scheduled · {scheduled}
            </button>
          )}
          {snoozed > 0 && (
            <button type="button" class="filter-chip" data-testid="open-snoozed" onClick={() => nav.go({ name: 'snoozed' })}>
              Snoozed · {snoozed}
            </button>
          )}
          <button type="button" class="filter-chip" data-testid="open-settled" onClick={() => nav.go({ name: 'settled' })}>
            Settled · {settledSessions(server).length}
          </button>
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

/** Settled sessions across projects, newest activity first. */
export function SettledScreen() {
  const state = useAppState();
  const server = currentServer(state);
  if (!server) return null;
  const settled = settledSessions(server);
  return (
    <div class="screen">
      <TopBar title="Settled" back />
      <ConnectionBanner server={server} />
      <main class="content">
        {settled.length === 0 && <p class="empty-card">No settled sessions.</p>}
        <div class="list cards">
          {settled.map((s) => (
            <SwipeableSessionRow key={s.id} s={s} server={server} />
          ))}
        </div>
      </main>
    </div>
  );
}

/** Snoozed sessions, the next to wake first. */
export function SnoozedScreen() {
  const state = useAppState();
  const server = currentServer(state);
  if (!server) return null;
  const snoozed = snoozedSessions(server);
  return (
    <div class="screen">
      <TopBar title="Snoozed" back />
      <ConnectionBanner server={server} />
      <main class="content">
        {snoozed.length === 0 && <p class="empty-card">No snoozed sessions.</p>}
        <div class="list cards">
          {snoozed.map((s) => (
            <SwipeableSessionRow key={s.id} s={s} server={server} />
          ))}
        </div>
      </main>
    </div>
  );
}

/** Sessions that haven't started yet, the next to start first. */
export function ScheduledScreen() {
  const state = useAppState();
  const server = currentServer(state);
  if (!server) return null;
  const scheduled = scheduledSessions(server);
  return (
    <div class="screen">
      <TopBar title="Scheduled" back />
      <ConnectionBanner server={server} />
      <main class="content">
        {scheduled.length === 0 && <p class="empty-card">No scheduled sessions.</p>}
        <div class="list cards">
          {scheduled.map((s) => (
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

/** The menu on a session row: Settle or Unsettle (neither for a scheduled session), Delete, New session, Copy link. */
function rowMenu(
  s: Session,
  server: ServerState,
  known: boolean,
  collapses: boolean,
  actions: ReturnType<typeof useActions>,
  nav: ReturnType<typeof useNav>,
  askSettle: ReturnType<typeof useSettleConfirm>['ask'],
  askSnooze: () => void,
  markRead: () => void,
  discard?: () => void,
) {
  const items = [];
  const settle = () =>
    askSettle(s.status, () =>
      collapses ? actions.runAfterCollapse(s.id, 'sessions.settle', { sessionId: s.id }, 'Settled') : actions.run('sessions.settle', { sessionId: s.id }, 'Settled', server.key),
    );
  if (known) {
    items.push({ label: s.pinned ? 'Unpin' : 'Pin', testid: 'row-pin', onClick: () => actions.run('sessions.pin', { sessionId: s.id, pinned: !s.pinned }, s.pinned ? 'Unpinned' : 'Pinned', server.key) });
    if (s.status !== 'settled' && s.status !== 'scheduled') {
      if (showsUnread(s)) items.push({ label: 'Mark as read', testid: 'row-mark-read', onClick: markRead });
      else items.push({ label: 'Mark as unread', testid: 'row-mark-unread', onClick: () => actions.run('sessions.unread', { sessionId: s.id, unread: true }, 'Marked as unread', server.key) });
      if (s.snoozedUntil !== undefined) items.push({ label: 'Unsnooze', testid: 'row-unsnooze', onClick: () => actions.run('sessions.snooze', { sessionId: s.id }, 'Unsnoozed', server.key) });
      else items.push({ label: 'Snooze…', testid: 'row-snooze', onClick: askSnooze });
    }
    if (s.status === 'settled') items.push({ label: 'Unsettle', testid: 'row-unsettle', onClick: () => actions.run('sessions.reopen', { sessionId: s.id }, 'Unsettled', server.key) });
    else if (s.status !== 'scheduled') items.push({ label: 'Settle', testid: 'row-settle', onClick: settle });
    items.push({ label: 'Delete', testid: 'row-delete', onClick: () => actions.run('sessions.delete', { sessionId: s.id }, 'Moved to the trash', server.key) });
  }
  const home = server.projects.find((p) => p.kind === 'home')?.id;
  if (discard) items.push({ label: 'Discard', testid: 'row-discard-draft', onClick: discard });
  else items.push({ label: 'New session', testid: 'row-new-session', onClick: () => nav.go({ name: 'newSession', ...((s.projectId ?? home) ? { projectId: s.projectId ?? home! } : {}) }) });
  if (known) {
    items.push({
      label: 'Copy link',
      testid: 'row-copy-link',
      onClick: () => void copyText(sessionLinkText({ serverId: server.key, sessionId: s.id })).then((ok) => actions.tell(ok ? 'Link copied' : "Couldn't copy the link")),
    });
  }
  return items;
}

export function SessionRow({
  s,
  server,
  showProject = true,
  collapses = false,
  selected = false,
}: {
  s: Session;
  server: ServerState;
  showProject?: boolean;
  collapses?: boolean;
  selected?: boolean;
}) {
  const hub = useHub();
  const state = useAppState();
  const [discarding, setDiscarding] = useState(false);
  const [snoozing, setSnoozing] = useState(false);
  const navigation = useNav();
  const inSidebar = useContext(SidebarContext);
  const nav = { ...navigation, go: inSidebar ? navigation.show : navigation.go };
  const actions = useActions();
  const settleConfirm = useSettleConfirm();
  const p = server.projects.find((x) => x.id === s.projectId);
  const draft = server.draftIds.has(s.id);
  const unsent = server.sessionDrafts.get(s.id);
  const messageDraft = !!state.prefs.get(messageDraftKey(server.key, s.id))?.trim() || decodeFiles(state.prefs.get(messageDraftFilesKey(server.key, s.id))).length > 0;
  const known = s.trashedAt === undefined && !draft && !unsent;
  const snoozedTill = known && s.status !== 'settled' && s.snoozedUntil !== undefined ? `Snoozed until ${describeTime(s.snoozedUntil)}` : null;
  const rowTime = unsent ? 'Draft' : `${snoozedTill ?? ago(s.lastActivityAt)}${messageDraft ? ' · Draft' : ''}`;
  const unread = known && showsUnread(s);
  const open = () => nav.go(unsent ? { name: 'newSession', draftId: unsent.id, ...(unsent.projectId ? { projectId: unsent.projectId } : {}) } : { name: 'session', sessionId: s.id });
  // Marking read has no Undo, like opening the session.
  const markRead = () => hub.perform('sessions.unread', { sessionId: s.id, unread: false }, server.key);
  const snooze = (until: number) =>
    collapses ? actions.runAfterCollapse(s.id, 'sessions.snooze', { sessionId: s.id, until }, 'Snoozed') : actions.run('sessions.snooze', { sessionId: s.id, until }, 'Snoozed', server.key);
  const items = () => rowMenu(s, server, known, collapses, actions, nav, settleConfirm.ask, () => setSnoozing(true), markRead, unsent ? () => setDiscarding(true) : undefined);
  const context = useContextMenu(items);
  return (
    <div
      class={`session-row tone-${statusTone(s, draft, !!unsent)}${selected ? ' selected' : ''}${unread ? ' unread' : ''}`}
      data-testid="session-row"
      data-unread={unread ? 'true' : undefined}
      aria-current={selected ? 'page' : undefined}
      onContextMenu={context.onContextMenu}
    >
      <button type="button" class="session-row-main" onClick={open}>
        <StatusBlob s={s} draft={draft} unsent={!!unsent} />
        <span class="list-item-text">
          <span class="card-title session-title">
            {unread && <span class="unread-dot" data-testid="unread-dot" role="img" aria-label="Unread" />}
            {s.pinned && <Icon name="pushPin" label="Pinned" size={14} />} {s.title}
          </span>
          <small class="meta session-sub">
            {showProject && <ProjectIcon project={p} size={14} fallback={false} />}
            {showProject ? `${p?.name ?? 'No project'} · ${rowTime}` : rowTime}
          </small>
          <span class="session-preview" data-testid="session-preview">
            <span class="ellipsis" title={s.lastPrompt ?? unsent?.text ?? ''}>{s.lastPrompt ? `You: ${s.lastPrompt}` : unsent ? 'Unsent draft' : 'No prompt yet'}</span>
            <span class="ellipsis muted" title={s.activity ?? sessionStatusPhrase(s, draft)}>{s.activity ?? sessionStatusPhrase(s, draft)}</span>
          </span>
        </span>
        {/* Unsettled is the common case and the green check already says it, so its tag is for screen readers only. */}
        <span class={!draft && !unsent && s.status === 'idle' ? 'sr-only' : 'status-tag'}>{sessionStatusLabel(s, draft, !!unsent)}</span>
      </button>
      <Menu items={items()} trigger={(o) => <IconButton icon="moreVert" label="Session actions" testid="row-menu" onClick={o} class="row-menu" />} />
      {context.menu}
      {settleConfirm.dialog}
      {snoozing && <SnoozeDialog onDismiss={() => setSnoozing(false)} onSave={snooze} />}
      {discarding &&<Dialog title="Discard draft?" testid="discard-draft-confirm" onDismiss={() => setDiscarding(false)}
        actions={<><button type="button" class="text-button" onClick={() => setDiscarding(false)}>Cancel</button><button type="button" class="text-button danger" data-testid="confirm-discard-draft" onClick={() => { hub.discardSessionDraft(server.key, s.id); setDiscarding(false); }}>Discard</button></>}>
        <p>The unsent text and attachments in “{s.title}” will be lost.</p>
      </Dialog>}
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
        <SessionRow s={s} server={server} showProject={props.showProject ?? true} collapses={!!props.playsRowMotion} selected={!!props.selected} />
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
