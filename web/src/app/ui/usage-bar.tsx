import { useEffect, useRef, useState } from 'preact/hooks';
import type { AgentInfo, AgentUsageWindow } from '../../core/protocol.ts';
import { accountWindow, agentsWithUsage, left, pace, paceName, percent, usageLevel, windowName } from '../../core/usage.ts';
import { cachedAgents, type ServerState } from '../hub.ts';
import { useAppState, useHub } from './context.ts';
import { describeTime } from './schedule.tsx';

/** How often open clients read usage again. The server caches it for a minute, and reading it never starts a model turn. */
export const USAGE_REFRESH_MS = 5 * 60 * 1000;

/** A point on the ring, clockwise from twelve o'clock. */
function onRing(fraction: number, r: number): [number, number] {
  const a = fraction * 2 * Math.PI;
  return [22 + r * Math.sin(a), 22 - r * Math.cos(a)];
}

/**
 * The arc shows what is left clockwise from twelve o'clock, so it shrinks back towards twelve as
 * the window is used. The tick marks what would be left if usage kept step with the time gone.
 */
function UsageRing({ window: w, now }: { window: AgentUsageWindow; now: number }) {
  const p = pace(w, now);
  const tick = p && [onRing(p.expectedLeft / 100, 16), onRing(p.expectedLeft / 100, 21.5)];
  return (
    <span class="usage-window" aria-label={`${windowName(w)}: ${percent(left(w))} left${p ? `, ${paceName(p.state).toLowerCase()}` : ''}`}>
      <span class="usage-ring">
        <svg viewBox="0 0 44 44" aria-hidden="true">
          <circle class="usage-track" cx="22" cy="22" r="19" />
          <circle class="usage-progress" cx="22" cy="22" r="19" pathLength="100"
            stroke-dasharray={`${left(w)} 100`} transform="rotate(-90 22 22)" />
          {tick && <line class="usage-pace" x1={tick[0][0]} y1={tick[0][1]} x2={tick[1][0]} y2={tick[1][1]} />}
        </svg>
        <span class="usage-percent">{percent(left(w))}</span>
      </span>
      <span class="usage-window-label">{windowName(w)}</span>
    </span>
  );
}

function windowLine(w: AgentUsageWindow, now: number): string {
  const p = pace(w, now);
  return [`${windowName(w)}: ${percent(left(w))} left`, p && paceName(p.state).toLowerCase(), w.resetsAt && `resets ${describeTime(w.resetsAt)}`]
    .filter(Boolean)
    .join(', ');
}

function UsageEntry({ agent }: { agent: AgentInfo }) {
  const now = Date.now();
  const windows = agent.usage!.windows;
  const account = [accountWindow(agent, 'periodic'), accountWindow(agent, 'weekly')].filter((w): w is AgentUsageWindow => !!w);
  const shown = account.length ? account : [windows.reduce((a, b) => a.percent >= b.percent ? a : b)];
  const brand = agent.id === 'claude' || agent.id === 'codex' ? `usage-brand-${agent.id}` : '';
  const lines = windows.map((w) => windowLine(w, now));
  return (
    <details class={`usage-entry ${brand} usage-${usageLevel(windows)}`} data-testid="usage-entry">
      <summary title={lines.join('\n')}>
        <span class="usage-agent">{agent.name}</span>
        <span class="usage-windows">
          {shown.map((w) => <UsageRing key={w.period} window={w} now={now} />)}
        </span>
      </summary>
      <ul class="usage-detail">
        {lines.map((l) => (
          <li>{l}</li>
        ))}
      </ul>
    </details>
  );
}

/** A newer agent version the server found, with a button that installs it with the agent's own updater. */
function UpdateNotice({ agent, server }: { agent: AgentInfo; server: ServerState }) {
  const hub = useHub();
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const u = agent.update!;
  const updating = u.state === 'updating' || sending;
  const start = () => {
    setSending(true);
    setSendError(null);
    hub.request('agents.update', { agent: agent.id }, server.key, (r) => {
      setSending(false);
      if (!r.ok) setSendError(r.error?.code === 'offline' ? 'Not connected to the server.' : r.error?.message ?? 'The update didn’t start.');
      hub.refreshAgents(server.key);
    });
  };
  const failed = u.state === 'failed' && !updating;
  const error = sendError ?? (failed ? u.error : undefined);
  return (
    <div class={`agent-update${failed || sendError ? ' agent-update-failed' : ''}`} data-testid="agent-update" role="status">
      <span class="agent-update-text">
        <span class="agent-update-title">
          {updating ? `Updating ${agent.name} to ${u.latest}…` : failed ? `${agent.name} ${u.latest} didn’t install` : `${agent.name} ${u.latest} is available`}
        </span>
        {error ? <span class="agent-update-detail">{error}</span> : !updating && <span class="agent-update-detail">Installed: {u.installed}</span>}
      </span>
      {!updating && (
        <button type="button" class="text-button" data-testid="agent-update-button" disabled={!server.connected}
          title={server.connected ? undefined : 'Connect to the server to update'} onClick={start}>
          {failed ? 'Try again' : 'Update'}
        </button>
      )}
    </div>
  );
}

/**
 * Each agent's account usage, at the bottom of the session list, under any agent updates. Read
 * again when it is shown, on a timer while the page is visible, and whenever a running turn ends.
 */
export function UsageBar({ server }: { server: ServerState }) {
  const state = useAppState();
  const hub = useHub();
  useEffect(() => {
    hub.refreshAgents(server.key);
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') hub.refreshAgents(server.key);
    }, USAGE_REFRESH_MS);
    return () => clearInterval(t);
  }, [server.key]);
  const running = server.sessions.filter((s) => s.status === 'running').length;
  const before = useRef(running);
  useEffect(() => {
    if (running < before.current) hub.refreshAgents(server.key);
    before.current = running;
  }, [running]);
  const all = cachedAgents(state, server.key);
  const agents = agentsWithUsage(all);
  const updates = all.filter((a) => a.update);
  if (!agents.length && !updates.length) return null;
  return (
    <footer class="usage-bar" data-testid="usage-bar">
      {updates.map((a) => (
        <UpdateNotice key={`update-${a.id}`} agent={a} server={server} />
      ))}
      {agents.map((a) => (
        <UsageEntry key={a.id} agent={a} />
      ))}
    </footer>
  );
}
