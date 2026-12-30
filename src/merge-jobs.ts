/**
 * Merges that finish without the owner.
 *
 * Measured 2026-09-27: a merge was a synchronous mq.ps1 call inside the HTTP
 * request (up to 5 minutes, button disabled, no list), and a conflict ended it
 * -- the same two compatible additions failed twice in one day and waited for
 * the owner both times. Now every merge -- the panel's button and a session's
 * `submit_merge` -- is a JOB written to disk before anything happens, run by
 * one worker per repository in the order it was asked for:
 *
 *   checking   where is the branch now, is it already in, would it conflict?
 *              (git merge-tree: no folder touched)
 *   merging    mq.ps1 lands it, under its machine-wide lock
 *   resolving  a conflict is resolved on a COPY of the branch, in a throwaway
 *              folder; a model edits files, the repo's proof must pass, a
 *              supervisor from another vendor reviews it; the copy then lands
 *              like any other (it already contains the target)
 *
 * The owner sees a job only when a PERSON is needed (`needs-owner`) -- two
 * changes that contradict each other, a lock only he may clear -- and then in
 * one sentence. A model or machine that is unavailable is `failed`, with the
 * reason, never dressed up as a decision for him. The session's own folder is
 * never written.
 *
 * This module holds the lifecycle and the order; every effect -- git, mq.ps1,
 * models, proof -- is injected, so the lifecycle is tested on its own.
 */

import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { limitWork, mergeWaitFile, waitedMs } from './proof-wait.ts';
import { SETUP_WAITING, type SetupReceipt } from './installer-proof.ts';
import { redactSecretsOnly } from './share-redact.ts';

export type JobState =
  | 'queued'
  | 'checking'
  | 'merging'
  | 'waiting-lock'
  | 'resolving'
  | 'merged'
  | 'already-merged'
  | 'needs-owner'
  | 'failed';

export const TERMINAL: ReadonlySet<JobState> = new Set(['merged', 'already-merged', 'needs-owner', 'failed']);

interface FixerDiagnostics {
  readonly report: string;
  readonly checksTail: string;
}

export interface MergeJob {
  readonly id: string;
  /** Repository identity (shared git dir): one worker, one order, per repository. */
  readonly repo: string;
  /** The repository's main checkout: where git runs when the session's folder is gone. */
  readonly root: string;
  /** The session's folder at submit time. Read from, never written to. */
  readonly where: string;
  readonly sessionId: string;
  readonly title: string;
  readonly branch: string;
  /**
   * The branch tip last checked. The job FOLLOWS the branch: every check reads
   * it again, so commits made while the job waited are checked before they
   * land, not landed unchecked under an old check.
   */
  readonly tip: string;
  readonly target: string;
  readonly state: JobState;
  /** What the side list says, in plain words. */
  readonly words: string;
  readonly at: string;
  readonly updatedAt: string;
  /** When it first left the queue -- the panel's progress counts from here. */
  readonly startedAt?: string;
  /** Fresh starts after the branch or the target moved under a landing. */
  readonly attempt: number;
  readonly files?: readonly string[];
  /** Why it stopped, for needs-owner / failed: one sentence. */
  readonly reason?: string;
  readonly fixerDiagnostics?: FixerDiagnostics;
  /** The branch that actually landed, when it was a resolved copy. */
  readonly landedAs?: string;
  /** What happened to the live daemon's folder after the merge. */
  readonly live?: string;
  /** Public Windows and macOS assets are verified separately from Git delivery. */
  readonly setup?: SetupReceipt;
  /** After a resolved copy landed: whether the session's branch was brought up to it. */
  readonly adopted?: string;
  /** What a cleanup could not remove -- reported, so a leftover is seen. */
  readonly leftover?: string;
  /** What this job ran into and handled on its own, in order -- the "problems on the way" of its final note. */
  readonly repairs?: readonly string[];
  /**
   * When the owner took it off the list (the row's ✕ or "Clear all"). Only a
   * finished job can carry it; the record stays on disk, the list skips it.
   */
  readonly dismissed?: string;
}

/** A resolution attempt's outcome. `cleanup` reports what it could not remove. */
export type Resolution =
  | {
      readonly ok: true;
      readonly branch: string;
      readonly cleanup: () => Promise<string | null>;
      /** A red fix: did a model change code (false = the checks simply passed on a fresh run)? */
      readonly edited?: boolean;
    }
  | {
      readonly ok: false;
      readonly why: string;
      /** A machine or model was unavailable -- not a decision for the owner. */
      readonly infra: boolean;
      /** A review item explicitly tagged [WORKER], to return to its author session. */
      readonly returnToSession?: string;
      readonly fixerDiagnostics?: FixerDiagnostics;
      readonly cleanup: () => Promise<string | null>;
    };

export interface MergeDeps {
  /** The branch's tip now. Throws when it does not resolve. */
  branchTip(job: MergeJob): Promise<string>;
  /** Is `tip` already contained in the job's target? Throws when git cannot say. */
  isAncestor(job: MergeJob, tip: string): Promise<boolean>;
  /**
   * Has every commit of `tip` already landed in the target as a copy (a
   * rebase or cherry-pick under another name)? Asked before merging, to say
   * "already merged" instead of handing a model a change to combine with
   * itself -- and by reconcileStopped, which says "(landed as a copy)" on the
   * row it clears, so the owner sees it was this reading and not a merge.
   * Never the proof after a merge: that stays isAncestor, so a copy cannot
   * make a merge that did nothing read as "merged".
   */
  landedAsCopy?(job: MergeJob, tip: string): Promise<boolean>;
  /**
   * Is the job's branch deleted -- git's "no such ref", not a git that failed?
   * Asked only by reconcileStopped, after branchTip threw. Absent = a throw
   * is never read as deleted, so a stopped row stays.
   */
  branchGone?(job: MergeJob): Promise<boolean>;
  /**
   * Is this job a PROMOTION -- a merge into a production branch, which takes
   * only what the integration branch already holds (mq.ps1 refuses anything
   * else, exit 40: "feature -> development -> main")? A promotion is never
   * resolved or fixed on a copy: the copy is a new commit, so by construction
   * it is not in the integration branch and mq refuses it. Measured
   * 2026-10-11, job 22affe7b: ship/plan-handoff -> main went red on a flaky
   * test, a fixer built `--resolved-22affe7b-11`, and mq refused it. Absent =
   * no job is a promotion.
   */
  promotion?(job: MergeJob): Promise<boolean>;
  /**
   * A promotion that conflicts only because the integration branch lags the
   * production branch (production holds copies from a partial ship that
   * integration never got back): merge production back into integration --
   * `runNow` runs that backmerge job inline, since this repository's queue is
   * serial and this job holds its turn -- and answer the ref to promote
   * instead. Null = not that case: the conflict is real and the owner is
   * asked, as before. Asked at most once per job, so it cannot loop.
   */
  healPromotion?(
    job: MergeJob,
    runNow: (id: string) => Promise<MergeJob | undefined>,
  ): Promise<{ readonly branch: string; readonly tip: string } | { readonly why: string } | null>;
  /**
   * Why this job must not land now, or null: the supervisor sent its
   * session's work back after the job was queued (TODO -351, review-gate.ts).
   * Asked right before every landing, so a job queued, retried or resumed
   * before the "no" stops as `needs-owner` instead of carrying the held work
   * in by following the branch. Throws when it cannot tell -- the job then
   * stops too, with that said. Absent = nothing is ever held.
   */
  held?(job: MergeJob): Promise<string | null>;
  /**
   * Why no job may start in this process, or null: the queue's own code moved
   * on disk and only a restart loads it (queue-guard.ts). The job stays
   * queued, untouched; the restart's recover() runs it on the new code.
   */
  waitForRestart?(): Promise<string | null>;
  /** Would merging `tip` into the target conflict? Read-only (merge-tree). */
  preCheck(job: MergeJob, tip: string): Promise<{ readonly clean: true } | { readonly clean: false; readonly files: readonly string[] }>;
  /**
   * Land `branch` into the job's target (mq.ps1). Its exit codes pass through
   * (0, 11, 12, 20, 21, 22, 40...); REFUSED means the daemon refused before
   * mq.ps1 ran, and the output says why. `force` re-runs a check mq already
   * holds a red verdict for on these exact inputs (mq's `-Force`); without it,
   * a second try is mq repeating its first answer, not a second run.
   */
  land(job: MergeJob, branch: string, opts?: { readonly force?: boolean }): Promise<{ readonly code: number; readonly output: string }>;
  /**
   * Who holds the repository's merge lock while this job waits for it (see
   * jobq.ts readLockHolder). Optional: without it the wait falls back to the
   * old 120-minute bound.
   */
  lockHolder?(job: MergeJob): Promise<{ readonly verdict: 'ok' | 'too-long' | 'dead' | 'human' | 'unreadable'; readonly words: string } | null>;
  /** Tell the owner at once (push) that a waiting merge sees a lock that is not fine. */
  alert?(job: MergeJob, text: string): void;
  /**
   * Resolve the conflict on a copy of the branch; `n` counts attempts.
   * `signal` trips at the job's deadline: the resolver must not start another
   * model round, proof or commit after that.
   */
  resolve(job: MergeJob, n: number, signal: AbortSignal): Promise<Resolution>;
  /** Deliver an explicit [WORKER] review item to the session that authored the branch. */
  returnToSession?(job: MergeJob, task: string): Promise<boolean>;
  /**
   * The merge was clean but the merged code fails its checks (mq.ps1 exit 30):
   * fix it on a copy of the branch with the target already merged in -- same
   * rules as `resolve` (proof must pass, another vendor reviews). Absent = no
   * fixer on this machine; the job then fails with mq's reason, as before.
   */
  fixRed?(job: MergeJob, n: number, red: RedIntegration, signal: AbortSignal, from: string): Promise<Resolution>;
  /** Remove anything a previous daemon left for this job. Returns what it could not. */
  cleanupLeftovers(job: MergeJob): Promise<string | null>;
  /** After a landed merge: move the live folder; its line goes on the job. */
  after(job: MergeJob): Promise<string | null | Pick<MergeJob, 'live' | 'setup'>>;
  /**
   * After a resolved copy `landed`: bring the job's branch up to it, so its
   * next merge does not meet the same conflict (merge-resolve.ts adoptLanded).
   * Called while the copy still exists. Absent = the branch is left as it was.
   */
  adoptLanded?(job: MergeJob, landed: string): Promise<string>;
  /** Wait before asking again for a held lock. Injected so tests do not sleep. */
  sleep(ms: number): Promise<void>;
  now(): Date;
  /**
   * Start a job's deadline clock; returns its cancel. Absent = setTimeout.
   * Injected so a test can trip the deadline at an exact step instead of
   * racing a wall-clock budget against a loaded disk (TODO -274).
   */
  deadlineTimer?(ms: number, onTrip: () => void): () => void;
}

