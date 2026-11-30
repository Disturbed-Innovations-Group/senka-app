/**
 * The job board client (docs/PLAN-cloud.md, F1).
 *
 * The board itself lives in Senka Cloud (cloud/supabase/migrations/
 * 20261005090000_job_board.sql); every rule that matters -- one attempt at a
 * time, a lost lease is not a stopped worker, a job that needs the PC never
 * slips to the cloud -- is enforced THERE, where no client can talk its way
 * past it. This file only names the calls and keeps the desktop's presence
 * fresh, so the board knows whether the PC is on.
 *
 * Two parts:
 *
 *   - JobBoard: thin wrappers over Cloud.rpc, one per database function, with
 *     the argument checks the database would otherwise answer with a 400.
 *   - DesktopPresence: registers this PC as a worker once per sign-in and
 *     heartbeats every minute. Never throws and never stops the daemon; what
 *     went wrong stays in `status()` for the panel, because a presence that
 *     fails silently makes the board believe the PC is off -- and then the
 *     cloud takes jobs the desktop was about to run.
 */

import { hostname } from 'node:os';

import { CloudError } from './cloud.ts';

/** The part of Cloud this module needs; tests pass a fake. */
export interface BoardCloud {
  rpc<T = unknown>(name: string, args: Record<string, unknown>): Promise<T>;
  status(): Record<string, unknown>;
}

export type Prefers = 'desktop' | 'cloud' | 'any';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'interrupted' | 'expired' | 'cancelled';

/** Same rule as the `jobs.kind` check in the migration. */
const KIND = /^[a-z][a-z0-9_]{0,39}$/;

export function validKind(kind: string): boolean {
  return KIND.test(kind);
}

export interface Claimed {
  readonly jobId: string;
  readonly attemptId: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly leaseUntil: string;
}

export interface InboxRow {
  readonly id: string;
  readonly kind: string;
  readonly status: JobStatus;
  readonly prefers: Prefers;
  readonly payload: unknown;
  readonly result: unknown;
  readonly created_at: string;
  readonly updated_at: string;
  readonly finished_at: string | null;
  readonly worker_kind: 'desktop' | 'cloud' | null;
  readonly worker_label: string | null;
}

export interface WorkerRow {
  readonly id: string;
  readonly kind: 'desktop' | 'cloud';
  readonly label: string;
  readonly last_seen_at: string | null;
  readonly seconds_ago: number | null;
  readonly capabilities: unknown;
}

export class JobBoard {
  // A plain field, not a parameter property: node's strip-types refuses those.
  private readonly cloud: BoardCloud;

  constructor(cloud: BoardCloud) {
    this.cloud = cloud;
  }

  enqueue(kind: string, payload: unknown, opts: { prefers?: Prefers; dedupeKey?: string; deadlineS?: number } = {}): Promise<string> {
    if (!validKind(kind)) return Promise.reject(new Error(`job kind "${kind}" must be lowercase letters, digits and _ (max 40)`));
    return this.call(idOf, 'enqueue_job', {
      p_kind: kind,
      p_payload: payload ?? {},
      p_prefers: opts.prefers ?? 'any',
      p_dedupe_key: opts.dedupeKey ?? null,
      p_deadline_s: opts.deadlineS ?? 86_400,
    });
  }

  /**
   * Changes since a point, oldest first. To page, pass the LAST row's
   * updated_at AND id: one sweep stamps many jobs with the same moment.
   */
  async inbox(since?: string, limit = 100, afterId?: string): Promise<InboxRow[]> {
    const rows = await this.cloud.rpc<unknown>('job_inbox', {
      ...(since !== undefined ? { p_since: since } : {}),
      p_limit: limit,
      ...(afterId !== undefined ? { p_after_id: afterId } : {}),
    });
    return arrayOf<InboxRow>(rows, 'job_inbox');
  }

  async workers(): Promise<WorkerRow[]> {
    return arrayOf<WorkerRow>(await this.cloud.rpc<unknown>('my_workers', {}), 'my_workers');
  }

  /** The only way an interrupted job runs again. */
  forceRelease(jobId: string): Promise<boolean> {
    return this.call(boolOf, 'force_release', { p_job: jobId });
  }

  cancel(jobId: string): Promise<boolean> {
    return this.call(boolOf, 'cancel_job', { p_job: jobId });
  }

  async registerDesktop(label: string): Promise<string> {
    return idOf(await this.cloud.rpc<unknown>('register_desktop', { p_label: label }), 'register_desktop');
  }

