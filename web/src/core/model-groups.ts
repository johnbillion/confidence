import type { AgentModel, ModelTier } from './protocol.ts';

export interface ModelGroup {
  label: string;
  models: AgentModel[];
}

const tiers: [ModelTier | undefined, string][] = [
  ['mostCapable', 'Most capable'],
  ['balanced', 'Balanced'],
  ['fast', 'Fast and cheap'],
  [undefined, 'Other'],
];

/** The model list grouped by tier, in the server's order within each group, leaving out empty groups. */
export function modelGroups(models: AgentModel[]): ModelGroup[] {
  const known = new Set(tiers.map(([t]) => t));
  return tiers
    .map(([tier, label]) => ({ label, models: models.filter((m) => (known.has(m.tier) ? m.tier : undefined) === tier) }))
    .filter((g) => g.models.length > 0);
}
