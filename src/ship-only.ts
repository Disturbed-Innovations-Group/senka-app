/**
 * "Ship only this" copies a session's own commits onto production.
 *
 * A conflict may already have been resolved when the session entered the
 * integration branch. If the original commits no longer apply, reuse only the
 * merge's first-parent contribution: that is this session's resolved change,
 * without the other work that was already on integration.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, type WaitingMerge } from './worktree.ts';

export type ShipOnlyApplyResult =
  | { readonly ok: true; readonly method: 'cherry-pick' | 'resolved' }
  | { readonly ok: false; readonly conflicts: readonly string[]; readonly error: string };

async function conflictedFiles(dir: string): Promise<string[]> {
  const r = await git(['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U', '-z'], dir);
  if (r.code !== 0) return [];
  return r.text.split('\0').filter((p) => p !== '');
}

async function cleanAfterFailure(dir: string, head: string): Promise<string | null> {
  const reset = await git(['reset', '--hard', head], dir);
  const picking = await git(['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], dir);
  const status = await git(['status', '--porcelain'], dir);
  if (reset.code === 0 && picking.code !== 0 && status.code === 0 && status.text === '') return null;
  return `HEAD restore exited ${reset.code}; CHERRY_PICK_HEAD ${picking.code === 0 ? 'still exists' : 'is gone'}; status: ${status.text || '(clean)'}`;
}

type PackageRow = Pick<WaitingMerge, 'branch' | 'merge' | 'tip' | 'at' | 'carries' | 'multipleLandings'>;

export interface ShipOnlyPackagePlan {
  readonly selected: string;
  readonly branches: readonly string[];
}

export type ShipOnlyPackageResult =
  | { readonly ok: true; readonly plan: ShipOnlyPackagePlan }
  | { readonly ok: false; readonly error: string };

async function mergeFiles(dir: string, merge: string): Promise<Set<string> | null> {
  const r = await git(['-c', 'core.quotepath=false', 'diff', '--name-only', '-z', `${merge}^1`, merge], dir);
  return r.code === 0 ? new Set(r.text.split('\0').filter((p) => p !== '')) : null;
}

/**
 * A row's own commits that production lacks, oldest first: what it carries from
 * other waiting rows (every landing of them) stays out, and --cherry-pick leaves
 * out a commit production already holds as a copy (an earlier "only" ship).
 */
export async function ownCommits(
  dir: string,
  production: string,
  row: Pick<WaitingMerge, 'tip' | 'carries'>,
  waiting: readonly Pick<WaitingMerge, 'branch' | 'tip'>[],
): Promise<readonly string[] | null> {
  const exclude = waiting.filter((w) => row.carries.includes(w.branch)).map((w) => `^${w.tip}`);
  const r = await git(['rev-list', '--reverse', '--no-merges', '--cherry-pick', '--right-only', `${production}...${row.tip}`, ...exclude], dir);
  return r.code === 0 ? r.text.split('\n').map((x) => x.trim()).filter((x) => x !== '') : null;
}

/** Files changed by every own commit plus the integrated conflict resolution. */
async function rowFiles(
  dir: string,
  production: string,
  row: PackageRow,
  waiting: readonly PackageRow[],
): Promise<Set<string> | null> {
  const files = await mergeFiles(dir, row.merge);
  const commits = await ownCommits(dir, production, row, waiting);
  if (files === null || commits === null) return null;
  for (const commit of commits) {
    const r = await git(['-c', 'core.quotepath=false', 'diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', commit], dir);
    if (r.code !== 0) return null;
    for (const path of r.text.split('\0')) if (path !== '') files.add(path);
  }
  return files;
}

/**
 * Build the smallest file-level dependency closure that can be proven on the
 * current production tree. It is only a proposal: the caller must show it to
 * the owner and call again with the exact branch list before using the result.
 */
