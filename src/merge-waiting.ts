/**
 * Work the owner can merge straight from the ship sheet, including work a
 * review held before any merge job existed. This module only offers rows;
 * the owner's existing session merge route remains the sole action.
 */
import { TERMINAL, type MergeJob } from './merge-jobs.ts';
import type { HeldReview } from './review-gate.ts';
import type { MergeTruth } from './session-merge.ts';
import type { SessionListing } from './state.ts';
import { mapLimited } from './worktree.ts';

export interface MergeWaitingRow {
  readonly sessionId: string;
  readonly title: string;
  readonly branch: string;
  readonly why: 'rejected' | 'fix-skipped' | 'stopped' | 'not-merged';
  readonly words?: string;
}

export interface MergeWaitingDeps {
  readonly sessions: () => Promise<readonly SessionListing[]>;
  readonly jobs: () => readonly MergeJob[];
  /** Is the session's folder still on disk? A folder that is gone has nothing to merge from (the merge route says so when pressed). */
  readonly folderExists: (where: string) => boolean;
  readonly rootOf: (where: string) => Promise<string | null>;
  readonly checkoutTop: (where: string) => Promise<string | null>;
  readonly currentBranch: (where: string) => Promise<string | null>;
  readonly measureBranch: (where: string, branch: string, integration: string) => Promise<MergeTruth>;
  readonly heldReview: (sessionId: string) => Promise<HeldReview | null>;
  /** A failed measurement withholds only that row and is reported to the daemon log. */
  readonly onError: (sessionId: string | null, error: string) => void;
}

const folderKey = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

export async function sessionsWaitingToMerge(
  repoRoot: string,
  integration: string,
  production: string,
  d: MergeWaitingDeps,
): Promise<readonly MergeWaitingRow[]> {
  let sessions: readonly SessionListing[];
  try {
    sessions = await d.sessions();
  } catch (e) {
    d.onError(null, `could not list sessions: ${String(e)}`);
    return [];
  }
  const rootKey = folderKey(repoRoot);
  const candidates = sessions
    .filter((s) => !s.done && s.workingIn !== undefined && s.workingIn !== '')
    .sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
  // Preserve newest-first order while limiting git process launches. A broken
  // or removed folder never takes the other sessions or the ship list down.
  const rows = await mapLimited(candidates, 6, async (s): Promise<MergeWaitingRow | null> => {
    const where = s.workingIn!;
    try {
      // Before any git: a deleted worktree would only cost a failed spawn per
      // old session, and the merge route refuses a lost folder on its own.
      if (folderKey(where) === rootKey || !d.folderExists(where)) return null;
      const root = await d.rootOf(where);
      if (root === null || folderKey(root) !== rootKey) return null;
      const top = await d.checkoutTop(where);
      if (top === null || folderKey(top) === rootKey) return null;
      // currentBranch answers the literal 'detached' for a detached HEAD
      // (worktree.ts); 'HEAD' is what git itself would say. Neither is work.
      const branch = await d.currentBranch(where);
      if (branch === null || branch === '' || branch === 'HEAD' || branch === 'detached') return null;
      if (branch === integration || branch === production || branch.startsWith('ship/')) return null;
      const truth = await d.measureBranch(where, branch, integration);
      if (truth.kind !== 'open') {
        if (truth.kind === 'unknown') d.onError(s.id, truth.why);
        return null;
      }
      const held = await d.heldReview(s.id);
      // Read jobs after the async measurements: a merge queued while git was
      // answering must not be offered again. Moving jobs count for any target,
      // exactly as MergeQueue.enqueue deduplicates a repository + branch.
      const jobs = d.jobs().filter((j) => folderKey(j.root) === rootKey && j.branch === branch);
      if (jobs.some((j) => !TERMINAL.has(j.state))) return null;
      const latest = jobs.sort((a, b) => b.at.localeCompare(a.at))[0];
      const stopped = latest?.state === 'needs-owner' || latest?.state === 'failed';
      return {
        sessionId: s.id, title: s.title, branch,
        why: held?.status ?? (stopped ? 'stopped' : 'not-merged'),
        ...(held === null && stopped ? { words: latest.reason ?? latest.words } : {}),
      };
    } catch (e) {
      d.onError(s.id, String(e));
      return null;
    }
  });
  const seen = new Set<string>();
  return rows.filter((r): r is MergeWaitingRow => {
    if (r === null || seen.has(r.branch)) return false;
    seen.add(r.branch);
    return true;
  });
}
