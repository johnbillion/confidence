import { createContext, type ComponentChildren } from 'preact';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { sessionLinkText } from '../../core/links.ts';
import { groupActivity, type ActivityGroup, type ActivityItem, type ChatEntry } from '../../core/activity.ts';
import type { AgentConfigPatch, NoticeLevel, Question, StoredEvent, Subagent } from '../../core/protocol.ts';
import { buildSessionView, type AttachedFile, type ChatItem } from '../../core/session-view.ts';
import { SUBAGENT_STATUS, subagentFacts } from '../../core/subagents.ts';
import {
  cachedAgents,
  currentServer,
  defaultConfig,
  isPreviewable,
  subagentKey,
  toInput,
  type DraftAttachment,
  type ServerState,
} from '../hub.ts';
import { AgentMenu, applyPatch, mergePatch } from './agent-menu.tsx';
import { DraftAttachmentRow, FileIcon, useAttachmentPicker } from './attachments.tsx';
import { ConnectionBanner, copyText, formatSize, IconButton, Menu, RenameDialog, statusLabel, ToolName, TopBar, useSettleConfirm } from './common.tsx';
import { useActions, useAppState, useHub, useNav } from './context.ts';
import { Icon } from './icons.tsx';
import { useLinkMenu } from './link-menu.tsx';
import { SearchResults } from './search-results.tsx';
import { SecretCard } from './secret-card.tsx';
import { linked, Markdown } from './markdown.tsx';
import { MediaContext, MediaPreview } from './media.tsx';
import { usePlatform } from './platform.ts';
import { sessionStatusPhrase, sortedProjects, statusTone } from './home.tsx';
import { ProjectBadge } from './project-icon.tsx';
import {
  choiceFrom,
  choiceInput,
  defaultChoice,
  describeChoice,
  describeTime,
  restoredChoice,
  RESUME_PROMPT,
  ScheduleCard,
  ScheduleDialog,
  settleCandidates,
  settleTarget,
  UsageLimitCard,
  type ScheduleChoice,
} from './schedule.tsx';
import { resumePeriod } from '../../core/usage.ts';

/** Typed text is saved this long after the last keystroke, and again when the screen closes. */
const DRAFT_SAVE_DELAY_MS = 400;

const newId = () => crypto.randomUUID();

/**
 * Saves `save()` a moment after `deps` change, and once more when the screen closes. Returns the
 * save that closing runs, which can be replaced until the next render.
 */
function useDraftSaver(save: () => void, deps: unknown[]) {
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    const t = setTimeout(() => latest.current(), DRAFT_SAVE_DELAY_MS);
    return () => clearTimeout(t);
  }, deps);
  useEffect(() => () => latest.current(), []);
  return latest;
}

export function NewSessionScreen({ projectId, draftId, initialText }: { projectId?: string; draftId?: string; initialText?: string }) {
  const state = useAppState();
  const hub = useHub();
  const actions = useActions();
  const nav = useNav();
  const server = currentServer(state)!;
  const projects = server.projects.filter((p) => p.trashedAt === undefined);
  const home = projects.find((p) => p.kind === 'home');
  // The draft id becomes the session id when sent.
  const [sessionId] = useState(() => draftId ?? newId());
  const [saved] = useState(() => server.sessionDrafts.get(sessionId));
  // The last used project is preselected: this device's last pick, else the server's most recent.
  const lastPick = state.prefs.get(`lastProject:${server.key}`);
  const lastUsed =
    (lastPick && projects.some((p) => p.id === lastPick) ? lastPick : undefined) ??
    projects.filter((p) => p.kind === 'project').sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))[0]?.id ??
    home?.id;
  const wanted = projectId ?? saved?.projectId;
  const [picked, setPicked] = useState<string | undefined>(() => (wanted && projects.some((p) => p.id === wanted) ? wanted : lastUsed));
  const [text, setText] = useState(saved?.text ?? initialText ?? '');
  const [files, setFiles] = useState<DraftAttachment[]>(saved?.attachments ?? []);
  const [patch, setPatch] = useState<AgentConfigPatch>(saved?.config ?? {});
  const [chosenSchedule, setSchedule] = useState<ScheduleChoice | null>(() => (saved?.schedule ? restoredChoice(saved.schedule) : null));
  const [scheduling, setScheduling] = useState(false);
  const sent = useRef(false);
  useEffect(() => {
    if (!sent.current && hub.isDraftDiscarded(server.key, sessionId)) {
      sent.current = true;
      nav.show({ name: 'home' });
    }
  }, [state, server.key, sessionId]);
  const config = applyPatch(defaultConfig(state, server.key), patch);
  const pickedProject = projects.find((p) => p.id === picked);
  const candidates = settleCandidates(server.sessions, pickedProject?.kind === 'project' ? pickedProject.id : undefined, (id) => id === sessionId || server.draftIds.has(id) || server.sessionDrafts.has(id));
  // A session to wait for that is no longer active, or is in another project, drops back to starting now.
  const schedule = chosenSchedule?.afterSettled !== undefined && !candidates.some((s) => s.id === chosenSchedule.afterSettled) ? null : chosenSchedule;

  useDraftSaver(() => {
    if (sent.current) return;
    hub.saveSessionDraft(server.key, {
      id: sessionId,
      ...(picked ? { projectId: picked } : {}),
      text,
      config: patch,
      updatedAt: Date.now(),
      attachments: files,
      ...(schedule ? { schedule } : {}),
    });
  }, [text, files, picked, patch, schedule]);

  const send = () => {
    if (!text.trim() && !files.length) return;
    if (picked) hub.setPref(`lastProject:${server.key}`, picked);
    actions.run('sessions.create', {
      sessionId,
      ...(pickedProject?.kind === 'project' ? { projectId: pickedProject.id } : {}),
      prompt: text.trim(),
      messageId: newId(),
      ...(Object.keys(patch).length ? { config: patch } : {}),
      ...(files.length ? { attachments: files.map(toInput) } : {}),
      ...(schedule ? { schedule: choiceInput(schedule) } : {}),
    });
    sent.current = true;
    hub.discardSessionDraft(server.key, sessionId);
    nav.replace({ name: 'session', sessionId });
  };

  return (
    <div class="screen">
      <TopBar title="New session" back>
        {saved && (
          <IconButton
            icon="delete"
            label="Discard draft"
            testid="discard-draft"
            onClick={() => {
              sent.current = true;
              hub.discardSessionDraft(server.key, sessionId);
              nav.back();
            }}
            class="tonal"
          />
        )}
      </TopBar>
      <div class="pills">
        <Menu
          align="left"
          items={sortedProjects(server).map((p) => ({ label: p.name, selected: p.id === picked, icon: <ProjectBadge project={p} size={20} />, onClick: () => setPicked(p.id) }))}
          trigger={(open) => (
            <button type="button" class="pill" data-testid="project-picker" onClick={open}>
              {pickedProject && <ProjectBadge project={pickedProject} size={18} />}
              {pickedProject?.name ?? 'No project'}
            </button>
          )}
        />
        <AgentMenu onOpen={() => hub.refreshAgents(server.key)} config={config} pending={false} agents={cachedAgents(state, server.key)} onPatch={(p) => setPatch((old) => mergePatch(old, p))} />
        <button type="button" class="pill" data-testid="schedule-picker" onClick={() => setScheduling(true)}>
          <Icon name="schedule" size={18} />
          {schedule ? describeChoice(schedule, schedule.afterSettled !== undefined ? settleTarget(server.sessions, schedule.afterSettled) : 'gone') : 'Start now'}
        </button>
        {schedule && <IconButton icon="close" label="Start now instead" testid="schedule-clear" onClick={() => setSchedule(null)} />}
      </div>
      <ConnectionBanner server={server} />
      <main class="content new-session" />
      <MessageBox
        text={text}
        setText={setText}
        files={files}
        setFiles={setFiles}
        onSend={send}
        sendOptions={[{ label: 'Schedule…', testid: 'send-schedule', enabled: true, onClick: () => setScheduling(true) }]}
        autoFocus
      />
      {scheduling && (
        <ScheduleDialog initial={schedule ?? defaultChoice()} allowNewSession candidates={candidates} onDismiss={() => setScheduling(false)} onSave={(c) => setSchedule(c)} />
      )}
    </div>
  );
}