  /** A one-day code the cloud worker's OWN account redeems with `enrol`. */
  createEnrolment(label: string): Promise<string> {
    return this.call(idOf, 'create_worker_enrolment', { p_label: label });
  }

  enrol(code: string): Promise<string> {
    return this.call(idOf, 'enrol_worker', { p_code: code });
  }

  heartbeat(workerId: string, capabilities?: Record<string, unknown>): Promise<string> {
    return this.call(idOf, 'worker_heartbeat', { p_worker: workerId, p_capabilities: capabilities ?? null });
  }

  async claim(workerId: string, kinds: readonly string[], leaseS = 300): Promise<Claimed | null> {
    const rows = arrayOf<{ job_id: string; attempt_id: string; kind: string; payload: unknown; lease_until: string }>(
      await this.cloud.rpc<unknown>('claim_job', { p_worker: workerId, p_kinds: kinds, p_lease_s: leaseS }),
      'claim_job',
    );
    const r = rows[0];
    return r === undefined ? null : { jobId: r.job_id, attemptId: r.attempt_id, kind: r.kind, payload: r.payload, leaseUntil: r.lease_until };
  }

  /** False: this attempt LOST the job. Stop and publish nothing. */
  extend(attemptId: string, leaseS = 300): Promise<boolean> {
    return this.call(boolOf, 'extend_lease', { p_attempt: attemptId, p_lease_s: leaseS });
  }

  /**
   * True: stored -- also on a retry after a lost answer, so retrying is safe.
   * False: the attempt had already lost the job; the result was NOT stored and
   * must not be published anywhere.
   */
  finish(attemptId: string, ok: boolean, result: unknown): Promise<boolean> {
    return this.call(boolOf, 'finish_attempt', { p_attempt: attemptId, p_ok: ok, p_result: result ?? {} });
  }

  /** Every call goes through a shape check: see arrayOf/idOf/boolOf below. */
  private async call<T>(check: (body: unknown, fn: string) => T, fn: string, args: Record<string, unknown>): Promise<T> {
    return check(await this.cloud.rpc<unknown>(fn, args), fn);
  }
}

/**
 * The board's answers, checked. A 200 whose body is not what the function
 * returns (a proxy page parsed to null) must fail loudly here, not as a
 * TypeError three calls later or as a "not your worker" on the next beat.
 */
function arrayOf<T>(body: unknown, fn: string): T[] {
  if (!Array.isArray(body)) throw new CloudError(`${fn}: the cloud answered with something that is not a list`, 502);
  return body as T[];
}

/**
 * A boolean answer, strictly. For extend/finish a falsy body read as false
 * would tell a worker it LOST the job -- and it would throw its work away.
 */
function boolOf(body: unknown, fn: string): boolean {
  if (typeof body !== 'boolean') throw new CloudError(`${fn}: the cloud answered without a yes or no`, 502);
  return body;
}

function idOf(body: unknown, fn: string): string {
  if (typeof body !== 'string' || body === '') throw new CloudError(`${fn}: the cloud answered without an id`, 502);
  return body;
}

/** What the panel shows about this PC's presence on the board. */
export interface PresenceStatus {
  readonly label: string;
  readonly workerId: string | null;
  readonly lastBeatAt: string | null;
  readonly lastError: string | null;
  /**
   * False: the cloud this Senka is signed in to has no job board yet (the
   * migration has not been released there). Not an error -- nothing is lost,
   * there is simply no board to be present on. Null until the first answer.
   */
  readonly installed: boolean | null;
  /**
   * The job kinds this PC takes. Empty: it is present but takes nothing yet,
   * and the board then holds no job back for it (claim_job reads the same
   * list from the heartbeat).
   */
  readonly claims: readonly string[];
}

/**
 * Keeps this PC "alive" on the board while the daemon runs.
 *
 * Registration is tied to the signed-in account: a sign-out or a different
 * sign-in drops the cached worker id, so a heartbeat is never sent as a
 * worker that belongs to someone else.
 */
export class DesktopPresence {
  private readonly board: JobBoard;
  private readonly cloud: BoardCloud;
  private readonly label: string;
  private readonly claimsOf: () => readonly string[];
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  private workerId: string | null = null;
  private workerOf: string | null = null;
  private lastBeatAt: string | null = null;
  private lastError: string | null = null;
  private installed: boolean | null = null;

