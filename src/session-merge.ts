/**
 * Where a SESSION's work stands in the merge queue -- the rail's "✓ in
 * development" / "! merge needs you" -- derived from what is still true, not
 * from whichever job record happens to be newest.
 *
 * Measured 2026-10-12 on the "Copilot generatori i vocabulary" session
 * (f8ba7bd2): the rail said "! merge needs you" and the session icon asked for
 * attention, while
 *  - the job it named (b75fc304) had been taken off the list by the owner at
 *    06:45, and was a "try again" of d5adf5ee, whose work the session had
 *    already landed as feat/copilot-vocabulary-v3 at 01:14;
 *  - the session's folder sat on feat/copilot-vocabulary-v3, an ancestor of
 *    development, so its Merge pill said there was nothing to merge.
 * The row was `jobs.find(sessionId)`: newest, dismissed or not, replaced or
 * not -- and the attention came from a `merge-failed` outcome nothing cleared.
 *
 * Two layers, both here:
 *  1. Records: a dismissed job, or one a newer job replaced (merge-progress.ts
 *     supersededIds), never describes the session.
 *  2. Git: a stopped job's branch is measured again (MergeTruthCache) -- its
 *     tip already in the target, or the branch gone, is said as such. A git
 *     that does not answer leaves the stored state standing: "unknown" never
 *     hides a stop.
 */

import { existsSync } from 'node:fs';
import type { MergeJob } from './merge-jobs.ts';
import { supersededIds } from './merge-progress.ts';
import { isAncestor, landedAsCopy } from './merge-resolve.ts';
import type { Backend, Site } from './repo-profile.ts';
import { backendInProduction, type BackendReader } from './backend-prod.ts';
import { contributionInProduction, git, productionBranch } from './worktree.ts';

/** What git says about a stopped job's branch now. */
export type MergeTruth =
  /** The branch's tip is in the target (merged by any route since), or every commit landed as a copy. */
  | { readonly kind: 'landed'; readonly how: 'ancestor' | 'same-commit' | 'copy'; readonly tip: string }
  /** No such branch any more: nothing left to merge, and nothing to retry. */
  | { readonly kind: 'gone' }
  /** The branch still holds work the target does not have: the stop stands. */
  | { readonly kind: 'open'; readonly tip: string }
  /** Git did not answer; the stored state stands. */
  | { readonly kind: 'unknown'; readonly why: string };

const STOPPED = new Set<MergeJob['state']>(['failed', 'needs-owner']);
const LANDED = new Set<MergeJob['state']>(['merged', 'already-merged']);

export const isStopped = (j: Pick<MergeJob, 'state'>): boolean => STOPPED.has(j.state);
export const isLanded = (j: Pick<MergeJob, 'state'>): boolean => LANDED.has(j.state);

/**
 * The job that describes `sessionId`: its newest that the owner has not taken
 * off the list and that nothing newer replaced. Undefined: nothing to show.
 * `superseded` is supersededIds(jobs), passed in so one status poll computes
 * it once for every session.
 */
export function sessionMergeRow(jobs: readonly MergeJob[], sessionId: string, superseded: ReadonlySet<string> = supersededIds(jobs)): MergeJob | undefined {
  let best: MergeJob | undefined;
  for (const j of jobs) {
    if (j.sessionId !== sessionId || j.dismissed !== undefined || superseded.has(j.id)) continue;
    if (best === undefined || j.at > best.at) best = j;
  }
  return best;
}

/** A folder spelled the one way for comparing: forward slashes, no trailing slash, lower case. */
function folderKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * Merges handed in from a shell (`mq.ps1 merge` -> sessionId 'external'),
 * read as the session's own when they came from the one folder that session
 * works in -- for the RAIL's mark only; the stored job is not changed.
 *
 * Measured 2026-10-15 on "Chat fajlovi dizajn" (07b06f58): its two merges from
 * the merge button had landed and reached main by ship it, and its third piece
 * of work (feat/chat-file-preview-demo, 318f35b4) was handed in from a shell
 * in the session's worktree and stopped at "needs you". The rail skips
 * 'external' jobs, so it kept showing the old landing -- "✓ in main" -- while
 * the newest work was in neither development nor main. The owner read it as
 * "the work went to main by itself".
 *
 * `folders` is each session's own worktree (the daemon passes only sessions
 * that moved into one; a repository's main checkout is everyone's). A folder
 * two sessions share names nobody: guessing would put one session's merge on
 * another.
 */
