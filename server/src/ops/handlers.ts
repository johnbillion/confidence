// One handler per operation in the schema. The type below makes a missing handler a type error.
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Actor, AgentConfig, AgentConfigPatch, Attachment, OperationMap, OperationName, Project, ScheduleInput, ScheduleRepeat } from '../generated/protocol.ts';
import type { Caller } from '../auth/tailscale.ts';
import { publicSession, type SessionRecord, type StoredSchedule } from '../db/store.ts';
import { checkRecurrence } from '../recurrence.ts';
import { compactEvents } from '../protocol/compact.ts';
import { invalid, newId, notFound, OpError, titleFromPrompt } from '../util.ts';
import { decodeAttachments, readAttachment, readMediaFile, saveAttachments, sessionAttachmentsDir } from '../attachments.ts';
import { SERVER_VERSION } from '../config.ts';
import { pairing, sessionLink } from '../pairing.ts';
import { findProjectIcon, readProjectIcon } from '../project-icon.ts';
import { qrText } from '../qr.ts';
import { readStorage } from '../storage.ts';
import { deviceOnly } from '../secrets.ts';
import type { App } from '../app.ts';

const run = promisify(execFile);

export interface HandlerContext {
  app: App;
  caller: Caller;
  commandId: string;
  actor: Actor;
  /** The end of the caller's connection. */
  gone?: AbortSignal;
}

export interface HandlerResult<N extends OperationName> {
  output: OperationMap[N]['output'];
  /** For reversible operations: the input of the undo operation, and what is undone. */
  undo?: { input: unknown; description: string };
}

type Handlers = { [N in OperationName]: (input: OperationMap[N]['input'], ctx: HandlerContext) => Promise<HandlerResult<N>> | HandlerResult<N> };

function requireProject(app: App, id: string): Project {
  const p = app.store.getProject(id);
  if (!p) throw notFound('project', id);
  return p;
}

function requireSession(app: App, id: string): SessionRecord {
  const s = app.store.getSession(id);
  if (!s) throw notFound('session', id);
  return s;
}

function requireDir(path: string): string {
  if (!path.startsWith('/')) throw invalid('Paths must be absolute');
  if (!existsSync(path) || !statSync(path).isDirectory()) throw invalid(`${path} is not a folder`);
  return realpathSync(path);
}

function checkName(name: string): string {
  const n = name.trim();
  if (!n || n === '.' || n === '..' || n.includes('/')) throw invalid('Give a folder name without slashes');
  return n;
}

function addProject(app: App, path: string, name: string): Project {
  const existing = app.store.projectByPath(path);
  if (existing) {
    throw new OpError('duplicate', existing.trashedAt ? `${path} is already a project in the trash. Restore it instead.` : `${path} is already the project "${existing.name}"`);
  }
  const now = app.clock.now();
  const project: Project = { id: newId('p-'), name, path, kind: 'project', createdAt: now, lastUsedAt: now };
  app.store.insertProject(project);
  app.changed('projects', project.id);
  return app.store.getProject(project.id)!;
}

/** Applies a patch; an empty string for model or effort means the agent's default. */
function mergeConfig(base: AgentConfig, patch: AgentConfigPatch): AgentConfig {
  const c: AgentConfig = { ...base };
  if (patch.agent !== undefined && patch.agent !== base.agent) {
    c.agent = patch.agent;
    delete c.model;
    delete c.effort;
  }
  if (patch.model !== undefined) {
    if (patch.model) c.model = patch.model;
    else delete c.model;
  }
  if (patch.effort !== undefined) {
    if (patch.effort) c.effort = patch.effort;
    else delete c.effort;
  }
  return c;
}

const asPatch = (c: AgentConfig): AgentConfigPatch => ({ agent: c.agent, model: c.model ?? '', effort: c.effort ?? '' });

