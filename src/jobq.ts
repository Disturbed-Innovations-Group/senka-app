/**
 * The bridge to the existing job queue.
 *
 * The owner already has a durable queue with a fair lock, a CAS claim and a
 * proof-backed merge orchestrator behind it (scripts/jobq.ps1,
 * scripts/merge-queue.ps1). None of that is reimplemented here, and none of it
 * is weakened: this module only SUBMITS, and the existing worker does the merge
 * exactly as it does today.
 *
 * Why submit rather than merge directly:
 *
 *   A session told "not your turn" by the lock has historically ended its turn
 *   and left the human as the retry mechanism. The queue exists precisely so the
 *   work is handed over instead of waiting. Senka behaves the same way -- it
 *   never spins, never polls, never asks the human to watch a lock.
 *
 * Two exit codes are the contract that matters, and they are measured from
 * jobq.ps1 rather than assumed:
 *
 *   0   accepted
 *   40  precondition failed (e.g. the branch does not exist, or you are standing
 *       on the integration branch)
 *   50  internal
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readdir, readFile, rename, rm as removePath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerEnv } from './proc.ts';
import { limitWork, newWaitFile } from './proof-wait.ts';
import { gitBin } from './git-bin.ts';

/**
 * The queue a repository keeps for itself, or null when it keeps none.
 *
 * A repository HAS a queue when it carries `scripts/jobq.ps1`; the queue's
 * state lives under that repository's own `.git`, so each repository's jobs
 * are its own. Nothing here names a repository -- the caller passes the root
 * of the folder the owner picked.
 */
export async function queueIn(root: string): Promise<JobqConfig | null> {
  const scriptPath = join(root, 'scripts', 'jobq.ps1');
  try {
    await access(scriptPath);
    return { scriptPath, repoDir: root };
  } catch (e) {
    // Only ABSENCE means "no queue". A locked or unreadable script is a
    // failure, and saying "no scripts/jobq.ps1" about it would be false.
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw e;
  }
}

export type MergeResult =
  | { readonly ok: true; readonly output: string }
  | { readonly ok: false; readonly exitCode: number; readonly output: string };

export interface ShipDeletion {
  readonly id: string;
  readonly kind: 'migration' | 'edge-function';
  readonly path: string;
  readonly reason: string;
  readonly source: string;
  readonly required: boolean;
}

export interface ShipDeletionPlan {
  /** Hash of the exact production base, selected tips and deletion fields. */
  readonly id: string;
  readonly base: string;
  readonly heads: readonly { readonly branch: string; readonly tip: string }[];
  readonly items: readonly ShipDeletion[];
}

/** Run the planner exactly as the integration commit holds it, never from a lagging checkout. */
async function withShipPlanner<T>(
  repoDir: string,
  integration: string,
  absent: T,
  run: (script: string) => Promise<T>,
): Promise<T> {
  const listed = await git(['-C', repoDir, 'ls-tree', '--name-only', `${integration}^{commit}`, '--', 'scripts/ship/']);
  if (listed.code !== 0) throw new Error(`could not read scripts/ship at ${integration}: ${listed.out}`);
  const files = listed.out.split(/\r?\n/).filter((p) => /^scripts\/ship\/[^/]+\.mjs$/.test(p) && !p.endsWith('.test.mjs'));
  if (!files.includes('scripts/ship/ship.mjs')) return absent;
  // Node resolves a bare import (ship-core.mjs: `typescript`) from the file's folder upward, never from
  // cwd: a copy in the OS temp folder found no package and stopped Ship it (Stvorio, 2026-11-15).
  const modules = join(repoDir, 'node_modules');
  const hasModules = await stat(modules).then((s) => s.isDirectory(), () => false);
  const copy = await mkdtemp(join(hasModules ? modules : tmpdir(), '.senka-ship-plan-'));
  try {
    for (const p of files) {
      const r = await git(['-C', repoDir, 'show', `${integration}:${p}`]);
      if (r.code !== 0) throw new Error(`could not read ${p} at ${integration}: ${r.out}`);
      await writeFile(join(copy, p.slice('scripts/ship/'.length)), r.out, 'utf8');
    }
    return await run(join(copy, 'ship.mjs'));
  } finally {
    await removePath(copy, { recursive: true, force: true });
  }
}

/**
 * Read a repository's deterministic ship planner before anything is promoted.
 * Repositories without that planner have no structured deletion preflight.
 */
export async function shipDeletionPlan(
  cfg: JobqConfig,
  production: string,
  selected: readonly { readonly branch: string; readonly tip: string }[],
  integration: string,
): Promise<ShipDeletionPlan> {
  return withShipPlanner(cfg.repoDir, integration, { id: '', base: '', heads: [], items: [] },
    (script) => runShipPlanner(cfg, script, production, selected));
}

/** Site keys the repository's own planner says this integrated change rebuilds; null = no planner. */
export async function shipSitePlan(
  repoDir: string,
  base: string,
  head: string,
  integration: string,
): Promise<readonly string[] | null> {
  return withShipPlanner<readonly string[] | null>(repoDir, integration, null, async (script) => {
    const [resolvedBase, resolvedHead] = await Promise.all([
      git(['-C', repoDir, 'rev-parse', '--verify', `${base}^{commit}`]),
      git(['-C', repoDir, 'rev-parse', '--verify', `${head}^{commit}`]),
    ]);
    if (resolvedBase.code !== 0 || resolvedHead.code !== 0) throw new Error('site plan refs could not be resolved');
    return new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        // --sites-only: landed work is measured diff by diff, and a migration whose manifest came in a
        // later commit made the whole plan stop with MANIFEST_MISSING forever (Stvorio, 2026-11-13).
        // Migration proof is not asked here: backend-prod reads migrations by object.
        [script, 'plan', '--base', base, '--head', head, '--json', '--sites-only'],
        { cwd: repoDir, windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err !== null) return reject(new Error(`site plan failed: ${String(stderr || stdout || err.message).trim()}`));
          try {
            const parsed = JSON.parse(stdout) as { base?: unknown; head?: unknown; sites?: unknown };
            if (parsed.base !== resolvedBase.out.trim() || parsed.head !== resolvedHead.out.trim()) throw new Error('planner returned a different base or head commit');
            if (parsed.sites === null || typeof parsed.sites !== 'object' || Array.isArray(parsed.sites)) throw new Error('"sites" is not an object');
            const entries = Object.entries(parsed.sites as Record<string, unknown>);
            for (const [id, reasons] of entries) {
              if (!/^[a-z0-9][a-z0-9_-]*$/.test(id) || !Array.isArray(reasons) || reasons.some((x) => typeof x !== 'string')) {
                throw new Error(`invalid site ${JSON.stringify(id)}`);
              }
            }
            resolve(entries.map(([id]) => id));
          } catch (e) {
            reject(new Error(`site plan returned invalid JSON: ${String(e)}`));
          }
        },
      );
    });
  });
}

async function runShipPlanner(
  cfg: JobqConfig,
  script: string,
  production: string,
  selected: readonly { readonly branch: string; readonly tip: string }[],
): Promise<ShipDeletionPlan> {
  // Production gets the ticked set COMBINED, so it is planned as one head. Tip by tip, a
  // carried branch cut before its migrations' manifests landed stopped ship with
  // MANIFEST_MISSING although the ticked set brings them (Stvorio, 2026-11-12).
  const combined = selected.length > 1 ? await combinedHead(cfg.repoDir, production, selected) : null;
  const targets = combined === null ? selected : [{ branch: selected.map((s) => s.branch).join(' + '), tip: combined.head }];
  const rows = await Promise.all(targets.map((row) => new Promise<{ readonly base: string; readonly head: string; readonly items: readonly ShipDeletion[] }>((resolve, reject) => {
    execFile(
      process.execPath,
      [script, 'plan', '--base', production, '--head', row.tip, '--json'],
      { cwd: cfg.repoDir, windowsHide: true, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err !== null) return reject(new Error(`destructive preflight for ${row.branch} failed: ${String(stderr || stdout || err.message).trim()}`));
        try {
          const parsed = JSON.parse(stdout) as { base?: unknown; head?: unknown; destructive_items?: unknown };
          const base = typeof parsed.base === 'string' ? parsed.base.trim() : '';
          const head = typeof parsed.head === 'string' ? parsed.head.trim() : '';
          if (base === '' || head === '') throw new Error('missing resolved base or head commit');
          const raw = Array.isArray(parsed.destructive_items) ? parsed.destructive_items : [];
          const items = raw.map((v): ShipDeletion => {
            if (v === null || typeof v !== 'object') throw new Error('an item is not an object');
            const x = v as Record<string, unknown>;
            const id = typeof x['id'] === 'string' ? x['id'].trim() : '';
            const kind = x['kind'];
            const path = typeof x['path'] === 'string' ? x['path'].trim() : '';
            const reason = typeof x['reason'] === 'string' ? x['reason'].trim() : '';
            const source = typeof x['source'] === 'string' ? x['source'].trim() : '';
            if (id === '' || path === '' || reason === '' || source === '' || (kind !== 'migration' && kind !== 'edge-function')) {
              throw new Error(`invalid destructive item ${JSON.stringify(v)}`);
            }
            return { id, kind, path, reason, source, required: x['required'] === true };
          });
          resolve({ base, head, items });
        } catch (e) {
          reject(new Error(`destructive preflight for ${row.branch} returned invalid JSON: ${String(e)}`));
        }
      },
    );
  })));

  const bases = [...new Set(rows.map((row) => row.base))];
  if (bases.length !== 1) throw new Error('destructive preflight resolved more than one production base');
  const base = bases[0] ?? '';
  const heads = (combined === null ? selected.map((row, i) => ({ branch: row.branch, tip: rows[i]?.head ?? '' })) : combined.tips)
    .slice()
    .sort((a, b) => a.branch.localeCompare(b.branch));

  const byId = new Map<string, ShipDeletion>();
  for (const item of rows.flatMap((row) => row.items)) {
    const prior = byId.get(item.id);
    if (prior !== undefined && JSON.stringify(prior) !== JSON.stringify(item)) {
      throw new Error(`destructive item ${item.id} changed meaning between selected branches`);
    }
    byId.set(item.id, item);
  }
  const items = [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
  const payload = JSON.stringify({
    production,
    base,
    heads,
    // The combined commit is synthesized (its sha changes per call), so the id binds the real tips instead.
    resolved: combined === null ? rows.map((r): [string, string] => [r.base, r.head]).sort((a, b) => a[0].localeCompare(b[0])) : 'combined',
    items,
  });
  return { id: createHash('sha256').update(payload).digest('hex'), base, heads, items };
}