/** What mq.ps1 said about a merge it refused because the merged code is red. */
export interface RedIntegration {
  /** code = the merged code fails; transient = the machine; no-room = no place in the line of checks, nothing ran; infra = could not even set up. */
  readonly kind: 'code' | 'transient' | 'no-room' | 'infra';
  /** Which check was red, as mq named it ('' when it did not say). */
  readonly phase: 'proof' | 'build' | 'provision' | '';
  /** Failed test files mq named (`| palo: a, b`), when it could. */
  readonly files: readonly string[];
  /** mq's own one-line reason (the line after INTEGRACIJA PADA / PRESKACEM). */
  readonly detail: string;
  /** The tail of mq's output, for the fixer and the owner. */
  readonly log: string;
}

/**
 * Read mq.ps1's exit-30 output (2026-10-06). Every rule reads mq's DETAIL line --
 * the one right after "INTEGRACIJA PADA (<phase>)" or "PRESKACEM:" -- never the
 * whole output, which also carries commit subjects and lock lines.
 *   transient : mq marked it "(transient", a proof hang, or a build that died of
 *               an access violation (0xC0000005 -- mq's own words: the machine)
 *   no-room   : mq marked it "(no room)" -- an hour first in the line of checks and
 *               nobody freed the room; not retried, the owner hears who holds it
 *   infra     : provision (an install that could not run), or nothing readable
 *   code      : a red proof or build, fresh or a cached verdict on the same inputs
 */
export function readRed(output: string): RedIntegration {
  const lines = output.split(/\r?\n/);
  const log = lines.slice(-60).join('\n').trim();
  const at = lines.findIndex((l) => /INTEGRACIJA PADA \(|PRESKACEM:.*vec pala integraciju/.test(l));
  const head = at >= 0 ? (lines[at] ?? '') : '';
  const detail = at >= 0 ? (lines.slice(at + 1).find((l) => l.trim() !== '') ?? '').trim() : '';
  const phaseM = /INTEGRACIJA PADA \((proof|build|provision)\)/.exec(head);
  const phase = (phaseM?.[1] ?? (at >= 0 ? 'proof' : '')) as RedIntegration['phase'];
  const files = (/\|\s*palo:\s*([^|]+)/.exec(detail)?.[1] ?? '')
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '');
  const base = { phase, files, detail, log };
  if (at < 0) return { kind: 'infra', ...base };
  if (phase === 'provision') return { kind: 'infra', ...base };
  if (/\(no room\)/i.test(detail)) return { kind: 'no-room', ...base };
  if (/\(transient|proof visi|0xC0000005|access violation/i.test(detail)) return { kind: 'transient', ...base };
  return { kind: 'code', ...base };
}

/** How the reason of a merge that got no place in the line of checks starts (the daemon tells the owner's phone by it). */
export const NO_ROOM_STOP = 'the checks got no room on this computer';

/** Fix rounds on a red merge before the owner is asked; attempt numbers sit apart from conflict ones. */
export const MAX_RED_FIXES = 2;
export const RED_FIX_BASE = 10;

/** `land` answered without running mq.ps1: the daemon refused (see output). */
export const REFUSED = -2;

/**
 * Ends a live line whose server code is not running yet. The next daemon to
 * start replaces it with when it did (noteRestarted) -- matched as this exact
 * marker, never as prose.
 */
export const RESTART_PENDING = '(restart pending)';

export const WORDS: Readonly<Record<JobState, string>> = {
  queued: 'waiting its turn',
  checking: 'checking what would change',
  merging: 'merging',
  'waiting-lock': 'another merge is running; waiting',
  resolving: 'combining overlapping changes',
  merged: 'merged',
  'already-merged': 'already merged',
  'needs-owner': 'needs you',
  failed: 'could not finish',
};

/** How long a LANDED merge stays on the side list, so "merged" is seen, not inferred. */
export const LANDED_SHOWN_MS = 24 * 3600_000;

/**
 * The jobs the side list shows, newest first: one per (repository, branch,
 * target) -- its newest -- and a landed one only for a day after it landed.
 *
 * The newest is picked BEFORE the age rule, never after. The other order hid
 * the day-old "already merged" that ended a branch's story and handed the
 * panel the older "failed" it had replaced, so work long in development sat
 * on the list as unmerged (measured 2026-10-04: Mic diktat, Profil na tabove
 * and Editor detalji all showed an exit-40 or lock failure from 2026-10-02,
 * each followed the same day by "already merged").
 *
 * A stopped job (needs-owner, failed) still stays until something newer for
 * its branch replaces it or the owner takes it off: its branch never landed,
 * and a weekend must not make that invisible.
 */
export function listedJobs(jobs: readonly MergeJob[], now: number): MergeJob[] {
  const seen = new Set<string>();
  const shown: MergeJob[] = [];
  for (const j of [...jobs].sort((a, b) => b.at.localeCompare(a.at))) {
    const key = `${j.repo}\u0000${j.branch}\u0000${j.target}`;
    if (seen.has(key)) continue;
    // Claimed even when it is not shown: a dismissed or aged-out newest job
    // still ends the branch's story, so no older job may stand in for it.
    seen.add(key);
    if (j.dismissed !== undefined) continue;
    if ((j.state === 'merged' || j.state === 'already-merged') && Date.parse(j.updatedAt) <= now - LANDED_SHOWN_MS) continue;
    shown.push(j);
  }
  return shown;
}

/**
 * How long a held lock is waited out before the job gives up and says so.
 * An orchestrated merge proves the merged tree for ~14 minutes (measured
 * 2026-10-02), so three branches ahead is already past half an hour.
 */
const LOCK_WAIT_MS = 120 * 60_000;
/** How often a held lock is looked at again while waiting. */
const LOCK_POLL_MS = 15_000;
/** The branch or target moved under a landing: fresh starts before stopping. */
const MAX_ATTEMPTS = 3;
/** How long a job waits for a busy machine or a moving branch before trying again. */
const QUIET_WAIT_MS = 60_000;
/** Machine hiccups retried before the job gives up (each after QUIET_WAIT_MS but the first). */
const MAX_TRANSIENT_RETRIES = 3;
/** No step may hold a repository's queue longer than this: the lock wait plus one orchestrated merge. */
export const JOB_DEADLINE_MS = 180 * 60_000;

/** Durable jobs: one JSON file each, replaced atomically on every change. */
export class MergeJobStore {
  private readonly dir: string;
  /** The last save of each job, so saves of one job run one after another. */
  private readonly saving = new Map<string, Promise<void>>();
  constructor(dir: string) {
    this.dir = dir;
  }

  /**
   * Saves of one job overlap: the deadline records "failed" while the cut-off
   * run may still be inside its own save. Measured 2026-10-05: both used one
   * `<id>.json.<pid>.tmp`, the first rename took it and the second failed with
   * ENOENT -- reported as "the merge worker stopped". So each save has a temp
   * name of its own, and saves of one job are chained in call order, so an
   * older state can never land after a newer one (the owner-file.ts device).
   * Await it: the chain below handles the returned promise's rejection, so a
   * caller that drops it would lose the error without any warning.
   */
  save(job: MergeJob): Promise<void> {
    const write = async (): Promise<void> => {
      await mkdir(this.dir, { recursive: true });
      const file = join(this.dir, `${job.id}.json`);
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(tmp, JSON.stringify(job, null, 1), 'utf8');
        await rename(tmp, file);
      } catch (e) {
        // Only the litter goes; the save's own error is what the caller gets.
        await rm(tmp, { force: true }).catch((e2: unknown) => console.error(`merge jobs: temp file ${tmp} left behind (${String(e2)})`));
        throw e;
      }
    };
    const prev = this.saving.get(job.id) ?? Promise.resolve();
    const next = prev.then(write, write);
    // Holds a settled promise either way: one failed save never blocks the next.
    const settled = next.catch(() => undefined);
    this.saving.set(job.id, settled);
    void settled.then(() => {
      if (this.saving.get(job.id) === settled) this.saving.delete(job.id);
    });
    return next;
  }

  /** Every job on disk. A file that does not parse is reported, not dropped silently. */
  async all(): Promise<{ readonly jobs: readonly MergeJob[]; readonly unreadable: readonly string[] }> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { jobs: [], unreadable: [] };
      throw e;
    }
    const jobs: MergeJob[] = [];
    const unreadable: string[] = [];
    for (const n of names.filter((x) => x.endsWith('.json'))) {
      try {
        jobs.push(JSON.parse(await readFile(join(this.dir, n), 'utf8')) as MergeJob);
      } catch (e) {
        unreadable.push(`${n}: ${String(e)}`);
      }
    }
    return { jobs, unreadable };
  }
}

