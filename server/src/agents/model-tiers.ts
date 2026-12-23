import type { AgentModel, ModelTier } from '../generated/protocol.ts';

/** Claude's fixed model list, strongest first within each tier. */
export const claudeModels: AgentModel[] = [
  { id: 'claude-opus-5-5', name: 'Opus 5.5', tier: 'mostCapable' },
  // Provisional: where Fable belongs is still the owner's call.
  { id: 'claude-fable-5-2', name: 'Fable 5.2', tier: 'mostCapable' },
  { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', tier: 'balanced' },
  { id: 'claude-haiku-5-5', name: 'Haiku 5.5', tier: 'fast' },
];

const codexPatterns: [RegExp, ModelTier][] = [
  [/-(mini|nano|small|spark|lite|luna)(-|$)/i, 'fast'],
  [/-(sol|terra)(-|$)/i, 'balanced'],
  [/-(astra|pro|max)(-|$)/i, 'mostCapable'],
  // A plain flagship id such as `gpt-6` or `gpt-6.2`.
  [/^gpt-\d+(\.\d+)?$/i, 'mostCapable'],
];

/** The tier for a Codex model id, or undefined when no pattern matches (listed under Other). */
export function codexTier(id: string): ModelTier | undefined {
  return codexPatterns.find(([re]) => re.test(id))?.[1];
}

/** Codex's live list with tiers added. Its order (newest first) is kept, so each tier lists the strongest first. */
export function withCodexTiers(models: { id: string; name: string }[]): AgentModel[] {
  return models.map((m) => {
    const tier = codexTier(m.id);
    return { id: m.id, name: m.name, ...(tier ? { tier } : {}) };
  });
}