/**
 * The commit production would hold after every ticked tip is merged into it, built with
 * `merge-tree` (no working folder touched; the objects it writes are unreferenced). Null
 * when git cannot build it (an unknown tip, a conflict): the caller then plans tip by tip,
 * which is stricter, never looser.
 */
async function combinedHead(
  repoDir: string,
  production: string,
  selected: readonly { readonly branch: string; readonly tip: string }[],
): Promise<{ readonly head: string; readonly tips: readonly { readonly branch: string; readonly tip: string }[] } | null> {
  const sha = async (rev: string): Promise<string | null> => {
    const r = await git(['-C', repoDir, 'rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
    return r.code === 0 ? r.out.trim() : null;
  };
  const ancestor = async (a: string, b: string): Promise<boolean> =>
    (await git(['-C', repoDir, 'merge-base', '--is-ancestor', a, b])).code === 0;
  let head = await sha(production);
  if (head === null) return null;
  const tips: { branch: string; tip: string }[] = [];
  for (const s of selected) {
    const tip = await sha(s.tip);
    if (tip === null) return null;
    tips.push({ branch: s.branch, tip });
    if (await ancestor(tip, head)) continue;
    if (await ancestor(head, tip)) { head = tip; continue; }
    const tree = await git(['-C', repoDir, 'merge-tree', '--write-tree', head, tip]);
    if (tree.code !== 0) return null;
    const commit = await git([
      '-C', repoDir, '-c', 'user.name=Senka', '-c', 'user.email=senka@localhost',
      'commit-tree', tree.out.split(/\r?\n/)[0] ?? '', '-p', head, '-p', tip, '-m', 'ship preflight: ticked branches combined',
    ]);
    if (commit.code !== 0) return null;
    head = commit.out.trim();
  }
  return { head, tips };
}

/**
 * Merge `branch` through the owner's machine-wide orchestrator wrapper
 * (`~/.claude/bin/mq.ps1`), for a repository that has no queue of its own.
 *
 * mq.ps1 works in every repository: it runs the repository's own
 * merge-queue.ps1 when there is one, and otherwise takes the same lock, merges
 * with `--no-ff` and proves the result with `--is-ancestor`. It merges INTO the
 * branch checked out where it runs, so `integrationDir` must be the worktree
 * that holds the integration branch -- the caller finds it, never guesses it.
 *
 * Synchronous, unlike the queue: the answer is the merge's own outcome. Its
 * exit codes are the contract (0 merged, 11 lock held, 20 conflict, 21 nothing
 * to merge, 30 proof failed, 40 precondition) and are passed through untouched.
 *
 * `target` names the branch to merge INTO, so the call no longer depends on a
 * folder already holding it: mq.ps1 finds that folder, or makes one for this
 * merge and removes it after. Measured 2026-09-26 in Senka, whose `main` was
 * checked out nowhere -- without it the merge had nowhere to go.
 */
export async function mergeWithMq(
  mqScript: string,
  integrationDir: string,
  branch: string,
  target?: string,
  timeoutMs = 300_000,
  /** `-Force`: re-run the integration check that already went red on these exact inputs (a flaky test). */
  force = false,
): Promise<MergeResult> {
  if (branch.trim() === '' || /\s/.test(branch)) return { ok: false, exitCode: 40, output: `not a branch name: "${branch}"` };
  if (target !== undefined && (target.trim() === '' || /\s/.test(target))) {
    return { ok: false, exitCode: 40, output: `not a branch name: "${target}"` };
  }
  const args = ['-File', mqScript, 'merge', '-Branch', branch, ...(target !== undefined ? ['-Target', target] : []), ...(force ? ['-Force'] : [])];
  const { code, text } = await runPwsh(args, integrationDir, timeoutMs);
  return code === 0 ? { ok: true, output: text.trim() } : { ok: false, exitCode: code, output: text.trim() };
}

/**
 * Does this repository merge through an orchestrator? Its own when
 * `development:scripts/merge-queue.ps1` exists; otherwise mq.ps1 is asked
 * (`which`), since it may run the canonical one from its home. When it does, mq.ps1 runs that script, whose `merge` refuses with
 * exit 40 ("Nemas lock") unless `request` took the lock first, FROM THE SAME
 * FOLDER (the lock's owner is the folder it was taken in).
 *
 * Only git's own "no such object" (exit 1 under --quiet) means no. Any other
 * failure -- git missing, not a repository -- is said, never read as "no":
 * that answer would send a Stvorio merge down the path that always ends in 40.
 */
export async function hasOrchestrator(dir: string, mqScript?: string): Promise<boolean | { readonly error: string }> {
  const r = await git(['-C', dir, 'rev-parse', '--verify', '--quiet', 'development:scripts/merge-queue.ps1']);
  if (r.code === 0) return true;
  if (r.code !== 1) return { error: `could not tell whether ${dir} merges through an orchestrator: ${r.out || `git exit ${r.code}`}` };
  if (mqScript === undefined) return false;
  /*
   * No orchestrator of its own -- but since 2026-10-03 mq.ps1 runs the canonical
   * orchestrator in EVERY repository (from its configured home), so mq.ps1 is
   * asked which path it will take. `which` answers "orchestrator ..." or
   * "fallback ...". An mq.ps1 from before that verb answers it like any
   * non-merge verb of its fallback (exit 40, "podrzava SAMO merge"): that IS the
   * fallback, so it reads as false. Anything else is said, never guessed.
   *
   * Only "fallback nema mq-home.txt" (no home ever configured) is a plain no. A
   * home that is configured but unusable is an error: falling back would merge
   * without proving the merged tree, and mq.ps1 itself refuses that merge.
   * The answer is looked for line by line -- stdout and stderr arrive in one
   * stream, and a stray first line must not turn a clear answer into an error.
   */
  const w = await runPwsh(['-File', mqScript, 'which'], dir, 30_000);
  if (w.code === 124) return { error: `mq.ps1 which did not answer within 30 s in ${dir}; nothing was locked` };
  const answer = w.text.split(/\r?\n/).map((l) => l.trim()).find((l) => /^(orchestrator|fallback)\b/.test(l)) ?? '';
  if (w.code === 0 && /^orchestrator\b/.test(answer)) return true;
  if (w.code === 0 && /^fallback nema mq-home\.txt$/.test(answer)) return false;
  if (w.code === 0 && /^fallback\b/.test(answer)) {
    return { error: `the canonical orchestrator is configured but unusable (${answer.slice('fallback '.length)}); fix mq-home.txt or its repository` };
  }
  if (w.code === 40 && /podrzava SAMO/.test(w.text) && /Trazeno je 'which'/.test(w.text)) return false;
  return { error: `mq.ps1 which did not answer (exit ${w.code}): ${w.text.trim().split(/\r?\n/).slice(-2).join(' | ')}` };
}

function git(args: readonly string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(gitBin(), [...args], { windowsHide: true }, (err, out, errOut) => {
      // A spawn failure (ENOENT: no git) has a string code: 127, never 1, so
      // it can never pass for git's "not found" answer.
      const code = err === null ? 0 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 127;
      resolve({ code, out: `${out}${err === null ? '' : errOut}`.trim() });
    });
  });
}

/** clearStaleMergeFolder's reason when a live merge may own the folder; mergeThroughOrchestrator waits on it. */
const LOCK_NAMES_IT = 'the merge lock names it';

/**
 * Remove the orchestrator's own throwaway merge folder left by an interrupted
 * attempt -- but only when it is PROVEN to hold nothing. Null when there was
 * nothing to clear or it was cleared; otherwise the reason it was left alone.
 *
 * merge-queue.ps1 refuses (exit 40) while `<repo>-wt/merge-<target>` beside
 * the branch's folder exists, and asks a person to look and run `abort` --
 * which itself needs the lock that `request` just released. Measured
 * 2026-10-02: wip/session-8840bc87 failed this way after a killed attempt, as
 * jobs 0126 and 0135 had. The folder is detached at a merge commit that never
 * reached the target; with no edits, no conflict and no merge in progress,
 * removing it loses nothing, which is exactly what `abort` would do.
 */
