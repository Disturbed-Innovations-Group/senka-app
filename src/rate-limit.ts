/**
 * A small per-actor rate limiter for routes that spend a metered API key.
 *
 * `/api/transcribe` has none of this -- it is one call the owner starts by
 * pressing the microphone, so the human IS the rate limit. `/api/speak` is
 * different: it can be triggered automatically, once per assistant turn, by
 * Conversation mode looping without anyone pressing anything. A daemon shared
 * by several named people (auth.ts) means one runaway tab -- a stuck loop
 * calling `/api/speak` every second -- must not be able to spend everyone
 * else's speech budget or hammer a paid vendor unbounded.
 *
 * A fixed window per actor, in memory, on purpose: this is not billing
 * enforcement (the vendor's own account limits are that), it is a seatbelt
 * against a client bug. Restarting the daemon resets it, which is fine --
 * the failure mode being defended against is "misbehaving right now", not
 * "misbehaved yesterday".
 */

export interface RateLimitConfig {
  readonly windowMs: number;
  readonly max: number;
}

interface Window {
  readonly startedAt: number;
  count: number;
}

export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  // Declared and assigned explicitly, NOT as a constructor parameter property:
  // Node's --experimental-strip-types only ERASES types and never emits code,
  // so `constructor(private readonly cfg: X)` throws
  // ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX at load time, while `tsc --noEmit` stays
  // green because tsc would have emitted the assignment (the same trap
  // documented on ProviderFailure in providers.ts).
  private readonly cfg: RateLimitConfig;

  constructor(cfg: RateLimitConfig) {
    this.cfg = cfg;
  }

  /**
   * Record one call for `actor` and say whether it may proceed.
   *
   * `retryAfterMs` is given on refusal so a route can answer 429 with a
   * `Retry-After` header rather than a bare "no" the client has to guess about.
   */
  allow(actor: string, now: number = Date.now()): { readonly ok: true } | { readonly ok: false; readonly retryAfterMs: number } {
    const w = this.windows.get(actor);
    if (w === undefined || now - w.startedAt >= this.cfg.windowMs) {
      this.windows.set(actor, { startedAt: now, count: 1 });
      return { ok: true };
    }
    if (w.count < this.cfg.max) {
      w.count++;
      return { ok: true };
    }
    return { ok: false, retryAfterMs: this.cfg.windowMs - (now - w.startedAt) };
  }

  /** For tests: forget every actor's window. */
  reset(): void {
    this.windows.clear();
  }
}