export interface SendOption {
  label: string;
  testid: string;
  enabled: boolean;
  onClick: () => void;
}

/**
 * The message box, with files picked with the attach button, pasted, or dropped on it. Nothing
 * about the agent's configuration is in or attached to it.
 */
export function MessageBox(props: {
  text: string;
  setText: (t: string) => void;
  files: DraftAttachment[];
  setFiles: (f: (old: DraftAttachment[]) => DraftAttachment[]) => void;
  onSend: () => void;
  onQueue?: () => void;
  sendOptions?: SendOption[];
  trailing?: ComponentChildren;
  autoFocus?: boolean;
  /** Filled in by the Up key when the box is empty. */
  previous?: string;
}) {
  const picker = useAttachmentPicker(props.files, props.setFiles);
  const ref = useRef<HTMLTextAreaElement>(null);
  const toEnd = useRef(false);
  // Touch keyboards have no Shift+Enter, so Enter has to stay a new line there.
  const enterSends = !matchMedia('(pointer: coarse)').matches;
  const enterName = usePlatform().kind === 'macos' ? 'Return' : 'Enter';
  const canSend = !!props.text.trim() || props.files.length > 0;
  const [over, setOver] = useState(false);
  useLayoutEffect(() => {
    // Grows with its text up to about six lines.
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
    if (toEnd.current) {
      toEnd.current = false;
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [props.text]);
  useEffect(() => {
    if (props.autoFocus) ref.current?.focus();
  }, []);
  return (
    <div
      class={`message-box${over ? ' drop-over' : ''}`}
      onDragOver={(e) => {
        if (e.dataTransfer?.types.includes('Files')) {
          e.preventDefault();
          setOver(true);
        }
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        picker.onDrop(e);
      }}
    >
      {picker.fileInput}
      <DraftAttachmentRow files={props.files} onRemove={(f) => props.setFiles((old) => old.filter((x) => x.id !== f.id))} />
      <div class="message-row">
        <IconButton icon="attach" label="Attach a file" testid="attach" onClick={picker.pick} />
        <textarea
          ref={ref}
          class="message-input"
          data-testid="message-input"
          rows={1}
          value={props.text}
          onInput={(e) => props.setText(e.currentTarget.value)}
          onPaste={picker.onPaste}
          onKeyDown={(e) => {
            const modified = e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;
            if (e.key === 'ArrowUp' && !modified && !e.isComposing && props.previous && !props.text && !props.files.length) {
              e.preventDefault();
              toEnd.current = true;
              props.setText(props.previous);
              return;
            }
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              if (e.shiftKey && props.onQueue) props.onQueue();
              else if (canSend) props.onSend();
              // Safari ends the composition before the Enter that accepts it, and marks that key only with 229.
            } else if (enterSends && e.key === 'Enter' && !modified && !e.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              if (canSend) props.onSend();
            }
          }}
        />
        {props.trailing}
        <button type="button" class="send" aria-label="Send" title={enterSends ? `Send (${enterName})` : 'Send (Ctrl+Enter)'} data-testid="send" disabled={!canSend} onClick={() => canSend && props.onSend()}>
          <Icon name="send" />
        </button>
        {!!props.sendOptions?.length && (
          <Menu
            up
            items={props.sendOptions.map((o) => ({ label: o.label, testid: o.testid, disabled: !o.enabled, onClick: o.onClick }))}
            trigger={(open) => (
              <button
                type="button"
                class="icon-button send-more"
                aria-label="More ways to send"
                data-testid="send-more"
                onPointerDown={(e) => e.preventDefault()}
                onClick={open}
              >
                <Icon name="dropDown" size={20} />
              </button>
            )}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Automatic scrolling for the chat. While following, the chat follows the bottom. Only the user
 * scrolling up pauses it, until they are back at the bottom, tap jump to bottom, or send a message.
 * When a turn ends on an agent message taller than the screen, the chat scrolls back once to the
 * message's top so the answer can be read from its start.
 */
function useChatScroll(lastUserKey: string | undefined, answerKey: string | undefined, turnActive: boolean, loaded: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const userScrolled = useRef(false);
  const seenUser = useRef<string | undefined>(undefined);
  const seenLoaded = useRef(false);
  const wasActive = useRef<boolean | null>(null);
  const [atBottom, setAtBottom] = useState(true);

  if (seenLoaded.current && lastUserKey !== seenUser.current) following.current = true;
  seenUser.current = lastUserKey;
  if (loaded) seenLoaded.current = true;

  const measure = () => {
    const el = ref.current;
    if (!el) return true;
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < 4;
    setAtBottom(bottom);
    return bottom;
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const isActive = loaded ? turnActive : null;
    const ended = wasActive.current === true && isActive === false;
    wasActive.current = isActive;
    if (ended && following.current && answerKey) {
      const item = el.querySelector<HTMLElement>(`[data-key="${CSS.escape(answerKey)}"]`);
      if (item && item.offsetHeight > el.clientHeight) {
        following.current = false;
        el.scrollTop = item.offsetTop - el.offsetTop;
        measure();
        return;
      }
    }
    if (following.current) el.scrollTop = el.scrollHeight;
    measure();
  });

  const markUser = () => {
    userScrolled.current = true;
  };
  return {
    ref,
    atBottom,
    onScroll: () => {
      const bottom = measure();
      if (!userScrolled.current) return;
      userScrolled.current = false;
      following.current = bottom;
    },
    onWheel: (e: WheelEvent) => {
      if (e.deltaY < 0) following.current = false;
      markUser();
    },
    onTouchMove: markUser,
    onKeyDown: markUser,
    onPointerDown: markUser,
    /** An image or video loaded after the chat rendered and grew it, with no render to follow it. */
    onMediaLoad: () => {
      const el = ref.current;
      if (el && following.current) el.scrollTop = el.scrollHeight;
      measure();
    },
    jumpToBottom: () => {
      following.current = true;
      const el = ref.current;
      if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    },
  };
}

/**
 * `embedded` is for a session shown beside others (a project column), where `actions` adds buttons
 * to its top bar and keyboard shortcuts only act while focus is inside it.
 */
export function SessionScreen({ sessionId, embedded = false, actions: extraActions }: { sessionId: string; embedded?: boolean; actions?: ComponentChildren }) {
  const rootRef = useRef<HTMLDivElement>(null);
  const state = useAppState();
  const hub = useHub();
  const actions = useActions();
  const nav = useNav();
  const server = currentServer(state)!;
  useEffect(() => {
    hub.openSession(sessionId, server.key);
    return () => hub.closeSession(sessionId, server.key);
  }, [sessionId, server.key]);
  const session = server.sessions.find((s) => s.id === sessionId);
  const draft = server.draftIds.has(sessionId);
  const events = server.events.get(sessionId);
  const view = useMemo(() => buildSessionView(events ?? [], server.outbox, sessionId), [events, server.outbox, sessionId]);
  const entries = useMemo(() => groupActivity(view.items, view.turnRunning), [view]);
  const mediaChat = useMemo(() => ({ serverKey: server.key, sessionId }), [server.key, sessionId]);
  const subagents = useMemo(() => ({ server, sessionId, byCall: new Map((server.subagents.get(sessionId) ?? []).map((s) => [s.toolCallId, s])) }), [server, sessionId]);
  const [text, setText] = useState(() => hub.messageDraft(server.key, sessionId).text);
  const [files, setFiles] = useState<DraftAttachment[]>(() => hub.messageDraft(server.key, sessionId).files);
  const draftSave = useDraftSaver(() => hub.saveMessageDraft(server.key, sessionId, text, files), [text, files]);
  const [renaming, setRenaming] = useState(false);
  const settleConfirm = useSettleConfirm();
  // The dialog's prompt and whether it edits the current schedule rather than scheduling the typed message.
  const [scheduling, setScheduling] = useState<{ initial: ScheduleChoice; prompt: string; editing: boolean } | null>(null);
  const [stopAt, setStopAt] = useState<number | null>(null);
  const [forceStop, setForceStop] = useState(false);
  const platform = usePlatform();
  const stop = () => {
    setStopAt(Date.now());
    hub.perform('sessions.stop', { sessionId }, server.key);
  };
  // Cmd-. stops the turn in the Mac app.
  useEffect(() => {
    if (platform.kind !== 'macos' || !view.turnRunning) return;
    const onKey = (e: KeyboardEvent) => {
      if (embedded && !rootRef.current?.contains(document.activeElement)) return;
      if (e.metaKey && e.key === '.') {
        e.preventDefault();
        stop();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [platform.kind, view.turnRunning, sessionId, server.key, embedded]);
  const isSettled = !!session && (view.settled || session.status === 'settled');
  const statusNote: [string, string | undefined] | null = !session
    ? null
    : isSettled
      ? ['Settled. Send a message to reopen it.', 'settled-note']
      : session.status === 'ci'
        ? [`Waiting for CI checks to complete${session.ciChecks ? ` (${session.ciChecks.done}/${session.ciChecks.total})` : ''}. The agent will continue when they finish.`, 'ci-note']
      : session.status === 'background'
        ? [`${sessionStatusPhrase(session, false)}. The agent will continue when ${session.waitingFor ? 'that' : 'it'} finishes.`, 'background-note']
      : view.agentStopped
        ? ['The agent stopped. Send a message to start it again.', undefined]
        : view.waitingForYou
          ? ['Waiting for you.', undefined]
          : null;
  const forkNote = session?.forkedFrom
    ? session.forkedFrom.method === 'replay'
      ? 'Forked by replay: the agent was given the history up to the fork.'
      : 'Forked from another session.'
    : null;
  const lastUserKey = [...view.items].reverse().find((i) => i.kind === 'user')?.key;
  const lastItem = view.items.at(-1);
  const turnActive = view.turnRunning && !view.waitingForYou;
  const links = useLinkMenu();
  const scroll = useChatScroll(lastUserKey, lastItem?.kind === 'assistant' ? lastItem.key : undefined, turnActive, view.items.length > 0);

  useEffect(() => {
    setForceStop(false);
    if (!view.turnRunning) {
      setStopAt(null);
      return;
    }
    if (stopAt === null) return;
    const t = setTimeout(() => setForceStop(true), 2_000);
    return () => clearTimeout(t);
  }, [view.turnRunning, stopAt]);

  if (!session) {
    // A fork opens before the server has made it; its session arrives with the command's result.
    const forking = [...server.outbox].reverse().find((o) => o.op === 'sessions.fork' && o.input.newSessionId === sessionId);
    return (
      <div class="screen">
        <TopBar title={forking ? 'Fork' : 'Session'} back />
        <ConnectionBanner server={server} />
        <main class="content">
          {!forking ? (
            <p class="empty">This session is gone.</p>
          ) : forking.status === 'failed' ? (
            <p class="empty error-text" data-testid="fork-failed">
              Could not make the fork: {forking.error?.message ?? 'the server refused it'}
            </p>
          ) : (
            <p class="empty forking" data-testid="forking">
              <span class="spinner" /> Making the fork…
            </p>
          )}
        </main>
      </div>
    );
  }

  const hasMessage = !!text.trim() || files.length > 0;
  const clearMessage = () => {
    // Navigating right after can close this screen before it renders again, and closing would save the old text.
    draftSave.current = () => hub.saveMessageDraft(server.key, sessionId, '');
    draftSave.current();
    setText('');
    setFiles(() => []);
  };

  // During a turn the server steers when the agent can; `queue` asks it to wait for the turn to end.
  const send = (queue = false) => {
    if (!hasMessage) return;
    hub.perform(
      'sessions.send',
      { sessionId, messageId: newId(), text: text.trim(), ...(files.length ? { attachments: files.map(toInput) } : {}), ...(queue ? { queue: true } : {}) },
      server.key,
    );
    clearMessage();
    if (isSettled) {
      hub.setPref('sessionList', 'active');
      nav.replace({ name: 'session', serverKey: server.key, sessionId, activeOnBack: true });
    }
  };

  /** Forks from the end of the session, sending the message box's contents as the fork's first message. */
  const fork = () => {
    const seq = events?.at(-1)?.sequence;
    if (view.turnRunning) return actions.tell("Can't fork while the agent is working. Stop the turn or wait for it to finish.");
    if (draft || seq === undefined) return actions.tell("Can't fork until the server has this session.");
    const id = newId();
    actions.run('sessions.fork', {
      sessionId,
      atSequence: seq,
      newSessionId: id,
      ...(hasMessage ? { messageId: newId() } : {}),
      ...(text.trim() ? { text: text.trim() } : {}),
      ...(files.length ? { attachments: files.map(toInput) } : {}),
    });
    clearMessage();
    nav.replace({ name: 'session', sessionId: id });
  };

  const pending = session.status === 'scheduled';
  const limitAgent = cachedAgents(state, server.key).find((a) => a.id === session.config.agent);

  const scheduleMessage = () => {
    if (files.length) return actions.tell('Files can only be scheduled when starting a new session.');
    if (!text.trim()) return actions.tell('Type the message to schedule first.');
    setScheduling({ initial: defaultChoice(Date.now(), 'sameSession'), prompt: text.trim(), editing: false });
  };

  const home = server.projects.find((p) => p.kind === 'home')?.id;
  const menu = [
    {
      label: 'New session',
      icon: <Icon name="add" size={20} />,
      testid: 'new-session-here',
      onClick: () => nav.go({ name: 'newSession', ...((session.projectId ?? home) ? { projectId: session.projectId ?? home! } : {}) }),
    },
    { label: 'Rename', icon: <Icon name="edit" size={20} />, testid: 'rename', onClick: () => setRenaming(true) },
    {
      label: 'Copy link',
      icon: <Icon name="link" size={20} />,
      testid: 'copy-link',
      onClick: () => void copyText(sessionLinkText({ serverId: server.key, sessionId })).then((ok) => actions.tell(ok ? 'Link copied' : "Couldn't copy the link")),
    },
    { label: 'Terminal', icon: <Icon name="terminal" size={20} />, testid: 'open-terminal', onClick: () => nav.go({ name: 'terminal', sessionId }) },
    ...(pending || isSettled || draft
      ? []
      : [
          {
            label: 'Mark as unread',
            icon: <Icon name="markUnread" size={20} />,
            testid: 'mark-unread',
            onClick: () => {
              actions.run('sessions.unread', { sessionId, unread: true }, undefined, server.key);
              // Left on screen, it would be marked read again the next time the window gets focus.
              nav.home();
            },
          },
        ]),
    // Nothing to settle before it starts.
    ...(pending
      ? []
      : isSettled
        ? [
            {
              label: 'Unsettle',
              icon: <Icon name="refresh" size={20} />,
              testid: 'unsettle',
              onClick: () => {
                actions.run('sessions.reopen', { sessionId }, 'Unsettled', server.key);
                actions.setRowMotion(sessionId, 'expand');
              },
            },
          ]
        : [
            {
              label: 'Settle',
              icon: <Icon name="check" size={20} />,
              testid: 'settle',
              onClick: () =>
                settleConfirm.ask(session.status, () => {
                  actions.runAfterCollapse(sessionId, 'sessions.settle', { sessionId }, 'Settled');
                  nav.home();
                }),
            },
          ]),
    {
      label: 'Delete',
      icon: <Icon name="delete" size={20} />,
      danger: true,
      testid: 'delete',
      onClick: () => {
        actions.run('sessions.delete', { sessionId }, 'Moved to the trash', server.key);
        nav.back();
      },
    },
  ];

  const project = server.projects.find((p) => p.id === (session.projectId ?? home));
  return (
    <div class="screen" ref={rootRef}>
      <TopBar
        title={view.title ?? session.title}
        back
        subtitle={
          <span class={`top-bar-subtitle tone-${statusTone(session, draft)}`} data-testid="session-subtitle">
            {session.status === 'ci' ? <Icon name="checks" size={16} /> : session.status === 'background' ? <Icon name="hourglass" size={16} /> : '●'} {sessionStatusPhrase(session, draft)}
          </span>
        }
      >
        <Menu items={menu} trigger={(open) => <IconButton icon="moreVert" label="More" testid="session-menu" class="tonal" onClick={open} />} />
        {extraActions}
      </TopBar>
      <div class="pills">
        <AgentMenu
          onOpen={() => hub.refreshAgents(server.key)}
          config={session.nextConfig ?? session.config}
          pending={!!session.nextConfig}
          agents={cachedAgents(state, server.key)}
          onPatch={(p) => actions.run('sessions.configure', { sessionId, config: p }, 'Applies from the next turn', server.key)}
        />
        {project && (
          <button type="button" class="pill" data-testid="session-project" onClick={() => nav.go({ name: 'project', projectId: project.id })}>
            <ProjectBadge project={project} size={18} />
            {project.name}
          </button>
        )}
      </div>
      <ConnectionBanner server={server} />
      <div class="chat-wrap">
        <div
          class="chat"
          data-testid="chat"
          ref={scroll.ref}
          onScroll={scroll.onScroll}
          onWheel={scroll.onWheel}
          onTouchMove={scroll.onTouchMove}
          onKeyDown={(e) => {
            scroll.onKeyDown();
            links.onKeyDown(e);
          }}
          onContextMenu={links.onContextMenu}
          onPointerDown={scroll.onPointerDown}
          // Load events don't bubble, so they are caught on the way down.
          onLoadCapture={scroll.onMediaLoad}
          onLoadedMetadataCapture={scroll.onMediaLoad}
          tabIndex={-1}
        >
          {forkNote && <ChatStatus text={forkNote} />}
          <MediaContext.Provider value={mediaChat}>
            <SubagentsContext.Provider value={subagents}>
              {entries.map((item) => (
                <ChatRow key={item.key} item={item} sessionId={sessionId} server={server} />
              ))}
            </SubagentsContext.Provider>
          </MediaContext.Provider>
          {statusNote && (
            <ChatStatus
              text={statusNote[0]}
              testid={statusNote[1]}
              {...(!isSettled && (session?.status === 'ci' || session?.status === 'background') ? { waitingOn: session.status } : {})}
            />
          )}
        </div>
        {links.menu}
        {!scroll.atBottom && (
          <button type="button" class="jump" aria-label="Jump to bottom" data-testid="jump-to-bottom" onClick={scroll.jumpToBottom}>
            <Icon name="arrowDown" />
          </button>
        )}
      </div>
      {session.schedule && (
        <ScheduleCard
          onRunNow={() => actions.run('sessions.runNow', { sessionId }, undefined, server.key)}
          runningNow={server.outbox.some(o => o.op === 'sessions.runNow' && o.input.sessionId === sessionId && (o.status === 'queued' || o.status === 'sending'))}
          schedule={session.schedule}
          started={!pending}
          {...(session.schedule.afterSettled !== undefined
            ? { target: settleTarget(server.sessions, session.schedule.afterSettled), onOpenTarget: () => nav.go({ name: 'session', sessionId: session.schedule!.afterSettled! }) }
            : {})}
          onEdit={() => setScheduling({ initial: choiceFrom(session.schedule!), prompt: session.schedule!.prompt, editing: true })}
          onStop={() => {
            if (pending) {
              actions.run('sessions.delete', { sessionId }, 'Cancelled', server.key);
              nav.back();
            } else {
              actions.run('sessions.schedule', { sessionId }, 'Schedule stopped', server.key);
            }
          }}
        />
      )}
      {/* Only for agents that report usage: without it the server can't read when the limit resets. */}
      {!session.schedule && !view.turnRunning && view.usageLimit && limitAgent?.usage && (
        <UsageLimitCard
          limit={view.usageLimit}
          agentName={limitAgent.name}
          resuming={server.outbox.some((o) => o.op === 'sessions.schedule' && o.input.sessionId === sessionId && (o.status === 'queued' || o.status === 'sending'))}
          onResume={() =>
            actions.run(
              'sessions.schedule',
              { sessionId, schedule: { afterUsageReset: resumePeriod(view.usageLimit!, limitAgent), repeat: 'sameSession' }, prompt: RESUME_PROMPT },
              'Resumes when usage resets',
              server.key,
            )
          }
        />
      )}
      {/* A session that hasn't started takes no messages; its schedule card says what it will send. */}
      {!pending && (
        <MessageBox
          text={text}
          setText={setText}
          files={files}
          setFiles={setFiles}
          previous={view.items.findLast((i): i is Extract<ChatItem, { kind: 'user' }> => i.kind === 'user' && i.text !== '')?.text}
          onSend={() => send()}
          onQueue={() => view.turnRunning && send(true)}
          sendOptions={[
            { label: 'Queue after this turn', testid: 'send-queue', enabled: view.turnRunning && hasMessage, onClick: () => send(true) },
            // Fork and Schedule are never disabled, so they can say why they can't run.
            { label: hasMessage ? 'Send in a fork' : 'Fork', testid: 'send-fork', enabled: true, onClick: fork },
            { label: 'Schedule…', testid: 'send-schedule', enabled: true, onClick: scheduleMessage },
          ]}
          trailing={
            view.turnRunning &&
            (forceStop ? (
              <IconButton
                icon="cancel"
                label="Force stop"
                testid="force-stop"
                class="danger"
                onClick={() => hub.perform('sessions.stop', { sessionId, force: true }, server.key)}
              />
            ) : (
              <IconButton
                icon="stop"
                label={platform.kind === 'macos' ? 'Stop (⌘.)' : 'Stop'}
                testid="stop"
                onClick={stop}
              />
            ))
          }
        />
      )}
      {settleConfirm.dialog}
      {renaming && (
        <RenameDialog current={session.title} onDismiss={() => setRenaming(false)} onSave={(t) => actions.run('sessions.rename', { sessionId, title: t }, 'Renamed', server.key)} />
      )}
      {scheduling && (
        <ScheduleDialog
          initial={scheduling.initial}
          allowNewSession={pending}
          candidates={settleCandidates(server.sessions, session.projectId, (id) => id === sessionId || server.draftIds.has(id) || server.sessionDrafts.has(id))}
          prompt={scheduling.prompt}
          onDismiss={() => setScheduling(null)}
          onSave={(c, prompt) => {
            actions.run('sessions.schedule', { sessionId, schedule: choiceInput(c), ...(prompt ? { prompt } : {}) }, scheduling.editing ? 'Schedule changed' : 'Scheduled', server.key);
            if (!scheduling.editing) clearMessage();
          }}
        />
      )}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const actions = useActions();
  return (
    <IconButton
      icon="copy"
      label="Copy"
      testid="copy-message"
      size={16}
      class="copy-button"
      onClick={() => void copyText(text).then((ok) => actions.tell(ok ? 'Copied' : "Couldn't copy"))}
    />
  );
}

function ChatRow({ item, sessionId, server }: { item: ChatEntry;sessionId: string; server: ServerState }) {
  const hub = useHub();
  switch (item.kind) {
    case 'user': {
      const outboxItem = server.outbox.find((o) => o.lane === sessionId && o.input.messageId === item.key.slice(2));
      return (
        <div class="row row-user" data-key={item.key}>
          <span class="sr-only">You:</span>
          {item.text.trim() && (
            <>
              <div class="bubble" data-testid="user-message">
                {linked(item.text)}
              </div>
              <CopyButton text={item.text} />
            </>
          )}
          {item.attachments.map((f) => {
            const chip = (
              <div class="attachment" data-testid="message-attachment">
                <FileIcon mimeType={f.mimeType} />
                {f.name}
                {f.size !== undefined && ` · ${formatSize(f.size)}`}
              </div>
            );
            return f.id && isPreviewable(f.mimeType) ? <MediaPreview key={f.id} source={{ attachmentId: f.id, mimeType: f.mimeType }} name={f.name} mimeType={f.mimeType} fallback={chip} /> : chip;
          })}
          {item.error && (
            <div class="error-text small" data-testid="message-error">
              {item.error}
            </div>
          )}
          <div class="message-meta">
            {item.status !== 'sent' && <span data-testid="message-status">{statusLabel(item.status)}</span>}
            {item.status === 'failed' && outboxItem && (
              <>
                <button type="button" class="text-button" onClick={() => hub.retry(outboxItem.commandId, server.key)}>
                  Retry
                </button>
                <button type="button" class="text-button" data-testid="discard-message" onClick={() => hub.dismiss(outboxItem.commandId, server.key)}>
                  Discard
                </button>
              </>
            )}
            {item.delivery === 'steered' && <span>Steered the running turn</span>}
            {item.delivery === 'queued' && <span>Queued for the next turn</span>}
          </div>
        </div>
      );
    }
    case 'assistant':
      return (
        <div class="row row-agent" data-key={item.key}>
          <span class="sr-only">Agent:</span>
          <div class="agent-bubble">
            <Markdown text={item.text} testid="assistant-message" />
          </div>
          <CopyButton text={item.text} />
        </div>
      );
    case 'activity':
      return <Activity group={item} />;
    case 'approval':
      if (item.secret) return <SecretCard item={{ ...item, secret: item.secret }} sessionId={sessionId} server={server} />;
      return <ApprovalCard item={item} sessionId={sessionId} server={server} />;
    case 'notice':
      return <ChatStatus text={item.text} level={item.level} itemKey={item.key} />;
  }
}

/** An error or a session status change. It is centred, because it comes from neither you nor the agent. */
function ChatStatus({ text, level = 'info', testid, itemKey, waitingOn }: { text: string; level?: NoticeLevel; testid?: string | undefined; itemKey?: string; waitingOn?: 'ci' | 'background' }) {
  return (
    <div class={`row chat-status${level === 'error' ? ' error-text' : ''}`} data-key={itemKey} data-testid={testid}>
      {level === 'error' && <Icon name="error" size={16} label="Error" />}
      {waitingOn && (
        <span class={`waiting-dots tone-${waitingOn}`} data-testid="waiting-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
      <span>{linked(text)}</span>
    </div>
  );
}

/** A fixed-size slot, so the title stays put when the work finishes. */
function ToolState({ working, search = false, isError = false }: { working: boolean; search?: boolean; isError?: boolean }) {
  return (
    <span class="tool-state">
      {working ? search ? <Icon name="search" size={16} class="search-waiting" /> : <span class="spinner" /> : isError ? <Icon name="error" size={16} label="Failed" /> : <span class="tool-dot" />}
    </span>
  );
}

const isWebSearch = (name: string) => name.toLowerCase() === 'websearch';

/** A fast agent moves on quicker than its activity line can be read. */
const ACTIVITY_LINE_MS = 2_000;

/** Follows `value`, a JSON value, but changes at most once every `ms`. Values that come and go in between are skipped. */
function useAtMostEvery<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  const changedAt = useRef(performance.now());
  // Compared by content, so a re-render with the same content doesn't count as a change.
  const next = JSON.stringify(value);
  const current = JSON.stringify(shown);
  useEffect(() => {
    if (next === current) return;
    const show = () => {
      changedAt.current = performance.now();
      setShown(value);
    };
    const wait = changedAt.current + ms - performance.now();
    if (wait <= 0) return show();
    const t = setTimeout(show, wait);
    return () => clearTimeout(t);
  }, [next, current, ms]);
  return shown;
}

/** Only what the activity line shows, so nothing else holds back its next change. */
function activityLine({ working, summary, failed, plan }: ActivityGroup) {
  return {
    working: typeof working === 'object' ? { name: working.name, title: working.title } : working,
    summary: working ? '' : summary,
    failed,
    plan,
  };
}

function Activity({ group }: { group: ActivityGroup }) {
  const { working, summary, failed, plan } = useAtMostEvery(activityLine(group), ACTIVITY_LINE_MS);
  return (
    <div class="row row-agent" data-key={group.key}>
      <details class="activity" data-testid="activity">
        <summary class="tool-head" data-testid="activity-summary">
          <span class="sr-only">Agent activity:</span>
          <ToolState working={!!working} search={typeof working === 'object' && isWebSearch(working.name)} />
          <span class="ellipsis" data-testid="activity-text">
            {working === 'thinking' ? 'Thinking…' : working ? <ToolName name={working.name} title={working.title} /> : summary}
          </span>
          {plan && (
            <span class="activity-count" data-testid="activity-plan">
              <span class="sr-only">Plan: </span>
              {plan.done} of {plan.total}
            </span>
          )}
          {failed > 0 && (
            <span class="activity-count error-text" data-testid="activity-failed">
              {failed} failed
            </span>
          )}
          <Icon name="dropDown" size={16} class="activity-arrow" />
        </summary>
        <div class="activity-items">
          {group.items.map((item) => (
            <ActivityEntry key={item.key} item={item} />
          ))}
        </div>
      </details>
      <MediaGrid files={group.media} />
    </div>
  );
}

function MediaGrid({ files }: { files: AttachedFile[] }) {
  if (!files.length) return null;
  return (
    <div class="media-grid" data-testid="media-grid">
      {files.map((f) => (
        <MediaPreview key={f.id} source={{ attachmentId: f.id!, mimeType: f.mimeType }} name={f.name} mimeType={f.mimeType} fallback={null} />
      ))}
    </div>
  );
}

/** The session's subagents by the tool call that started each, for the rows of those calls. */
const SubagentsContext = createContext<{ server: ServerState; sessionId: string; byCall: Map<string | undefined, Subagent> } | null>(null);

/** The call that started a subagent, as the subagent: its status, details, final result and everything it did. */
function SubagentRow({ subagent: s }: { subagent: Subagent }) {
  const state = useAppState();
  const { server } = useContext(SubagentsContext)!;
  const [showActivity, setShowActivity] = useState(false);
  const models = cachedAgents(state, server.key).flatMap((a) => a.models);
  const facts = subagentFacts(s, (id) => models.find((m) => m.id === id)?.name ?? id, (at) => describeTime(at).replace(/^Today/, 'today'));
  return (
    <details class="tool" data-testid="subagent">
      <summary class="tool-head">
        <ToolState working={s.status === 'running'} isError={s.status === 'failed'} />
        <span class="ellipsis">
          <strong>Subagent</strong> {s.description}
        </span>
        <span class={`subagent-status${s.status === 'failed' ? ' error-text' : ''}`} data-testid="subagent-status">
          {SUBAGENT_STATUS[s.status]}
        </span>
      </summary>
      <div class="subagent-body">
        <p class="meta" data-testid="subagent-facts">
          {facts.join(' · ')}
        </p>
        {s.error && <p class="error-text">{linked(s.error)}</p>}
        {s.result && <Markdown text={s.result} testid="subagent-result" />}
        <details class="tool" data-testid="subagent-activity" onToggle={(e) => setShowActivity(e.currentTarget.open)}>
          <summary class="tool-head">Activity</summary>
          {showActivity && <SubagentActivity subagent={s} />}
        </details>
      </div>
    </details>
  );
}

const NO_EVENTS: StoredEvent[] = [];

function SubagentActivity({ subagent: s }: { subagent: Subagent }) {
  const hub = useHub();
  const { server, sessionId } = useContext(SubagentsContext)!;
  useEffect(() => hub.watchSubagent(server.key, sessionId, s.id), [server.key, sessionId, s.id]);
  const events = server.subagentEvents.get(subagentKey(sessionId, s.id));
  const items = useMemo(() => {
    const all = buildSessionView(events ?? NO_EVENTS, [], sessionId).items;
    const last = all.at(-1);
    // Shown above as the result.
    return last?.kind === 'assistant' && last.text === s.result ? all.slice(0, -1) : all;
  }, [events, sessionId, s.result]);
  if (!events) return <p class="meta">{server.connected ? 'Loading…' : "Can't be loaded while offline."}</p>;
  if (!items.length) return <p class="meta">{s.status === 'running' ? 'Nothing yet.' : 'Nothing was recorded.'}</p>;
  return (
    <div class="subagent-items">
      {items.map((item) => {
        switch (item.kind) {
          case 'user':
            return (
              <details key={item.key} class="tool" data-testid="subagent-prompt">
                <summary class="tool-head">Prompt</summary>
                <pre class="tool-output">{linked(item.text)}</pre>
              </details>
            );
          case 'assistant':
            return <Markdown key={item.key} text={item.text} testid="subagent-message" />;
          case 'tool':
            return (
              <div key={item.key}>
                {/* A call a stopped subagent left open isn't running any more. */}
                <ActivityEntry item={s.status === 'running' ? item : { ...item, done: true }} />
                <MediaGrid files={item.images ?? []} />
              </div>
            );
          case 'reasoning':
          case 'files':
          case 'plan':
            return <ActivityEntry key={item.key} item={item} />;
          default:
            return null;
        }
      })}
    </div>
  );
}

function ActivityEntry({ item }: { item: ActivityItem }) {
  const subagent = useContext(SubagentsContext)?.byCall.get(item.key.slice(2));
  if (item.kind === 'tool' && subagent) return <SubagentRow subagent={subagent} />;
  switch (item.kind) {
    case 'reasoning':
      return (
        <details class="tool reasoning" data-testid="reasoning">
          <summary class="tool-head">Thinking</summary>
          <div class="reasoning-text">{linked(item.text)}</div>
        </details>
      );
    case 'tool':
      return (
        <details class={`tool${item.isError ? ' tool-error' : ''}`} data-testid="tool">
          <summary class="tool-head">
            <ToolState working={!item.done} search={isWebSearch(item.name)} isError={item.isError} />
            <span class="ellipsis">
              <ToolName name={item.name} title={item.title} />
            </span>
          </summary>
          {item.searchResults !== undefined ? (
            <SearchResults results={item.searchResults} summary={item.output ?? ''} mode={item.searchMode} />
          ) : (
            item.output !== undefined && <pre class="tool-output">{linked(item.output.slice(0, 4000))}</pre>
          )}
        </details>
      );
    case 'files':
      return (
        <details class="tool" data-testid="file-changes">
          <summary class="tool-head">{item.changes.length === 1 ? 'Changed 1 file' : `Changed ${item.changes.length} files`}</summary>
          {item.changes.map((c) => (
            <div class="mono file-change">
              {c.kind} {c.path}
            </div>
          ))}
        </details>
      );
    case 'plan': {
      const done = item.entries.filter((e) => e.status === 'completed').length;
      return (
        <div class="plan-card" data-testid="plan">
          <div class="plan-head">
            <strong>Plan</strong>
            <span class="meta">
              {done} of {item.entries.length}
            </span>
          </div>
          <progress class="progress" max={item.entries.length || 1} value={done} />
          {item.entries.map((e) => (
            <div class={`plan-entry plan-${e.status}`}>
              {e.status === 'completed' ? '✓' : e.status === 'inProgress' ? '▸' : '○'} {linked(e.text)}
            </div>
          ))}
        </div>
      );
    }
  }
}

function ApprovalCard({ item, sessionId, server }: { item: Extract<ChatItem, { kind: 'approval' }>; sessionId: string; server: ServerState }) {
  const hub = useHub();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  // Kept as sets so labels that contain ", " still toggle correctly; joined into `answers` on each change.
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  // An answer still in the outbox counts as answered here, so it isn't sent twice.
  const sentAnswer = server.outbox.find((o) => o.op === 'approvals.answer' && o.input.requestId === item.requestId);
  const answered = item.resolvedWith ?? (sentAnswer?.input.optionId as string | undefined);
  const given: Record<string, string> = item.answers ?? (sentAnswer?.input.answers as Record<string, string> | undefined) ?? {};
  const enabled = answered === undefined;
  const allAnswered = item.questions.every((q) => !!answers[q.id]?.trim());

  const input = (q: Question, onPicked: () => void) => (
    <QuestionInput
      q={q}
      answer={answers[q.id] ?? given[q.id] ?? ''}
      picked={picked[q.id] ?? given[q.id]?.split(', ') ?? []}
      enabled={enabled}
      onAnswer={(v) => setAnswers((a) => ({ ...a, [q.id]: v }))}
      onChoose={(v) => {
        setAnswers((a) => ({ ...a, [q.id]: v }));
        onPicked();
      }}
      onToggle={(c) => {
        const before = picked[q.id] ?? [];
        const now = before.includes(c) ? before.filter((x) => x !== c) : [...before, c];
        setPicked((p) => ({ ...p, [q.id]: now }));
        setAnswers((a) => ({ ...a, [q.id]: (q.choices ?? []).filter((x) => now.includes(x)).join(', ') }));
      }}
    />
  );

  let answeredLabel = '';
  if (answered !== undefined) {
    // For questions, the option is always "Send", so show what was chosen.
    const chosen = item.questions.map((q) => given[q.id]).filter((v): v is string => !!v?.trim());
    answeredLabel = chosen.join(', ') || (item.options.find((o) => o.id === answered)?.label ?? answered);
    if (item.resolvedWith === undefined && sentAnswer) answeredLabel += ` (${statusLabel(sentAnswer.status).toLowerCase()})`;
  }

  return (
    <div class="row row-agent" data-key={item.key}>
      <span class="sr-only">Agent:</span>
      <div class={`approval tone-${answered === undefined ? 'waiting' : 'neutral'}`} data-testid="approval">
        {answered === undefined && <span class="approval-label">Needs your answer</span>}
        <strong class="card-title">{item.title}</strong>
        {item.detail && <pre class="mono small">{linked(item.detail)}</pre>}
        {item.questions.length > 1 ? (
          <QuestionCarousel questions={item.questions} answered={(q) => !!(answers[q.id] ?? given[q.id])?.trim()} input={input} />
        ) : (
          item.questions.map((q) => input(q, () => {}))
        )}
        {answered !== undefined ? (
          <div class="answered" data-testid="answered">
            Answered: {answeredLabel}
          </div>
        ) : (
          <div class="button-row">
            {item.options.map((o) => (
              <button
                type="button"
                class={o.kind === 'deny' ? 'card-button deny' : 'card-button'}
                data-testid={`option-${o.id}`}
                disabled={o.kind === 'allow' && !allAnswered}
                onClick={() =>
                  hub.perform(
                    'approvals.answer',
                    { sessionId, requestId: item.requestId, optionId: o.id, ...(Object.keys(answers).length ? { answers } : {}) },
                    server.key,
                  )
                }
              >
                {o.label}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function QuestionInput(props: {
  q: Question;
  answer: string;
  picked: string[];
  enabled: boolean;
  onAnswer: (v: string) => void;
  onChoose: (v: string) => void;
  onToggle: (v: string) => void;
}) {
  const { q } = props;
  const multi = q.multiSelect === true;
  return (
    <div class="question">
      <p>{linked(q.prompt)}</p>
      {!q.choices?.length ? (
        <input class="text-field" data-testid={`answer-${q.id}`} value={props.answer} disabled={!props.enabled} onInput={(e) => props.onAnswer(e.currentTarget.value)} />
      ) : (
        <>
          {multi && <small class="muted">Pick any</small>}
          <div class="chips">
            {q.choices.map((c) => {
              const selected = multi ? props.picked.includes(c) : props.answer === c;
              return (
                <button
                  type="button"
                  class={`chip filter${selected ? ' selected' : ''}`}
                  aria-pressed={selected}
                  disabled={!props.enabled}
                  data-testid={`choice-${q.id}-${c}`}
                  onClick={() => (multi ? props.onToggle(c) : props.onChoose(c))}
                >
                  {multi && selected && <Icon name="check" size={16} />}
                  {c}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

/** One question at a time, with tabs and Back/Next, so several questions don't stack into a long card. */
function QuestionCarousel(props: { questions: Question[]; answered: (q: Question) => boolean; input: (q: Question, onPicked: () => void) => ComponentChildren }) {
  const { questions } = props;
  const [page, setPage] = useState(0);
  const start = useRef<number | null>(null);
  const q = questions[page]!;
  return (
    <div class="carousel">
      <div class="chips tabs">
        {questions.map((x, i) => (
          <button type="button" class={`chip filter${page === i ? ' selected' : ''}`} data-testid={`question-tab-${i}`} onClick={() => setPage(i)}>
            {props.answered(x) && <Icon name="check" size={16} />}
            {x.header ?? `${i + 1}`}
          </button>
        ))}
      </div>
      <div
        class="carousel-page"
        onPointerDown={(e) => (start.current = e.clientX)}
        onPointerUp={(e) => {
          if (start.current === null) return;
          const d = e.clientX - start.current;
          start.current = null;
          // A swipe moves between questions, as on Android.
          if (d < -60 && page < questions.length - 1) setPage(page + 1);
          if (d > 60 && page > 0) setPage(page - 1);
        }}
      >
        {/* A single choice moves on to the next question. */}
        {props.input(q, () => page < questions.length - 1 && setPage(page + 1))}
      </div>
      <div class="carousel-nav">
        <button type="button" class="text-button" disabled={page === 0} onClick={() => setPage(page - 1)}>
          Back
        </button>
        <span class="small muted">
          {page + 1} of {questions.length}
        </span>
        <button type="button" class="text-button" data-testid="question-next" disabled={page === questions.length - 1} onClick={() => setPage(page + 1)}>
          Next
        </button>
      </div>
    </div>
  );
}
