import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeFactory } from '../src/agents/claude.ts';
import { claudeModels, codexTier, withCodexTiers } from '../src/agents/model-tiers.ts';

test('every Claude model has a tier, strongest tier first', async () => {
  const info = await claudeFactory.info();
  assert.deepEqual(info.models, claudeModels);
  assert.deepEqual(
    info.models.map((m) => [m.id, m.tier]),
    [
      ['claude-opus-5-5', 'mostCapable'],
      ['claude-fable-5-2', 'mostCapable'],
      ['claude-sonnet-5-5', 'balanced'],
      ['claude-haiku-5-5', 'fast'],
    ],
  );
});

test('Codex tiers come from the model id', () => {
  const cases: [string, string | undefined][] = [
    ['gpt-6.3-astra', 'mostCapable'],
    ['gpt-6-pro', 'mostCapable'],
    ['gpt-6', 'mostCapable'],
    ['gpt-6.2', 'mostCapable'],
    ['gpt-6.2-sol', 'balanced'],
    ['gpt-5.6-terra', 'balanced'],
    ['gpt-6-luna', 'fast'],
    ['gpt-6-mini', 'fast'],
    ['gpt-6-nano', 'fast'],
    ['gpt-6.1-codex-spark', 'fast'],
    ['gpt-reserve', undefined],
    ['codex-auto-review', undefined],
    ['gpt-6-solar', undefined],
  ];
  for (const [id, tier] of cases) assert.equal(codexTier(id), tier, id);
});

test('Codex models keep their order and get no tier when unknown', () => {
  assert.deepEqual(
    withCodexTiers([
      { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra' },
      { id: 'gpt-reserve', name: 'GPT-Reserve' },
      { id: 'gpt-6-luna', name: 'GPT-6-Luna' },
    ]),
    [
      { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', tier: 'mostCapable' },
      { id: 'gpt-reserve', name: 'GPT-Reserve' },
      { id: 'gpt-6-luna', name: 'GPT-6-Luna', tier: 'fast' },
    ],
  );
});