/** What dismiss() answers. `busy`: the merge is still running (a 409, not a failure). */
export type DismissResult =
  | { readonly ok: true; readonly count: number }
  | { readonly ok: false; readonly error: string; readonly busy?: true };

export interface EnqueueRequest {
  readonly repo: string;
  readonly root: string;
  readonly where: string;
  readonly sessionId: string;
  readonly title: string;
  readonly branch: string;
  readonly tip: string;
  readonly target: string;
}

/**
 * The queue: enqueue returns at once, one worker per repository runs the jobs
 * in order, every transition is written before the step it announces.
 */
export class MergeQueue {
  private readonly jobs = new Map<string, MergeJob>();
  private readonly chains = new Map<string, Promise<void>>();
  /** Jobs cut off by the deadline: a step that wakes up later may not overwrite that. */
  private readonly abandoned = new Set<string>();
  private readonly store: MergeJobStore;
  private readonly deps: MergeDeps;
  /** Told about every change: the daemon pushes it to the panel. */
  private readonly onChange: (job: MergeJob) => void;
  private readonly deadlineMs: number;
  /** Jobs left queued for a restart (waitForRestart): they hold nothing, so they do not hold the restart. */
  private readonly parked = new Set<string>();
  /** Running jobs whose branch was submitted again with newer commits (TODO -1001). shortcut: memory only, a restart falls back to the plain bound. */
  private readonly resubmitted = new Set<string>();
  /** Serialises updates to finished jobs. */
  private dismissing: Promise<void> = Promise.resolve();

  constructor(store: MergeJobStore, deps: MergeDeps, onChange: (job: MergeJob) => void = () => undefined, deadlineMs = JOB_DEADLINE_MS) {
    this.store = store;
    this.deps = deps;
    this.onChange = onChange;
    this.deadlineMs = deadlineMs;
  }

  list(): readonly MergeJob[] {
    return [...this.jobs.values()].sort((a, b) => b.at.localeCompare(a.at));
  }

  get(id: string): MergeJob | undefined {
    return this.jobs.get(id);
  }

  /** Jobs not finished and not parked for a restart: what a restart must wait for. */
  moving(): number {
    return [...this.jobs.values()].filter((j) => !TERMINAL.has(j.state) && !this.parked.has(j.id)).length;
  }

  /**
   * One running job per (repository, branch): pressing Merge twice, or the
   * button and submit_merge together, is the same job -- and since the job
   * follows the branch, it merges whatever the branch holds by then.
   */
  async enqueue(req: EnqueueRequest): Promise<MergeJob> {
    const running = [...this.jobs.values()].find((j) => j.repo === req.repo && j.branch === req.branch && !TERMINAL.has(j.state));
    if (running !== undefined) {
      if (req.tip !== running.tip) this.resubmitted.add(running.id);
      return running;
    }
    const now = this.deps.now().toISOString();
    const job: MergeJob = { id: randomUUID(), ...req, state: 'queued', words: WORDS.queued, at: now, updatedAt: now, attempt: 0 };
    // Known in memory BEFORE the disk write: the check above and this line
    // run with no await between them, so a second press arriving while the
    // file is being written finds this job instead of making another.
    this.jobs.set(job.id, job);
    try {
      await this.put(job);
    } catch (e) {
      // Never scheduled, so it must not stay known: every later press would
      // find it "queued" and return it as a success, and nothing would run.
      this.jobs.delete(job.id);
      throw e;
    }
    this.schedule(job.id);
    return job;
  }

  /**
   * After a restart: jobs the old daemon did not finish start again from the
   * beginning. EVERY leftover is removed before ANY job runs -- a job running
   * while another's leftovers are being removed could meet them half-gone.
   * Every step re-reads git before acting, so starting over is safe: a job
   * that had in fact landed finds itself merged.
   */
  async recover(): Promise<{ readonly resumed: number; readonly unreadable: readonly string[]; readonly leftovers: readonly string[] }> {
    const { jobs, unreadable } = await this.store.all();
    const resume: MergeJob[] = [];
    const leftovers: string[] = [];
    for (const j of [...jobs].sort((a, b) => a.at.localeCompare(b.at))) {
      this.jobs.set(j.id, j);
      if (TERMINAL.has(j.state)) continue;
      const left = await this.deps.cleanupLeftovers(j).catch((e: unknown) => `cleanup failed: ${String(e)}`);
      if (left !== null) leftovers.push(`${j.id}: ${left}`);
      resume.push(j);
    }
    for (const j of resume) {
      await this.put({ ...j, state: 'queued', words: 'restarted; waiting its turn', updatedAt: this.deps.now().toISOString() });
      this.schedule(j.id);
    }
    return { resumed: resume.length, unreadable, leftovers };
  }

