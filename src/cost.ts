/**
 * What a turn cost.
 *
 * Every provider reports usage in its own shape and none of them report money,
 * so the price table lives here. It is the one thing in this repo that goes
 * stale on someone else's schedule: a rate changes at the vendor and nothing
 * here notices. So the numbers carry the date they were taken, and a model with
 * no entry reports tokens with a null cost rather than a confident zero --
 * "free" and "unpriced" must never look the same on a bill.
 */

export interface Usage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** Cached input, billed lower where the vendor supports it. */
  readonly cachedTokens?: number;
  /**
   * The part of inputTokens written INTO the prompt cache (Claude:
   * cache_creation_input_tokens). Measured, not priced: kept so the scorecard
   * can say how much of a turn's input a cache miss cost (docs/PLAN-effort.md
   * Faza 0/2 -- a change of effort is said to invalidate the cache).
   */
  readonly cacheWriteTokens?: number;
  /**
   * The part of outputTokens spent thinking, where the vendor reports it
   * separately (Claude: output_tokens_details.thinking_tokens). Already inside
   * outputTokens -- never added to it.
   */
  readonly thinkingTokens?: number;
}

export interface Priced extends Usage {
  readonly provider: string;
  readonly model: string;
  /** null when the model is not in the table -- not zero. */
  readonly usd: number | null;
}

interface Rate {
  /** USD per million tokens. */
  readonly input: number;
  readonly output: number;
  readonly cached?: number;
}

/** USD per million tokens, list price, taken 2026-09-19. */
const RATES: Readonly<Record<string, Rate>> = {
  'claude-opus-5': { input: 5, output: 25, cached: 0.5 },
  'claude-sonnet-5': { input: 3, output: 15, cached: 0.3 },
  // Added 2026-09-24 from the Anthropic API reference: frontier work and the
  // supervisor run on it. Cache reads $0.25/MTok per the same reference.
  'claude-fable-5-1': { input: 10, output: 50, cached: 0.25 },
  'gpt-5.2': { input: 1.25, output: 10, cached: 0.125 },
  // Re-taken 2026-10-18 from ai.google.dev/gemini-api/docs/pricing: 3.1 Pro
  // preview and 3.5 Flash are gone from the list (and from agy). Argon is
  // $2 / $10 (thinking included) / cache $0.10 until 2026-11-30, then $4 /
  // $20 / $0.20; 3.8 Flash $0.75 / $3.75 until 2026-12-31, then $1.50 / $7.50.
  // Through agy both run on the subscription and price at 0 (below); the
  // rates are for a key-billed call.
  'gemini-4-argon': { input: 2, output: 10, cached: 0.1 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75 },
  k3: { input: 0.6, output: 2.5 },
  // api-docs.deepseek.com/quick_start/pricing, taken 2026-11-02: the PEAK
  // rates. The cache rate matters: ~98% of DeepSeek input is a cache hit.
  // shortcut: off-peak (outside 01-04 and 06-10 UTC on weekdays) is half of
  // this, so a bill is overstated up to 2x; price by the call's hour if it matters.
  'deepseek-v4-pro': { input: 1.32, output: 3.96, cached: 0.044 },
};

export const RATES_TAKEN = '2026-09-19';

/**
 * A token count that can be used in arithmetic, or null.
 *
 * A provider that omits a count, sends it as a string, or reports null is not
 * a rare case -- it is what several of them do on an error turn. Without this
 * the multiplication below yields NaN, and NaN is not an error anyone sees:
 * `NaN > 0` is false, so every guard that checks for a positive figure goes
 * quiet, while the number reaches the screen as the literal text "NaN".
 *
 * Measured 2026-09-20, live in the header.
 */
function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/**
 * Providers the owner pays for by subscription, not per token (2026-09-24):
 * Claude, GPT and Gemini through their CLIs, Kimi through its prepaid coding
 * key. Their calls are recorded with their token counts and a price of zero --
 * zero here is a fact about the bill, not a missing rate, which is why these
 * are named rather than left unpriced.
 */
