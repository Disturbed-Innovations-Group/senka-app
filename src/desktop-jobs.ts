/**
 * The desktop takes portable jobs from the board (docs/PLAN-cloud.md, F5).
 *
 * A question from the phone or an @senka review can run anywhere. While this
 * PC is present it gets first pick -- the board makes the cloud worker wait 60
 * seconds on a job any live desktop says it claims (claim_job) -- and runs it
 * with its own models, which are usually the stronger ones (Claude, Codex on
 * the owner's subscriptions). Same job code as the cloud worker (runJob), so a
 * result looks the same whoever ran it; the finished job then comes back as a
 * session through cloud-results.ts like any other.
 *
 * NO TOOLS: runAsk and runReview hand models an empty tool list, and the CLI
 * providers turn their own tools off when given none (claude `--tools ""`, no
 * MCP; codex `-s read-only`, shell disabled). A PR diff is someone else's text;
 * on this machine above all it must not be able to make a model act.
 *
 * One job at a time. A job is claimed only while this PC's heartbeat is fresh
 * -- the same "present" the board uses -- so a PC that lost the cloud does not
 * keep pulling work it cannot report.
 */

import { runJob, tick, type LoopBoard, type TickResult } from './cloud-worker.ts';
import type { Gateway } from './cloud-review.ts';
import type { Provider } from './providers.ts';

/** The kinds the desktop runs; the heartbeat advertises exactly these. */
export const DESKTOP_KINDS: readonly string[] = ['ask', 'pr_review', 'chat_reply'];
/** Preferred models, strongest first; at most MAX_MODELS of the available ones. */
const PREFERRED = ['claude', 'gpt', 'kimi', 'deepseek'];
const MAX_MODELS = 3;
/** A heartbeat older than this is not "present" (the board uses 3 minutes). */
const FRESH_MS = 150_000;

export interface DesktopJobsStatus {
  readonly jobs: number;
  readonly lastJobAt: string | null;
  readonly lastResult: string | null;
  readonly lastError: string | null;
  readonly running: boolean;
  /** Why this PC is not taking jobs right now (not present, no model), or null when it is. */
  readonly idle: string | null;
}

export interface DesktopJobsOptions {
  readonly board: LoopBoard;
  /** The presence's view: who this PC is on the board and when it last beat. */
  readonly presence: () => { readonly workerId: string | null; readonly lastBeatAt: string | null };
  readonly providers: () => readonly Provider[];
  readonly gateway: Gateway;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
}

/** The models a desktop job uses: preferred order, available ones only, at most three. */
export function pickModels(all: readonly Provider[]): Provider[] {
  const out: Provider[] = [];
  for (const id of PREFERRED) {
    const p = all.find((x) => x.id === id);
    if (p !== undefined) out.push(p);
    if (out.length === MAX_MODELS) break;
  }
  return out;
}

export class DesktopJobs {
  private readonly o: DesktopJobsOptions;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private stopping = new AbortController();
  private st = { jobs: 0, lastJobAt: null as string | null, lastResult: null as string | null, lastError: null as string | null, idle: null as string | null };

  constructor(o: DesktopJobsOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  status(): DesktopJobsStatus {
    return { ...this.st, running: this.busy };
  }

  private lastLogged: string | null = null;

  private fail(why: string): void {
    this.st.lastError = why;
    // Once per distinct reason: a claim that fails every 15 s is one line.
    if (why !== this.lastLogged) this.o.log?.(`desktop jobs: ${why}`);
    this.lastLogged = why;
  }

  /** One claim-run-finish, if this PC is present and free. Never throws. */
  async once(): Promise<TickResult | null> {
    if (this.busy || this.stopping.signal.aborted) return null;
    this.busy = true;
    try {
      // Inside the try: reading the providers can throw (a broken overlay),
      // and an exception from a timer callback would take the daemon down.
      const p = this.o.presence();
      if (p.workerId === null || p.lastBeatAt === null || this.now() - Date.parse(p.lastBeatAt) > FRESH_MS) {
        // A claim error from when it WAS present is not why it is idle now.
        this.st.idle = 'not taking cloud jobs: this PC is not present on the board (signed out, or no recent heartbeat)';
        this.st.lastError = null;
        return null;
      }
      const models = pickModels(this.o.providers());
      // Claiming with no model would only turn a job into a failure here that
      // the cloud could have answered. Nothing is claimed.
      if (models.length === 0) {
        this.st.idle = 'not taking cloud jobs: no model available on this PC';
        this.st.lastError = null;
        return null;
      }
      this.st.idle = null;
      const r = await tick({
        board: this.o.board,
        workerId: p.workerId,
        kinds: DESKTOP_KINDS,
        stop: this.stopping.signal,
        run: (job, signal) => runJob(job, signal, models, this.o.gateway),
        ...(this.o.log ? { log: this.o.log } : {}),
      });
      if (r.kind !== 'idle') {
        this.st.jobs++;
        this.st.lastJobAt = new Date(this.now()).toISOString();
        this.st.lastResult = r.kind === 'finished' ? `job ${r.jobId}: ${r.ok ? 'done' : 'failed'}${r.stored ? '' : ' (result not stored)'}` : `job ${r.jobId}: lost (${r.why})`;
        this.o.log?.(`desktop jobs: ${this.st.lastResult}`);
      }
      this.st.lastError = null;
      this.lastLogged = null;
      return r;
    } catch (e) {
      // A claim that failed (board unreachable, signed out): said in status
      // and the log, retried on the next pass.
      this.fail((e as Error).message);
      return null;
    } finally {
      this.busy = false;
    }
  }

  start(intervalMs = 15_000): void {
    if (this.timer !== null) return;
    this.stopping = new AbortController();
    this.timer = setInterval(() => void this.once(), intervalMs);
    this.timer.unref();
  }

  /** Stops claiming; a job in flight is finished as "worker stopping" by tick(). */
  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.stopping.abort();
  }
}