  /** Finish only the receipt for this exact public commit, including after recover(). */
  finishSetup(id: string, commit: string, ok: boolean, said: string): Promise<MergeJob | undefined> {
    const run = this.dismissing.then(() => {
      const job = this.jobs.get(id);
      if (job?.setup?.state !== 'pending' || job.setup.commit !== commit || !TERMINAL.has(job.state)) return undefined;
      const live = job.live?.includes(SETUP_WAITING)
        ? job.live.replace(SETUP_WAITING, () => said)
        : [job.live, said].filter(Boolean).join('; ');
      return this.put({ ...job, live, setup: { ...job.setup, state: ok ? 'confirmed' : 'failed' }, updatedAt: this.deps.now().toISOString() });
    });
    this.dismissing = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * A daemon that has just started is running the newest code on disk: every
   * merged job whose live line still says a restart is pending gets the end of
   * that sentence. Called once at startup, after recover().
   */
  async noteRestarted(at: Date): Promise<number> {
    let n = 0;
    const when = `${at.toISOString().slice(0, 10)} ${at.toTimeString().slice(0, 5)}`;
    for (const j of this.jobs.values()) {
      if (j.state !== 'merged' || j.live === undefined || !j.live.includes(RESTART_PENDING)) continue;
      // The marker, not the sentence around it: rewording the sentence must
      // not break this, and both "restarts itself" and "restart Senka" end here.
      await this.put({ ...j, live: j.live.replace(RESTART_PENDING, `— restarted ${when}, the new code is live`) });
      n++;
    }
    return n;
  }

  /**
   * Take a finished job off the list. Every older finished job of the same
   * branch into the same target goes with it: the list shows one row per
   * branch (its newest), so hiding only the newest would bring back the one
   * it had replaced. A job still running is refused -- it is not done.
   */
  dismiss(id: string): Promise<DismissResult> {
    // One at a time: a ✕ pressed while "Clear all" is still going would
    // otherwise walk the same older jobs at once, and each "N of M saved"
    // count would be about a list the other one was changing.
    const run = this.dismissing.then(() => this.dismissNow(id));
    this.dismissing = run.then(() => undefined, () => undefined);
    return run;
  }

  private async dismissNow(id: string): Promise<DismissResult> {
    const job = this.jobs.get(id);
    if (job === undefined) return { ok: false, error: 'unknown merge job' };
    if (!TERMINAL.has(job.state)) return { ok: false, busy: true, error: `that merge is ${job.words}; it can be removed once it finishes` };
    const now = this.deps.now().toISOString();
    const same = [...this.jobs.values()].filter(
      (j) => j.repo === job.repo && j.branch === job.branch && j.target === job.target && TERMINAL.has(j.state) && j.dismissed === undefined && j.at <= job.at,
    );
    let done = 0;
    for (const j of same) {
      // Not put(): that skips a job cut off at its deadline, so a ✕ on a
      // timed-out merge would answer "removed" and the row would come back.
      // Its guard is against a late WORKER write; this is the owner's.
      const next = { ...j, dismissed: now };
      try {
        await this.store.save(next);
      } catch (e) {
        return { ok: false, error: `could not remove it from the list (${done} of ${same.length} saved): ${String(e)}` };
      }
      this.jobs.set(next.id, next);
      this.onChange(next);
      done++;
    }
    return { ok: true, count: done };
  }

  /**
   * Stopped jobs whose work has since landed some other way: shown as landed,
   * not as "needs you".
   *
   * Measured 2026-10-14: ship/2026-10-14c and ship/all-441ecb71 (both tip
   * 441ecb71 -> main) stopped at 18:05 on a 23-file conflict. At 18:24 main
   * was recorded as an ancestor of development, and at 18:27 ship/all-d9ebac68
   * landed in main carrying 441ecb71. Git had the answer from then on, but a
   * stopped job is never read again -- only a run re-reads git -- so both rows
   * kept "needs you" and "try again" for work already live. replacedBy() could
   * not see it: other branch names, other sessions.
   *
   * Only the newest job of each (repository, branch, target) is looked at, the
   * one the list shows. It is cleared only when git says so for BOTH the tip it
   * stopped on and the branch's tip now: commits made after the stop are work
   * that has not landed, and they keep the row. A branch that no longer
   * resolves (swept after landing) is judged by the stopped tip alone. A git
   * that cannot answer leaves the row as it is and is reported.
   *
   * Git is read OUTSIDE the dismiss chain -- several calls per job, each with
   * git's own timeout, must not hold up a ✕ -- and only the compare-and-save of
   * one job runs inside it, so a ✕ pressed meanwhile is never written over.
   */
  async reconcileStopped(repo?: string): Promise<{ readonly cleared: readonly string[]; readonly unread: readonly string[] }> {
    const cleared: string[] = [];
    const unread: string[] = [];
    const said = (j: MergeJob, what: string) => unread.push(`${j.id} (${j.branch} -> ${j.target}): ${what}`);
    for (const j of listedJobs(this.list(), this.deps.now().getTime())) {
      if (j.state !== 'needs-owner' && j.state !== 'failed') continue;
      if (repo !== undefined && j.repo !== repo) continue;
      // A deadline verdict shown but not yet on disk: its late save still sets
      // memory unconditionally, and would put "failed" back over this.
      if (j.reason?.includes('(not saved to disk:') === true) continue;
      let how: 'merge' | 'copy' | null;
      try {
        how = await this.landedSince(j);
      } catch (e) {
        said(j, String((e as Error).message ?? e));
        continue;
      }
      if (how === null) continue;
      const run = this.dismissing.then(() => this.clearLanded(j, how));
      this.dismissing = run.then(() => undefined, () => undefined);
      const r = await run.catch((e: unknown) => `landed, but the record was not saved: ${String(e)}`);
      if (r === true) cleared.push(j.id);
      else if (typeof r === 'string') said(j, r);
    }
    return { cleared, unread };
  }

  /** One stopped job to already-merged, unless it changed while git was asked. True when written. */
  private async clearLanded(j: MergeJob, how: 'merge' | 'copy'): Promise<boolean | string> {
    // Changed meanwhile (dismissed, a retry's verdict): that job's story moved
    // on, and the reading is about the one before it.
    if (this.jobs.get(j.id) !== j) return false;
    // The conflict's files go: on a landed row they would read as still open.
    const { files: _conflicted, ...rest } = j;
    const next: MergeJob = {
      ...rest,
      state: 'already-merged',
      words: `already in ${j.target}${how === 'copy' ? ' (landed as a copy)' : ''} -- it landed after this stopped`,
      reason: `before it landed: ${j.reason ?? j.words}`,
      updatedAt: this.deps.now().toISOString(),
    };
    // Not put(): that skips a job cut off at its deadline, and its guard is
    // against that job's late WORKER writes, not this reading of git.
    await this.store.save(next);
    this.jobs.set(next.id, next);
    try {
      this.onChange(next);
    } catch (e) {
      // Saved and in memory: the panel catches up on its next poll. One bad
      // listener must not end the sweep for every other row.
      return `cleared, but the panel was not told: ${String(e)}`;
    }
    return true;
  }

  /** How `job`'s work is in its target now, or null while any of it is not. Throws when git cannot say. */
  private async landedSince(job: MergeJob): Promise<'merge' | 'copy' | null> {
    const inTarget = async (tip: string): Promise<'merge' | 'copy' | null> => {
      if (await this.deps.isAncestor(job, tip)) return 'merge';
      if (this.deps.landedAsCopy !== undefined && (await this.deps.landedAsCopy(job, tip))) return 'copy';
      return null;
    };
    const stopped = await inTarget(job.tip);
    if (stopped === null) return null;
    let now: string | null;
    try {
      now = await this.deps.branchTip(job);
    } catch (e) {
      // Deleted: a landed branch gets swept, and what it stopped on is all
      // there is to judge. Anything else is git failing -- said, never read as
      // "nothing left": the branch may hold commits made after the stop.
      if (this.deps.branchGone === undefined || !(await this.deps.branchGone(job))) throw e;
      now = null;
    }
    if (now === null || now === job.tip) return stopped;
    const later = await inTarget(now);
    if (later === null) return null;
    return stopped === 'copy' || later === 'copy' ? 'copy' : 'merge';
  }

  /** Resolves when every job queued so far in `repo` has finished. For tests and shutdown. */
  idle(repo: string): Promise<void> {
    return this.chains.get(repo) ?? Promise.resolve();
  }

  private schedule(id: string): void {
    const job = this.jobs.get(id);
    if (job === undefined) return;
    const prev = this.chains.get(job.repo) ?? Promise.resolve();
    const next = prev.then(() => this.runWithDeadline(id));
    this.chains.set(job.repo, next);
  }

  /**
   * One job, bounded: a hung step (an install that never exits, a model that
   * never answers) would otherwise hold every later merge of the repository.
   */
  private async runWithDeadline(id: string): Promise<void> {
    let cancelDeadline: () => void = () => undefined;
    // Trips at the deadline. The cut-off run may still be awake inside a step;
    // it checks this before every step with an effect (a model round, a proof,
    // a commit, mq.ps1), so a job published as failed can never land later.
    const stop = new AbortController();
    // Waiting its turn among the checks is not time the merge took (owner, 2026-12-14).
    const waitFile = mergeWaitFile(id);
    const startClock =
      this.deps.deadlineTimer ??
      ((ms: number, onTrip: () => void) => limitWork(ms, waitFile, onTrip));
    // A restart resumes a durable job, not its budget: startedAt survives
    // recover(), so subtract the time already spent before giving it the rest.
    // Otherwise each daemon restart grants another full deadline and one stuck
    // merge can hold every later merge and Ship it job indefinitely.
    const startedAt = this.jobs.get(id)?.startedAt;
    const startedMs = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
    const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, this.deps.now().getTime() - startedMs - waitedMs(waitFile)) : 0;
    const remainingMs = Math.max(0, this.deadlineMs - elapsedMs);
    const deadline = new Promise<'late'>((res) => (cancelDeadline = startClock(remainingMs, () => res('late'))));
    try {
      const r = await Promise.race([
        this.run(id, stop.signal).then(
          () => 'done' as const,
          (e: unknown) => {
            // Past the deadline nobody awaits this run any more; its error is said here.
            if (stop.signal.aborted) console.error(`merge ${id}: the cut-off run failed after its deadline: ${String(e)}`);
            throw e;
          },
        ),
        deadline,
      ]);
      if (r === 'late') {
        stop.abort();
        // From here the cut-off run's writes are dropped (put() checks this).
        // Set BEFORE the verdict: a run still awake could otherwise put() a
        // state after the verdict, chained behind it, and replace it.
        this.abandoned.add(id);
        const j = this.jobs.get(id);
        if (j !== undefined && !TERMINAL.has(j.state)) {
          // The verdict comes from git, not from the timer: an orchestrated
          // merge may have landed in its last minutes. Measured before saying
          // "failed"; a git that cannot answer is said as such.
          // Bounded: a git that hangs here would hang the deadline itself.
          let checkTimer: ReturnType<typeof setTimeout> | undefined;
          const landed = await Promise.race([
            this.deps.isAncestor(j, j.tip).catch(() => null),
            new Promise<null>((res) => (checkTimer = setTimeout(() => res(null), Math.min(30_000, this.deadlineMs)))),
          ]).finally(() => clearTimeout(checkTimer));
          const minutes = Math.round(this.deadlineMs / 60_000);
          const verdict: MergeJob =
            landed === true
              ? { ...j, state: 'merged', words: `merged into ${j.target} (found landed after the ${minutes}-minute limit)`, updatedAt: this.deps.now().toISOString() }
              : {
                  ...j,
                  state: 'failed',
                  words: WORDS.failed,
                  reason: `a step took longer than ${minutes} minutes (last: ${j.words}); the queue moved on${landed === null ? '; whether it landed could not be checked' : ''}`,
                  updatedAt: this.deps.now().toISOString(),
                };
          // Bounded too: saves of one job wait for each other, and the cut-off
          // run may be stuck inside its own save of this job. A verdict that
          // cannot be saved is still shown and logged, and the queue moves on.
          // Straight to the store, not put(): the job is already abandoned, so
          // put() would skip it -- that skip is what keeps the cut-off run's
          // own late writes from landing over this verdict.
          let saveTimer: ReturnType<typeof setTimeout> | undefined;
          let timedOut = false;
          const saved = await Promise.race([
            this.store.save(verdict).then(
              () => {
                // The log already says "was not saved" when the bound won first.
                if (timedOut) console.error(`merge ${id}: the deadline verdict (${verdict.state}) was saved late after all`);
                this.jobs.set(id, verdict);
                this.onChange(verdict);
                return null;
              },
              (e: unknown) => {
                // Past the bound below nobody awaits this any more: said here,
                // and on the row -- the disk still holds the cut-off run's state,
                // so a restart would run this merge again.
                if (timedOut) {
                  console.error(`merge ${id}: the late save of the deadline verdict (${verdict.state}) failed: ${String(e)}`);
                  const shown: MergeJob = { ...verdict, reason: `${verdict.reason ?? verdict.words} (not saved to disk: ${String(e)}; a restart would run this merge again)` };
                  this.jobs.set(id, shown);
                  this.onChange(shown);
                }
                return String(e);
              },
            ),
            new Promise<string>(
              (res) =>
                (saveTimer = setTimeout(() => {
                  timedOut = true;
                  res(`the save did not finish in ${Math.min(30_000, this.deadlineMs)} ms`);
                }, Math.min(30_000, this.deadlineMs))),
            ),
          ]).finally(() => clearTimeout(saveTimer));
          if (saved !== null) {
            console.error(`merge ${id}: the deadline verdict (${verdict.state}) was not saved: ${saved}`);
            const shown: MergeJob = { ...verdict, reason: `${verdict.reason ?? verdict.words} (not saved to disk: ${saved})` };
            this.jobs.set(id, shown);
            this.onChange(shown);
          }
        }
      }
    } catch (e) {
      // The worker itself failed (a bug, or git vanished mid-step): the job
      // says so instead of sitting in a running state forever.
      const j = this.jobs.get(id);
      if (j !== undefined && !TERMINAL.has(j.state)) {
        await this.set(j, 'failed', { reason: `the merge worker stopped: ${String(e)}` }).catch((e2: unknown) => {
          console.error(`merge ${id}: could not record its failure (${String(e2)}); original error: ${String(e)}`);
        });
      }
    } finally {
      cancelDeadline();
    }
  }

