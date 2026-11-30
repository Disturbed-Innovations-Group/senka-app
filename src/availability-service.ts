/** HTTP-thread snapshots. All filesystem and sign-in work belongs to the worker. */
import { Worker } from 'node:worker_threads';
import { WorkerRpc } from './worker-rpc.ts';
import { commandCandidate, cliUnavailableWhy, cliCheckEnv } from './cli-command.ts';
import type { CliKind } from './cli-provider.ts';

export const LOGIN_REFUSAL_TTL_MS = 5 * 60_000;
/** A success is refreshed: switching Codex to API-key mode must not be trusted forever. */
export const LOGIN_SUCCESS_TTL_MS = 30 * 60_000;
/**
 * Billing guard: only a known subscription login may survive a slow check, for
 * at most this long. The old code refused Codex as soon as a check after the
 * 30 min TTL did not answer; this window is how long a switch to API-key mode
 * could go unnoticed while checks keep hanging, so it is kept short.
 */
export const LOGIN_STALE_CAP_MS = 2 * 60 * 60_000;
/** The same reason is logged at most this often; a new reason at once. */
const LOG_REPEAT_MS = 10 * 60_000;

/** Age of a timestamp; a clock that moved back counts as expired, never as forever fresh. */
function ageOf(at: number): number {
  const age = Date.now() - at;
  return age < 0 ? Number.POSITIVE_INFINITY : age;
}
const UNKNOWN_TTL_MS = 15_000;
/** How long the agy gate's profile preparation may take in the worker. */
export const AGY_PREPARE_DEADLINE_MS = 30_000;
const KINDS: readonly CliKind[] = ['claude', 'codex', 'agy', 'kimi', 'dsh'];
type Command = NonNullable<ReturnType<typeof commandCandidate>>;
export interface AvailabilitySnapshot {
  readonly state: 'ready' | 'unknown' | 'unavailable';
  readonly why: string;
  readonly checkedAt: number;
  readonly lastDefinitive?: { readonly ok: boolean; readonly why: string; readonly at: number };
  readonly models?: readonly string[];
}
export interface AvailabilityCheck {
  readonly kind: 'fresh' | 'stale' | 'unknown' | 'none';
  readonly ageMs?: number;
  readonly why?: string;
}
export interface CheckResult { state: AvailabilitySnapshot['state']; why: string; command?: Command; workerFailed?: boolean; models?: readonly string[] }
export interface AvailabilityInput { kind: CliKind; operation: 'check' | 'prepare'; env: NodeJS.ProcessEnv }
type Entry = { key: string; snapshot?: AvailabilitySnapshot; command?: Command; pending?: Promise<AvailabilitySnapshot>; streak: number; logged?: { why: string; at: number } };

export class AvailabilityService {
  private readonly rpc: WorkerRpc;
  private readonly entries = new Map<CliKind, Entry>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly options: { testCheckStallMs?: number; testCheckTimeoutMs?: number; testCheckFake?: boolean };
  constructor(options: { testCheckStallMs?: number; testCheckTimeoutMs?: number; testCheckFake?: boolean } = {}) {
    this.options = options;
    this.rpc = new WorkerRpc(() => new Worker(new URL('./availability-worker.ts', import.meta.url), { workerData: this.options }), { name: 'availability-worker' });
  }

  private entry(kind: CliKind): Entry {
    // Fixed-size configuration identity, no filesystem reads. Tests and settings
    // may change paths; an earlier binary's subscription verdict cannot follow it.
    const candidate = commandCandidate(kind);
    // CODEX_HOME holds codex's login mode; LOCALAPPDATA is the default agy home.
    const key = JSON.stringify([candidate, process.env['SENKA_AGY_HOME'], process.env['USERPROFILE'], process.env['HOME'], process.env['CODEX_HOME'], process.env['LOCALAPPDATA']]);
    let e = this.entries.get(kind);
    if (e?.key !== key) {
      e = { key, streak: 0 };
      if (candidate === null) e.snapshot = { state: 'unavailable', why: cliUnavailableWhy(kind), checkedAt: Date.now() };
      this.entries.set(kind, e);
    }
    return e;
  }

  /** O(1), disk-free; an expired snapshot starts one background refresh. */
  snapshot(kind: CliKind): AvailabilitySnapshot | undefined {
    const e = this.entry(kind);
    const s = e.snapshot;
    const ttl = s?.state === 'ready' ? LOGIN_SUCCESS_TTL_MS : s?.state === 'unavailable' ? LOGIN_REFUSAL_TTL_MS : UNKNOWN_TTL_MS;
    if (s === undefined || ageOf(s.checkedAt) >= ttl) {
      if (s !== undefined && s.state !== 'unknown' && commandCandidate(kind) !== null) {
        e.snapshot = { ...s, state: 'unknown', why: 'sign-in check refresh pending (machine busy) -- not a verdict' };
      }
      void this.refresh(kind);
    }
    return e.snapshot;
  }

  configured(kind: CliKind): boolean { return commandCandidate(kind) !== null; }

  command(kind: CliKind): Command | null { return this.entry(kind).command ?? null; }