export async function clearStaleMergeFolder(branchDir: string, target: string): Promise<string | null> {
  const top = await git(['-C', branchDir, 'rev-parse', '--show-toplevel']);
  // Not a readable git folder: nothing here can be proven safe to remove, and
  // the orchestrator's own `request` reports the folder far better than this.
  if (top.code !== 0) return null;
  const root = top.out.replace(/\\/g, '/');
  const mw = `${root.slice(0, root.lastIndexOf('/'))}/${root.slice(root.lastIndexOf('/') + 1)}-wt/merge-${target}`;
  try {
    await access(mw);
  } catch {
    return null;
  }
  const keep = (why: string) => `a leftover merge folder ${mw} was left alone (${why}); look at it, then run merge-queue.ps1 abort`;
  // A live merge may be using it right now.
  const common = await git(['-C', branchDir, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common.code !== 0) return keep('git common dir unreadable');
  const owner = await readJson<{ mergeWorktree?: unknown; worktree?: unknown }>(join(common.out, 'merge-orchestrator', 'lock', 'owner.json')).catch((e: unknown) =>
    (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : { unreadable: true },
  );
  if (owner !== null && 'unreadable' in owner) return keep('the merge lock is unreadable, so it may be in use');
  const same = (p: unknown) => typeof p === 'string' && p.replace(/\\/g, '/').toLowerCase() === mw.toLowerCase();
  if (owner !== null && (same(owner.mergeWorktree) || same(owner.worktree))) return keep(LOCK_NAMES_IT);

  // An ORPHAN: the folder stands at the orchestrator's own path, but git no
  // longer keeps it as a worktree (removed underneath, or registration pruned).
  // Measured 2026-10-02: a second process removed the worktree mid-proof and
  // left the directory; the orchestrator then reported "is not a working tree"
  // and asked a person. Nothing in it is tracked by anyone -- a scratch copy.
  const prune = await git(['-C', branchDir, 'worktree', 'prune']);
  if (prune.code !== 0) return keep(`git worktree prune failed: ${prune.out}`);
  const list = await git(['-C', branchDir, 'worktree', 'list', '--porcelain']);
  if (list.code !== 0) return keep(`git worktree list failed: ${list.out}`);
  const registered = list.out
    .split(/\r?\n/)
    .filter((l) => l.startsWith('worktree '))
    .some((l) => same(l.slice('worktree '.length)));
  if (!registered) {
    const own = await git(['-C', mw, 'rev-parse', '--show-toplevel']);
    // A folder that is its own repository (or inside another) is not ours to remove.
    if (own.code === 0 && !same(own.out)) return keep(`it is inside another repository (${own.out})`);
    if (own.code === 0) return keep('it is a git repository of its own, not a throwaway merge folder');
    // Failure is read back below (access), never swallowed.
    await removePath(mw, { recursive: true, force: true }).catch(() => undefined);
    try {
      await access(mw);
      return keep('removing the orphaned folder failed (a file in it is in use)');
    } catch {
      return null;
    }
  }

  const status = await git(['-C', mw, 'status', '--porcelain']);
  if (status.code !== 0) return keep(`git cannot read it: ${status.out}`);
  if (status.out !== '') return keep('it holds changes');
  const head = await git(['-C', mw, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  if (head.code === 0) return keep('a merge is in progress in it');
  const branch = await git(['-C', mw, 'symbolic-ref', '--quiet', 'HEAD']);
  if (branch.code === 0) return keep(`it holds a branch (${branch.out}), not a throwaway detached merge`);
  const rm = await git(['-C', branchDir, 'worktree', 'remove', '--force', mw]);
  try {
    await access(mw);
    return keep(`removing it failed: ${rm.out || 'still there'}`);
  } catch {
    return null;
  }
}

/**
 * The orchestrator's merge runs the integration proof (typecheck, tests,
 * build) on the merged tree: measured 2026-10-02 at ~14 minutes. Five minutes
 * killed it mid-proof and left the lock behind.
 */
export const ORCHESTRATED_MERGE_MS = 50 * 60_000;

/** Room for what a merge does besides the proof: plan, merge, install, build. */
export const MERGE_BEYOND_PROOF_MS = 15 * 60_000;

/**
 * How long one orchestrated merge may run in the repository at `dir`: the
 * proof budget the orchestrator itself obeys -- env MQ_PROOF_TIMEOUT_SEC, else
 * `git config mq.proofTimeoutSec`, the same order merge-queue.ps1 reads them
 * in -- TWICE (the orchestrator re-runs a proof that failed only on worker
 * timeouts), plus room for the rest of the merge. Never less than
 * ORCHESTRATED_MERGE_MS.
 *
 * Measured 2026-10-09: Senka's proof budget was raised to 5400 s and every
 * merge was still cut at exactly 3 000 000 ms -- by THIS daemon, killing mq.ps1
 * while the proof was still running (three merges of fix/fast-start). The
 * repository says how long its proof takes; the daemon must not cut it shorter.
 */
export async function orchestratedMergeMs(dir: string, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  // Whole decimal seconds only, like PowerShell's [int]::TryParse in the
  // orchestrator: "1e4" or "0x10" must not mean something here that the
  // orchestrator reads as "no budget".
  const whole = (s: string | undefined): number => (s !== undefined && /^\s*\d+\s*$/.test(s) ? Number(s) : NaN);
  let sec = whole(env['MQ_PROOF_TIMEOUT_SEC']);
  if (!(sec > 0)) {
    const r = await git(['-C', dir, 'config', '--get', 'mq.proofTimeoutSec']);
    sec = r.code === 0 ? whole(r.out) : NaN;
  }
  if (!(sec > 0)) return ORCHESTRATED_MERGE_MS;
  return Math.max(ORCHESTRATED_MERGE_MS, 2 * sec * 1000 + MERGE_BEYOND_PROOF_MS);
}

/**
 * Merge `branch` in a repository that keeps its own orchestrator: `request`
 * (take the lock, or learn whose turn it is), then `merge`, both from
 * `branchDir` -- the folder that has the branch checked out. Never from the
 * folder holding the integration branch: the orchestrator refuses to run on a
 * protected branch, and the lock must belong to the folder that merges.
 *
 * Until 2026-10-02 the daemon ran `merge` alone from the integration folder,
 * so every merge of a Stvorio branch from Senka ended in exit 40 "Nemas lock".
 *
 * Exit codes pass through untouched: 10/11 not this one's turn, 12 a dead lock
 * kept for a person, 21 nothing to merge, 40 precondition, 20 conflict, 30 the
 * integration proof failed.
 */
export async function mergeThroughOrchestrator(
  mqScript: string,
  branchDir: string,
  branch: string,
  target?: string,
  timeoutMs?: number,
  /** `-Force` on the merge: re-run the integration check that already went red on these exact inputs (a flaky test). */
  force = false,
  /** Where the checks write how long they waited their turn; that time is added to every limit here. */
  waitFile: string = newWaitFile(),
): Promise<MergeResult> {
  if (branch.trim() === '' || /\s/.test(branch)) return { ok: false, exitCode: 40, output: `not a branch name: "${branch}"` };
  if (target !== undefined && (target.trim() === '' || /\s/.test(target))) {
    return { ok: false, exitCode: 40, output: `not a branch name: "${target}"` };
  }
  const tail = target !== undefined ? ['-Target', target] : [];
  const stale = await clearStaleMergeFolder(branchDir, target ?? 'development');
  if (stale !== null) {
    // The lock names THIS branch's merge folder and its process lives: an earlier
    // run of this same merge (one that outlived a daemon restart, 2026-11-11
    // backmerge/main-0398eb8f) is still landing it. Wait like any held lock (11);
    // the queue re-reads git afterwards. Dead holder, other branch: still refused.
    if (stale.includes(LOCK_NAMES_IT)) {
      const h = await readLockHolder(branchDir).catch(() => null);
      if (h !== null && h.alive === true && h.branch === branch) {
        return { ok: false, exitCode: 11, output: `an earlier run of this merge still holds the lock (${h.words}); waiting for it` };
      }
    }
    return { ok: false, exitCode: 40, output: stale };
  }
  const req = await runPwsh(['-File', mqScript, 'request', '-Branch', branch, ...tail], branchDir, 5 * 60_000);
  if (req.code !== 0) return { ok: false, exitCode: req.code, output: `request: ${req.text.trim()}` };
  const m = await runPwsh(['-File', mqScript, 'merge', '-Branch', branch, ...tail, ...(force ? ['-Force'] : [])], branchDir, timeoutMs ?? (await orchestratedMergeMs(branchDir)), undefined, waitFile);
  const output = `${req.text.trim()}\n${m.text.trim()}`.trim();
  return m.code === 0 ? { ok: true, output } : { ok: false, exitCode: m.code, output };
}

/**
 * The merge path of a repository that keeps no queue: `mq.ps1`, told the
 * integration branch. The same path the panel's merge button takes; a session's
 * `submit_merge` needs it too, or a model in such a repository has no way to
 * merge at all -- policy refuses `git merge` and points it at `submit_merge`.
 */
export interface MqRoute {
  /** Absolute path to `~/.claude/bin/mq.ps1`. */
  readonly script: string;
  /** Where mq.ps1 runs: the folder holding the integration branch, or the session's folder. */
  readonly dir: string;
  /** The integration branch, read from the repository, never assumed. */
  readonly target: string;
  /**
   * Run right before the merge: re-reads where the target is checked out and
   * refuses a folder that must not be merged into. Its `dir` replaces `dir`.
   */
  readonly prepare?: () => Promise<{ readonly dir: string } | { readonly error: string }>;
  /** Run after a green merge (moves the live folder); its line is appended to the answer. */
  readonly after?: () => Promise<string | null>;
  /**
   * The daemon's merge queue. When present, submit_merge hands the branch to
   * it (conflicts resolved, every step in the side list) instead of running
   * mq.ps1 itself.
   */
  readonly enqueue?: (branch: string) => Promise<{ readonly id: string; readonly words: string } | { readonly error: string }>;
}

/**
 * What a turn in a queue-less repository gets for submit_merge: the route, or
 * the reason there is none. The reason travels to the model instead of being
 * dropped at turn start, where it would come back as a bare "not configured".
 */
export type MqFallback = MqRoute | { readonly error: string };

/**
 * The route for ANOTHER repository (submit_merge `repo`), asked for by any
 * folder of it: a worktree of it, its main checkout, or a folder inside
 * either. The daemon
 * answers with the same MqRoute the session's own repository gets -- the same
 * queue, declared target and guards -- or with why there is none (a folder no
 * approval covers). Needed because the branch's name alone cannot say which
 * repository: the approved worktree carries the same wip/session-<id> name as
 * the session's own.
 */
export type MqRouteFor = (repo: string) => Promise<MqFallback>;

export interface JobqConfig {
  /** Absolute path to jobq.ps1 in the repo that owns the queue. */
  readonly scriptPath: string;
  /** Working directory for the call -- the repo, not this one. */
  readonly repoDir: string;
}

export type SubmitResult =
  | { readonly ok: true; readonly jobId: string; readonly output: string }
  | { readonly ok: false; readonly exitCode: number; readonly output: string };

/** How long a submit may still talk after "Primljeno" -- room for its worker-confirmation line, no more. */
export const AFTER_ACCEPTED_MS = 5_000;
/** jobq.ps1 submit prints this only after the job file is written; a refusal never prints it. */
const ACCEPTED = /^Primljeno: \S+/m;

/**
 * `accepted`: for `jobq.ps1 submit` only. Once its output matches, the job is
 * on disk and submit can only exit 0, so stop waiting soon after: a worker it
 * raised can hold our pipes for its whole run (job 0242, 2026-10-23: a 43-minute
 * ship-it read here as a 60 s timeout). The process is left running, not killed
 * -- it may still be starting that worker.
 */
function runPwsh(args: readonly string[], cwd: string, timeoutMs: number, accepted?: RegExp, waitFile?: string): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    const child = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], {
      cwd,
      windowsHide: true,
      // Never the daemon's SENKA_REAL_CLI: mq.ps1 and jobq.ps1 run the
      // orchestrator, whose proof runs this repository's suite on the merged
      // tree. Inherited, it switched on the tests that call the REAL Codex --
      // measured 2026-10-05, fix/pinned-user-message -> main refused twice with
      // exit 30 on the one real-Codex test in tiers.test.ts, which a suite run
      // without the variable skips.
      // SENKA_MQ_DIRECT: ~/.claude/bin/mq.ps1 hands every `merge` to THIS queue
      // (one door, 2026-10-07). When Senka herself lands a merge through it, it
      // must run there -- without the mark it would come straight back here.
      env: { ...workerEnv(), SENKA_MQ_DIRECT: '1', ...(waitFile !== undefined ? { PROOF_WAIT_FILE: waitFile } : {}) },
    });
    let text = '';
    const late = (): void => {
      child.kill();
      // Killed from outside, the script's own cleanup never ran: say what it
      // may have left, or the next merge's "lock held" / "folder exists" reads
      // as another session's doing. A submit never takes the merge lock.
      resolve({
        code: 124,
        text: accepted !== undefined
          ? `${text}\n[timed out after ${timeoutMs}ms before the queue answered "Primljeno" -- check the queue list before submitting again]`
          : `${text}\n[timed out after ${timeoutMs}ms -- the merge lock (.git/merge-orchestrator/lock) and a <repo>-wt/mq-<target> folder may be left behind]`,
      });
    };
    let cancel = limitWork(timeoutMs, waitFile ?? newWaitFile(), late);
    const onData = (d: Buffer): void => {
      const seen = accepted?.test(text) === true;
      text += d.toString('utf8');
      if (!seen && accepted?.test(text) === true) {
        cancel();
        const t = setTimeout(() => resolve({ code: 0, text }), AFTER_ACCEPTED_MS);
        cancel = () => clearTimeout(t);
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => { cancel(); resolve({ code: 127, text: `${text}\n${e.message}` }); });
    // No exit code means a signal ended it. That is a failure, never 0: every
    // caller reads 0 as "merged".
    child.on('close', (code, signal) => {
      cancel();
      resolve(code === null ? { code: 1, text: `${text}\n[ended by ${signal ?? 'a signal'}, no exit code]` } : { code, text });
    });
  });
}