  private async put(job: MergeJob): Promise<MergeJob> {
    if (this.abandoned.has(job.id)) return this.jobs.get(job.id) ?? job;
    await this.store.save(job);
    // Cut off while this save was in flight: the deadline's verdict owns the
    // job now. Without this second look a step's late "checking" replaced a
    // verdict that could only be shown, not saved (measured 2026-10-06).
    if (this.abandoned.has(job.id)) return this.jobs.get(job.id) ?? job;
    this.jobs.set(job.id, job);
    this.onChange(job);
    return job;
  }

  private set(job: MergeJob, state: JobState, extra: Partial<MergeJob> = {}, words?: string): Promise<MergeJob> {
    // A resolving step, or a queued one with its own words (a retry), is a problem met on the way.
    const seen = job.repairs ?? [];
    const repair = words !== undefined && (state === 'resolving' || state === 'queued') && !seen.includes(words) && seen.length < 8;
    const repairs = repair ? { repairs: [...seen, words] } : {};
    return this.put({ ...job, ...extra, ...repairs, state, words: words ?? WORDS[state], updatedAt: this.deps.now().toISOString() });
  }

  private async afterLanding(job: MergeJob): Promise<Pick<MergeJob, 'live' | 'setup'>> {
    const result = await this.deps.after(job).catch((e: unknown) => `live folder NOT moved: ${String(e)}`);
    return result === null ? {} : typeof result === 'string' ? { live: result } : result;
  }

