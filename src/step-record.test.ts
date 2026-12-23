/**
 * One model step's own line in the session record: tokens, cache and reasoning,
 * the same shape for all five vendors (state.ts `step`, owner 2026-12-22).
 * It is a record for people and reports -- never a message to a model.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordsUpTo, stepRecord, toMessages, type SessionSnapshot } from './state.ts';
import { redact } from './providers.ts';

const at = '2026-12-22T12:00:00.000Z';

test('a step with a count and reasoning becomes one record; the reasoning is cleaned of keys, then cut', () => {
  const key = `sk-${'a'.repeat(24)}`;
  const r = stepRecord(
    { model: 'k3.1-pro', inputTokens: 6608, outputTokens: 108, step: { cachedTokens: 6247, cacheWriteTokens: 0, thinkingTokens: 0 }, thinking: `the key is ${key} and then ${'x'.repeat(100)}` },
    'kimi',
    at,
    redact,
    40,
  );
  assert.deepEqual(r, { t: 'step', at, provider: 'kimi', model: 'k3.1-pro', inputTokens: 6608, outputTokens: 108, cachedTokens: 6247, cacheWriteTokens: 0, thinkingTokens: 0, thinking: 'the key is REDACTED and then xxxxxxxxxxx' });
});

test('no usage reported is ABSENT token fields, not zeros; nothing at all is no record', () => {
  assert.deepEqual(stepRecord({ thinking: 'only words', inputTokens: 0, outputTokens: 0 }, 'gemini', at, redact, 100), { t: 'step', at, provider: 'gemini', thinking: 'only words' });
  assert.equal(stepRecord({ inputTokens: 0, outputTokens: 0 }, 'gemini', at, redact, 100), null);
  assert.deepEqual(
    stepRecord({ inputTokens: 10, outputTokens: 2, step: { cachedTokens: 0, thinkingTokens: undefined } }, 'gemini', at, redact, 100),
    { t: 'step', at, provider: 'gemini', inputTokens: 10, outputTokens: 2, cachedTokens: 0 },
  );
});

test('a step record never reaches a model and is not carried into a copy of the conversation', () => {
  const records: SessionSnapshot['records'] = [
    { t: 'user', at, text: 'first' },
    { t: 'step', at, provider: 'kimi', inputTokens: 10, outputTokens: 2, cachedTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0, thinking: 'SECRET-TRAIN-OF-THOUGHT' },
    { t: 'assistant', at, provider: 'kimi', text: 'answer' },
    { t: 'user', at: '2026-12-22T12:05:00.000Z', text: 'second' },
  ];
  const snap = { id: 's', title: 't', workDir: '.', repos: [], scope: [], reviewWrites: false, autoApprove: true, proveBeforeDone: false, planOnly: false, autoCommit: true, autoMerge: false, loop: true, creative: false, done: false, records, approved: new Set<string>(), scratch: new Map(), commitLeft: null, corrupt: 0 } as SessionSnapshot;
  for (const who of ['kimi', 'claude']) assert.doesNotMatch(JSON.stringify(toMessages(snap, who)), /SECRET-TRAIN-OF-THOUGHT/);
  assert.deepEqual(recordsUpTo(records, '2026-12-22T12:05:00.000Z')?.map((r) => r.t), ['user', 'assistant']);
});