export const SUBSCRIPTION_PROVIDERS: ReadonlySet<string> = new Set(['claude', 'gpt', 'gemini', 'kimi']);

export function priceOf(model: string, usage: Usage, provider: string): Priced {
  if (SUBSCRIPTION_PROVIDERS.has(provider)) return { ...usage, provider, model, usd: 0 };
  const rate = RATES[model];
  if (rate === undefined) {
    return { ...usage, provider, model, usd: null };
  }

  // Bad usage reports as UNPRICED, exactly like a model with no rate. That is
  // the honest reading: we know the model but not what it consumed, which is
  // the same kind of not-knowing. Zero would be a lie that reads as free, and
  // those two must never look alike on a bill.
  const inTok = count(usage.inputTokens);
  const outTok = count(usage.outputTokens);
  if (inTok === null || outTok === null) {
    return { ...usage, provider, model, usd: null };
  }

  // A bad `cachedTokens` is treated as none rather than voiding the turn: it
  // is an optimisation detail, and the two counts that decide the price are
  // already known good.
  const cached = count(usage.cachedTokens) ?? 0;
  // Cached tokens are a SUBSET of input, not an addition; billing them twice
  // would overstate every cached turn.
  const fresh = Math.max(0, inTok - cached);

  const usd =
    (fresh * rate.input + cached * (rate.cached ?? rate.input) + outTok * rate.output) / 1_000_000;

  return { ...usage, provider, model, usd };
}

/** Running totals, per session and per provider. */
export class Ledger {
  private readonly bySession = new Map<string, { usd: number; input: number; output: number; unpriced: number }>();
  private readonly byProvider = new Map<string, { usd: number; input: number; output: number; unpriced: number }>();

  /**
   * `onAdd` sees every priced turn once, after it is counted here. It is how
   * the team report (cloud.ts) learns about a turn without a second call at
   * each of the places a turn is priced -- a place that forgot the second
   * call would under-report silently.
   */
  // A field assigned in the body, not a parameter property: strip-types emits
  // no code, so a parameter property throws at load while tsc stays green.
  private readonly onAdd: ((sessionId: string, p: Priced) => void) | undefined;

  constructor(onAdd?: (sessionId: string, p: Priced) => void) {
    this.onAdd = onAdd;
  }

  add(sessionId: string, p: Priced): void {
    this.count(sessionId, p);
    try {
      this.onAdd?.(sessionId, p);
    } catch (e) {
      // A reporting failure must never fail the turn that was just paid for --
      // but it must not vanish either, or the team report stops counting while
      // this ledger goes on. Logged once per distinct message.
      const why = e instanceof Error ? e.message : String(e);
      if (!this.reported.has(why)) {
        this.reported.add(why);
        console.error(`usage reporting failed (the turn itself is counted locally): ${why}`);
      }
    }
  }

  private readonly reported = new Set<string>();

  private count(sessionId: string, p: Priced): void {
    for (const [map, key] of [
      [this.bySession, sessionId],
      [this.byProvider, p.provider],
    ] as const) {
      const cur = map.get(key) ?? { usd: 0, input: 0, output: 0, unpriced: 0 };

      // Guarded here as well as in `priceOf`, because a running total is
      // POISONED PERMANENTLY by one bad addition: `cur.usd += NaN` stays NaN
      // for the life of the process, so a session that had honestly spent
      // $0.50 reports NaN forever -- and reports it silently, since every
      // `> 0` guard reads false.
      //
      // Not belt-and-braces. `add` is called with prices built elsewhere too,
      // and this is the one place a bad value becomes unrecoverable rather
      // than merely wrong once.
      cur.input += count(p.inputTokens) ?? 0;
      cur.output += count(p.outputTokens) ?? 0;
      // A turn on an unpriced model is counted separately rather than folded in
      // as zero, so a total is never quietly short.
      // `=== null` alone let NaN through into the money, because NaN is not
      // null. Anything that is not a finite number is counted as UNPRICED --
      // the same bucket a model with no rate goes into, and for the same
      // reason: a figure we do not have must not be added as zero.
      //
      // `count` also rejects negatives, which is right today -- nothing in
      // this repo produces a negative price, and a refund would be a separate
      // record rather than a negative usage. If one is ever added, this is
      // the line that has to know about it.
      const money = count(p.usd);
      if (money === null) cur.unpriced += 1;
      else cur.usd += money;
      map.set(key, cur);
    }
  }