  private async run(id: string, signal: AbortSignal): Promise<void> {
    let job = this.jobs.get(id);
    if (job === undefined || TERMINAL.has(job.state)) return;
    const wait = this.deps.waitForRestart === undefined ? null : await this.deps.waitForRestart();
    if (wait !== null) {
      this.parked.add(id);
      await this.set(job, 'queued', {}, `waiting for Senka to restart: ${wait}`);
      return;
    }
    this.parked.delete(id);
    let landing = job.branch;
    let resolution: Resolution | null = null;
    let lockWaited = 0;
    let retriedDead = false;
    let unreadableFor = 0;
    /** Lock states already announced for this job: one push per kind. */
    const alerted = new Set<string>();
    let lastKind = '';
    let sameReadings = 0;
    let redFixes = 0;
    let redEdits = 0;
    let transientRetries = 0;
    let ioRetries = 0;
    let promotionReruns = 0;
    /** The ref a healed promotion lands instead of its own (healPromotion), once. */
    let healedTo: string | null = null;
    let healTried = false;
    /** The next landing re-runs the check mq holds a red verdict for (a promotion's one rerun). */
    let forceNext = false;
    /**
     * A terminal state is published only after the throwaway folder is gone,
     * with whatever could not be removed on the job: whoever reads "done" must
     * never find a folder still standing (measured 2026-09-27 in this queue's
     * own test -- a reader saw the folder between `needs-owner` and cleanup).
     */
    const end = async (j: MergeJob, state: JobState, extra: Partial<MergeJob> = {}, words?: string): Promise<void> => {
      const r = resolution;
      resolution = null;
      const left = r === null ? null : await r.cleanup().catch((e: unknown) => `cleanup failed: ${String(e)}`);
      await this.set(j, state, left !== null ? { ...extra, leftover: left } : extra, words);
    };
    const stopResolution = async (j: MergeJob, r: Extract<Resolution, { readonly ok: false }>): Promise<void> => {
      const diagnostics = r.fixerDiagnostics;
      const extra = diagnostics === undefined ? {} : {
        fixerDiagnostics: {
          report: redactSecretsOnly(diagnostics.report).text.slice(0, 4_000),
          checksTail: redactSecretsOnly(diagnostics.checksTail).text.slice(-10_000),
        },
      };
      const sendBack = this.deps.returnToSession;
      const returned =
        r.returnToSession !== undefined &&
        sendBack !== undefined &&
        (await sendBack(j, r.returnToSession).catch((e: unknown) => {
          console.error(`merge ${j.id}: could not return the review item to session ${j.sessionId}: ${String(e)}`);
          return false;
        }));
      if (returned) {
        await end(j, 'failed', { ...extra, reason: `returned to the author session: ${r.why}` }, 'returned to author session');
        return;
      }
      if (!r.infra) return toAuthor(j, r.why, extra);
      await end(j, 'failed', { ...extra, reason: r.why });
    };
    // A stop that is code, not machine, is the author session's to fix (owner, 2026-11-16:
    // "ne smeš da uznemiriš juzera"); the owner is asked only when no session can take it.
    const toAuthor = async (j: MergeJob, why: string, extra: Partial<MergeJob> = {}): Promise<void> => {
      const sendBack = this.deps.returnToSession;
      const task = `${j.branch} → ${j.target} stopped: ${why}\nFix what is named on this session's branch, prove it, commit the named files and submit_merge (into the integration branch); the queue takes it from there.`;
      const returned = sendBack !== undefined && (await sendBack(j, task).catch(() => false));
      if (returned) await end(j, 'failed', { ...extra, reason: `returned to the author session: ${why}` }, 'returned to author session');
      else await end(j, 'needs-owner', { ...extra, reason: why });
    };
    try {
      // A failed answer counts as a promotion: the cost is one stop for the
      // owner instead of an automatic fix, never a copy mq would refuse.
      let unread: string | null = null;
      const { id: jobId, target } = job;
      const promotion = this.deps.promotion;
      const promoting = promotion === undefined
        ? false
        : await Promise.resolve()
            .then(() => promotion(job as MergeJob))
            .catch((e: unknown) => {
              unread = e instanceof Error ? e.message : String(e);
              console.error(`merge ${jobId}: could not tell whether ${target} is a promotion target: ${unread}`);
              return true;
            });
      // What the owner is told when a promotion stops: the way through the
      // integration branch -- unless that was never established, which is said.
      const throughIntegration = unread === null
        ? `${target} takes only what the integration branch already holds, so the fix goes into the integration branch first, then ship again`
        : `stopped instead of fixing automatically, because whether ${target} is the integration branch could not be read (${unread}); ship again, or merge by hand`;
      for (;;) {
        job = await this.set(job, 'checking', job.startedAt === undefined ? { startedAt: this.deps.now().toISOString() } : {});
        let tip: string;
        try {
          tip = await this.deps.branchTip(job);
        } catch (e) {
          await end(job, 'failed', { reason: `${job.branch} could not be read: ${String((e as Error).message ?? e)}` });
          return;
        }
        if (tip !== job.tip) job = await this.set(job, 'checking', { tip });
        // A promotion a restart cut off after mq landed it comes back here, its push to
        // GitHub still owed (2026-11-24, job 69318bd8: main ahead of origin/main, rail "čeka Ship it").
        // A push of what origin already holds changes nothing.
        const owed = (j: MergeJob) => promoting ? this.afterLanding(j) : {};
        if (await this.deps.isAncestor(job, tip)) {
          await end(job, 'already-merged', await owed(job), `already in ${job.target}`);
          return;
        }
        // A backmerge exists to make production's tip an ANCESTOR of integration; a copy of
        // its commits does not do that, and the next promotion conflicts again (2026-11-14).
        if (!job.branch.startsWith('backmerge/') && this.deps.landedAsCopy !== undefined && (await this.deps.landedAsCopy(job, tip))) {
          await end(job, 'already-merged', await owed(job), `already in ${job.target} (landed as a copy)`);
          return;
        }
        if (landing === job.branch) {
          let pre = await this.deps.preCheck(job, tip);
          const heal = this.deps.healPromotion;
          let healWhy = '';
          if (!pre.clean && promoting && heal !== undefined && !healTried) {
            healTried = true;
            job = await this.set(job, 'resolving', { files: pre.files }, `${job.target} holds changes the integration branch lacks; merging ${job.target} back first, then shipping again`);
            const healed = await heal(job, (id) => this.runWithDeadline(id).then(() => this.jobs.get(id))).catch(
              (e: unknown) => ({ why: `the backmerge could not run: ${String((e as Error).message ?? e)}` }),
            );
            if (signal.aborted) return;
            if (healed !== null && 'branch' in healed) {
              const again = await this.deps.preCheck(job, healed.tip);
              if (again.clean) {
                console.log(`merge ${job.id}: ${job.target} merged back into the integration branch; shipping ${healed.branch} instead of ${job.branch}`);
                landing = healed.branch;
                healedTo = healed.branch;
                job = await this.set(job, 'checking', {}, `${job.target} merged back into the integration branch; shipping ${healed.branch} once more`);
              } else healWhy = ` (it still conflicts after ${job.target} was merged back into the integration branch)`;
              pre = again;
            } else if (healed !== null) healWhy = ` (merging ${job.target} back first did not work: ${healed.why})`;
          }
          if (!pre.clean && promoting) {
            await toAuthor(job, `${job.branch} conflicts with ${job.target} in ${pre.files.length} file(s) (${pre.files.slice(0, 3).join(', ')}); a promotion is not resolved on a copy -- ${throughIntegration}${healWhy}`, { files: pre.files });
            return;
          }
          if (!pre.clean) {
            job = await this.set(job, 'resolving', { files: pre.files }, `combining overlapping changes in ${pre.files.length} file(s)`);
            const earlier = resolution;
            resolution = null;
            const left = earlier === null ? null : await earlier.cleanup();
            if (left !== null) job = await this.set(job, 'resolving', { leftover: left }, job.words);
            if (signal.aborted) return;
            resolution = await this.deps.resolve(job, job.attempt + 1, signal);
            if (!resolution.ok) {
              await stopResolution(job, resolution);
              return;
            }
            landing = resolution.branch;
          }
        }

        // Past the deadline the job is already published as failed: nothing
        // may land under it now.
        if (signal.aborted) return;
        // The supervisor's "no" after this job was queued: the owner decides
        // (TODO -351). Asked here, right before landing, on every attempt.
        const heldFor = this.deps.held;
        if (heldFor !== undefined) {
          const why = await Promise.resolve()
            .then(() => heldFor(job as MergeJob))
            .catch((e: unknown) => `whether the supervisor holds this work could not be read (${e instanceof Error ? e.message : String(e)}), so it was not landed`);
          if (why !== null) {
            await end(job, 'needs-owner', { reason: why });
            return;
          }
        }
        job = await this.set(job, 'merging', landing !== job.branch ? { landedAs: landing } : {});
        const r = await this.deps.land(job, landing, forceNext ? { force: true } : undefined);
        forceNext = false;
        if (r.code === REFUSED) {
          await end(job, 'needs-owner', { reason: r.output });
          return;
        }
        if (r.code === 12) {
          // The lock was left by a process that is gone. Only the owner may
          // clear it (his rule); waiting would only hide that for 30 minutes.
          await end(job, 'needs-owner', { reason: `the merge lock was left behind by a process that is gone and must be cleared by hand: ${tail(r.output)}` });
          return;
        }
        // 11: another merge holds the lock. 10: the orchestrator queued this
        // branch behind others ("u redu si") -- not its turn yet, the same wait.
        if (r.code === 11 || r.code === 10) {
          /*
           * No blind waiting (owner's ask, 2026-10-03). Every 15 s the holder
           * is read -- by the orchestrator's own liveness rule (readLockHolder)
           * -- and shown on the row. Anything not fine (hung, dead, kept for a
           * person, unreadable) reaches the owner AT ONCE, once per kind, and
           * the panel offers "Otkljucaj" where breaking is safe. The wait
           * itself is not cut short on a reading: the orchestrator answered 11
           * ("holder alive"), and a second opinion that disagrees is shown,
           * not acted on -- the job's deadline is the hard bound. A dead
           * reading gets one immediate retry: the orchestrator reclaims dead
           * locks itself.
           */
          let h: Awaited<ReturnType<NonNullable<MergeDeps['lockHolder']>>> = null;
          let readError = '';
          if (this.deps.lockHolder !== undefined) {
            try {
              h = await this.deps.lockHolder(job);
              unreadableFor = 0;
            } catch (e) {
              readError = e instanceof Error ? e.message : String(e);
              console.error(`merge ${job.id}: the merge lock could not be read: ${readError}`);
            }
          }
          // One push per kind of trouble -- and only after TWO identical
          // readings in a row: the orchestrator rewrites owner.json at every
          // phase change, so one poll can land mid-write and read "unreadable".
          // Counted BEFORE the dead-retry below, so a dead lock that stays dead
          // through its retry is announced.
          const kind = h === null ? (readError !== '' ? 'read-error' : 'free') : h.verdict;
          sameReadings = kind === lastKind ? sameReadings + 1 : 1;
          lastKind = kind;
          if (h !== null && h.verdict === 'dead' && !retriedDead) {
            retriedDead = true;
            continue;
          }
          if (h === null || h.verdict === 'ok') retriedDead = false;
          if (h !== null && h.verdict !== 'ok' && sameReadings >= 2 && !alerted.has(h.verdict)) {
            alerted.add(h.verdict);
            this.deps.alert?.(job, `merge lock: ${h.words}`);
          }
          // The old bound stays where nothing can be read: without a reader at
          // all, or while every reading fails.
          if (lockWaited >= LOCK_WAIT_MS && (this.deps.lockHolder === undefined || unreadableFor >= LOCK_WAIT_MS)) {
            const why = readError !== '' ? `; the lock could not be read: ${readError}` : '';
            await end(job, 'failed', { reason: `another merge has held the lock for over ${LOCK_WAIT_MS / 60_000} minutes${why}` });
            return;
          }
          const words = h !== null ? `waiting for the lock: ${h.words}` : readError !== '' ? `waiting for the lock — the lock cannot be read: ${readError}` : undefined;
          job = await this.set(job, 'waiting-lock', {}, words);
          await this.deps.sleep(LOCK_POLL_MS);
          lockWaited += LOCK_POLL_MS;
          if (readError !== '') unreadableFor += LOCK_POLL_MS;
          if (signal.aborted) return;
          continue;
        }
        if (r.code === 20 || r.code === 22) {
          // Conflict after a clean check, or landing a resolved copy: the
          // branch or the target moved in between. Start over from both tips.
          if (job.attempt + 1 >= MAX_ATTEMPTS) {
            // A conflict mq repeats on every try is not "moving": its author session fixes it, never an endless wait.
            await toAuthor(job, `the branch or ${job.target} kept changing while this merge was being prepared (${MAX_ATTEMPTS} tries)`);
            return;
          }
          job = await this.set(job, 'queued', { attempt: job.attempt + 1 }, 'something moved meanwhile; starting again');
          landing = job.branch;
          continue;
        }
        // 30: mq.ps1 merged nothing because the merged code is red (2026-10-06:
        // the owner was told "fix the branch" with no button left). A machine
        // hiccup is tried once more; red code goes to the fixer, and the owner
        // hears of it only when the fixer could not make it pass.
        // 50 "INTERNA GRESKA ... being used by another process": a lock/state file was
        // read by someone else at that instant (2026-10-29, Kling 4). Not code, not
        // policy -- tried again, twice at most, unless the branch already landed.
        if (r.code === 50 && /being used by another process/i.test(r.output) && ioRetries < 2 && !(await this.deps.isAncestor(job, job.tip))) {
          ioRetries++;
          job = await this.set(job, 'queued', {}, 'a file was busy for a moment; trying again');
          continue;
        }
        if (r.code === 30 && !(await this.deps.isAncestor(job, job.tip))) {
          // A hiccup stays a hiccup even when mq names files: its worker-timeout
          // detail always carries "| palo:", and promoting that to code would send
          // a model to "fix" a test that only timed out under load.
          const red = readRed(r.output);
          if (red.kind === 'transient' && transientRetries < MAX_TRANSIENT_RETRIES) {
            transientRetries++;
            job = await this.set(job, 'queued', {}, 'the checks hit a machine hiccup; trying again');
            // From the second hiccup on: the machine is loaded, so it is let calm down first.
            if (transientRetries > 1) await this.deps.sleep(QUIET_WAIT_MS);
            if (signal.aborted) return;
            continue;
          }
          // A promotion's red is run once more -- the same code already passed
          // its checks on the way into the integration branch, so a test that
          // fails here is first suspected of flaking -- and never sent to a fixer.
          // Forced: mq keeps a red proof verdict per (branch, target) pair and,
          // asked again unforced, repeats it without running anything.
          if (red.kind === 'code' && promoting) {
            if (promotionReruns < 1) {
              promotionReruns++;
              forceNext = true;
              job = await this.set(job, 'queued', { files: red.files }, 'the checks failed on the promotion; running them once more');
              continue;
            }
            const named = red.files.length > 0 ? ` (${red.files.slice(0, 3).join(', ')})` : '';
            const what = red.detail !== '' ? red.detail : tail(r.output);
            await toAuthor(job, `the promoted code fails its ${red.phase || 'checks'}${named} twice; it is not fixed on a copy -- ${throughIntegration}. mq: ${what}`, { files: red.files });
            return;
          }
          if (red.kind === 'code' && this.deps.fixRed !== undefined && redFixes < MAX_RED_FIXES) {
            redFixes++;
            const what = red.files.length > 0 ? `: ${red.files.slice(0, 2).join(', ')}` : '';
            job = await this.set(job, 'resolving', { files: red.files }, `fixing what fails after the merge${what}`);
            if (signal.aborted) return;
            // Built on what actually landed red (a conflict-resolved copy, when
            // there was one) -- so the earlier copy goes only AFTER the new one exists.
            const earlier = resolution;
            resolution = null;
            // A throw must not strand the earlier copy (it is no longer in `resolution`).
            const next: Resolution = await this.deps.fixRed(job, RED_FIX_BASE + redFixes, red, signal, landing).catch(
              (e: unknown): Resolution => ({ ok: false, infra: true, why: `the fixer stopped: ${String((e as Error).message ?? e)}`, cleanup: async () => null }),
            );
            const left = earlier === null ? null : await earlier.cleanup().catch((e: unknown) => `cleanup failed: ${String(e)}`);
            if (left !== null) job = await this.set(job, 'resolving', { leftover: left }, job.words);
            resolution = next;
            if (!next.ok) {
              await stopResolution(job, next);
              return;
            }
            if (next.edited === true) redEdits++;
            landing = next.branch;
            continue;
          }
          const what = red.detail !== '' ? red.detail : tail(r.output);
          // mq's other exit 30: it reported a merge it cannot prove, and KEEPS the
          // lock for a person. Not a failed check, and not a machine hiccup.
          if (/ALARM: (merge je prijavio uspeh|dokaz posle spajanja)/.test(r.output)) {
            await end(job, 'needs-owner', { reason: `mq reported the merge but could not prove it landed, and holds the merge lock for you to look at: ${tail(r.output)}` });
            return;
          }
          if (red.kind === 'code') {
            const named = red.files.length > 0 ? ` (${red.files.slice(0, 3).join(', ')})` : '';
            const tried =
              this.deps.fixRed === undefined
                ? 'no automatic fixer is set up here'
                : `${redFixes} automatic fix attempt(s), ${redEdits} with code changes, did not make it pass`;
            await toAuthor(job, `the merged code fails its ${red.phase || 'checks'}${named}; ${tried}. mq: ${what}`);
            return;
          }
          const why = red.kind === 'no-room' ? `${NO_ROOM_STOP}, so nothing was checked and nothing is known to be wrong with the code; the line went on without this merge -- try it again when the room is free` : red.kind === 'transient' ? `the checks hit a machine hiccup ${MAX_TRANSIENT_RETRIES + 1} times` : red.phase === 'provision' ? 'the dependencies could not be installed' : 'mq could not check the merged code';
          await end(job, 'failed', { reason: `${why}. mq: ${what}` });
          return;
        }
        // 0, 21 -- and every other code, checked the same way: the exit code
        // says what mq.ps1 believes; git says what is true. A timeout after the
        // merge landed is merged, and a 0 for a merge that is not there is not.
        const tipLanded = await this.deps.isAncestor(job, job.tip);
        // A second enqueue during land() reuses this job. Check the branch again before closing it.
        const currentTip = tipLanded && landing === job.branch && !promoting
          ? await this.deps.branchTip(job)
          : job.tip;
        if (tipLanded && (currentTip === job.tip || await this.deps.isAncestor(job, currentTip))) {
          const effects = await this.afterLanding(job);
          const adopt = this.deps.adoptLanded;
          const branch = job.branch;
          // A healed promotion landed integration's newer tip, not a copy of the ship ref: nothing to adopt.
          const adopted = landing === branch || landing === healedTo || adopt === undefined
            ? null
            : await adopt(job, landing).catch((e: unknown) => `${branch} not brought up to the resolution: ${String(e)}`);
          await end(job, 'merged', { ...effects, ...(adopted !== null ? { adopted } : {}) }, `merged into ${job.target}`);
        } else if (tipLanded || (landing !== job.branch && landing !== healedTo && (await this.deps.isAncestor(job, landing)))) {
          // The branch advanced while the merge ran or while the copy was being fixed.
          const effects = await this.afterLanding(job);
          // Commits its session submitted meanwhile are owed a try of their own; a branch that only keeps moving is not.
          if (job.attempt + 1 >= MAX_ATTEMPTS && !this.resubmitted.delete(job.id)) {
            await toAuthor(job, `${landing} landed in ${job.target}, but ${job.branch} has newer commits that are not there yet (stopped after ${MAX_ATTEMPTS} tries)`, effects);
            return;
          }
          job = await this.set(job, 'queued', { ...effects, attempt: job.attempt + 1 }, `the first part landed in ${job.target}; merging the newer commits of ${job.branch}`);
          landing = job.branch;
          continue;
        } else if (r.code === 0 || r.code === 21) {
          await end(job, 'failed', { reason: `mq.ps1 answered ${r.code}, but ${job.branch} is not in ${job.target}: ${tail(r.output)}` });
        } else {
          await end(job, 'failed', { reason: `mq.ps1 exit ${r.code}: ${tail(r.output)}` });
        }
        return;
      }
    } finally {
      const r = resolution as Resolution | null;
      if (r !== null) await r.cleanup().catch(() => null);
    }
  }
}

