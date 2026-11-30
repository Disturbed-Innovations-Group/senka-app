/**
 * Where a daemon start spends its time (TODO -194).
 *
 * Measured 2026-09-28: a restart took ~5 min instead of ~10 s -- node started
 * 16:36:41, the port opened 16:40:40 on ~3 s of CPU. Nothing in the launch log
 * carried a time, so the four minutes could not be placed: every phase before
 * `listen` ran silently. Each phase now says when it ended, how long it took,
 * and how long the start has taken so far, measured from PROCESS start (module
 * loading under `--experimental-strip-types` counts too).
 *
 * A phase past `slowMs` is flagged SLOW in its line, and the whole picture is
 * kept for `/api/status` (`startup`), so the next slow start is a reading, not
 * a guess.
 */

export interface StartupPhase {
  readonly phase: string;
  readonly ms: number;
}

export interface StartupReport {
  /** From process start to the last mark. */
  readonly totalMs: number;
  readonly slowest: StartupPhase | null;
  readonly phases: readonly StartupPhase[];
}

export class StartupClock {
  private readonly origin: number;
  private last: number;
  private readonly phases: StartupPhase[] = [];
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly slowMs: number;

  constructor(
    log: (line: string) => void,
    /** Wall-clock now, ms. */
    now: () => number = Date.now,
    /** Milliseconds this process had already lived when the clock was made. */
    uptimeMs: number = process.uptime() * 1000,
    slowMs = 5_000,
  ) {
    this.log = log;
    this.now = now;
    this.slowMs = slowMs;
    const t = now();
    this.origin = t - uptimeMs;
    this.last = this.origin;
  }

  /** A phase just ended: one timestamped line, and a row for status. */
  mark(phase: string): void {
    const t = this.now();
    const ms = Math.max(0, Math.round(t - this.last));
    this.last = t;
    this.phases.push({ phase, ms });
    const total = Math.round(t - this.origin);
    this.log(`startup ${new Date(t).toISOString()} +${ms}ms (${total}ms since process start): ${phase}${ms >= this.slowMs ? ' -- SLOW' : ''}`);
  }

  report(): StartupReport {
    let slowest: StartupPhase | null = null;
    for (const p of this.phases) if (slowest === null || p.ms > slowest.ms) slowest = p;
    return { totalMs: Math.round(this.last - this.origin), slowest, phases: [...this.phases] };
  }
}