export function attributeShellMerges(jobs: readonly MergeJob[], folders: ReadonlyMap<string, string>): readonly MergeJob[] {
  const owner = new Map<string, string | null>();
  for (const [sessionId, folder] of folders) {
    if (folder === '') continue;
    const k = folderKey(folder);
    owner.set(k, owner.has(k) ? null : sessionId);
  }
  return jobs.map((j) => {
    if (j.sessionId !== 'external') return j;
    const id = owner.get(folderKey(j.where));
    return id === undefined || id === null ? j : { ...j, sessionId: id };
  });
}

/** sessionMergeRow for every session at once, in one pass (the status poll). Jobs from outside a session are left out. */
export function sessionMergeRows(jobs: readonly MergeJob[], superseded: ReadonlySet<string> = supersededIds(jobs)): Map<string, MergeJob> {
  const out = new Map<string, MergeJob>();
  for (const j of jobs) {
    if (j.sessionId === '' || j.sessionId === 'external' || j.dismissed !== undefined || superseded.has(j.id)) continue;
    const best = out.get(j.sessionId);
    if (best === undefined || j.at > best.at) out.set(j.sessionId, j);
  }
  return out;
}

/**
 * Each session's newest LANDED job, taken off the list or not: where its work
 * is. Owner, 2026-10-12: "na svakoj sesiji mora da piše gde je" -- every merge
 * the rail could have named had been cleared from the Merge queue list, and
 * clearing a list is not moving the work, so the rail went blank. Dismissal
 * still hides stops (sessionMergeRows); a landing stays a fact.
 */
export function sessionLandedRows(jobs: readonly MergeJob[]): Map<string, MergeJob> {
  const out = new Map<string, MergeJob>();
  for (const j of jobs) {
    if (j.sessionId === '' || j.sessionId === 'external' || !isLanded(j)) continue;
    const best = out.get(j.sessionId);
    if (best === undefined || j.at > best.at) out.set(j.sessionId, j);
  }
  return out;
}

/** Whether the row, read with git's answer, still says the session's merge is stopped. */
export function stillStopped(row: MergeJob | undefined, truth: MergeTruth | undefined): boolean {
  if (row === undefined || !isStopped(row)) return false;
  return truth?.kind !== 'landed';
}

/**
 * Measures a stopped job's branch in git. Never throws: a failure is
 * `unknown`, with git's words.
 */
export async function measureTruth(job: MergeJob): Promise<MergeTruth> {
  const where = existsSync(job.root) ? job.root : existsSync(job.where) ? job.where : null;
  if (where === null) return { kind: 'unknown', why: `neither ${job.root} nor ${job.where} exists` };
  return measureBranch(where, job.branch, job.target);
}

/**
 * Is `branch` deleted -- git's own "no such ref", never a git that failed?
 * The merge queue's `branchGone` (MergeQueue.reconcileStopped). Never throws.
 */
export async function branchGone(where: string, branch: string, targetName: string): Promise<boolean> {
  return (await measureBranch(where, branch, targetName)).kind === 'gone';
}