function tail(output: string): string {
  return output.trim().split('\n').slice(-3).join(' | ').slice(0, 400);
}

/** The "problems on the way, and that they were handled" part of a landed job's note; empty when there were none. */
export function repairsSaid(job: Pick<MergeJob, 'repairs'>): string {
  const r = job.repairs ?? [];
  return r.length === 0 ? '' : ` On the way: ${r.join('; ')} -- each handled by Senka, nothing waits for you.`;
}

/**
 * The same "problems on the way" note, as a day-log entry: the owner reads it in
 * the vault too (plan "Isporuka bez pitanja", faza 6). Null when nothing needed repair.
 */
export function landedJournalEntry(job: Pick<MergeJob, 'repairs' | 'branch' | 'target'>): { title: string; points: string[] } | null {
  const r = job.repairs ?? [];
  if (r.length === 0) return null;
  return {
    title: `Isporuka: ${job.branch} stigla u ${job.target}`,
    points: [...r.map((x) => `Popravka: ${x} (rešila Senka, bez vlasnika)`), `Dokaz: posao reda je spojen u ${job.target}`],
  };
}

/** How long after the owner's Ship it a promotion may stay undelivered before he is told (plan faza 2, the fuse). */
export const SHIP_FUSE_MS = 2 * 60 * 60_000;