/**
 * Hand a merge to the queue and return immediately.
 *
 * WHO may ask for a ship-it, and who may not.
 *
 * This used to expose merges only, with a note saying production is authorised
 * by the owner saying the phrase out loud and that a daemon must never infer it
 * from a chat message. That reasoning still holds completely -- and it is about
 * a MODEL deciding on its own. It was never about the owner.
 *
 * `submitShipIt` exists for one caller: a button the owner presses. Pressing it
 * IS the phrase -- a deliberate act by the person whose production it is, not
 * an inference drawn from prose by something that read a conversation. The
 * queue's `-ShipItPhrase` switch says the same thing in its own comment: the
 * producing session sets it because IT heard the phrase.
 *
 * What must never happen is a model reaching this function. The route that
 * calls it is not a tool, is not in any toolset, and is reachable only from the
 * panel -- checked by a test, because a comment cannot enforce it.
 */
export async function submitMerge(cfg: JobqConfig, branch: string, timeoutMs = 60_000): Promise<SubmitResult> {
  if (branch.trim() === '') return { ok: false, exitCode: 40, output: 'no branch given' };

  const { code, text } = await runPwsh(
    ['-File', cfg.scriptPath, 'submit', '-Type', 'merge', '-Branch', branch],
    cfg.repoDir,
    timeoutMs,
    ACCEPTED,
  );

  if (code !== 0) return { ok: false, exitCode: code, output: text.trim() };
  return readJobId(text);
}

/**
 * The job id out of the queue's own reply.
 *
 * Shared by both submitters so one of them cannot quietly stop recognising a
 * real acceptance. Its absence is REPORTED rather than papered over with an
 * empty string: "submitted" with no id cannot be followed up afterwards and
 * would read as success.
 *
 * The real queue answers `Primljeno: 0077-merge` -- a counter and the type. An
 * earlier matcher accepted only UUIDs, so a genuinely accepted submission was
 * reported as a failure. Measured 2026-09-18 against the live queue.
 */
function readJobId(text: string): SubmitResult {
  const id = /\b(\d{3,}-(?:merge|ship-it)|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|job-[\w-]+)\b/i.exec(text);
  return id === null
    ? { ok: false, exitCode: 50, output: `submitted but no job id in output:\n${text.trim()}` }
    : { ok: true, jobId: id[1] ?? '', output: text.trim() };
}

/**
 * Hand a SHIP-IT to the queue: production, on the owner's own say-so.
 *
 * This is the whole chain -- aligning the production branch, running the
 * pending migrations against the production database, deploying edge functions,
 * uploading the frontend bundle. None of it is idempotent, which is why
 * `jobq.ps1` BLOCKS a ship-it job that dies half-way instead of retrying it: to
 * re-run half-applied production steps with nobody watching is the failure that
 * design exists to prevent.
 *
 * `-ShipItPhrase` is passed because the caller heard the owner ask for it. The
 * only caller is a route the panel reaches when the owner presses a button and
 * confirms; no model can reach it, and a test pins that.
 *
 * Deleting data is NOT part of this and never becomes part of it by pressing a
 * button. That stays a separate, spoken decision.
 *
 * WHICH branches go is named, never implied. Until 2026-09-24 this passed no
 * branch, the queue recorded whatever the repo folder had checked out, and the
 * worker published everything in development -- the exact over-promotion the
 * owner's selective rule of 2026-09-14 exists against. The caller has already
 * checked every name against what is actually waiting.
 *
 * ONE job for all of them, not one per branch: migrations, edge functions and
 * the frontend must run once, after every ticked branch is promoted. The names
 * travel space-separated in `-Branch`; git forbids whitespace in a ref name, so
 * a space can never be part of one -- which is also why a name carrying any is
 * refused here rather than joined into something that splits differently.
 */
export interface ShipDestructiveApproval {
  readonly id: string;
  readonly planId: string;
  readonly base: string;
  readonly heads: readonly { readonly branch: string; readonly tip: string }[];
  readonly approvedUtc: string;
  readonly approvedBy: string;
  readonly items: readonly string[];
}

export type ShipApprovalVerdict =
  | { readonly ok: true; readonly approval: ShipDestructiveApproval }
  | { readonly ok: false; readonly stale: boolean; readonly missingRequired: readonly ShipDeletion[] };

/** Validate a card answer against the exact measured plan and bind it to one idempotency key. */
export function resolveShipApproval(
  plan: ShipDeletionPlan,
  raw: unknown,
  approvedUtc = new Date().toISOString(),
  approvedBy = 'owner',
): ShipApprovalVerdict {
  const given = raw !== null && typeof raw === 'object' ? raw as Record<string, unknown> : null;
  const items = Array.isArray(given?.['items'])
    ? [...new Set(given['items'].filter((x): x is string => typeof x === 'string'))].sort()
    : [];
  const known = new Set(plan.items.map((x) => x.id));
  const stale = given?.['planId'] !== plan.id || items.some((x) => !known.has(x));
  const missingRequired = plan.items.filter((x) => x.required && !items.includes(x.id));
  if (given === null || stale || missingRequired.length > 0) return { ok: false, stale, missingRequired };
  return {
    ok: true,
    approval: {
      id: createHash('sha256').update(`${plan.id}\0${JSON.stringify(items)}`).digest('hex'),
      planId: plan.id,
      base: plan.base,
      heads: plan.heads,
      approvedUtc,
      approvedBy,
      items,
    },
  };
}

