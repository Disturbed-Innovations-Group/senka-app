/**
 * Kimi is told the owner's "do not ask, do it" rule; other workers' prompts
 * are unchanged by it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { historyBudgetFor, withIdentity, WORKER_NOTES, PROVIDER_HISTORY_BUDGET_BYTES } from './agent-loop.ts';
import { KNOWN_PROVIDERS } from './providers.ts';

test('the notes and the budget are keyed by an id the registry really uses', () => {
  // Looked up by exact provider id: a renamed id would silently drop both.
  const ids = new Set(KNOWN_PROVIDERS.map((p) => p.id));
  for (const id of [...Object.keys(WORKER_NOTES), ...Object.keys(PROVIDER_HISTORY_BUDGET_BYTES)]) assert.ok(ids.has(id), id);
});

test('Kimi folds its history at half the default; an explicit budget still wins', () => {
  assert.equal(historyBudgetFor('kimi'), 200_000);
  assert.equal(historyBudgetFor('claude'), 400_000);
  assert.equal(historyBudgetFor('gpt'), 200_000);
  assert.equal(historyBudgetFor('gemini'), 200_000);
  assert.equal(historyBudgetFor('kimi', 6_000), 6_000);
});

test('the Kimi worker gets the do-not-ask and never-print-a-key rules', () => {
  const s = withIdentity('BASE', 'kimi', 'Kimi k3');
  assert.match(s, /do not ask -- do it/);
  assert.match(s, /deleting data/);
  assert.match(s, /Never print, echo or export a key value/);
  // After the base prompt, so a cached prefix stays the same.
  assert.ok(s.startsWith('BASE\n'));
});

test('other workers do not get the Kimi notes', () => {
  for (const id of ['claude', 'gpt', 'gemini', 'deepseek']) {
    assert.doesNotMatch(withIdentity('BASE', id), /do not ask -- do it/, id);
  }
});