/**
 * Promotions (ship/ refs, or jobs into main) still not landed two hours after
 * they were queued, and not yet told -- each is said ONCE, as a notice, never a question.
 */
export function overdueShips(jobs: readonly MergeJob[], now: number, told: ReadonlySet<string>): MergeJob[] {
  return jobs.filter(
    (j) =>
      (j.branch.startsWith('ship/') || j.target === 'main') &&
      j.state !== 'merged' &&
      j.state !== 'already-merged' &&
      j.dismissed === undefined &&
      !told.has(j.id) &&
      now - Date.parse(j.at) >= SHIP_FUSE_MS &&
      // A one-hour window, so a restart does not ring for ships from days ago.
      now - Date.parse(j.at) < SHIP_FUSE_MS + 60 * 60_000,
  );
}

/** A stop's reason with what differs per job (its branch) taken out, so two jobs stopped the same way read the same. */
export function stopShape(job: Pick<MergeJob, 'branch' | 'reason' | 'words'>): string {
  return (job.reason ?? job.words).split(job.branch).join('<branch>');
}

/**
 * Whether this stop repeats another job's stop the same way (plan faza 2): two
 * DIFFERENT sessions stopped by the same cause is a cause in Senka's own code,
 * and its permanent fix opens without a click. Null for a first stop.
 */
export function repeatedStop(jobs: readonly MergeJob[], job: MergeJob): MergeJob | null {
  if (job.state !== 'failed' && job.state !== 'needs-owner') return null;
  const shape = stopShape(job);
  const at = Date.parse(job.updatedAt);
  // A dismissed stop is closed, and one from weeks ago shares only the sentence
  // (b3459eb1 and c61d9529: 19 days and two repositories apart, 2026-12-10).
  const live = (j: MergeJob) => j.dismissed === undefined && !(Math.abs(at - Date.parse(j.updatedAt)) > REPEAT_WINDOW_MS);
  return jobs.find((j) => j.id !== job.id && j.sessionId !== job.sessionId && (j.state === 'failed' || j.state === 'needs-owner') && live(j) && stopShape(j) === shape) ?? null;
}

/** How far apart two stops may be to count as one cause. */
const REPEAT_WINDOW_MS = 7 * 24 * 60 * 60_000;

/**
 * What a changed merge job sets off (plan faza 2). The phone rings only for
 * "done" (a landing); a stop -- failed or needs-owner -- never rings, Senka
 * retries it and the two-hour fuse speaks if it still did not deliver
 * (deletion approvals ring on their own path). The same stop in two sessions
 * opens its permanent fix with no click, once per job. One stop does ring: no
 * room for the checks means something holds the computer, and only the owner
 * can end it (2026-12-14).
 */
export function reactToMergeJob(
  jobs: readonly MergeJob[],
  job: MergeJob,
  o: { readonly fresh: boolean; readonly permanentFixes: boolean; readonly seen: Set<string> },
  act: { readonly ringLanded: (job: MergeJob) => void; readonly ringNoRoom: (job: MergeJob) => void; readonly openFix: (job: MergeJob, twin: MergeJob) => void },
): void {
  if (!o.fresh) return;
  if (job.state === 'merged' && !o.seen.has(`landed-${job.id}`)) {
    o.seen.add(`landed-${job.id}`);
    act.ringLanded(job);
  }
  if (job.state === 'failed' && job.reason?.startsWith(NO_ROOM_STOP) === true) {
    // Not a fault to fix in code, however often it repeats.
    if (!o.seen.has(`room-${job.id}`)) act.ringNoRoom(job);
    o.seen.add(`room-${job.id}`);
    return;
  }
  const twin = o.permanentFixes ? repeatedStop(jobs, job) : null;
  if (twin !== null && !o.seen.has(`pf-${job.id}`)) {
    o.seen.add(`pf-${job.id}`);
    act.openFix(job, twin);
  }
}
