import type { ComponentChildren } from 'preact';
import { useEffect, useMemo } from 'preact/hooks';
import type { Project, Session } from '../../core/protocol.ts';
import { currentServer, type ServerState } from '../hub.ts';
import { ConnectionBanner, IconButton } from './common.tsx';
import { LayoutContext, NavContext, SidebarContext, useAppState, useHub, useNav, type Nav, type Screen } from './context.ts';
import { activeSessions, FailedActions, HomeTitle, interactionOrder, scheduledSessions, sortedProjects, startOrder, StatusBlob, statusTone, SwipeableSessionRow } from './home.tsx';
import { Icon } from './icons.tsx';
import { ProjectBadge } from './project-icon.tsx';
import { SessionScreen } from './session.tsx';
import { ViewSwitch, type DesktopView } from './view-switch.tsx';

/**
 * The Columns and Board views of a wide window. They take the whole window, with a top bar in
 * place of the sidebar. Screens other than a session in a column open in a pane on the right.
 */
export function WideView({ view, top, renderScreen }: { view: Exclude<DesktopView, 'list'>; top: Screen; renderScreen: (s: Screen) => ComponentChildren }) {
  const state = useAppState();
  const nav = useNav();
  const server = currentServer(state);
  if (!server) return null;
  // In Columns a session opens in its project's column, so only other screens use the pane.
  const pane = top.name === 'home' || (view === 'columns' && top.name === 'session') ? null : top;
  return (
    <div class="wide-view" data-testid={`${view}-view`}>
      <header class="wide-view-head">
        <ViewSwitch />
        <h1 class="wide-view-title">
          <HomeTitle />
        </h1>
        <span class="spacer" />
        <button type="button" class="new-session-button" data-testid="new-session" onClick={() => nav.show({ name: 'newSession' })}>
          <Icon name="add" />
          New session
        </button>
        <IconButton icon="delete" label="Trash" testid="open-trash" class="tonal" onClick={() => nav.show({ name: 'trash' })} />
        <IconButton icon="settings" label="Settings" testid="open-settings" class="tonal" onClick={() => nav.show({ name: 'settings' })} />
      </header>
      <ConnectionBanner server={server} />
      <FailedActions server={server} />
      <div class="wide-view-body">
        {view === 'columns' ? <ColumnsView server={server} top={top} /> : <BoardView server={server} top={top} />}
        {pane && (
          <section class="detail wide-view-pane" data-testid="view-pane">
            <div class="pane-bar">
              <IconButton icon="close" label="Close" testid="close-pane" size={20} onClick={() => nav.show({ name: 'home' })} />
            </div>
            {renderScreen(pane)}
          </section>
        )}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ columns

/** The project a session's column belongs to: its own, or "No project". */
const columnOf = (server: ServerState, s: Session): Project | undefined =>
  server.projects.find((p) => (s.projectId ? p.id === s.projectId : p.kind === 'home'));

const parseMap = (v: string | undefined): Record<string, string> => {
  try {
    const o = JSON.parse(v ?? '{}');
    return o && typeof o === 'object' ? o : {};
  } catch {
    return {};
  }
};

function ColumnsView({ server, top }: { server: ServerState; top: Screen }) {
  const state = useAppState();
  const hub = useHub();
  const appNav = useNav();
  // Which session each column has open, and which columns are folded, kept per device.
  const open = parseMap(state.prefs.get('columns:open'));
  const folded = new Set(Object.keys(parseMap(state.prefs.get('columns:folded'))));
  const setOpen = (projectId: string, sessionId: string | null) => {
    const next = { ...open };
    if (sessionId) next[projectId] = sessionId;
    else delete next[projectId];
    hub.setPref('columns:open', JSON.stringify(next));
  };
  const setFolded = (projectId: string, fold: boolean) => {
    const next = Object.fromEntries([...folded].map((k) => [k, '1']));
    if (fold) next[projectId] = '1';
    else delete next[projectId];
    hub.setPref('columns:folded', JSON.stringify(next));
  };

  const sessionById = (id: string) => server.sessions.find((s) => s.id === id && s.trashedAt === undefined);
  const openIn = (sessionId: string) => {
    const s = sessionById(sessionId);
    const p = s && columnOf(server, s);
    if (!p) return;
    if (folded.has(p.id)) setFolded(p.id, false);
    setOpen(p.id, sessionId);
  };

  // A session opened from outside (an address, a notification, Back) opens in its column.
  // It waits until both the session and its project have arrived.
  const topSession = top.name === 'session' ? top.sessionId : null;
  const topS = topSession ? sessionById(topSession) : undefined;
  const topColumn = topS && columnOf(server, topS)?.id;
  useEffect(() => {
    if (topSession && topColumn) openIn(topSession);
  }, [topSession, topColumn]);

  const active = activeSessions(server);
  const columns = sortedProjects(server)
    .map((p) => {
      const sessions = active.filter((s) => columnOf(server, s)?.id === p.id);
      const o = open[p.id] ? sessionById(open[p.id]!) : undefined;
      // A settled session stays open in its column until it's closed.
      return { p, sessions, openSession: o && columnOf(server, o)?.id === p.id ? o : undefined };
    })
    .filter((c) => c.sessions.length > 0 || c.openSession);

  if (columns.length === 0) {
    return (
      <div class="columns">
        <p class="empty-card">Nothing running or waiting.</p>
      </div>
    );
  }
  return (
    <div class="columns">
      {columns.map((c) => (
        <Column
          key={c.p.id}
          p={c.p}
          server={server}
          sessions={c.sessions}
          openSession={c.openSession}
          folded={folded.has(c.p.id)}
          onFold={(f) => setFolded(c.p.id, f)}
          onOpen={openIn}
          onClose={() => {
            setOpen(c.p.id, null);
            if (top.name === 'session' && top.sessionId === c.openSession?.id) appNav.show({ name: 'home' });
          }}
        />
      ))}
    </div>
  );
}

function Column(props: {
  p: Project;
  server: ServerState;
  sessions: Session[];
  openSession: Session | undefined;
  folded: boolean;
  onFold: (fold: boolean) => void;
  onOpen: (sessionId: string) => void;
  onClose: () => void;
}) {
  const { p, server, sessions, openSession } = props;
  const appNav = useNav();
  // Inside a column, opening a session opens it here, and going back closes it. Other screens open in the pane.
  const nav = useMemo<Nav>(() => {
    const open = (screen: Screen, replace: boolean) => {
      if (screen.name === 'session') {
        props.onOpen(screen.sessionId);
        if (replace) appNav.replace(screen);
        else appNav.show(screen);
      } else appNav.show(screen);
    };
    return { go: (s) => open(s, false), show: (s) => open(s, false), replace: (s) => open(s, true), back: props.onClose, home: props.onClose };
  }, [appNav, props.onOpen, props.onClose]);

  const needs = sessions.filter((s) => s.status === 'waiting' || s.status === 'error').length;
  const working = sessions.filter((s) => s.status === 'running' || s.status === 'background' || s.status === 'ci').length;
  const listed = openSession && !sessions.includes(openSession) ? [openSession, ...sessions] : sessions;

  if (props.folded) {
    return (
      <section class="column folded" data-testid="column" aria-label={p.name}>
        <button type="button" class="column-unfold" data-testid="unfold-column" title={`Show ${p.name}`} aria-label={`Show ${p.name}`} onClick={() => props.onFold(false)}>
          <ProjectBadge project={p} size={32} />
        </button>
        {listed.map((s) => (
          <button
            type="button"
            key={s.id}
            class={`column-rail-session tone-${statusTone(s, server.draftIds.has(s.id), server.sessionDrafts.has(s.id))}`}
            title={s.title}
            aria-label={s.title}
            onClick={() => (server.sessionDrafts.has(s.id) ? props.onFold(false) : nav.show({ name: 'session', sessionId: s.id }))}
          >
            <StatusBlob s={s} draft={server.draftIds.has(s.id)} unsent={server.sessionDrafts.has(s.id)} />
          </button>
        ))}
        <span class="column-rail-name">{p.name}</span>
      </section>
    );
  }

  return (
    <section class="column" data-testid="column" aria-label={p.name}>
      <header class="column-head">
        <ProjectBadge project={p} size={28} />
        <span class="column-name ellipsis" title={p.kind === 'home' ? 'Sessions without a project' : p.path}>
          {p.name}
        </span>
        {needs > 0 && (
          <span class="column-count tone-waiting" title={`${needs} need you`}>
            {needs}
          </span>
        )}
        {working > 0 && (
          <span class="column-count tone-running" title={`${working} running`}>
            {working}
          </span>
        )}
        <span class="spacer" />
        <IconButton icon="add" label={`New session in ${p.name}`} testid="column-new-session" size={20} onClick={() => appNav.show({ name: 'newSession', projectId: p.id })} />
        <IconButton icon="chevronLeft" label={`Fold ${p.name}`} testid="fold-column" size={20} onClick={() => props.onFold(true)} />
      </header>
      <div class="column-body compact-cards">
        <NavContext.Provider value={nav}>
          {/* Every session here sits beside the others, so none has a Back button. */}
          <LayoutContext.Provider value={{ wide: true, depth: 1, top: openSession ? { name: 'session', sessionId: openSession.id } : { name: 'home' } }}>
            {listed.map((s) =>
              s === openSession ? (
                <div class="column-session" key={s.id} data-testid="column-session">
                  <SessionScreen
                    sessionId={s.id}
                    embedded
                    actions={<IconButton icon="unfoldLess" label="Close" testid="close-column-session" class="tonal" onClick={props.onClose} />}
                  />
                </div>
              ) : (
                <SwipeableSessionRow key={s.id} s={s} server={server} showProject={false} playsRowMotion />
              ),
            )}
          </LayoutContext.Provider>
        </NavContext.Provider>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ board

type Lane = { key: string; name: string; tone: string; empty: string };

const LANES: Lane[] = [
  { key: 'needs', name: 'Needs you', tone: 'waiting', empty: 'Nothing needs you.' },
  { key: 'running', name: 'Running', tone: 'running', empty: 'Nothing running.' },
  { key: 'done', name: 'Done', tone: 'unsettled', empty: 'Nothing to settle.' },
  { key: 'later', name: 'Not started', tone: 'scheduled', empty: 'No drafts or scheduled sessions.' },
];

function laneOf(server: ServerState, s: Session): string {
  // Drafts and sessions the server hasn't had yet haven't started, whatever their status says.
  if (server.draftIds.has(s.id) || server.sessionDrafts.has(s.id)) return 'later';
  switch (s.status) {
    case 'waiting':
    case 'error':
      return 'needs';
    case 'running':
    case 'background':
    case 'ci':
      return 'running';
    case 'idle':
      return 'done';
    default:
      return 'later';
  }
}

function BoardView({ server, top }: { server: ServerState; top: Screen }) {
  // The Not started lane is where scheduled sessions show on the board.
  const active = [...activeSessions(server), ...scheduledSessions(server)].sort(interactionOrder);
  return (
    <div class="board">
      <SidebarContext.Provider value={true}>
        {LANES.map((lane) => {
          const sessions = active.filter((s) => laneOf(server, s) === lane.key);
          if (lane.key === 'later') sessions.sort(startOrder);
          return (
            <section class={`board-lane tone-${lane.tone}`} key={lane.key} data-testid={`lane-${lane.key}`} aria-label={lane.name}>
              <header class="board-lane-head">
                <span class="lane-dot" />
                {lane.name}
                <span class="meta">{sessions.length}</span>
              </header>
              <div class="board-lane-body compact-cards">
                {sessions.length === 0 && <p class="lane-empty">{lane.empty}</p>}
                {sessions.map((s) => (
                  <SwipeableSessionRow key={s.id} s={s} server={server} playsRowMotion hidesActivity={lane.key === 'done'} selected={top.name === 'session' && top.sessionId === s.id} />
                ))}
              </div>
            </section>
          );
        })}
      </SidebarContext.Provider>
    </div>
  );
}
