import type { AgentConfig, AgentConfigPatch, AgentInfo } from '../../core/protocol.ts';
import { Menu, type MenuItem } from './common.tsx';
import { Icon } from './icons.tsx';

export function configSummary(c: AgentConfig, agents: AgentInfo[]): string {
  const a = agents.find((x) => x.id === c.agent);
  const id = c.model || a?.defaultModel;
  const model = id ? (a?.models.find((m) => m.id === id)?.name ?? id) : 'Default';
  return [a?.name ?? (c.agent || 'Default agent'), model, c.effort].filter(Boolean).join(' · ');
}

/**
 * The one small dropdown for agent, model and effort. It lives in the toolbar, never
 * in the message box. Each pick is sent as a patch; for a running session it applies from the next turn.
 */
export function AgentMenu(props: { config: AgentConfig; pending: boolean; onOpen?: () => void; agents: AgentInfo[]; onPatch: (p: AgentConfigPatch) => void }) {
  const { config, agents, onPatch } = props;
  const current = agents.find((a) => a.id === config.agent);
  const items: (MenuItem | 'divider')[] = [{ label: 'Model', header: true, onClick: () => {} }];
  const choices = agents.filter((a) => a.available || a.id === config.agent);
  for (const a of choices) {
    const usage = [a.usage?.session === undefined ? '' : `${Math.round(a.usage.session)}% session`,
      a.usage?.week === undefined ? '' : `${Math.round(a.usage.week)}% week`].filter(Boolean);
    items.push({ label: [a.name, ...usage].join(' · '), subheader: true, onClick: () => {} });
    const name = a.models.find((m) => m.id === a.defaultModel)?.name ?? a.defaultModel;
    items.push({ label: name ? `Default (${name})` : 'Default', selected: a.id === config.agent && !config.model,
      onClick: () => onPatch({ agent: a.id, model: '' }) });
    for (const m of a.models) {
      const week = a.usage?.models?.[m.id];
      items.push({ label: m.name, badges: [...(m.tags ?? []), ...(week === undefined ? [] : [`${Math.round(week)}% week`])],
        selected: a.id === config.agent && m.id === config.model,
        onClick: () => onPatch({ agent: a.id, model: m.id }) });
    }
  }
  if (current && current.efforts.length) {
    items.push('divider', { label: 'Effort', header: true, onClick: () => {} });
    items.push({ label: 'Default', selected: !config.effort, onClick: () => onPatch({ effort: '' }) });
    for (const e of current.efforts) items.push({ label: e, selected: e === config.effort, onClick: () => onPatch({ effort: e }) });
  }
  return (
    <Menu
      align="left"
      items={items}
      trigger={(open) => (
        <button type="button" class="pill agent-menu" data-testid="agent-menu" onClick={() => { props.onOpen?.(); open(); }}>
          <span>{configSummary(config, agents) + (props.pending ? ' (next turn)' : '')}</span>
          <Icon name="dropDown" size={20} />
        </button>
      )}
    />
  );
}

/** Applies a patch locally, the way the server does (an empty model or effort means the default). */
export function applyPatch(c: AgentConfig, p: AgentConfigPatch): AgentConfig {
  let out: AgentConfig = { ...c };
  if (p.agent !== undefined && p.agent !== c.agent) out = { agent: p.agent };
  if (p.model !== undefined) {
    if (p.model) out.model = p.model;
    else delete out.model;
  }
  if (p.effort !== undefined) {
    if (p.effort) out.effort = p.effort;
    else delete out.effort;
  }
  return out;
}

/** Merges two patches. A new agent resets model and effort, as on the server. */
export function mergePatch(a: AgentConfigPatch, b: AgentConfigPatch): AgentConfigPatch {
  const reset = b.agent !== undefined && b.agent !== a.agent;
  const out: AgentConfigPatch = {};
  const agent = b.agent ?? a.agent;
  const model = b.model ?? (reset ? undefined : a.model);
  const effort = b.effort ?? (reset ? undefined : a.effort);
  if (agent !== undefined) out.agent = agent;
  if (model !== undefined) out.model = model;
  if (effort !== undefined) out.effort = effort;
  return out;
}