/** Agent tools cannot register work in, or inspect, a different session. */
function ownSession(ctx: HandlerContext, requested?: string): string {
  const id = requested ?? (ctx.caller.kind === 'agent' ? ctx.caller.sessionId : undefined);
  if (!id) throw invalid('Provide sessionId');
  if (ctx.caller.kind === 'agent' && id !== ctx.caller.sessionId) throw new OpError('denied', 'Agents may use this only in their own session');
  requireSession(ctx.app, id);
  return id;
}

const NOT_STARTED = "This session hasn't started yet. Change its schedule to start it now, or delete it to cancel it.";

/** The session a schedule waits for must be another one in the same project, and waiting on it can't lead back to `sessionId`. */
function checkAfterSettled(app: App, targetId: string, sessionId: string, projectId: string | undefined): void {
  if (targetId === sessionId) throw invalid("A session can't wait for itself to be settled");
  const target = app.store.getSession(targetId);
  if (!target) throw invalid(`There is no session ${targetId}`);
  if (target.projectId !== projectId) throw invalid('Pick a session in the same project');
  if (target.trashedAt) throw invalid(`"${target.title}" is in the trash`);
  const seen = new Set<string>();
  for (let t: SessionRecord | undefined = target; t?.schedule?.afterSettled && !seen.has(t.id); t = app.store.getSession(t.schedule.afterSettled)) {
    seen.add(t.id);
    if (t.schedule.afterSettled === sessionId) throw invalid(`"${target.title}" is already waiting for this session`);
  }
}

async function buildSchedule(
  app: App,
  input: ScheduleInput,
  repeat: ScheduleRepeat,
  prompt: string,
  attachments: Attachment[],
  session: { id: string; projectId?: string; config: AgentConfig },
  lastRunAt?: number,
): Promise<StoredSchedule> {
  if (input.runAt !== undefined && !Number.isSafeInteger(input.runAt)) throw invalid('Give the run time in milliseconds');
  if (input.afterUsageReset !== undefined) {
    if (input.runAt !== undefined || input.afterSettled !== undefined || input.recurrence) throw invalid('Usage reset schedules run once, with no other timing condition');
    try {
      input = { ...input, runAt: await app.usageReset(session.config.agent, input.afterUsageReset, app.clock.now()) };
    } catch (e) { throw invalid((e as Error).message); }
  }
  if (input.afterSettled !== undefined) {
    if (input.runAt !== undefined || input.recurrence) throw invalid('A schedule that waits for a session to be settled runs once, with no time');
    checkAfterSettled(app, input.afterSettled, session.id, session.projectId);
  }
  if (input.recurrence) checkRecurrence(input.recurrence);
  // A time just past still counts from itself, so a repeat keeps the time of day that was picked.
  const runAt = input.runAt ?? app.clock.now();
  return {
    runAt,
    anchorAt: runAt,
    ...(input.afterSettled !== undefined ? { afterSettled: input.afterSettled } : {}),
    prompt,
    repeat,
    ...(attachments.length ? { attachments } : {}),
    ...(input.recurrence ? { recurrence: input.recurrence } : {}),
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
  };
}

const scheduleInput = (s: StoredSchedule): ScheduleInput => ({
  ...(s.afterSettled !== undefined ? { afterSettled: s.afterSettled } : { runAt: s.runAt }),
  repeat: s.repeat,
  ...(s.recurrence ? { recurrence: s.recurrence } : {}),
});