  refresh(kind: CliKind): Promise<AvailabilitySnapshot> {
    const e = this.entry(kind);
    if (e.pending !== undefined) return e.pending;
    if (commandCandidate(kind) === null) return Promise.resolve(e.snapshot!);
    e.pending = this.rpc.request<CheckResult>({ kind, operation: 'check', env: cliCheckEnv() } satisfies AvailabilityInput, Date.now() + 70_000)
      // The WORKER failing is its own reason: not "the CLI did not answer", and
      // never followed by "maybe signed out" -- that would send the owner to a
      // terminal to sign in when the fault is in Senka.
      .catch((error: unknown): CheckResult => ({ state: 'unknown', why: `the availability worker failed, so ${kind}'s sign-in was not checked: ${String(error)}`, workerFailed: true }))
      .then((r): AvailabilitySnapshot => {
        const at = Date.now();
        // A check cut off by a shutdown is no answer at all: it must not replace
        // the snapshot ("worker failed" on the panel) nor count toward the streak.
        if (r.workerFailed === true && /availability-worker: closed$/.test(r.why)) {
          return e.snapshot ?? { state: 'unknown', why: r.why, checkedAt: at };
        }
        if (r.command !== undefined) e.command = r.command;
        let why = r.why;
        if (r.state === 'unknown') {
          e.streak++;
          if (e.streak >= 3 && r.workerFailed !== true && kind !== 'claude') {
            why += ` -- it has not answered ${e.streak} times in a row; if it is signed out, run \`${kind === 'codex' ? 'codex login' : kind}\` in a terminal and sign in`;
          }
        } else {
          e.streak = 0;
        }
        // One line per distinct reason, then at most every LOG_REPEAT_MS: a
        // 15 s re-check under load would otherwise bury the one real error.
        if (r.state !== 'ready' && (e.logged?.why !== why || ageOf(e.logged.at) >= LOG_REPEAT_MS)) {
          console.log(r.state === 'unavailable' ? `${kind} sign-in check: ${why}` : `cli-provider: ${why}`);
          e.logged = { why, at };
        }
        const lastDefinitive = r.state === 'unknown' ? e.snapshot?.lastDefinitive : { ok: r.state === 'ready', why, at };
        e.snapshot = { state: r.state, why, checkedAt: at, ...(r.models ? { models: r.models } : {}), ...(lastDefinitive === undefined ? {} : { lastDefinitive }) };
        return e.snapshot;
      }).finally(() => { delete e.pending; });
    return e.pending;
  }

  async beforeStep(kind: CliKind): Promise<AvailabilitySnapshot> {
    let s = this.snapshot(kind);
    if (s === undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        s = await Promise.race([this.refresh(kind), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 2_000); })]);
      } finally { clearTimeout(timer); }
    }
    return s ?? { state: 'unknown', why: 'sign-in check did not answer (machine busy) -- not a verdict', checkedAt: Date.now() };
  }

  usable(s: AvailabilitySnapshot): boolean {
    return s.state === 'ready' || (s.state === 'unknown' && s.lastDefinitive?.ok === true && ageOf(s.lastDefinitive.at) < LOGIN_STALE_CAP_MS);
  }

  /**
   * The refusal to show while a re-check is only slow: its last real answer was
   * "not signed in". Null when there is none. Without this a signed-out codex
   * read as "ready" on the panel while every step said "machine busy".
   */
  refusal(s: AvailabilitySnapshot): string | null {
    return s.state === 'unknown' && s.lastDefinitive?.ok === false ? s.lastDefinitive.why : null;
  }

  /**
   * No CLI of this kind this computer can use: none found, or its last real
   * answer was "not signed in" -- the installer puts Codex on every member's PC,
   * signed in or not, and such a Codex must not keep the team hub's away.
   */
  unusable(kind: CliKind): boolean {
    if (this.command(kind) === null) return true;
    const s = this.snapshot(kind);
    return s !== undefined && (s.state === 'unavailable' || this.refusal(s) !== null);
  }

  check(kind: CliKind): AvailabilityCheck {
    const s = this.snapshot(kind);
    if (s === undefined) return { kind: 'unknown', why: 'sign-in check pending' };
    const age = ageOf(s.lastDefinitive?.at ?? s.checkedAt);
    return { kind: s.state === 'unknown' ? this.usable(s) ? 'stale' : 'unknown' : 'fresh', ...(Number.isFinite(age) ? { ageMs: age } : {}), why: s.why };
  }

  /** `home`: a profile of its own instead of Senka's shared one (agy-live.ts). */
  prepareAgy(home?: string): Promise<string> {
    // Generous: it runs in the worker, so waiting costs the HTTP loop nothing,
    // while a failure costs the turn Gemini. Measured 2026-09-30 on the live
    // daemon: one fs.stat took 13 s -- a 2 s bound would have refused Gemini
    // under exactly the load that used to show it as unavailable.
    return this.rpc.request<string>({ kind: 'agy', operation: 'prepare', env: { ...cliCheckEnv(), ...(home !== undefined ? { SENKA_AGY_HOME: home } : {}) } } satisfies AvailabilityInput, Date.now() + AGY_PREPARE_DEADLINE_MS);
  }

  start(): void {
    if (this.timer !== undefined) return;
    for (const kind of KINDS) void this.refresh(kind);
    this.timer = setInterval(() => { for (const kind of KINDS) this.snapshot(kind); }, 10 * 60_000);
    this.timer.unref();
  }
  async close(): Promise<void> { clearInterval(this.timer); this.timer = undefined; await this.rpc.close(); }
  /** Ends a check in flight and its worker, and waits; the service stays usable (a daemon closing in a shared process). */
  shutdownWorker(): Promise<void> { return this.rpc.shutdownWorker(); }
}

export const cliAvailability = new AvailabilityService();