  forSession(sessionId: string): { usd: number; input: number; output: number; unpriced: number } {
    return this.bySession.get(sessionId) ?? { usd: 0, input: 0, output: 0, unpriced: 0 };
  }

  summary(): {
    readonly total: { usd: number; input: number; output: number; unpriced: number };
    readonly byProvider: readonly { id: string; usd: number; input: number; output: number; unpriced: number }[];
    readonly ratesTaken: string;
  } {
    const total = { usd: 0, input: 0, output: 0, unpriced: 0 };
    const byProvider: { id: string; usd: number; input: number; output: number; unpriced: number }[] = [];
    for (const [id, v] of this.byProvider) {
      total.usd += v.usd;
      total.input += v.input;
      total.output += v.output;
      total.unpriced += v.unpriced;
      byProvider.push({ id, ...v });
    }
    // By tokens, not spend: subscription providers price at $0, so sorting by
    // money put the provider doing most of the work last.
    byProvider.sort((a, b) => b.input + b.output - (a.input + a.output));
    return { total, byProvider, ratesTaken: RATES_TAKEN };
  }
}

/**
 * Pull usage out of whatever the provider returned.
 *
 * Three vendors, three spellings, and the field names are not guessable -- they
 * were read off live responses. A response whose usage cannot be found reports
 * zeros rather than throwing: a missing cost must not fail a turn that worked.
 */
export function usageFrom(wire: 'anthropic' | 'openai-compat' | 'gemini', body: unknown): Usage {
  const b = body as Record<string, unknown>;

  if (wire === 'anthropic') {
    const u = (b['usage'] ?? {}) as Record<string, number>;
    return {
      inputTokens: (u['input_tokens'] ?? 0) + (u['cache_read_input_tokens'] ?? 0),
      outputTokens: u['output_tokens'] ?? 0,
      cachedTokens: u['cache_read_input_tokens'] ?? 0,
    };
  }

  if (wire === 'gemini') {
    const u = (b['usageMetadata'] ?? {}) as Record<string, number>;
    return {
      inputTokens: u['promptTokenCount'] ?? 0,
      // Reasoning tokens are billed as output and reported separately; leaving
      // them out understates every thinking model.
      outputTokens: (u['candidatesTokenCount'] ?? 0) + (u['thoughtsTokenCount'] ?? 0),
      cachedTokens: u['cachedContentTokenCount'] ?? 0,
    };
  }

  const u = (b['usage'] ?? {}) as Record<string, number | Record<string, number>>;
  const details = (u['prompt_tokens_details'] ?? {}) as Record<string, number>;
  const out = (u['completion_tokens_details'] ?? {}) as Record<string, number>;
  // Vendor docs, 2026-12-22: Kimi reports the cache write beside the read
  // (prompt_tokens_details.cache_write_tokens), DeepSeek spells the read
  // prompt_cache_hit_tokens as well, and both count reasoning inside
  // completion_tokens (completion_tokens_details.reasoning_tokens).
  const write = details['cache_write_tokens'] ?? 0;
  const thinking = out['reasoning_tokens'] ?? 0;
  return {
    inputTokens: (u['prompt_tokens'] as number) ?? 0,
    outputTokens: (u['completion_tokens'] as number) ?? 0,
    cachedTokens: details['cached_tokens'] ?? (u['prompt_cache_hit_tokens'] as number | undefined) ?? 0,
    ...(write > 0 ? { cacheWriteTokens: write } : {}),
    ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
  };
}