  constructor(opts: {
    cloud: BoardCloud;
    label?: string;
    /** A list, or a function asked at every beat (claims only while able to run them). */
    claims?: readonly string[] | (() => readonly string[]);
    log?: (line: string) => void;
    now?: () => number;
  }) {
    this.cloud = opts.cloud;
    this.board = new JobBoard(opts.cloud);
    // The PC's name: it is what the owner recognises in "which workers are alive".
    this.label = (opts.label ?? hostname()).slice(0, 60) || 'desktop';
    // Nothing until the desktop claim loop exists (PLAN-cloud.md F5). A PC
    // that heartbeats while advertising kinds it never takes would hold `any`
    // jobs back from the cloud for nothing.
    const c = opts.claims ?? [];
    this.claimsOf = typeof c === 'function' ? c : () => c;
    this.log = opts.log ?? ((l) => console.warn(l));
    this.now = opts.now ?? Date.now;
  }

  status(): PresenceStatus {
    return {
      label: this.label,
      workerId: this.workerId,
      lastBeatAt: this.lastBeatAt,
      lastError: this.lastError,
      installed: this.installed,
      claims: this.safeClaims(),
    };
  }

  private claimsLogged: string | null = null;

  /** What this PC claims now; a function that throws claims nothing (and says so once per reason). */
  private safeClaims(): readonly string[] {
    try {
      const c = this.claimsOf();
      this.claimsLogged = null;
      return c;
    } catch (e) {
      const why = (e as Error).message;
      if (why !== this.claimsLogged) this.log(`job board: could not tell which jobs this PC takes, claiming none: ${why}`);
      this.claimsLogged = why;
      return [];
    }
  }

  /** Everything known about the last account's presence; none of it is true for the next. */
  private forget(): void {
    this.workerId = null;
    this.workerOf = null;
    this.lastBeatAt = null;
    this.lastError = null;
    this.installed = null;
  }

  /** One registration-if-needed plus one heartbeat. Never throws. */
  beat(): Promise<void> {
    if (this.running !== null) return this.running;
    this.running = this.beatOnce().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async beatOnce(): Promise<void> {
    const st = this.cloud.status();
    // `member`, not `signedIn`: an account on no team works locally and tells the board nothing (Cloud.isMember).
    const me = st['member'] === true && typeof st['userId'] === 'string' ? (st['userId'] as string) : null;
    if (me === null) {
      // Not signed in, or on no team: nothing to be present as. Not an error --
      // most Senkas run without the cloud -- but what was known belongs to whoever was.
      if (this.workerOf !== null || this.lastBeatAt !== null || this.lastError !== null) this.forget();
      return;
    }
    if (this.workerOf !== null && this.workerOf !== me) this.forget();
    try {
      if (this.workerId === null) {
        this.workerId = await this.board.registerDesktop(this.label);
        this.workerOf = me;
      }
      await this.board.heartbeat(this.workerId, { claims: this.safeClaims() });
      this.lastBeatAt = new Date(this.now()).toISOString();
      this.lastError = null;
      this.installed = true;
    } catch (e) {
      if (e instanceof CloudError && e.isUnavailable() && this.installed !== true && (await this.boardMissing())) {
        // The board's functions do not exist on this cloud yet. Said once in
        // the log, never shown as a red error: the PC is not "invisible",
        // there is no board to be visible on.
        if (this.installed !== false) this.log('job board: this cloud has no job board yet (migration not released); presence is off');
        this.installed = false;
        this.lastError = null;
        this.workerId = null;
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      const shown = `the cloud cannot see this PC as on: ${msg}`;
      // Said once per distinct reason, kept for the panel every time.
      if (shown !== this.lastError) this.log(`job board heartbeat failed: ${msg}`);
      this.lastError = shown;
      // A worker id that the board no longer accepts (deleted account,
      // different project) is re-registered on the next beat.
      if (/not your worker/i.test(msg)) this.workerId = null;
    }
  }

  /**
   * PostgREST answers 404 PGRST202 both for a function that does not exist
   * and for one called with argument names it does not have -- a renamed
   * parameter would look exactly like "not installed" and hide the PC from
   * the cloud in silence. `my_workers()` takes no arguments, so it cannot
   * mismatch: only when IT is missing too is the board really absent.
   */
  private async boardMissing(): Promise<boolean> {
    try {
      await this.board.workers();
      return false;
    } catch (e) {
      return e instanceof CloudError && e.isUnavailable();
    }
  }

  start(intervalMs = 60_000): void {
    if (this.timer !== null) return;
    void this.beat();
    this.timer = setInterval(() => void this.beat(), intervalMs);
    // A timer must never be what keeps a stopping daemon alive.
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