export async function applyShipOnlyPackage(
  dir: string,
  production: string,
  selected: PackageRow,
  waiting: readonly PackageRow[],
): Promise<ShipOnlyPackageResult> {
  const selectedFiles = await rowFiles(dir, production, selected, waiting);
  if (selectedFiles === null) return { ok: false, error: `could not read ${selected.branch}'s integrated files` };

  const carried = new Set(selected.carries);
  const candidates = waiting
    .filter((w) => w.branch !== selected.branch && carried.has(w.branch))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.merge.localeCompare(b.merge));
  const files = new Map<string, Set<string>>();
  for (const row of candidates) {
    const changed = await rowFiles(dir, production, row, waiting);
    if (changed === null) return { ok: false, error: `could not read ${row.branch}'s integrated files` };
    files.set(row.branch, changed);
  }

  const neededFiles = new Set(selectedFiles);
  const needed = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const row of candidates) {
      if (needed.has(row.branch)) continue;
      const changed = files.get(row.branch) ?? new Set<string>();
      if (![...changed].some((path) => neededFiles.has(path))) continue;
      needed.add(row.branch);
      for (const path of changed) neededFiles.add(path);
      grew = true;
    }
  }

  const rows = candidates.filter((row) => needed.has(row.branch));
  if (rows.length === 0) return { ok: false, error: `no unpublished file dependency explains why ${selected.branch} cannot be applied` };
  for (const row of [...rows, selected]) {
    const commits = await ownCommits(dir, production, row, waiting);
    if (commits === null) return { ok: false, error: `could not list ${row.branch}'s own commits` };
    if (commits.length === 0) return { ok: false, error: `${row.branch} has no own commit that production lacks` };
    const applied = await applyShipOnly(dir, commits, row.multipleLandings === true ? null : row.merge);
    if (!applied.ok) return { ok: false, error: `${row.branch} still cannot be applied: ${applied.error}` };
  }
  return { ok: true, plan: { selected: selected.branch, branches: [...rows.map((r) => r.branch), selected.branch] } };
}

/**
 * Try the original commits first. Only after a failed pick is aborted and the
 * scratch checkout restored do we apply the already-resolved merge delta.
 */
export async function applyShipOnly(
  dir: string,
  commits: readonly string[],
  /** Null when the session landed in integration more than once: one merge's delta is not all of its work. */
  resolvedMerge: string | null,
): Promise<ShipOnlyApplyResult> {
  const start = await git(['rev-parse', 'HEAD'], dir);
  if (start.code !== 0) return { ok: false, conflicts: [], error: `could not read the scratch HEAD: ${start.text}` };
  const head = start.text.trim();

  for (const commit of commits) {
    const pick = await git(['cherry-pick', '-x', commit], dir);
    if (pick.code === 0) continue;

    const originalConflicts = await conflictedFiles(dir);
    await git(['cherry-pick', '--abort'], dir);
    const restored = await cleanAfterFailure(dir, head);
    if (restored !== null) {
      return { ok: false, conflicts: originalConflicts, error: `the failed cherry-pick could not be cleaned up: ${restored}` };
    }
    if (resolvedMerge === null) {
      return { ok: false, conflicts: originalConflicts, error: `the commits conflict with production in ${originalConflicts.join(', ') || 'some files'}` };
    }

    const patchDir = await mkdtemp(join(tmpdir(), 'senka-ship-resolved-'));
    try {
      const patch = join(patchDir, 'resolved.patch');
      const made = await git(['diff', '--binary', `--output=${patch}`, `${resolvedMerge}^1`, resolvedMerge], dir);
      if (made.code !== 0) {
        return { ok: false, conflicts: originalConflicts, error: `could not prepare the resolved integration change: ${made.text}` };
      }

      const applied = await git(['apply', '--3way', '--index', patch], dir);
      if (applied.code === 0) {
        const committed = await git(['commit', '--no-verify', '-C', resolvedMerge], dir);
        if (committed.code === 0) return { ok: true, method: 'resolved' };
        const cleaned = await cleanAfterFailure(dir, head);
        return {
          ok: false,
          conflicts: [],
          error: cleaned === null
            ? `the resolved integration change was applied but could not be committed: ${committed.text}`
            : `the resolved fallback could not be committed or cleaned up: ${cleaned}`,
        };
      }

      const fallbackConflicts = await conflictedFiles(dir);
      const cleaned = await cleanAfterFailure(dir, head);
      if (cleaned !== null) {
        return { ok: false, conflicts: fallbackConflicts, error: `the resolved fallback failed and could not be cleaned up: ${cleaned}` };
      }
      return {
        ok: false,
        conflicts: fallbackConflicts,
        error: fallbackConflicts.length > 0
          ? `the resolved integration change still conflicts in ${fallbackConflicts.join(', ')}`
          : `the resolved integration change could not be applied: ${applied.text}${originalConflicts.length > 0 ? `; the original cherry-pick conflicted in ${originalConflicts.join(', ')}` : ''}`,
      };
    } finally {
      await rm(patchDir, { recursive: true, force: true });
    }
  }

  return { ok: true, method: 'cherry-pick' };
}