/** The same measurement for a branch named outright, run in `where` (any worktree of the repository). Never throws. */
export async function measureBranch(where: string, branch: string, targetName: string): Promise<MergeTruth> {
  try {
    const ref = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], where);
    // --quiet: exit 1 with no output is "no such branch"; anything else is git failing.
    if (ref.code === 1 && ref.text === '') return { kind: 'gone' };
    if (ref.code !== 0 || ref.text === '') return { kind: 'unknown', why: `git rev-parse ${branch}: ${ref.text || `exit ${ref.code}`}` };
    const tip = ref.text.split(/\r?\n/)[0] ?? '';
    const target = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${targetName}^{commit}`], where);
    if (target.code === 0 && target.text.split(/\r?\n/)[0] === tip) return { kind: 'landed', how: 'same-commit', tip };
    if (await isAncestor(where, tip, targetName)) return { kind: 'landed', how: 'ancestor', tip };
    if (await landedAsCopy(where, tip, targetName)) return { kind: 'landed', how: 'copy', tip };
    return { kind: 'open', tip };
  } catch (e) {
    return { kind: 'unknown', why: e instanceof Error ? e.message : String(e) };
  }
}

/** One sentence for a landed/gone truth, for the rail's tooltip and the action answers. */
export function truthSays(job: Pick<MergeJob, 'branch' | 'target'>, t: MergeTruth): string {
  switch (t.kind) {
    case 'landed':
      return t.how === 'same-commit'
        ? `${job.branch} is at the same commit as ${job.target} -- nothing to merge`
        : t.how === 'copy'
          ? `every commit of ${job.branch} is already in ${job.target} as a copy -- nothing to merge`
          : `${job.branch} is already merged into ${job.target} -- nothing to merge`;
    case 'gone':
      return `${job.branch} no longer exists -- there is nothing left to merge or retry`;
    case 'open':
      return `${job.branch} still holds work ${job.target} does not have`;
    case 'unknown':
      return `git could not say whether ${job.branch} is in ${job.target}: ${t.why}`;
  }
}

/**
 * git's answer per stopped job, measured off the request path and kept for a
 * minute. The status poll reads what is known and asks for a refresh; the
 * merge, retry and ship routes await a fresh measurement (`measureNow`).
 *
 * Keyed by job id AND the job's updatedAt: a job that changed is a new
 * question.
 */
export class MergeTruthCache {
  private readonly known = new Map<string, { readonly key: string; readonly at: number; readonly truth: MergeTruth }>();
  private readonly inFlight = new Map<string, Promise<MergeTruth>>();
  private readonly measure: (job: MergeJob) => Promise<MergeTruth>;
  private readonly ttlMs: number;
  private readonly now: () => number;
  /** Told when a measurement changes what is known (the daemon re-renders the status). */
  private readonly onChange: () => void;
  constructor(
    measure: (job: MergeJob) => Promise<MergeTruth> = measureTruth,
    ttlMs = 60_000,
    now: () => number = Date.now,
    onChange: () => void = () => undefined,
  ) {
    this.measure = measure;
    this.ttlMs = ttlMs;
    this.now = now;
    this.onChange = onChange;
  }

  get(job: MergeJob): MergeTruth | undefined {
    const k = this.known.get(job.id);
    return k !== undefined && k.key === job.updatedAt ? k.truth : undefined;
  }

  /** Starts a measurement of each stopped job whose answer is missing or older than the ttl. Never awaits. */
  refresh(jobs: readonly MergeJob[]): void {
    for (const j of jobs) {
      if (!isStopped(j)) continue;
      const k = this.known.get(j.id);
      if (k !== undefined && k.key === j.updatedAt && this.now() - k.at < this.ttlMs) continue;
      void this.measureNow(j);
    }
  }

  /** A fresh measurement of one job, shared with any already running. */
  measureNow(job: MergeJob): Promise<MergeTruth> {
    const running = this.inFlight.get(job.id);
    if (running !== undefined) return running;
    const p = this.measure(job)
      .catch((e: unknown): MergeTruth => ({ kind: 'unknown', why: String(e) }))
      .then((truth) => {
        const before = this.get(job);
        this.known.set(job.id, { key: job.updatedAt, at: this.now(), truth });
        if (truth.kind === 'unknown') console.error(`merge truth: ${job.id.slice(0, 8)} ${job.branch} not measured -- ${truth.why}`);
        if (before === undefined || before.kind !== truth.kind) this.onChange();
        return truth;
      })
      .finally(() => this.inFlight.delete(job.id));
    this.inFlight.set(job.id, p);
    return p;
  }
}

/**
 * Whether work that landed in the integration branch has ALSO reached the
 * production branch -- by ship it or any other route.
 *
 * Owner, 2026-10-12: sessions shipped to main still read "✓ in development" in
 * the rail, because nothing ever measured main. A merge job is written once,
 * when it lands in its target; what happens to that commit afterwards is only
 * in git, so git is asked.
 */
export type ProductionTruth =
  /** `checked`: migration rows confirmed on production by key (backend-prod.ts), for the ship report. */
  | { readonly kind: 'in'; readonly branch: string; readonly checked?: readonly string[] }
  /** `missing`: what production still lacks once the branch holds the work (a site, an edge function, a migration). */
  | { readonly kind: 'not-yet'; readonly branch: string; readonly missing?: string }
  /** The repository has no production branch separate from the target. */
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown'; readonly why: string };

/** The commit that landed: the job's own tip, or git's when a stopped job turned out landed. */
export function landedTip(job: MergeJob, truth: MergeTruth | undefined): string | null {
  if (isLanded(job)) return job.tip === '' ? null : job.tip;
  if (isStopped(job) && truth?.kind === 'landed') return truth.tip;
  return null;
}

/**
 * Does `ref` hold the work `tip` brought into `target`? By SHA, or as the copy
 * a selective ship leaves (its merge's commits cherry-picked: contributionInProduction).
 * The one rule for production and for the compass's branch state (owner,
 * 2026-11-02: a fix live on stvorio.com as a cherry-pick still read "čeka Ship it").
 * Known limit: a copy edited while picked (conflict, squash with other work)
 * matches neither patch nor files -- it reads as not there, never as shipped.
 * `brought`: the merge, when the caller already found it. Throws when git fails.
 */
/**
 * Does the commit the running daemon executes carry this work? The same rule
 * as production (holdsWork), so a "Ship only this" copy counts. null = git could not tell.
 */
export async function runningHolds(where: string, target: string, head: string, running: string): Promise<boolean | null> {
  return holdsWork(where, target, head, running).catch(() => null);
}

export async function holdsWork(where: string, target: string, tip: string, ref: string, brought?: string | null): Promise<boolean> {
  if (await isAncestor(where, tip, ref)) return true;
  const merge = brought === undefined ? await mergeOf(where, target, tip) : brought;
  if (merge !== null) return contributionInProduction(where, ref, merge);
  return (await landedAsCopy(where, tip, target)) && (await landedAsCopy(where, tip, ref, target));
}

/**
 * The first-parent merge in `target` that brought `tip` in, or null (none in the
 * last 500, a fast-forward, or git failing). Its second parent is `tip` -- or a
 * commit holding it: a conflict the queue resolved lands as
 * `<branch>--resolved-<id>`, whose tip is not the job's (measured 2026-11-13:
 * 42 landings, each read "could not be told" forever).
 */
export async function mergeOf(where: string, target: string, tip: string): Promise<string | null> {
  const r = await git(['log', '--first-parent', '--merges', '-n', '500', '--format=%H %P', target], where);
  if (r.code !== 0) return null;
  const merges = r.text.split('\n').map((l) => l.trim().split(' ')).filter((p) => p.length >= 3);
  for (const [merge, , second] of merges) if (second === tip) return merge ?? null;
  // Else the oldest of them holding tip, if its first parent lacks it (else tip came by fast-forward).
  // (--first-parent with --ancestry-path answers nothing when tip sits on a second parent.)
  const after = await git(['rev-list', '--ancestry-path', `${tip}..${target}`], where);
  if (after.code !== 0) return null;
  const holds = new Set(after.text.split('\n').map((l) => l.trim()));
  for (const [merge, first] of merges.reverse()) {
    if (merge === tip) return null;
    if (merge !== undefined && holds.has(merge)) return first !== undefined && first !== tip && !holds.has(first) ? merge : null;
  }
  return null;
}

/**
 * The commit a site's live build came from, or why it cannot be told. Owner,
 * 2026-10-29: "in production" means the site shows it -- not that main or
 * GitHub holds it. Measured that day: the rail said "✓ in prod" for Gledao at
 * 10:15, gledao.com served it at 10:21.
 */
export type SiteCommit = (site: Site) => Promise<string | { readonly why: string }>;
/** Site keys selected by the repository's own Ship it planner; null = that repository has no planner. */
export type ShipSitePlan = (base: string, head: string) => Promise<readonly string[] | null>;

/** A site's build-info.json: only a clean production build counts. */
export async function versionCommit(url: string, f: typeof fetch = fetch): Promise<string | { readonly why: string }> {
  try {
    const r = await f(url, { headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return { why: `${url} answered ${r.status}` };
    const info = (await r.json()) as { commit?: unknown; dirty?: unknown; mode?: unknown };
    if (info.dirty !== false || info.mode !== 'production' || typeof info.commit !== 'string' || !/^[0-9a-f]{40}$/.test(info.commit)) {
      return { why: `${url} is not a clean production build` };
    }
    return info.commit;
  } catch (e) {
    return { why: `${url}: ${String(e)}` };
  }
}

/**
 * Every site read the same way: its build-info.json when it has one, else the
 * commit of Netlify's published deploy. A site with neither cannot be proven
 * live, and says so. Answers are kept 30 s per site: the rail asks often.
 */
export function siteCommitReader(
  netlify: (siteId: string) => Promise<string | null | { readonly why: string }>,
  f: typeof fetch = fetch,
  now: () => number = Date.now,
): SiteCommit {
  const kept = new Map<string, { at: number; answer: string | { readonly why: string } }>();
  return async (s) => {
    const key = s.version ?? s.netlifySiteId ?? s.name;
    const k = kept.get(key);
    if (k !== undefined && now() - k.at < 30_000) return k.answer;
    let answer: string | { readonly why: string };
    if (s.version !== null) answer = await versionCommit(s.version, f);
    else if (s.netlifySiteId !== null) {
      const n = await netlify(s.netlifySiteId);
      answer = n === null ? { why: `${s.name}: the live Netlify deploy names no commit (uploaded by hand) and the site has no build-info.json` } : n;
    } else answer = { why: `${s.name} reports no version (no build-info.json, no Netlify site)` };
    kept.set(key, { at: now(), answer });
    return answer;
  };
}

/**
 * Where landed work stands in production, the same rule for every repository:
 * the production branch holds it (the integration branch itself, when the
 * repository has no separate one), AND every site selected by the repository's
 * Ship it planner serves a commit holding it, AND every backend whose edge
 * functions or migrations it changed holds them (backend-prod.ts; owner,
 * 2026-10-31). No site = the branch is production. A site or backend that
 * cannot be read is `unknown`, never `in`. Never throws.
 */
export async function measureProduction(
  job: Pick<MergeJob, 'root' | 'where' | 'target'>,
  tip: string,
  sites: readonly Site[] = [],
  read: SiteCommit = (s) => (s.version !== null ? versionCommit(s.version) : Promise.resolve({ why: `${s.name} reports no version` })),
  backends: readonly Backend[] = [],
  backendRead: BackendReader | null = null,
  sitePlan: ShipSitePlan | null = null,
): Promise<ProductionTruth> {
  const where = existsSync(job.root) ? job.root : existsSync(job.where) ? job.where : null;
  if (where === null) return { kind: 'unknown', why: `neither ${job.root} nor ${job.where} exists` };
  try {
    const prod = await productionBranch(where, job.target);
    if (typeof prod !== 'string') return { kind: 'unknown', why: prod.error };
    // No separate production branch (or a promotion INTO it): the target is it.
    const branch = prod === 'none' ? job.target : prod;
    // Not only by SHA. Shipped work often reaches production as a cherry-pick (a
    // combined ship/ promotion), so ask what the ship list asks: the merge that
    // brought this tip into the target -- is its contribution in production?
    // Measured 2026-10-14: sessions whose work was live still read "in dev".
    const brought = await mergeOf(where, job.target, tip);
    const contains = (ref: string) => holdsWork(where, job.target, tip, ref, brought);
    if (!(await contains(branch))) return { kind: 'not-yet', branch };
    // Which sites this work shows on: by the files its merge changed. Unknown
    // files (no merge found, git failing) = every site, never none.
    // A fast-forward landing has no merge commit. Its tip still names exactly
    // the work this job introduced, so read its first-parent diff instead.
    const source = brought ?? tip;
    const diff = await git(['diff', '--name-only', `${source}^1`, source], where);
    const files = diff.code !== 0 ? null : diff.text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
    const shows = (s: Site) => files === null || files.some((p) => (s.paths.length === 0 || s.paths.some((x) => p.startsWith(x))) && !s.except.some((x) => p.startsWith(x)));
    // A repository's Ship it planner names the sites it deploys; without one (or no answer) the conservative profile rule stands.
    let requiredSites: readonly Site[] = sites.filter(shows);
    if (sitePlan !== null) {
      const ids = await sitePlan(`${source}^1`, source);
      if (ids !== null) {
        const picked: Site[] = [];
        for (const id of ids) {
          const matches = sites.filter((s) => s.shipId === id);
          if (matches.length !== 1) return { kind: 'unknown', why: `Ship it planned site "${id}", but senka.json maps it ${matches.length} times` };
          picked.push(matches[0]!);
        }
        requiredSites = picked;
      }
    }
    for (const s of requiredSites) {
      const live = await read(s);
      if (typeof live !== 'string') return { kind: 'unknown', why: live.why };
      if (!(await contains(live))) return { kind: 'not-yet', branch, missing: `${s.name} still serves a build without it` };
    }
    const checked: string[] = [];
    for (const b of backends) {
      if (files === null) return { kind: 'unknown', why: `${b.name}: which edge functions and migrations this work changed could not be told` };
      if (backendRead === null) return { kind: 'unknown', why: `${b.name}: no way to read the production backend` };
      const t = await backendInProduction(where, source, branch, files, b, backendRead);
      if (t.kind === 'unknown') return t;
      if (t.kind === 'not-yet') return { kind: 'not-yet', branch, missing: t.missing };
      checked.push(...(t.checked ?? []));
    }
    return checked.length > 0 ? { kind: 'in', branch, checked } : { kind: 'in', branch };
  } catch (e) {
    return { kind: 'unknown', why: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * The production answer per landed job, measured off the request path like
 * MergeTruthCache. `in` is final -- a production branch is not rewound -- so
 * it is never asked again; anything else is asked once per ttl,
 * which is how a ship reaches the rail without anyone pressing anything.
 */
export const PRODUCTION_MAX_IN_FLIGHT = 4;

/** How long a landing may stay unmeasured before the owner is told why (owner, 2026-11-13: 12 hours went unsaid). */
export const PRODUCTION_UNKNOWN_TELL_MS = 10 * 60_000;

export class ProductionTruthCache {
  /** `since`: when this tip was first measured `unknown` without an answer in between. */
  private readonly known = new Map<string, { readonly key: string; readonly at: number; readonly truth: ProductionTruth; readonly since?: number }>();
  private readonly stuckTold = new Set<string>();
  private readonly onStuck: (job: MergeJob, tip: string, why: string) => void;
  private readonly inFlight = new Set<string>();
  private readonly measure: (job: MergeJob, tip: string) => Promise<ProductionTruth>;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly onChange: () => void;
  private readonly onLive: (job: MergeJob, tip: string) => void;
  constructor(
    measure: (job: MergeJob, tip: string) => Promise<ProductionTruth> = measureProduction,
    ttlMs = 60_000,
    now: () => number = Date.now,
    onChange: () => void = () => undefined,
    // Told once when a landing is first measured `in`: the same answer the rail shows as "in production".
    onLive: (job: MergeJob, tip: string) => void = () => undefined,
    // Told once per tip when it stays `unknown` PRODUCTION_UNKNOWN_TELL_MS: unmeasured is said, never only logged.
    onStuck: (job: MergeJob, tip: string, why: string) => void = () => undefined,
  ) {
    this.measure = measure;
    this.ttlMs = ttlMs;
    this.now = now;
    this.onChange = onChange;
    this.onLive = onLive;
    this.onStuck = onStuck;
  }

  /** Something landed in a production branch: every answer short of `in` is asked again on the next poll, not after its ttl. */
  shipped(): void {
    for (const [id, k] of this.known) if (k.truth.kind !== 'in') this.known.delete(id);
  }

  get(job: MergeJob, tip: string | null): ProductionTruth | undefined {
    if (tip === null) return undefined;
    const k = this.known.get(job.id);
    return k !== undefined && k.key === tip ? k.truth : undefined;
  }

  /**
   * Starts a measurement of each (job, landed tip) whose answer is missing, or
   * not `in` and older than the ttl. `slow` pairs (old landings, which every
   * session keeps showing now) wait 15 ttls: a ship still reaches them, without
   * a git process per session per minute. Never awaits.
   */
  refresh(pairs: readonly { readonly job: MergeJob; readonly tip: string | null; readonly slow?: boolean }[]): void {
    for (const { job, tip, slow } of pairs) {
      // At most MAX_IN_FLIGHT at once: after a restart every session is
      // unknown, and one git burst per session would stall this machine. The
      // rest are asked on the next polls.
      if (this.inFlight.size >= PRODUCTION_MAX_IN_FLIGHT) break;
      if (tip === null || this.inFlight.has(job.id)) continue;
      const k = this.known.get(job.id);
      if (k !== undefined && k.key === tip && (k.truth.kind === 'in' || this.now() - k.at < this.ttlMs * (slow === true ? 15 : 1))) continue;
      this.inFlight.add(job.id);
      void Promise.resolve()
        .then(() => this.measure(job, tip))
        .catch((e: unknown): ProductionTruth => ({ kind: 'unknown', why: String(e) }))
        .then((truth) => {
          const before = this.get(job, tip);
          const prior = this.known.get(job.id);
          const since = truth.kind !== 'unknown' ? undefined : prior?.key === tip && prior.since !== undefined ? prior.since : this.now();
          this.known.set(job.id, { key: tip, at: this.now(), truth, ...(since === undefined ? {} : { since }) });
          if (truth.kind === 'unknown') console.error(`production truth: ${job.id.slice(0, 8)} ${job.branch} not measured -- ${truth.why}`);
          const told = `${job.id}@${tip}`;
          if (truth.kind === 'unknown' && since !== undefined && this.now() - since >= PRODUCTION_UNKNOWN_TELL_MS && !this.stuckTold.has(told)) {
            this.stuckTold.add(told);
            this.onStuck(job, tip, truth.why);
          }
          if (before === undefined || before.kind !== truth.kind) this.onChange();
          if (truth.kind === 'in' && before?.kind !== 'in') this.onLive(job, tip);
        })
        .catch((e: unknown) => console.error(`production truth: ${job.id.slice(0, 8)} ${job.branch} -- ${String(e)}`))
        .finally(() => this.inFlight.delete(job.id));
    }
  }
}

/** What the rail gets for a session's merge: the row, read with git's answer. */
export interface SessionMergeView {
  readonly id: string;
  readonly state: MergeJob['state'];
  readonly words: string;
  readonly target: string;
  readonly at: string;
  readonly branch: string;
  /** Set when git contradicts the stored stop: `landed` reads as done, `gone` says why. */
  readonly truth?: 'landed' | 'gone';
  readonly truthSays?: string;
  /** The production branch the landed work has also reached ("✓ in main"); absent while it has not, or unmeasured. */
  readonly production?: string;
  /** In the production branch, but production does not hold all of it yet: what is missing ("edge function x is not deployed ..."). */
  readonly notLive?: string;
}

export function sessionMergeView(row: MergeJob, truth: MergeTruth | undefined, prod?: ProductionTruth): SessionMergeView {
  const base = { id: row.id, state: row.state, words: row.words, target: row.target, at: row.updatedAt, branch: row.branch };
  const shipped = prod?.kind === 'in' ? { production: prod.branch } : prod?.kind === 'not-yet' && prod.missing !== undefined ? { notLive: prod.missing } : {};
  if (!isStopped(row) || truth === undefined) return isLanded(row) ? { ...base, ...shipped } : base;
  if (truth.kind === 'landed') return { ...base, state: 'already-merged', words: truthSays(row, truth), truth: 'landed', truthSays: truthSays(row, truth), ...shipped };
  if (truth.kind === 'gone') return { ...base, truth: 'gone', truthSays: truthSays(row, truth) };
  return base;
}