export const handlers: Handlers = {
  'workflows.watch': (input, ctx) => ({ output: { watch: ctx.app.workflows.watch(ownSession(ctx, input.sessionId), input) } }),
  'workflows.list': (input, ctx) => ({ output: { watches: ctx.app.workflows.list(ownSession(ctx, input.sessionId)) } }),
  'workflows.cancel': ({ watchId }, ctx) => {
    ownSession(ctx, ctx.app.workflows.get(watchId).sessionId);
    return { output: { watch: ctx.app.workflows.cancel(watchId) }, undo: { input: { watchId }, description: 'Cancel workflow watch' } };
  },
  'workflows.resume': ({ watchId }, ctx) => {
    ownSession(ctx, ctx.app.workflows.get(watchId).sessionId);
    return { output: { watch: ctx.app.workflows.resume(watchId) } };
  },
  'server.info': ({}, { app }) => ({
    output: { serverId: app.serverId, serverName: app.settings.get<string>('server.name') || app.config.serverName, version: SERVER_VERSION, user: app.ownerLogin, home: app.config.home },
  }),

  'server.storage': async () => ({ output: { temp: await readStorage() } }),

  'server.pair': async ({ url }, { app }) => {
    const p = await pairing(app, url);
    return { output: { ...p, qr: qrText(p.link) } };
  },

  'agents.list': async ({}, { app }) => ({ output: { agents: await app.agentInfos() } }),

  'agents.update': ({ agent }, { app }) => {
    const update = app.updates.update(agent);
    return { output: update ? { update } : {} };
  },

  'fs.list': ({ path, showHidden }, { app }) => {
    const dir = requireDir(path ?? app.config.home);
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((e) => showHidden || !e.name.startsWith('.'))
      .map((e) => {
        const p = join(dir, e.name);
        let isDir = e.isDirectory();
        if (e.isSymbolicLink()) {
          try {
            isDir = statSync(p).isDirectory();
          } catch {
            isDir = false;
          }
        }
        return { name: e.name, path: p, isDir, ...(isDir && existsSync(join(p, '.git')) ? { isGitRepo: true } : {}) };
      })
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    return { output: { path: dir, ...(dir !== '/' ? { parent: dirname(dir) } : {}), home: app.config.home, entries } };
  },

  'projects.list': ({ includeTrashed }, { app }) => ({ output: { projects: app.store.listProjects(!!includeTrashed) } }),

  'projects.icon': ({ projectId }, { app }) => {
    const p = app.store.getProject(projectId);
    if (!p) throw notFound('project', projectId);
    const icon = p.kind === 'project' ? findProjectIcon(p.path) : null;
    if (!icon) throw new OpError('not_found', `${p.name} has no icon`);
    return { output: { hash: icon.hash, mimeType: icon.mimeType, data: readProjectIcon(icon) } };
  },

  'projects.create': async ({ parentPath, name, gitInit }, { app }) => {
    const parent = requireDir(parentPath);
    const folder = join(parent, checkName(name));
    if (existsSync(folder)) throw new OpError('duplicate', `${folder} already exists. Add it as an existing folder instead.`);
    mkdirSync(folder);
    if (gitInit) await run('git', ['init', '-q'], { cwd: folder });
    const project = addProject(app, folder, basename(folder));
    return { output: { project } };
  },

  'projects.clone': async ({ url, parentPath, name }, { app }) => {
    const parent = requireDir(parentPath);
    const folderName = checkName(name ?? basename(url.replace(/\/+$/, '')).replace(/\.git$/, ''));
    const folder = join(parent, folderName);
    if (existsSync(folder)) throw new OpError('duplicate', `${folder} already exists`);
    try {
      await run('git', ['clone', '--quiet', url, folder], { timeout: 10 * 60 * 1000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    } catch (e) {
      throw new OpError('clone_failed', `git clone failed: ${((e as { stderr?: string }).stderr || (e as Error).message).trim()}`);
    }
    const project = addProject(app, folder, folderName);
    return { output: { project } };
  },

  'projects.add': ({ path, name }, { app }) => {
    const folder = requireDir(resolve(path));
    if (folder === app.homeProjectPath) throw new OpError('duplicate', 'That folder is "No project"');
    const project = addProject(app, folder, name?.trim() || basename(folder));
    return { output: { project } };
  },

  'projects.rename': ({ projectId, name }, { app }) => {
    const p = requireProject(app, projectId);
    if (p.kind === 'home') throw invalid('"No project" cannot be renamed');
    const n = name.trim();
    if (!n) throw invalid('Give a name');
    app.store.updateProject(projectId, { name: n });
    app.changed('projects', projectId);
    return { output: { project: requireProject(app, projectId) }, undo: { input: { projectId, name: p.name }, description: `Renamed project "${p.name}" to "${n}"` } };
  },

  'projects.remove': ({ projectId }, { app }) => {
    const p = requireProject(app, projectId);
    if (p.kind === 'home') throw invalid('"No project" cannot be removed');
    if (!p.trashedAt) app.store.updateProject(projectId, { trashedAt: app.clock.now() });
    app.changed('projects', projectId);
    return { output: { project: requireProject(app, projectId) }, undo: { input: { projectId }, description: `Removed project "${p.name}"` } };
  },

  'projects.restore': ({ projectId }, { app }) => {
    const p = requireProject(app, projectId);
    app.store.updateProject(projectId, { trashedAt: null });
    app.changed('projects', projectId);
    return { output: { project: requireProject(app, projectId) }, undo: { input: { projectId }, description: `Restored project "${p.name}"` } };
  },

  'sessions.list': ({ view, projectId, noProject }, { app }) => ({
    output: { sessions: app.store.listSessions({ view, projectId, noProject }).map((s) => app.sessionView(s)) },
  }),

  'sessions.get': ({ sessionId }, { app }) => ({ output: { session: app.sessionView(requireSession(app, sessionId)), link: sessionLink(app.serverId, sessionId) } }),

  'sessions.events': ({ sessionId, afterSequence, limit }, { app }) => {
    requireSession(app, sessionId);
    const r = app.events.catchUp(sessionId, afterSequence);
    return { output: { events: limit && !r.snapshot ? r.events.slice(0, limit) : r.events, snapshot: r.snapshot } };
  },

  'sessions.subagents': ({ sessionId }, { app }) => {
    requireSession(app, sessionId);
    return { output: { subagents: app.subagents.list(sessionId) } };
  },

  'sessions.subagentEvents': ({ sessionId, subagentId, afterSequence, limit }, { app }) => {
    requireSession(app, sessionId);
    if (!app.subagents.list(sessionId).some((s) => s.id === subagentId)) throw notFound('subagent', subagentId);
    return { output: app.subagents.events(sessionId, subagentId, afterSequence, limit) };
  },

  'sessions.attachment': ({ sessionId, attachmentId }, { app }) => {
    const s = requireSession(app, sessionId);
    const a = [...app.events.attachments(sessionId), ...(s.schedule?.attachments ?? [])].find((x) => x.id === attachmentId);
    if (!a) throw notFound('attachment', attachmentId);
    const bytes = readAttachment(app.attachmentsPath, a);
    return { output: { attachmentId: a.id, name: a.name, mimeType: a.mimeType, size: bytes.length, data: bytes.toString('base64') } };
  },

  'sessions.file': ({ sessionId, path }, { app }) => {
    requireSession(app, sessionId);
    // Only files the session already points at, so this can't be used to browse the disk.
    if (!isAbsolute(path) || !(app.events.sessionMentions(sessionId, path) || app.events.sessionMentions(sessionId, pathToFileURL(path).href))) {
      throw new OpError('not_found', `This session doesn't mention ${path}`);
    }
    const { name, mimeType, bytes } = readMediaFile(path);
    return { output: { path, name, mimeType, size: bytes.length, data: bytes.toString('base64') } };
  },

  'sessions.create': async ({ sessionId, projectId, prompt, messageId, config, attachments, schedule }, { app, commandId }) => {
    if (app.store.getSession(sessionId)) throw new OpError('duplicate', `Session ${sessionId} already exists`);
    const files = decodeAttachments(attachments);
    if (!prompt.trim() && !files.length) throw invalid('Type a message to start');
    if (files.length) sessionAttachmentsDir(app.attachmentsPath, sessionId);
    const project = projectId ? requireProject(app, projectId) : app.homeProject();
    if (project.trashedAt) throw invalid(`Project "${project.name}" is in the trash`);
    const effective = mergeConfig(app.defaultConfig(config?.agent), config ?? {});
    await app.requireAgent(effective.agent);
    // Checked before anything is saved.
    const projectRef = project.kind === 'project' ? { projectId: project.id } : {};
    const timing = schedule ? await buildSchedule(app, schedule, schedule.repeat ?? 'newSession', prompt, [], { id: sessionId, ...projectRef, config: effective }) : undefined;
    const now = app.clock.now();
    const saved = saveAttachments(app.attachmentsPath, sessionId, files);
    const record: SessionRecord = {
      id: sessionId,
      ...projectRef,
      title: titleFromPrompt(prompt.trim() ? prompt : files.map((f) => f.input.name).join(', ')),
      titleSource: 'prompt',
      status: timing ? 'scheduled' : 'idle',
      config: effective,
      createdAt: now,
      lastActivityAt: now,
      lastSequence: 0,
      needsReplay: false,
      ...(timing ? { schedule: { ...timing, ...(saved.length ? { attachments: saved } : {}), messageId: messageId ?? commandId } } : {}),
    };
    app.store.insertSession(record);
    app.store.updateProject(project.id, { lastUsedAt: now });
    app.changed('sessions', sessionId);
    app.changed('projects', project.id);
    if (!timing) await app.runtime.send(sessionId, prompt, messageId ?? commandId, saved);
    else if (app.scheduler.isDue(timing, now)) await app.scheduler.runNow(sessionId);
    return { output: { session: app.sessionView(requireSession(app, sessionId)) } };
  },

  'sessions.send': async ({ sessionId, messageId, text, attachments, queue }, { app }) => {
    if (requireSession(app, sessionId).status === 'scheduled') throw invalid(NOT_STARTED);
    const files = decodeAttachments(attachments);
    if (!text.trim() && !files.length) throw invalid('The message is empty');
    const saved = saveAttachments(app.attachmentsPath, sessionId, files);
    const delivery = await app.runtime.send(sessionId, text, messageId, saved, queue ?? false);
    app.store.updateSession(sessionId, { lastInteractedAt: app.clock.now(), snoozedUntil: null });
    app.changed('sessions', sessionId);
    return { output: { delivery } };
  },

  'sessions.runNow': async ({ sessionId }, { app }) => {
    const s = requireSession(app, sessionId);
    if (s.trashedAt) throw invalid('Restore this session before running its schedule.');
    if (!s.schedule) throw invalid('This session has no scheduled message.');
    app.store.updateSession(sessionId, { lastInteractedAt: app.clock.now() });
    await app.scheduler.runEarly(sessionId);
    return { output: { session: app.sessionView(requireSession(app, sessionId)) } };
  },

  'sessions.stop': async ({ sessionId, force }, { app }) => ({ output: { forced: await app.runtime.stop(sessionId, !!force) } }),

  'sessions.configure': async ({ sessionId, config }, { app }) => {
    const s = requireSession(app, sessionId);
    const before = s.nextConfig ?? s.config;
    const next = mergeConfig(before, config);
    await app.requireAgent(next.agent);
    const updated = app.runtime.configure(sessionId, next);
    return { output: { session: app.sessionView(updated) }, undo: { input: { sessionId, config: asPatch(before) }, description: `Changed the agent settings of "${s.title}"` } };
  },

  'sessions.rename': ({ sessionId, title }, { app }) => {
    const s = requireSession(app, sessionId);
    const t = title.trim();
    if (!t) throw invalid('Give a title');
    app.store.updateSession(sessionId, { title: t, titleSource: 'user' });
    app.runtime.emit(sessionId, { type: 'titleChanged', title: t });
    app.changed('sessions', sessionId);
    return { output: { session: app.sessionView(requireSession(app, sessionId)) }, undo: { input: { sessionId, title: s.title }, description: `Renamed "${s.title}" to "${t}"` } };
  },

  'sessions.schedule': async ({ sessionId, schedule, prompt }, { app }) => {
    const s = requireSession(app, sessionId);
    const pending = s.status === 'scheduled';
    const before = s.schedule;
    if (!schedule) {
      if (pending) throw invalid("This session hasn't started yet, so it needs a schedule. Delete it to cancel it.");
      app.store.updateSession(sessionId, { schedule: null });
    } else {
      const repeat = schedule.repeat ?? before?.repeat ?? (pending ? 'newSession' : 'sameSession');
      if (repeat === 'newSession' && schedule.recurrence && !pending) throw invalid('Only a session that has not started yet can start a new session for each run. Repeat in this session instead.');
      const text = prompt ?? before?.prompt;
      if (text === undefined || (!text.trim() && !before?.attachments?.length)) throw invalid('Type a message to schedule');
      const next = await buildSchedule(app, schedule, repeat, text, before?.attachments ?? [], { ...s, config: s.nextConfig ?? s.config }, before?.lastRunAt);
      app.store.updateSession(sessionId, { schedule: next });
      // The timer only knows times, so a session that is already settled is handled here.
      if (next.afterSettled && app.scheduler.isDue(next, app.clock.now())) await app.scheduler.runNow(sessionId);
    }
    app.changed('sessions', sessionId);
    const undoInput = before ? { sessionId, schedule: scheduleInput(before), prompt: before.prompt } : { sessionId };
    const description = !schedule ? `Stopped the schedule of "${s.title}"` : before ? `Changed the schedule of "${s.title}"` : `Scheduled a message in "${s.title}"`;
    return { output: { session: app.sessionView(requireSession(app, sessionId)) }, undo: { input: undoInput, description } };
  },

  'sessions.pin': ({ sessionId, pinned }, { app }) => {
    const session = requireSession(app, sessionId);
    if (session.trashedAt) throw invalid('Restore this session before pinning it.');
    app.store.updateSession(sessionId, { pinned });
    app.changed('sessions', sessionId);
    return { output: { session: app.sessionView(requireSession(app, sessionId)) } };
  },

  'sessions.unread': ({ sessionId, unread }, { app }) => {
    const s = requireSession(app, sessionId);
    if (unread && s.trashedAt) throw invalid('Restore this session before marking it unread.');
    if (unread && (s.status === 'settled' || s.status === 'scheduled')) throw invalid('Only an unsettled session can be marked unread.');
    app.store.updateSession(sessionId, { unread });
    app.changed('sessions', sessionId);
    return { output: { session: app.sessionView(requireSession(app, sessionId)) } };
  },

  'sessions.snooze': ({ sessionId, until }, { app }) => {
    const s = requireSession(app, sessionId);
    if (until !== undefined) {
      if (s.trashedAt) throw invalid('Restore this session before snoozing it.');
      if (s.status === 'settled' || s.status === 'scheduled') throw invalid('Only an unsettled session can be snoozed.');
      if (until <= app.clock.now()) throw invalid('Pick a time in the future.');
    }
    app.store.updateSession(sessionId, { snoozedUntil: until ?? null });
    app.changed('sessions', sessionId);
    const output = { session: app.sessionView(requireSession(app, sessionId)) };
    if (s.snoozedUntil === until) return { output };
    const undoInput = s.snoozedUntil !== undefined ? { sessionId, until: s.snoozedUntil } : { sessionId };
    return { output, undo: { input: undoInput, description: until !== undefined ? `Snoozed "${s.title}"` : `Unsnoozed "${s.title}"` } };
  },

  'sessions.settle': async ({ sessionId }, { app, caller }) => {
    const s = requireSession(app, sessionId);
    if (s.status === 'scheduled') throw invalid(NOT_STARTED);
    if (s.snoozedUntil !== undefined) app.store.updateSession(sessionId, { snoozedUntil: null });
    await app.runtime.settle(sessionId, caller.kind === 'agent' && caller.sessionId === sessionId);
    const output = { session: app.sessionView(requireSession(app, sessionId)) };
    // Undoing a settle of an already settled session would wrongly reopen it.
    if (s.status === 'settled') return { output };
    app.scheduler.settled(sessionId);
    return { output, undo: { input: { sessionId }, description: `Settled "${s.title}"` } };
  },

  'sessions.reopen': ({ sessionId }, { app }) => {
    const s = requireSession(app, sessionId);
    if (s.trashedAt) throw invalid('This session is in the trash. Restore it first.');
    app.runtime.reopen(sessionId);
    const output = { session: app.sessionView(requireSession(app, sessionId)) };
    if (s.status !== 'settled') return { output };
    return { output, undo: { input: { sessionId }, description: `Reopened "${s.title}"` } };
  },

  'sessions.delete': async ({ sessionId }, { app }) => {
    const s = requireSession(app, sessionId);
    if (!s.trashedAt) {
      // A session that hasn't started stays scheduled, so restoring it brings its schedule back.
      if (s.status !== 'scheduled') await app.runtime.settle(sessionId);
      app.store.updateSession(sessionId, { trashedAt: app.clock.now() });
      app.changed('sessions', sessionId);
    }
    return { output: { session: app.sessionView(requireSession(app, sessionId)) }, undo: { input: { sessionId }, description: `Moved "${s.title}" to the trash` } };
  },

  'sessions.restore': ({ sessionId }, { app }) => {
    const s = requireSession(app, sessionId);
    app.store.updateSession(sessionId, { trashedAt: null });
    app.changed('sessions', sessionId);
    return { output: { session: app.sessionView(requireSession(app, sessionId)) }, undo: { input: { sessionId }, description: `Restored "${s.title}"` } };
  },

  'sessions.purge': async ({ sessionId }, { app }) => {
    const s = requireSession(app, sessionId);
    if (!s.trashedAt) throw invalid('Only sessions in the trash can be deleted for good. Move it to the trash first.');
    await app.purgeSession(sessionId);
    return { output: { sessionId } };
  },

  'sessions.fork': async ({ sessionId, atSequence, newSessionId, messageId, text, attachments }, { app, commandId }) => {
    const source = requireSession(app, sessionId);
    const files = decodeAttachments(attachments);
    if (app.runtime.isTurnActive(sessionId)) throw new OpError('busy', 'The agent is still working. Fork once the turn has finished, or stop it first.');
    if (app.store.getSession(newSessionId)) throw new OpError('duplicate', `Session ${newSessionId} already exists`);
    const last = app.events.currentSequence(sessionId);
    if (atSequence < 1 || atSequence > last) throw invalid(`Pick a message between 1 and ${last}`);
    const now = app.clock.now();
    const target: SessionRecord = {
      id: newSessionId,
      ...(source.projectId ? { projectId: source.projectId } : {}),
      title: `${source.title} (fork)`,
      titleSource: source.titleSource,
      status: 'idle',
      config: source.config,
      createdAt: now,
      lastActivityAt: now,
      lastSequence: 0,
      forkedFrom: { sessionId, sequence: atSequence, method: 'native' },
      needsReplay: false,
    };
    app.store.insertSession(target);
    const history = compactEvents(app.events.read(sessionId, 0, 100000, atSequence)).filter(
      (e) => !['approvalRequested', 'approvalResolved', 'agentState', 'settled', 'reopened', 'configChanged'].includes(e.body.type),
    );
    for (const e of history) app.runtime.emit(newSessionId, e.body);
    app.subagents.copy(sessionId, newSessionId, new Set(history.flatMap((e) => (e.body.type === 'toolCall' ? [e.body.itemId] : []))));
    const native = await app.runtime.forkNative(source, target, atSequence);
    if (!native) app.store.updateSession(newSessionId, { forkedFrom: { sessionId, sequence: atSequence, method: 'replay' }, needsReplay: true });
    app.runtime.emit(newSessionId, {
      type: 'notice',
      level: 'info',
      text: native ? `Forked from "${source.title}"` : `Forked by replay from "${source.title}": the history is sent to the agent with your next message`,
    });
    app.events.sync(newSessionId);
    app.changed('sessions', newSessionId);
    if (text?.trim() || files.length) {
      const saved = saveAttachments(app.attachmentsPath, newSessionId, files);
      await app.runtime.send(newSessionId, text ?? '', messageId ?? commandId, saved);
    }
    return { output: { session: app.sessionView(requireSession(app, newSessionId)) } };
  },

  'approvals.answer': ({ sessionId, requestId, optionId, answers }, { app }) => {
    requireSession(app, sessionId);
    const resolved = app.runtime.answer(sessionId, requestId, optionId, answers);
    app.store.updateSession(sessionId, { lastInteractedAt: app.clock.now() });
    app.changed('sessions', sessionId);
    return { output: { resolved } };
  },

  'secrets.run': async (input, ctx) => ({ output: await ctx.app.secrets.run(ownSession(ctx, input.sessionId), ctx.commandId, input, ctx.gone) }),

  'secrets.answer': ({ sessionId, requestId, values }, { app, caller }) => {
    // An agent can read the local token, since it runs as the server's user.
    if (caller.kind !== 'device') throw deviceOnly();
    requireSession(app, sessionId);
    const resolved = app.runtime.answerSecret(sessionId, requestId, values);
    app.store.updateSession(sessionId, { lastInteractedAt: app.clock.now() });
    app.changed('sessions', sessionId);
    return { output: { resolved } };
  },

  'terminal.open': ({ sessionId, cols, rows }, { app }) => {
    const s = requireSession(app, sessionId);
    const terminal = app.terminals.open(sessionId, app.cwdFor(s), cols ?? 80, rows ?? 24, app.terminalEnv());
    app.changed('terminals', terminal.terminalId);
    return { output: { terminal } };
  },

  'terminal.close': ({ terminalId }, { app }) => {
    const closed = app.terminals.close(terminalId);
    if (closed) app.changed('terminals', terminalId);
    return { output: { closed } };
  },

  'terminal.list': ({ sessionId }, { app }) => ({ output: { terminals: app.terminals.list(sessionId) } }),

  'settings.list': ({ scope }, { app }) => ({ output: { settings: app.settings.list(scope) } }),

  'settings.set': ({ key, scope, value }, { app }) => {
    const before = app.settings.get(key, scope);
    const setting = app.settings.set(key, scope, value);
    app.changed('settings', `${scope}:${key}`);
    return { output: { setting }, undo: { input: { key, scope, value: before }, description: `Changed ${key} from ${JSON.stringify(before)} to ${JSON.stringify(value)}` } };
  },

  'devices.report': ({ actual }, { app, caller }) => {
    if (caller.kind !== 'device') throw invalid('Only a device can report its own state');
    const settings = app.settings.reportActual(caller.deviceId, actual);
    app.changed('settings', `device:${caller.deviceId}`);
    return { output: { settings } };
  },

  'push.register': ({ token, platform }, { app, caller }) => {
    if (caller.kind !== 'device') throw invalid('Only a device can register for push');
    app.store.putPushToken(caller.deviceId, token, platform, app.clock.now());
    return { output: { registered: true } };
  },

  'push.test': async (_input, { app }) => ({ output: await app.testPush() }),

  'undo.list': ({ limit }, { app }) => ({ output: { entries: app.store.listUndo(limit ?? 50) } }),

  'undo.run': async ({ undoId }, { app, caller, actor }) => {
    const u = app.store.getUndo(undoId);
    if (!u) throw notFound('undo entry', undoId);
    if (u.entry.undone) throw new OpError('already_undone', 'That was already undone');
    const r = await app.dispatcher.execute(caller, newId('undo-'), u.undoOp, u.undoInput, true);
    if (!r.ok) throw new OpError(r.error?.code ?? 'internal', `Could not undo: ${r.error?.message}`);
    app.store.markUndone(undoId);
    app.changed('undo');
    return { output: { entry: { ...u.entry, undone: true, actor } } };
  },

  'commands.receipts': ({ commandIds }, { app }) => {
    const received = app.store.receipts(commandIds);
    const got = new Set(received.map((r) => r.commandId));
    return { output: { received, missing: commandIds.filter((id) => !got.has(id)) } };
  },

  'audit.list': ({ sessionId, limit }, { app }) => ({ output: { entries: app.store.listAudit(sessionId, limit ?? 100) } }),
};

export { publicSession };