/** Reuse the owner's durable answer only when the exact measured plan still matches. */
export async function findShipApproval(
  cfg: JobqConfig,
  plan: ShipDeletionPlan,
): Promise<ShipDestructiveApproval | undefined> {
  const { code, text } = await runPwsh(
    ['-File', cfg.scriptPath, 'list', '-Json'],
    cfg.repoDir,
    60_000,
  );
  if (code !== 0) throw new Error(`could not read prior destructive approvals: ${text.trim()}`);
  let jobs: unknown;
  try {
    jobs = JSON.parse(text.replace(/^\uFEFF/, '').trim());
  } catch (e) {
    throw new Error(`destructive approval list returned invalid JSON: ${String(e)}`);
  }
  const values = Array.isArray(jobs)
    ? jobs
    : jobs !== null && typeof jobs === 'object'
      ? [jobs]
      : [];
  const ordered = [...values].sort((a, b) => Number((b as Record<string, unknown>)['seq'] ?? 0) - Number((a as Record<string, unknown>)['seq'] ?? 0));
  for (const value of ordered) {
    if (value === null || typeof value !== 'object') continue;
    const raw = (value as Record<string, unknown>)['destructiveApproval'];
    if (raw === null || typeof raw !== 'object') continue;
    const approval = raw as Record<string, unknown>;
    if (approval['planId'] !== plan.id) continue;
    const verdict = resolveShipApproval(
      plan,
      { planId: plan.id, items: approval['items'] },
      typeof approval['approvedUtc'] === 'string' ? approval['approvedUtc'] : '',
      typeof approval['approvedBy'] === 'string' ? approval['approvedBy'] : 'owner',
    );
    if (verdict.ok && verdict.approval.id === approval['id']) return verdict.approval;
  }
  return undefined;
}

export async function submitShipIt(
  cfg: JobqConfig,
  branches: readonly string[],
  timeoutMs = 60_000,
  approval?: ShipDestructiveApproval,
): Promise<SubmitResult> {
  if (branches.length === 0) return { ok: false, exitCode: 40, output: 'no branch ticked' };
  for (const b of branches) {
    if (b === '' || /\s/.test(b)) return { ok: false, exitCode: 40, output: `not a branch name: "${b}"` };
  }

  const { code, text } = await runPwsh(
    [
      '-File', cfg.scriptPath, 'submit', '-Type', 'ship-it', '-ShipItPhrase', '-Branch', branches.join(' '),
      ...(approval === undefined
        ? []
        : [
            '-ApprovalId', approval.id,
            '-ApprovalPlanId', approval.planId,
            '-ApprovalBase', approval.base,
            '-ApprovedHeadsJson', JSON.stringify(approval.heads),
            '-ApprovedDestructive', approval.items.join(','),
            '-ApprovalUtc', approval.approvedUtc,
            '-ApprovalBy', approval.approvedBy,
          ]),
    ],
    cfg.repoDir,
    timeoutMs,
    ACCEPTED,
  );

  if (code !== 0) return { ok: false, exitCode: code, output: text.trim() };
  return readJobId(text);
}

/**
 * Is a queued job getting anywhere? The one question the owner asks of the list.
 *
 *   moving   a worker holds it and is still beating
 *   waiting  in line behind others, and a live worker is draining the line
 *   stuck    nothing is moving it: its worker stopped beating, or no worker runs
 *   blocked  the queue stopped it and handed it to the owner
 */
export type JobMotion = 'moving' | 'waiting' | 'stuck' | 'blocked';

export interface QueuedJob {
  readonly id: string;
  readonly type: string;
  /** One short phrase in English: what the job is doing right now. */
  readonly status: string;
  readonly branch: string;
  readonly state: 'queued' | 'claimed' | 'blocked';
  /** Place in line, 1 = being worked on (or next); null for a blocked job. */
  readonly position: number | null;
  readonly motion: JobMotion;
  /** When the current state began (claimed / queued / blocked), ISO. */
  readonly since: string;
  readonly attempts: number;
  /** Why it stopped, or how the last attempt ended -- only when there is one. */
  readonly note?: string;
}

/**
 * Who holds a repository's merge lock, and whether that is still fine.
 *
 *   ok          a live holder, inside the time a merge takes
 *   too-long    alive by the orchestrator's own rule, but held longer than any
 *               healthy merge -- most likely hung. Said at once; never stops a
 *               waiting merge by itself and never kills anything by itself.
 *   dead        not alive by the orchestrator's own rule
 *   human       kept on purpose for a person (a conflict being resolved) --
 *               never red, never offered to break
 *   unreadable  the lock has no readable owner past the acquisition window;
 *               the orchestrator refuses to break that blind, and so does this
 *
 * Liveness is the ORCHESTRATOR's rule, copied, never a rule of Senka's own
 * (merge-queue.ps1 Test-OwnerAlive / Test-RunnerAlive, on development):
 *   runner present -> that process exists AND its start time matches the
 *                     recorded pidStartUtc within 2 s; anything unmeasurable
 *                     counts as alive ("do not declare death")
 *   no runner      -> heartbeat age within leaseSeconds (the top-level pid is a
 *                     short-lived request/merge process and proves nothing)
 *   mq.ps1 plain   -> its pid exists and started no later than the lock
 * A first version judged by the top-level pid and called every lock between
 * runner phases dead -- found by the silent-failure gate, 2026-10-03.
 */
export interface LockHolder {
  readonly branch: string;
  readonly phase: string;
  readonly worktree: string;
  readonly heldMs: number;
  readonly alive: boolean | null;
  readonly verdict: 'ok' | 'too-long' | 'dead' | 'human' | 'unreadable';
  /** The process doing the work (runner, or a plain lock's pid), when there is one. */
  readonly pid: number | null;
  /** Recorded identity of that process: start time (runner) or the lock's acquire time (plain). */
  readonly pidStartUtc: string | null;
  readonly acquiredUtc: string;
  readonly plain: boolean;
  /**
   * Can "Otkljucaj" actually free it? Dead, or hung WITH a recorded process to
   * stop. A too-long lock with no process recorded (a long `acquired` phase,
   * heartbeat inside its lease) cannot be broken -- the orchestrator refuses --
   * so no button is offered for it.
   */
  readonly breakable: boolean;
  /** One line for the owner, in English. */
  readonly words: string;
}

/**
 * The longest a healthy holder keeps the lock. An orchestrated merge (Stvorio)
 * proves the merged tree inside the lock: measured 14-35 min on 2026-10-02, so
 * 45 leaves headroom. A plain mq.ps1 merge has no build: 10 is generous.
 */
export const HOLD_LIMIT_ORCHESTRATED_MS = 45 * 60_000;
export const HOLD_LIMIT_PLAIN_MS = 10 * 60_000;

/** Does a process with this pid exist? null when it cannot be told. */
export function processAlive(pid: unknown): boolean | null {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    return null;
  }
}

/**
 * A process's start time and command line, from Windows itself -- the identity
 * the orchestrator records and checks, since pids are reused. null = unmeasured.
 */
export async function processIdentity(pid: number): Promise<{ readonly startUtc: number; readonly commandLine: string } | null> {
  const r = await runPwsh(
    ['-Command', `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p) { $p.CreationDate.ToUniversalTime().ToString('o'); $p.CommandLine }`],
    process.cwd(),
    20_000,
  );
  if (r.code !== 0) return null;
  const [start = '', ...rest] = r.text.trim().split(/\r?\n/);
  const t = Date.parse(start.trim());
  return Number.isNaN(t) ? null : { startUtc: t, commandLine: rest.join(' ').trim() };
}

const startCache = new Map<number, { at: number; startUtc: number | null }>();
/** Start time of `pid`, remembered for 30 s (the panel asks every 5 s). */
async function startOf(pid: number, now: number): Promise<number | null> {
  const c = startCache.get(pid);
  if (c !== undefined && now - c.at < 30_000) return c.startUtc;
  const id = await processIdentity(pid).catch(() => null);
  startCache.set(pid, { at: now, startUtc: id?.startUtc ?? null });
  return id?.startUtc ?? null;
}

