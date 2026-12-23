import { useEffect, useRef } from 'preact/hooks';
import type { AgentInfo, AgentUsageWindow } from '../../core/protocol.ts';
import { accountWindow, agentsWithUsage, percent, usageLevel, windowName } from '../../core/usage.ts';
import { cachedAgents, type ServerState } from '../hub.ts';
import { useAppState, useHub } from './context.ts';
import { describeTime } from './schedule.tsx';

/** How often open clients read usage again. The server caches it for a minute, and reading it never starts a model turn. */
export const USAGE_REFRESH_MS = 5 * 60 * 1000;

/** The arc shows usage clockwise from twelve o'clock; text retains the reported value. */
function UsageRing({ window: w }: { window: AgentUsageWindow }) {
  const used = Math.min(100, Math.max(0, w.percent));
  return (
    <span class="usage-window" aria-label={`${windowName(w)}: ${percent(w.percent)} used`}>
      <span class="usage-ring">
        <svg viewBox="0 0 44 44" aria-hidden="true">
          <circle class="usage-track" cx="22" cy="22" r="19" />
          <circle class="usage-progress" cx="22" cy="22" r="19" pathLength="100"
            stroke-dasharray={`${used} 100`} transform="rotate(-90 22 22)" />
        </svg>
        <span class="usage-percent">{percent(w.percent)}</span>
      </span>
      <span class="usage-window-label">{windowName(w)}</span>
    </span>
  );
}

function UsageEntry({ agent }: { agent: AgentInfo }) {
  const windows = agent.usage!.windows;
  const account = [accountWindow(agent, 'periodic'), accountWindow(agent, 'weekly')].filter((w): w is AgentUsageWindow => !!w);
  const shown = account.length ? account : [windows.reduce((a, b) => a.percent >= b.percent ? a : b)];
  const brand = agent.id === 'claude' || agent.id === 'codex' ? `usage-brand-${agent.id}` : '';
  const lines = windows.map((w) => `${windowName(w)}: ${percent(w.percent)}${w.resetsAt ? `, resets ${describeTime(w.resetsAt)}` : ''}`);
  return (
    <details class={`usage-entry ${brand} usage-${usageLevel(windows)}`} data-testid="usage-entry">
      <summary title={lines.join('\n')}>
        <span class="usage-agent">{agent.name}</span>
        <span class="usage-windows">
          {shown.map((w) => <UsageRing key={w.period} window={w} />)}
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

/**
 * Each agent's account usage, at the bottom of the session list. Read again when it is shown, on a
 * timer while the page is visible, and whenever a running turn ends.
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
  const agents = agentsWithUsage(cachedAgents(state, server.key));
  if (!agents.length) return null;
  return (
    <footer class="usage-bar" data-testid="usage-bar">
      {agents.map((a) => (
        <UsageEntry key={a.id} agent={a} />
      ))}
    </footer>
  );
}
