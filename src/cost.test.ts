/**
 * Money is the one thing here that is wrong in a way nobody notices until a
 * bill arrives, so every case is about a figure that could quietly be wrong
 * rather than obviously missing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceOf, usageFrom, Ledger } from './cost.ts';

test('a priced model produces a real number', () => {
  const p = priceOf('claude-opus-5', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, 'metered');
  // 5 in + 25 out, per million.
  assert.equal(p.usd, 30);
});

test('an unpriced model reports null, never zero', () => {
  // "Free" and "we have no rate for this" must not look the same on a total.
  const p = priceOf('some-model-nobody-priced', { inputTokens: 5000, outputTokens: 5000 }, 'x');
  assert.equal(p.usd, null);
  assert.equal(p.inputTokens, 5000, 'tokens are still reported');
});

test('cached tokens are a subset of input, not an addition', () => {
  // Billing them twice would overstate every cached turn.
  const all = priceOf('claude-opus-5', { inputTokens: 1_000_000, outputTokens: 0 }, 'metered');
  const cached = priceOf(
    'claude-opus-5',
    { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 1_000_000 },
    'metered',
  );
  assert.equal(all.usd, 5);
  assert.equal(cached.usd, 0.5, 'fully cached input bills at the cache rate, once');
});

test('subscription providers cost zero per token -- zero, not unpriced', () => {
  // Claude and GPT run on the owner's subscriptions through their CLIs, Kimi on
  // its prepaid key (2026-09-24). Their tokens are still counted.
  for (const provider of ['claude', 'gpt', 'kimi']) {
    const p = priceOf('claude-opus-5', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, provider);
    assert.equal(p.usd, 0, provider);
    assert.equal(p.inputTokens, 1_000_000, 'tokens still reported');
  }
  assert.equal(priceOf('deepseek-v4-pro', { inputTokens: 1_000_000, outputTokens: 0 }, 'deepseek').usd, 1.32, 'DeepSeek is billed per token');
});

test('DeepSeek cache hits bill at the cache-hit rate, not full input', () => {
  // Measured 2026-10-02: 98% of DeepSeek input in the scorecard was a cache
  // hit, yet every hit was priced as fresh input because the rate had no
  // `cached` entry.
  const p = priceOf('deepseek-v4-pro', { inputTokens: 1_000_000, outputTokens: 0, cachedTokens: 1_000_000 }, 'deepseek');
  assert.ok(Math.abs((p.usd ?? NaN) - 0.044) < 1e-9, `got ${p.usd}`);
});

test('anthropic usage counts cache reads as input', () => {
  const u = usageFrom('anthropic', {
    usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 400 },
  });
  assert.equal(u.inputTokens, 500, 'cache reads are input the vendor lists separately');
  assert.equal(u.cachedTokens, 400);
  assert.equal(u.outputTokens, 50);
});

test('gemini usage counts thinking tokens as output', () => {
  // Reasoning tokens are billed as output and reported apart; leaving them out
  // understates every thinking model.
  const u = usageFrom('gemini', {
    usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20, thoughtsTokenCount: 92 },
  });
  assert.equal(u.inputTokens, 200);
  assert.equal(u.outputTokens, 112);
});

test('openai-compatible usage reads its own spelling', () => {
  const u = usageFrom('openai-compat', {
    usage: { prompt_tokens: 300, completion_tokens: 80, prompt_tokens_details: { cached_tokens: 100 } },
  });
  assert.equal(u.inputTokens, 300);
  assert.equal(u.outputTokens, 80);
  assert.equal(u.cachedTokens, 100);
});

test('a response with no usage block reports zeros rather than throwing', () => {
  // A missing cost must never fail a turn that worked.
  for (const wire of ['anthropic', 'openai-compat', 'gemini'] as const) {
    const u = usageFrom(wire, {});
    assert.equal(u.inputTokens, 0);
    assert.equal(u.outputTokens, 0);
  }
});

test('a key-billed Gemini model (not a subscription provider) prices above zero', () => {
  // TODO -377: key-billed research/voice/tts goes through a provider id that is
  // NOT in SUBSCRIPTION_PROVIDERS, so it bills per token rather than reading free.
  const p = priceOf('gemini-3.8-flash', { inputTokens: 1_000_000, outputTokens: 0 }, 'google-key');
  assert.equal(p.usd, 0.75, '3.8 Flash input is $0.75/MTok');
});

test('the subscription provider "gemini" still prices at zero for the same model', () => {
  const p = priceOf('gemini-3.8-flash', { inputTokens: 1_000_000, outputTokens: 0 }, 'gemini');
  assert.equal(p.usd, 0, 'agy Gemini runs on the subscription');
});

test('the ledger totals per session and per provider', () => {
  const l = new Ledger();
  l.add('s1', priceOf('claude-opus-5', { inputTokens: 1_000_000, outputTokens: 0 }, 'metered'));
  l.add('s1', priceOf('k3', { inputTokens: 1_000_000, outputTokens: 0 }, 'metered-2'));
  l.add('s2', priceOf('claude-opus-5', { inputTokens: 1_000_000, outputTokens: 0 }, 'metered'));

  assert.equal(l.forSession('s1').usd, 5.6);
  assert.equal(l.forSession('s2').usd, 5);

  const s = l.summary();
  assert.equal(s.total.usd, 10.6);
  assert.equal(s.byProvider[0]?.id, 'metered', 'sorted by tokens used');
  assert.equal(s.byProvider[0]?.usd, 10);
});

test('unpriced turns are counted separately, so a total is never quietly short', () => {
  const l = new Ledger();
  l.add('s1', priceOf('claude-opus-5', { inputTokens: 1_000_000, outputTokens: 0 }, 'metered'));
  l.add('s1', priceOf('mystery-model', { inputTokens: 9_999_999, outputTokens: 9_999_999 }, 'x'));

  const s = l.forSession('s1');
  assert.equal(s.usd, 5, 'the unpriced turn adds nothing to the money');
  assert.equal(s.unpriced, 1, 'but it is visible as unpriced');
  assert.ok(s.input > 10_000_000, 'and its tokens still count');
});

test('an unknown session has a zero total rather than undefined', () => {
  assert.deepEqual(new Ledger().forSession('never-seen'), { usd: 0, input: 0, output: 0, unpriced: 0 });
});

// ------------------------------------------------------------------- NaN

test('a usage figure that is missing or not a number never produces NaN', () => {
  // Measured 2026-09-20, live: the header showed "NaN".
  //
  // A provider that omits a token count -- or reports it as a string, or as
  // null -- made the arithmetic below produce NaN rather than a price. The
  // `rate === undefined` branch does not catch it, because the rate was found
  // and the USAGE was bad.
  //
  // Reported as UNPRICED, which is the honest answer: we know the model but
  // not what it consumed, and that is the same situation as knowing the usage
  // but not the rate. Zero would be a lie that reads as free.
  for (const usage of [
    { inputTokens: 100, outputTokens: undefined },
    { inputTokens: undefined, outputTokens: 50 },
    { inputTokens: NaN, outputTokens: 50 },
    { inputTokens: 100, outputTokens: NaN },
    { inputTokens: '100', outputTokens: 50 },
    { inputTokens: null, outputTokens: 50 },
    { inputTokens: 100, outputTokens: 50, cachedTokens: NaN },
    { inputTokens: Infinity, outputTokens: 50 },
  ] as unknown as { inputTokens: number; outputTokens: number }[]) {
    const p = priceOf('claude-opus-5', usage, 'metered');
    assert.ok(
      p.usd === null || Number.isFinite(p.usd),
      `usd is a real number or null, never NaN: ${JSON.stringify(usage)} gave ${String(p.usd)}`,
    );
  }
});

test('ONE bad turn does not poison the whole session total', () => {
  // The worst part of the measured bug. `cur.usd += NaN` is NaN for the rest
  // of the process, so a session that had honestly spent $0.50 reported NaN
  // forever -- and `NaN > 0` is false, so every guard that checks for a
  // positive total silently stopped showing anything at all.
  const l = new Ledger();
  l.add('s1', priceOf('claude-opus-5', { inputTokens: 1_000_000, outputTokens: 0 }, 'metered'));
  assert.equal(l.forSession('s1').usd, 5);

  l.add('s1', priceOf('claude-opus-5', { inputTokens: 10, outputTokens: undefined } as never, 'metered'));

  const after = l.forSession('s1');
  assert.equal(after.usd, 5, 'the money from the good turn survives');
  assert.ok(Number.isFinite(after.input), `input is still a number, got ${after.input}`);
  assert.ok(Number.isFinite(after.output), `output is still a number, got ${after.output}`);
  assert.equal(after.unpriced, 1, 'and the bad turn is visible as unpriced rather than hidden');
});

test('a bad token count does not poison the token totals either', () => {
  // `cur.input += undefined` is NaN just as surely as the money, and it is
  // the figure someone checks when the money looks wrong.
  const l = new Ledger();
  l.add('s1', { provider: 'p', model: 'm', inputTokens: 100, outputTokens: 50, usd: 0.5 });
  l.add('s1', { provider: 'p', model: 'm', inputTokens: undefined, outputTokens: 50, usd: 0.5 } as never);

  const s = l.forSession('s1');
  assert.ok(Number.isFinite(s.input), `input stayed a number, got ${s.input}`);
  assert.ok(Number.isFinite(s.usd), `usd stayed a number, got ${s.usd}`);
  assert.equal(s.output, 100, 'the fields that WERE valid still added up');
});

test('a total is always formattable, which is what the header needs', () => {
  // The header calls toFixed on this. Anything that is not a finite number
  // reaches the screen as the literal text "NaN", which is what was reported.
  const l = new Ledger();
  for (const bad of [undefined, null, NaN, '7', Infinity]) {
    l.add('sx', { provider: 'p', model: 'm', inputTokens: bad, outputTokens: bad, usd: bad } as never);
  }

  const s = l.forSession('sx');
  assert.ok(Number.isFinite(s.usd), `usd: ${s.usd}`);
  assert.ok(Number.isFinite(s.input), `input: ${s.input}`);
  assert.ok(Number.isFinite(s.output), `output: ${s.output}`);
  assert.ok(!s.usd.toFixed(3).includes('NaN'), 'and it formats to something readable');
});

test('an OpenAI-shaped answer: Kimi\'s cache write, DeepSeek\'s cache hit and the reasoning inside the output', () => {
  // platform.kimi.ai/docs/api/chat, 2026-12-22.
  assert.deepEqual(
    usageFrom('openai-compat', { usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 250 }, completion_tokens_details: { reasoning_tokens: 150 } } }),
    { inputTokens: 1000, outputTokens: 200, cachedTokens: 700, cacheWriteTokens: 250, thinkingTokens: 150 },
  );
  // api-docs.deepseek.com/guides/kv_cache: the older spelling, when the details block is absent.
  assert.deepEqual(usageFrom('openai-compat', { usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 100 } }), { inputTokens: 1000, outputTokens: 200, cachedTokens: 900 });
  assert.deepEqual(usageFrom('openai-compat', { usage: { prompt_tokens: 10, completion_tokens: 2 } }), { inputTokens: 10, outputTokens: 2, cachedTokens: 0 });
});
