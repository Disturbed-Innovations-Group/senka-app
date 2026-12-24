/**
 * What the panel's merge queue shows about each job beyond its state (owner's
 * ask, 2026-10-07): the order work is done in, each job's place in it, a step
 * track that is also the progress bar, and how long such a merge usually takes.
 *
 * The list used to be newest-first with "6 min" on every row: the owner read
 * it as the work order and as a countdown. It is neither. The place, the steps
 * and the usual duration answer what he was actually asking.
 *
 * Honest by construction: the orchestrator reports phases, not percentages, so
 * the bar is a step track plus "X of usually Y minutes" -- measured from this
 * repository's own merge history, never a made-up percentage.
 */
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { TERMINAL, type MergeJob } from './merge-jobs.ts';

/** The step track, in order. `resolve` is skipped when nothing overlapped. */
export const STEPS = ['wait', 'check', 'resolve', 'lock', 'proof', 'done'] as const;
export type Step = (typeof STEPS)[number];

/**
 * Where a job is. `merging` covers two steps: waiting for / preparing under the
 * lock, and the orchestrator's proof of the merged tree -- the lock's own phase
 * (`integration-check`) says which. A stopped job has no step: its reason is
 * what the row shows.
 */
export function stepOf(job: Pick<MergeJob, 'state'>, lockPhase: string | null): Step | null {
  switch (job.state) {
    case 'queued':
      return 'wait';
    case 'checking':
      return 'check';
    case 'resolving':
      return 'resolve';
    case 'waiting-lock':
      return 'lock';
    case 'merging':
      return lockPhase === 'integration-check' ? 'proof' : 'lock';
    case 'merged':
    case 'already-merged':
      return 'done';
    default:
      return null;
  }
}

export interface Placed {
  /** 1 = being worked on now; 2, 3 ... = the order the rest will be done in. */
  readonly position: number;
  /** Jobs ahead of this one in its repository. */
  readonly ahead: number;
}

/**
 * The work order, per repository: one job runs at a time in each, the rest in
 * the order they were queued. Repositories run side by side, so each has its
 * own #1. Finished and stopped jobs have no place.
 */
export function placeJobs(jobs: readonly MergeJob[]): Map<string, Placed> {
  const byRepo = new Map<string, MergeJob[]>();
  for (const j of jobs) {
    if (TERMINAL.has(j.state)) continue;
    const list = byRepo.get(j.repo) ?? [];
    list.push(j);
    byRepo.set(j.repo, list);
  }
  const out = new Map<string, Placed>();
  for (const list of byRepo.values()) {
    list.sort((a, b) => {
      const ra = a.state === 'queued' ? 1 : 0;
      const rb = b.state === 'queued' ? 1 : 0;
      return ra - rb || a.at.localeCompare(b.at);
    });
    list.forEach((j, i) => out.set(j.id, { position: i + 1, ahead: i }));
  }
  return out;
}

/**
 * A stopped job of a branch that has a NEWER job into the SAME target is
 * history, folded into "earlier attempts". The target counts: a failed
 * promotion to main is not answered by a newer merge into development, and
 * folding it away would hide a ship-it that never landed (silent-failure
 * review, 2026-10-07). The old "-> main" attempts of branches that now go to
 * development stay visible, which is honest: they did not land in main.
 */
export function supersededIds(jobs: readonly MergeJob[]): Set<string> {
  const newest = new Map<string, string>();
  const key = (j: MergeJob) => `${j.repo}\u0000${j.branch}\u0000${j.target}`;
  for (const j of jobs) {
    const at = newest.get(key(j));
    if (at === undefined || j.at > at) newest.set(key(j), j.at);
  }
  const out = new Set<string>();
  for (const j of jobs) {
    if (j.state !== 'failed' && j.state !== 'needs-owner') continue;
    if ((newest.get(key(j)) ?? '') > j.at || replacedBy(jobs, j) !== undefined) out.add(j.id);
  }
  return out;
}

/** Jobs not started from a session of this daemon: no session to compare against. */
const NO_SESSION = new Set(['', 'external']);

/**
 * The newer merge from the SAME session that LANDED in the same target after
 * `job` stopped, under any branch name -- or undefined.
 *
 * Measured 2026-10-12: a session whose merge stopped (needs-owner) redid the
 * work on `feat/copilot-vocabulary-v3` and landed it. supersededIds keyed on
 * the branch NAME, so the old job stayed on top as "needs you" with "try
 * again"; pressed after a ship it, it queued the replaced code again, failed
 * its checks, and marked the session merge-failed for work long since in.
 *
 * Only a landed job answers it: a newer job that also stopped replaces
 * nothing. Same session, because two sessions on one repository are two
 * pieces of work; the target counts for the reason given above.
 */
export function replacedBy(jobs: readonly MergeJob[], job: MergeJob): MergeJob | undefined {
  if (job.state !== 'failed' && job.state !== 'needs-owner') return undefined;
  if (NO_SESSION.has(job.sessionId)) return undefined;
  const since = firstStopOf(jobs, job);
  return jobs
    .filter(
      (j) =>
        j.id !== job.id &&
        j.repo === job.repo &&
        j.target === job.target &&
        j.sessionId === job.sessionId &&
        j.branch !== job.branch &&
        (j.state === 'merged' || j.state === 'already-merged') &&
        j.at > since,
    )
    .sort((a, b) => b.at.localeCompare(a.at))[0];
}

