/**
 * Where a turn's time goes before the model is called, and whether the
 * process itself was stuck while it went.
 *
 * Measured 2026-09-28 on the live daemon: Copilot turns sat 44 s to 5 min
 * between the route line and the first model step, while the model itself
 * answered in 15-30 s. The same preparation, run outside the daemon on the
 * same session, took under 100 ms. In those minutes a plain static-file
 * request answered in 3-20 s at low CPU -- the process was waiting, not
 * computing -- and nothing in the log said on what.
 *
 * Two instruments, both cheap enough to leave on:
 * - `StepClock`: named steps of one turn's preparation, printed as one line.
 * - `StallProbe`: once a second, how late a timer fires (the event loop) and
 *   how long one `stat` takes (the libuv pool every fs call queues on). The
 *   two tell apart "the loop is blocked" and "the loop is free but disk calls
 *   are stuck behind something" -- the fix for each is different.
 */
import { stat } from 'node:fs/promises';

/** Named steps of one piece of work, each measured from the previous one. */
export class StepClock {
  private last: number;
  private readonly started: number;
  private readonly steps: { name: string; ms: number }[] = [];
  private readonly now: () => number;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
    this.started = now();
    this.last = this.started;
  }

  mark(name: string): void {
    const t = this.now();
    this.steps.push({ name, ms: t - this.last });
    this.last = t;
  }

  /** "user 3 ms, context 40 ms, ... = 612 ms" */
  line(): string {
    const total = this.last - this.started;
    return `${this.steps.map((s) => `${s.name} ${Math.round(s.ms)} ms`).join(', ')} = ${Math.round(total)} ms`;
  }
}

export interface StallWorst {
  /** The latest a one-second timer fired in the window, in ms. */
  readonly loopLateMs: number;
  /** The slowest single `stat` in the window, in ms -- a stat still running counts at its age so far. */
  readonly fsMs: number;
  /** True when that slowest stat has not returned yet: the pool is stuck right now. */
  readonly fsPending: boolean;
}

/** Samples kept: ten minutes at one a second, enough for any one turn's preparation. */
const KEEP = 600;

export interface StallProbeOptions {
  /** A file that exists; only its metadata is read. */
  readonly file: string;
  readonly everyMs?: number;
  /** A sample above this is logged on its own line, when it happens. */
  readonly warnMs?: number;
  readonly log: (line: string) => void;
  readonly now?: () => number;
}

export class StallProbe {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /**
   * Timestamped samples, oldest first. A window per CALLER, not one shared
   * max that each turn resets: two turns preparing at once would otherwise
   * clear each other's figures, and the one reading second under-reports.
   */
  private readonly samples: { at: number; loop: number; fs: number }[] = [];
  /** When the stat now running began; null when none is. */
  private pendingSince: number | null = null;
  private readonly every: number;
  private readonly warn: number;
  private readonly now: () => number;
  private readonly opts: StallProbeOptions;

  constructor(opts: StallProbeOptions) {
    this.opts = opts;
    this.every = opts.everyMs ?? 1_000;
    this.warn = opts.warnMs ?? 2_000;
    this.now = opts.now ?? (() => performance.now());
  }

  start(): void {
    this.stopped = false;
    this.arm();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  /** The clock this probe reads, so a caller can mark the start of its window. */
  time(): number {
    return this.now();
  }

  /**
   * The worst since `since` (a `time()` reading). A stat still running is
   * counted at its age so far and flagged: during a stuck pool no sample
   * completes, and reporting only completed ones would print "0 ms" through
   * the very stall this exists to catch.
   */
  worstSince(since: number): StallWorst {
    let loop = 0;
    let fs = 0;
    for (const s of this.samples) {
      if (s.at < since) continue;
      loop = Math.max(loop, s.loop);
      fs = Math.max(fs, s.fs);
    }
    let fsPending = false;
    if (this.pendingSince !== null) {
      const age = this.now() - this.pendingSince;
      if (age > fs) {
        fs = age;
        fsPending = true;
      }
    }
    return { loopLateMs: Math.round(loop), fsMs: Math.round(fs), fsPending };
  }

  /** One sample, exposed for tests; never throws. */
  async sample(expectedAt: number): Promise<void> {
    const late = Math.max(0, this.now() - expectedAt);
    const t0 = this.now();
    this.pendingSince = t0;
    let fsWhy = '';
    try {
      await stat(this.opts.file);
    } catch (e) {
      // A missing file still measured the pool; said once in the warn line.
      fsWhy = ` (stat failed: ${e instanceof Error ? e.message : String(e)})`;
    }
    this.pendingSince = null;
    const fs = this.now() - t0;
    this.samples.push({ at: t0, loop: late, fs });
    if (this.samples.length > KEEP) this.samples.shift();
    if (late > this.warn || fs > this.warn) {
      this.opts.log(`stall-probe: event loop ${Math.round(late)} ms late, one fs.stat took ${Math.round(fs)} ms${fsWhy}`);
    }
  }

  private arm(): void {
    if (this.stopped) return;
    const expectedAt = this.now() + this.every;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.sample(expectedAt).finally(() => this.arm());
    }, this.every);
    // Never what keeps the process alive.
    this.timer.unref?.();
  }
}