/** The holder of `repoDir`'s merge lock, or null when the lock is free (or this is no repository). */
export async function readLockHolder(repoDir: string, now = Date.now()): Promise<LockHolder | null> {
  let common: string;
  try {
    common = await gitCommonDir(repoDir);
  } catch (e) {
    // A folder that is not a repository has no merge lock; anything else is said.
    if (/not a git repository/i.test(String((e as Error).message ?? e))) return null;
    throw e;
  }
  const dir = join(common, 'merge-orchestrator', 'lock');
  let dirStat: Awaited<ReturnType<typeof stat>>;
  try {
    dirStat = await stat(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  const sinceDir = now - dirStat.birthtimeMs;
  type Owner = {
    branch?: unknown; phase?: unknown; worktree?: unknown; pid?: unknown; acquiredUtc?: unknown; mode?: unknown;
    heartbeatUtc?: unknown; leaseSeconds?: unknown; heldBy?: unknown;
    // Where the merged tree's proof is judged right now ("provera na Fly-u
    // (16 jezgara) od 21:30"), written by merge-queue.ps1 Set-RemoteNote.
    remote?: unknown;
    runner?: { pid?: unknown; pidStartUtc?: unknown } | null;
  };
  let o: Owner | null = null;
  let readError = '';
  try {
    o = await readJson<Owner>(join(dir, 'owner.json'));
    if (o === null || typeof o !== 'object') { readError = 'empty record'; o = null; }
  } catch (e) {
    readError = (e as NodeJS.ErrnoException).code ?? (e instanceof Error ? e.message : String(e));
  }
  const empty = { branch: '', phase: '', worktree: '', alive: null, pid: null, pidStartUtc: null, acquiredUtc: '', plain: false, breakable: false } as const;
  if (o === null) {
    // mkdir is atomic, the owner write right after it is not: a young lock
    // with no owner is a session mid-acquire (the orchestrator's own rule).
    if (sinceDir < 10_000) return { ...empty, heldMs: sinceDir, verdict: 'ok', words: 'the lock is being taken right now' };
    return {
      ...empty, heldMs: sinceDir, verdict: 'unreadable',
      words: `lock with no readable owner (${readError}), ${minutes(sinceDir)} — do not break it blindly; look at ${dir}`,
    };
  }
  const branch = str(o.branch);
  const phaseRaw = str(o.phase);
  const remote = str(o.remote);
  // The remote note rides on the phase words, so every place that shows the
  // lock (panel, notices) says where the proof runs -- the phase itself stays
  // the orchestrator's word, because lock liveness is judged by it.
  const phase = (LOCK_PHASE_WORDS[phaseRaw] ?? (phaseRaw !== '' ? phaseRaw : 'merging')) + (remote !== '' ? ` (${remote})` : '');
  const acquiredUtc = str(o.acquiredUtc);
  const a = ageMs(acquiredUtc, now);
  const heldMs = Number.isFinite(a) ? a : sinceDir;
  const plain = str(o.mode) === 'mq-fallback';
  const base = `${branch || '?'} · ${phase} · ${minutes(heldMs)}`;
  const runner = o.runner && typeof o.runner === 'object' ? o.runner : null;
  const runnerPid = runner !== null && typeof runner.pid === 'number' ? runner.pid : null;
  const pid = runnerPid ?? (plain && typeof o.pid === 'number' ? o.pid : null);
  const pidStartUtc = runner !== null ? str(runner.pidStartUtc) || null : plain ? acquiredUtc || null : null;
  const common_ = { branch, phase, worktree: str(o.worktree), heldMs, pid, pidStartUtc, acquiredUtc, plain, breakable: false };

  if (str(o.heldBy) === 'human' || phaseRaw === 'awaiting-human') {
    return { ...common_, alive: null, verdict: 'human', words: `${base} · left to a person (conflict being resolved) — not touching it` };
  }

  // Liveness, by the orchestrator's rule.
  let alive: boolean | null;
  if (runnerPid !== null) {
    const exists = processAlive(runnerPid);
    if (exists === false) alive = false;
    else if (exists === null || pidStartUtc === null) alive = true;
    else {
      const started = await startOf(runnerPid, now);
      const recorded = Date.parse(pidStartUtc);
      alive = started === null || Number.isNaN(recorded) ? true : Math.abs(started - recorded) < 2_000;
    }
  } else if (plain) {
    const exists = processAlive(pid);
    if (exists === false) alive = false;
    else if (exists === null || pid === null) alive = true;
    else {
      // A reused pid started AFTER the lock was taken: not the holder.
      const started = await startOf(pid, now);
      const acquired = Date.parse(acquiredUtc);
      alive = started === null || Number.isNaN(acquired) ? true : started <= acquired + 2_000;
    }
  } else {
    const lease = (typeof o.leaseSeconds === 'number' ? o.leaseSeconds : 1800) * 1000;
    const beat = ageMs(str(o.heartbeatUtc), now);
    alive = Number.isFinite(beat) ? beat <= lease : false;
  }

  if (alive === false) {
    return { ...common_, breakable: true, alive, verdict: 'dead', words: `${base} · the process is no longer running — lock abandoned` };
  }
  const limit = plain ? HOLD_LIMIT_PLAIN_MS : HOLD_LIMIT_ORCHESTRATED_MS;
  if (heldMs > limit) {
    return { ...common_, breakable: pid !== null, alive, verdict: 'too-long', words: `${base} · held longer than ${minutes(limit)} — probably stuck` };
  }
  return { ...common_, alive, verdict: 'ok', words: `${base} · running` };
}

/**
 * Worktrees of the repository with a merge left half-done (MERGE_HEAD or a
 * stale index.lock). Any git answer other than "yes" (0) / "no" (1) is an
 * error, never "no".
 */
async function halfFinishedMerges(repoDir: string): Promise<{ readonly found: readonly string[] } | { readonly error: string }> {
  const list = await git(['-C', repoDir, 'worktree', 'list', '--porcelain']);
  if (list.code !== 0) return { error: `git worktree list: ${list.out}` };
  const found: string[] = [];
  for (const line of list.out.split(/\r?\n/)) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length);
    try {
      await access(wt);
    } catch {
      continue; // a pruned/missing folder holds no merge
    }
    const head = await git(['-C', wt, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
    if (head.code === 0) found.push(`${wt} (MERGE_HEAD)`);
    else if (head.code !== 1) return { error: `${wt}: ${head.out || `git exit ${head.code}`}` };
    const gd = await git(['-C', wt, 'rev-parse', '--git-dir']);
    if (gd.code !== 0) return { error: `${wt}: ${gd.out}` };
    const gitDir = gd.out.match(/^[A-Za-z]:|^\//) ? gd.out : join(wt, gd.out);
    try {
      await access(join(gitDir, 'index.lock'));
      found.push(`${wt} (index.lock)`);
    } catch {
      /* no index.lock */
    }
    // A `<repo>-wt/mq-<target>` folder by itself is not evidence: Senka's
    // repository keeps `senka-wt/mq-main` holding `main` permanently.
  }
  return { found };
}

const sameHolder = (a: LockHolder, b: LockHolder) => a.pid === b.pid && a.acquiredUtc === b.acquiredUtc && a.branch === b.branch;

/**
 * The owner's "Otkljucaj" (unlock): free a merge lock that is dead or hung.
 *
 * Never on Senka's own initiative -- the owner's rule is that a lock is not
 * broken by a session; the daemon route admits the owner only. Refused for a
 * lock that is fine, kept for a person, or has no readable owner. Every
 * precondition is settled BEFORE anything irreversible happens:
 *   - an orchestrated lock needs mq.ps1 (its own `break-lock -Force` does the
 *     breaking, and refuses a merge folder holding an unfinished conflict);
 *   - a plain mq.ps1 lock must not leave a half-finished merge behind;
 *   - a hung holder is stopped only after its IDENTITY is proven (start time
 *     against the record, a PowerShell command line, never this daemon) --
 *     a reused pid would otherwise kill an unrelated program.
 * Read back after.
 */
export async function breakMergeLock(mqScript: string | undefined, repoDir: string): Promise<{ readonly ok: boolean; readonly output: string }> {
  const h = await readLockHolder(repoDir);
  if (h === null) return { ok: true, output: 'the lock is already free' };
  if (h.verdict === 'ok') return { ok: false, output: `the lock is alive and within its time (${h.words}) -- not touching it` };
  if (h.verdict === 'human') return { ok: false, output: `the lock is left to a person (${h.words}) -- resolve the conflict, it is not broken` };
  if (h.verdict === 'unreadable') return { ok: false, output: `${h.words} -- not breaking a lock whose owner cannot be read` };

  const orchestrated = await hasOrchestrator(repoDir, mqScript);
  if (typeof orchestrated === 'object') return { ok: false, output: orchestrated.error };
  if (orchestrated && mqScript === undefined) return { ok: false, output: 'no mq.ps1 on this machine -- cannot break the orchestrator lock' };
  if (!h.breakable) return { ok: false, output: `${h.words} -- no recorded process to stop; the orchestrator does not break this lock` };

  const said: string[] = [`was: ${h.words}`];
  if (h.verdict === 'too-long' && h.alive !== false && h.pid !== null) {
    if (h.pid === process.pid) return { ok: false, output: 'the lock owner is the Senka daemon itself -- not stopping it' };
    const id = await processIdentity(h.pid).catch(() => null);
    if (id === null) return { ok: false, output: `cannot check who process ${h.pid} is -- not stopping it` };
    const recorded = h.pidStartUtc === null ? NaN : Date.parse(h.pidStartUtc);
    const sameStart = !Number.isNaN(recorded) && (h.plain ? id.startUtc <= recorded + 2_000 : Math.abs(id.startUtc - recorded) < 2_000);
    if (!sameStart || !/powershell|pwsh/i.test(id.commandLine)) {
      return { ok: false, output: `process ${h.pid} is not proven to be the lock holder (${id.commandLine.slice(0, 120)}) -- not stopping it` };
    }
    const k = await new Promise<string>((resolve) => {
      execFile('taskkill', ['/T', '/F', '/PID', String(h.pid)], { windowsHide: true }, (err, out, errOut) => resolve(`${out}${errOut}`.trim() || (err ? String(err) : '')));
    });
    said.push(`stopped stuck process ${h.pid}: ${k}`);
    for (let i = 0; i < 20 && processAlive(h.pid) === true; i++) await new Promise((r) => setTimeout(r, 500));
    if (processAlive(h.pid) === true) return { ok: false, output: `${said.join('; ')}; process ${h.pid} is still running -- the lock was NOT broken` };
  }

  // Both paths: whatever the stopped (or dead) holder left half-done in ANY
  // worktree stays visible, and the lock stays with it. The orchestrator's
  // break-lock would keep such a folder too, but break the lock anyway.
  {
    const half = await halfFinishedMerges(repoDir);
    if ('error' in half) return { ok: false, output: `${said.join('; ')}; cannot check whether a merge was left half-done (${half.error}) -- the lock stays` };
    if (half.found.length > 0) {
      return { ok: false, output: `${said.join('; ')}; a merge was left half-done in: ${half.found.join(', ')} -- finish it or git merge --abort, then try again; the lock stays` };
    }
  }

  if (orchestrated) {
    const r = await runPwsh(['-File', mqScript as string, 'break-lock', '-Force'], repoDir, 120_000);
    said.push(`break-lock (code ${r.code}): ${r.text.trim().split('\n').slice(-3).join(' | ')}`);
  } else {
    // Compare-and-swap, the orchestrator's way: rename the lock aside, prove it
    // is still THIS holder's, only then delete; another session's fresh lock
    // taken in between is put back untouched.
    const lockDir = join(await gitCommonDir(repoDir), 'merge-orchestrator', 'lock');
    const aside = `${lockDir}.breaking-${process.pid}-${Date.now()}`;
    try {
      await rename(lockDir, aside);
    } catch (e) {
      return { ok: false, output: `${said.join('; ')}; the lock cannot be moved (${(e as NodeJS.ErrnoException).code ?? String(e)})` };
    }
    let mine = false;
    try {
      const o = await readJson<{ pid?: unknown; acquiredUtc?: unknown; branch?: unknown }>(join(aside, 'owner.json'));
      mine = sameHolder(h, { ...h, pid: typeof o.pid === 'number' ? o.pid : null, acquiredUtc: str(o.acquiredUtc), branch: str(o.branch) });
    } catch {
      mine = false;
    }
    if (!mine) {
      try {
        await rename(aside, lockDir);
      } catch (e) {
        // Another session's LIVE lock now sits under the aside name: that
        // session believes it holds the mutex and a third can take it too.
        const msg = `CRITICAL: another session's lock was left in ${aside} -- put it back by hand (rename it to ${lockDir}) before any merge (${String(e)})`;
        console.error(msg);
        return { ok: false, output: `${said.join('; ')}; ${msg}` };
      }
      return { ok: false, output: `${said.join('; ')}; another session took the lock in the meantime -- put back untouched` };
    }
    await removePath(aside, { recursive: true, force: true });
    said.push('lock (folder) removed');
  }
  const after = await readLockHolder(repoDir);
  if (after === null) return { ok: true, output: `${said.join('; ')}; the lock is now free` };
  return { ok: false, output: `${said.join('; ')}; the lock still exists (${after.words})` };
}

export interface QueueListing {
  readonly jobs: readonly QueuedJob[];
  /** Blocked jobs older than BLOCKED_SHOWN_MS: counted, not listed. */
  readonly olderBlocked: number;
  /** Recent stopped jobs not listed because they are settled: branch merged, gone, or a newer stop exists. */
  readonly settledBlocked?: number;
  /** The merge lock is dead or held too long: everything behind it is stopped. */
  readonly abandonedLock?: string;
  /** Who holds the lock right now, when someone does. */
  readonly lock?: LockHolder;
  /** The queue could not be read (fully or partly); said, never shown as an empty queue. */
  readonly error?: string;
}

/**
 * How a queued job ended, or null while it is still open (or its file cannot be
 * read yet). `ok` is a finished job with exit code 0; `blocked` and `failed`
 * are the queue handing it to the owner (TODO -409).
 */
export async function jobEnding(cfg: JobqConfig, jobId: string): Promise<{ readonly ok: boolean; readonly state: string; readonly summary: string } | null> {
  try {
    const dir = join(await gitCommonDir(cfg.repoDir), 'merge-orchestrator', 'jobs');
    // The file is named `<jobId>-<branch>.json`, so it is found by its id prefix.
    const file = (await readdir(dir)).find((n) => n.endsWith('.json') && n.startsWith(`${jobId}-`));
    if (file === undefined) return null;
    const j = await readJson<RawJob & { result?: { summary?: unknown; exitCode?: unknown } | null }>(join(dir, file));
    const state = str(j.state);
    if (state !== 'done' && state !== 'failed' && state !== 'blocked') return null;
    const exit = j.result?.exitCode;
    const summary = str(j.result?.summary) || str(j.blocked?.reason);
    return { ok: state === 'done' && (exit === undefined || exit === null || exit === 0), state, summary };
  } catch {
    return null;
  }
}

/** One ship-it job of the repository's queue: the branches it named and how it ended. */
export interface ShipItJob {
  readonly jobId: string;
  readonly branches: readonly string[];
  readonly state: string;
  /** Finished with exit code 0: the queue's own chain (merge, deploy, live check) passed. */
  readonly ok: boolean;
  readonly finishedUtc: string | null;
}

/**
 * Every ship-it job in the repository's queue, oldest first. A ship names
 * SEVERAL branches (jobq.ps1 writes them space-separated into `branch`), so
 * each session whose branch is named shipped -- not only the one that pressed
 * the button. Throws when the folder cannot be read; a file caught mid-write
 * is left out of this round and read on the next.
 */
export async function shipItJobs(cfg: JobqConfig): Promise<ShipItJob[]> {
  const dir = join(await gitCommonDir(cfg.repoDir), 'merge-orchestrator', 'jobs');
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith('.json') && n.includes('-ship-it')).sort();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  const out: ShipItJob[] = [];
  for (const n of names) {
    let j: RawJob & { result?: { exitCode?: unknown; finishedUtc?: unknown } | null };
    try {
      j = await readJson(join(dir, n));
    } catch {
      continue;
    }
    if (str(j.type) !== 'ship-it') continue;
    const state = str(j.state);
    const exit = j.result?.exitCode;
    out.push({
      jobId: str(j.jobId),
      branches: str(j.branch).split(/\s+/).filter((b) => b !== ''),
      state,
      ok: state === 'done' && (exit === undefined || exit === null || exit === 0),
      finishedUtc: str(j.result?.finishedUtc) || null,
    });
  }
  return out;
}

/** A worker or claim that has not beaten for this long is not moving anything. */
const STALE_BEAT_MS = 3 * 60_000;
/** jobq-worker.ps1's default -JobTimeoutMinutes. */
const WORKER_TIMEOUT_MS = 25 * 60_000;
/** Blocked jobs from the last two days are listed; older ones only counted. */
const BLOCKED_SHOWN_MS = 48 * 3600_000;

/** What merge-queue.ps1 writes as the lock's phase, said for the owner. */
const LOCK_PHASE_WORDS: Readonly<Record<string, string>> = {
  acquired: 'took the lock',
  'creating-worktree': 'preparing the merge folder',
  merging: 'merging',
  'integration-check': 'checking the merge (typecheck, tests, build)',
  'awaiting-human': 'waiting for a person',
};

interface RawJob {
  readonly jobId?: unknown;
  readonly seq?: unknown;
  readonly type?: unknown;
  readonly createdUtc?: unknown;
  readonly branch?: unknown;
  readonly state?: unknown;
  readonly attempts?: unknown;
  readonly phase?: unknown;
  readonly claim?: { readonly claimedUtc?: unknown; readonly heartbeatUtc?: unknown } | null;
  readonly result?: { readonly summary?: unknown } | null;
  readonly blocked?: { readonly reason?: unknown; readonly sinceUtc?: unknown } | null;
}

/**
 * UTF-8 bytes that were decoded as code page 850 on the way in, put back.
 *
 * jobq-worker.ps1 reads the model's stdout without StandardOutputEncoding, so
 * Windows PowerShell 5.1 decodes UTF-8 with the OEM page (850 on this machine):
 * "č" (C4 8D) is stored as "─ì", "—" (E2 80 94) as "ÔÇö". Measured 2026-10-02 in
 * every Serbian reason of the live queue. The table is BUILT from the bytes, not
 * typed: each character's UTF-8 bytes read through the CP850 upper half. Narrow
 * on purpose -- only Serbian letters and the worker's punctuation; box-drawing
 * characters never occur in that prose, so a correct string is never touched.
 */
const CP850_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´­±‗¾¶§÷¸°¨·¹³²■ ';
const asCp850 = (ch: string): string =>
  [...Buffer.from(ch, 'utf8')].map((b) => (b < 0x80 ? String.fromCharCode(b) : CP850_HIGH[b - 0x80] ?? '')).join('');
const CP850_MOJIBAKE: ReadonlyArray<readonly [string, string]> = [...'čćšžđČĆŠŽĐ—–„“”’→'].map((ch) => [asCp850(ch), ch] as const);
export function repairCp850(s: string): string {
  if (!/[─┼]|Ô[Çå]/.test(s)) return s;
  let out = s;
  for (const [bad, good] of CP850_MOJIBAKE) out = out.split(bad).join(good);
  return out;
}

const str = (v: unknown): string => (typeof v === 'string' ? repairCp850(v) : '');
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const ageMs = (iso: string, now: number): number => {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : now - t;
};
const minutes = (ms: number): string => (Number.isFinite(ms) ? `${Math.max(0, Math.round(ms / 60_000))} min` : '? min');

/** PowerShell 5.1's `-Encoding utf8` writes a BOM, which JSON.parse refuses. */
async function readJson<T>(file: string): Promise<T> {
  const text = await readFile(file, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T;
}

/** The queue's state lives under the git COMMON dir, identical from every worktree. */
function gitCommonDir(repoDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(gitBin(), ['-C', repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { windowsHide: true }, (err, out) => {
      if (err) reject(err);
      else resolve(out.trim());
    });
  });
}

/**
 * What is waiting or running, in the order the worker will take it.
 *
 * Read from the queue's own JSON files (`<git-common-dir>/merge-orchestrator/`),
 * not from `jobq.ps1 list`. Until 2026-10-02 this parsed the human listing with
 * a regex that wanted four columns: a waiting row has three, so every job not
 * yet started was dropped, and the running one showed its branch in the status
 * field. The panel showed one garbled row while three merges waited. Measured
 * against the live queue, not a stub.
 */
export async function listJobs(cfg: JobqConfig, now = Date.now()): Promise<QueueListing> {
  const failed = (e: unknown): QueueListing => ({
    jobs: [],
    olderBlocked: 0,
    error: `could not read the merge queue: ${e instanceof Error ? e.message : String(e)}`,
  });
  let dir: string;
  try {
    dir = join(await gitCommonDir(cfg.repoDir), 'merge-orchestrator');
  } catch (e) {
    return failed(e);
  }
  let names: string[];
  try {
    names = (await readdir(join(dir, 'jobs'))).filter((n) => n.endsWith('.json'));
  } catch (e) {
    // No jobs folder yet is an empty queue; anything else is a failure to say.
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { jobs: [], olderBlocked: 0 };
    return failed(e);
  }

  const raw: RawJob[] = [];
  // Said by name with the first reason, so a file that is corrupt for good is
  // told apart from one caught mid-write. Never silently dropped.
  const problems: string[] = [];
  for (const n of names) {
    try {
      const j = await readJson<unknown>(join(dir, 'jobs', n));
      if (j === null || typeof j !== 'object' || Array.isArray(j)) problems.push(`${n}: not a job object`);
      else raw.push(j as RawJob);
    } catch (e) {
      problems.push(`${n}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  // States this listing knows; anything else is counted, never vanished.
  const KNOWN = new Set(['queued', 'claimed', 'blocked', 'done', 'failed']);
  const odd = raw.filter((j) => typeof j.state !== 'string' || !KNOWN.has(j.state));
  if (odd.length > 0) problems.push(`${odd.length} job(s) in a state this panel does not know (${[...new Set(odd.map((j) => String(j.state)))].join(', ')})`);

  // The worker and the lock are optional: ABSENT means "not running" / "free".
  // Present but unreadable is a different fact, and is said instead of guessed.
  const optional = async <T>(file: string): Promise<T | null | { unreadable: string }> => {
    try {
      return await readJson<T>(file);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : { unreadable: `${file}: ${e instanceof Error ? e.message : String(e)}` };
    }
  };
  const workerRead = await optional<{ heartbeatUtc?: unknown }>(join(dir, 'worker', 'owner.json'));
  const lockRead = await optional<{ branch?: unknown; phase?: unknown; heartbeatUtc?: unknown; leaseSeconds?: unknown }>(join(dir, 'lock', 'owner.json'));
  const unreadableOf = (r: object | null): string | null => (r !== null && 'unreadable' in r ? String((r as { unreadable: string }).unreadable) : null);
  const workerBad = unreadableOf(workerRead);
  if (workerBad !== null) problems.push(`worker state unreadable (${workerBad})`);
  const lockBad = unreadableOf(lockRead);
  if (lockBad !== null) problems.push(`lock state unreadable (${lockBad})`);
  const worker = workerBad === null ? (workerRead as { heartbeatUtc?: unknown } | null) : null;
  const lock = lockBad === null ? (lockRead as { branch?: unknown; phase?: unknown; heartbeatUtc?: unknown; leaseSeconds?: unknown } | null) : null;
  // The lock, judged by its holder PROCESS (readLockHolder): the orchestrator
  // writes no heartbeat during a 35-minute proof, so a heartbeat age called a
  // live merge abandoned. Anything not `ok` is its own line, never just "stoji".
  let holder: LockHolder | null = null;
  try {
    holder = await readLockHolder(cfg.repoDir, now);
  } catch (e) {
    problems.push(`lock state unreadable (${e instanceof Error ? e.message : String(e)})`);
  }
  const abandonedLock = holder !== null && holder.verdict !== 'ok' ? holder.words : undefined;
  // Unknown is not dead: with the worker file unreadable, waiting jobs are not called stuck.
  const workerAlive = workerBad !== null || (worker !== null && ageMs(str(worker.heartbeatUtc), now) < STALE_BEAT_MS);

  const seq = (j: RawJob): number => (typeof j.seq === 'number' ? j.seq : Number.MAX_SAFE_INTEGER);
  const open = raw.filter((j) => j.state === 'claimed' || j.state === 'queued');
  // The worker finishes the job it holds first, then takes the line in submission order.
  open.sort((a, b) => (a.state === b.state ? seq(a) - seq(b) : a.state === 'claimed' ? -1 : 1));

  const jobs: QueuedJob[] = [];
  open.forEach((j, i) => {
    const branch = str(j.branch);
    const attempts = num(j.attempts);
    const lastTry = str(j.result?.summary);
    const row = { id: str(j.jobId), type: str(j.type), branch, position: i + 1, attempts };
    if (j.state === 'claimed') {
      const since = str(j.claim?.claimedUtc);
      const beat = ageMs(str(j.claim?.heartbeatUtc), now);
      if (beat >= STALE_BEAT_MS) {
        jobs.push({ ...row, state: 'claimed', motion: 'stuck', since, status: `stalled — no word from the worker for ${minutes(beat)}` });
        return;
      }
      const ran = ageMs(since, now);
      const lockPhase = lock !== null && str(lock.branch) === branch ? (LOCK_PHASE_WORDS[str(lock.phase)] ?? str(lock.phase)) : '';
      const doing = lockPhase !== '' ? lockPhase : str(j.phase) !== '' ? str(j.phase) : 'running';
      const late = ran > WORKER_TIMEOUT_MS ? ` — past the ${minutes(WORKER_TIMEOUT_MS)} limit` : '';
      jobs.push({
        ...row,
        state: 'claimed',
        motion: 'moving',
        since,
        status: `${doing}, ${minutes(ran)}${late}`,
        ...(attempts > 1 ? { note: `attempt ${attempts}${lastTry !== '' ? ` — last: ${lastTry}` : ''}` } : {}),
      });
      return;
    }
    jobs.push({
      ...row,
      state: 'queued',
      motion: workerAlive ? 'waiting' : 'stuck',
      since: str(j.createdUtc),
      status: workerAlive ? `waiting — ${i} ${i === 1 ? 'job' : 'jobs'} ahead` : 'stalled — no worker is taking the queue',
      ...(lastTry !== '' ? { note: `last attempt: ${lastTry}` } : {}),
    });
  });

  let olderBlocked = 0;
  // A stopped job is shown as "waiting for you" only while that is TRUE.
  // Measured live 2026-10-03: wip/session-8840bc87 read "stalo — čeka tebe"
  // although it had landed in development the evening before, and one branch
  // stood five times. Settled = already in the integration branch, branch
  // gone, or superseded by a newer stopped job of the same branch.
  let settledBlocked = 0;
  const openBranches = new Set(jobs.map((j) => j.branch));
  const shownBranches = new Set<string>();
  const integration = (await git(['-C', cfg.repoDir, 'rev-parse', '--verify', '--quiet', 'refs/heads/development'])).code === 0 ? 'development' : null;
  const blocked = raw.filter((j) => j.state === 'blocked').sort((a, b) => seq(b) - seq(a));
  // A ship-it re-measures what is waiting from scratch, so any NEWER ship-it
  // job (whatever its outcome) supersedes an older stopped one. Measured
  // 2026-11-10: fifteen stopped ship-its stood in Stvorio's list, each one a
  // retry of the one before it.
  const newestShip = Math.max(-1, ...raw.filter((j) => str(j.type) === 'ship-it').map(seq));
  for (const j of blocked) {
    const since = str(j.blocked?.sinceUtc);
    const age = ageMs(since, now);
    // Only a KNOWN old time hides a stopped job; an unreadable one is listed.
    if (Number.isFinite(age) && age > BLOCKED_SHOWN_MS) {
      olderBlocked++;
      continue;
    }
    if (str(j.type) === 'ship-it' && seq(j) < newestShip) {
      settledBlocked++;
      continue;
    }
    const b = str(j.branch);
    // Branch names only (ship-it jobs carry several, space-separated): those are never "settled" here.
    if (b !== '' && !/\s/.test(b)) {
      if (shownBranches.has(b) || openBranches.has(b)) {
        settledBlocked++;
        continue;
      }
      const exists = (await git(['-C', cfg.repoDir, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`])).code;
      if (exists === 1) {
        settledBlocked++;
        continue;
      }
      if (exists === 0 && integration !== null && (await git(['-C', cfg.repoDir, 'merge-base', '--is-ancestor', b, integration])).code === 0) {
        settledBlocked++;
        continue;
      }
      shownBranches.add(b);
    }
    jobs.push({
      id: str(j.jobId),
      type: str(j.type),
      branch: str(j.branch),
      position: null,
      attempts: num(j.attempts),
      state: 'blocked',
      motion: 'blocked',
      since,
      status: 'stopped — waiting for you',
      ...(str(j.blocked?.reason) !== '' ? { note: str(j.blocked?.reason) } : {}),
    });
  }

  return {
    jobs,
    olderBlocked,
    settledBlocked,
    ...(abandonedLock !== undefined ? { abandonedLock } : {}),
    ...(holder !== null ? { lock: holder } : {}),
    ...(problems.length > 0 ? { error: `part of the merge queue could not be read: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? ` (+${problems.length - 3} more)` : ''}` } : {}),
  };
}