/**
 * When the run of stops `job` belongs to began: walking back through the
 * same session's jobs of this branch into this target, every one stopped on
 * the SAME tip. A "try again" of a stop is the same attempt, not new work.
 *
 * Measured 2026-10-12: d5adf5ee (feat/copilot-vocabulary, 00:15) stopped,
 * the session landed feat/copilot-vocabulary-v3 at 01:14, and a "try again"
 * at 06:18 made b75fc304 -- same tip 0960354. Compared on its own `at`, the
 * retry came AFTER the redo landed, so nothing "replaced" it and the Copilot
 * session kept "merge needs you" for work in development since 01:14.
 *
 * A new tip ends the run: commits made after the stop are new work, and a
 * redo that landed before them answers nothing about them.
 */
function firstStopOf(jobs: readonly MergeJob[], job: MergeJob): string {
  const same = jobs
    .filter((j) => j.repo === job.repo && j.target === job.target && j.sessionId === job.sessionId && j.branch === job.branch && j.at <= job.at)
    .sort((a, b) => b.at.localeCompare(a.at));
  let since = job.at;
  for (const j of same) {
    if ((j.state !== 'failed' && j.state !== 'needs-owner') || j.tip !== job.tip) break;
    since = j.at;
  }
  return since;
}

/**
 * The badge left of the repository chip (owner's ask 2026-12-24): which lane the
 * job lands in, read from its real target against the repository's integration
 * branch, and `active` -- the badge blinks -- only while the job has not finished.
 * Lane null (integration unreadable) shows a neutral "merge", never a guess.
 */
export function laneBadge(job: Pick<MergeJob, 'state' | 'target'>, integration: string | null): { lane: 'production' | 'development' | null; active: boolean; label: string } {
  const lane = integration === null ? null : job.target === integration ? 'development' : 'production';
  const active = !TERMINAL.has(job.state);
  const stopped = job.state === 'failed' || job.state === 'needs-owner';
  const label = lane === null ? 'merge' : stopped ? `${lane === 'production' ? 'prod' : 'dev'} · stopped` : `in ${lane}`;
  return { lane, active, label };
}

/** The repository's folder name, for the row's chip ("stvorio-development", "senka"). */
export function repoName(job: Pick<MergeJob, 'repo' | 'root'>): string {
  const r = job.repo.replace(/[\\/]+$/, '');
  if (/[\\/]\.git$/i.test(r)) return basename(dirname(r));
  return basename(job.root || r);
}

/**
 * The median minutes of this repository's recent landed merges, from the
 * orchestrator's own history (`lock-acquired` -> `merged` per branch). Null when
 * fewer than 3 were measured: no number beats an invented one.
 */
export function medianMergeMinutes(lines: readonly string[]): number | null {
  const started = new Map<string, number>();
  const minutes: number[] = [];
  for (const line of lines) {
    let e: { event?: unknown; ts?: unknown; data?: { branch?: unknown } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    const branch = typeof e.data?.branch === 'string' ? e.data.branch : '';
    const ts = typeof e.ts === 'string' ? Date.parse(e.ts) : NaN;
    if (branch === '' || Number.isNaN(ts)) continue;
    if (e.event === 'lock-acquired') started.set(branch, ts);
    else if (e.event === 'merged') {
      const s = started.get(branch);
      if (s !== undefined && ts > s) minutes.push((ts - s) / 60_000);
      started.delete(branch);
    }
  }
  const recent = minutes.slice(-40).sort((a, b) => a - b);
  if (recent.length < 3) return null;
  return Math.round(recent[Math.floor(recent.length / 2)]! * 10) / 10;
}

const usualCache = new Map<string, { readonly at: number; readonly value: number | null }>();

/** {@link medianMergeMinutes} of `<git dir>/merge-orchestrator/history`, cached 10 minutes. */
export async function usualMergeMinutes(gitDir: string, now = Date.now()): Promise<number | null> {
  const hit = usualCache.get(gitDir);
  if (hit !== undefined && now - hit.at < 10 * 60_000) return hit.value;
  let value: number | null = null;
  const dir = join(gitDir, 'merge-orchestrator', 'history');
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter((n) => n.endsWith('.jsonl')).sort().slice(-14);
  } catch (e) {
    // No history folder (a repository merged only through the fallback) is no
    // estimate; anything else is said once per refresh, then no estimate.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`merge progress: history of ${gitDir} unreadable: ${String(e)}`);
  }
  const lines: string[] = [];
  for (const f of files) {
    // One unreadable day (a file mid-write) costs that day, not the estimate.
    const text = await readFile(join(dir, f), 'utf8').catch((e: unknown) => {
      console.error(`merge progress: ${f} unreadable: ${String(e)}`);
      return '';
    });
    lines.push(...text.split(/\r?\n/));
  }
  value = files.length > 0 ? medianMergeMinutes(lines) : null;
  usualCache.set(gitDir, { at: now, value });
  return value;
}

/**
 * Minutes until a job is likely done: what the running one has left (never
 * below zero), plus a usual merge for every job between them. Null without a
 * usual duration.
 */
export function etaMinutes(place: Placed, usual: number | null, runningElapsedMin: number | null): number | null {
  if (usual === null) return null;
  const left = Math.max(0, usual - (runningElapsedMin ?? 0));
  if (place.position === 1) return Math.round(left);
  return Math.round(left + (place.position - 1) * usual);
}
