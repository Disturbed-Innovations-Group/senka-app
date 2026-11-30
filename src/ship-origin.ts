/**
 * Which rows of the ship-it sheet are THIS session's own work.
 *
 * Owner, 2026-10-15: when ship it offers several branches, the one the session
 * pressing it was about should stand out -- green and already ticked -- and
 * every other row should read as "offered alongside" -- yellow, unticked --
 * so "ship mine" and "ship everything" need no reading of subjects.
 *
 * Decided from FACTS this daemon recorded, never from a branch's name or the
 * row's position: a green row is ticked by default, so a wrong green puts a
 * stranger's work on production with one press. A branch is this session's
 * when
 *   - a merge job this session submitted (the merge button) carried it, or
 *   - a merge handed in from a shell (`sessionId 'external'`) came from the
 *     session's OWN worktree, or
 *   - it is the branch checked out in that own worktree right now.
 * The own worktree is the folder the session was moved into (`movedTo`); the
 * folder a session was opened on can be a repository's shared main checkout,
 * whose branch is anybody's, so it never counts.
 *
 * The list of what is offered is not changed here -- only labelled.
 */

import type { MergeJob } from './merge-jobs.ts';
import type { WaitingMerge } from './worktree.ts';
import type { SessionListing } from './state.ts';

export type ShipOrigin = 'current' | 'other';

export type MarkedWaiting = WaitingMerge & { readonly origin: ShipOrigin; readonly sessionTitle?: string };

/** A folder spelled the one way for comparing: forward slashes, no trailing slash, lower case. */
function folderKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * The branch names this session can be shown to own.
 *
 * `ownFolder` is the session's own worktree or null; `ownBranches` the
 * branches known to be that worktree's: the one recorded when the session
 * moved there and the one checked out there now (null entries -- unread,
 * detached -- are skipped, and none count without an own folder).
 */
export function sessionShipBranches(
  jobs: readonly MergeJob[],
  sessionId: string,
  ownFolder: string | null,
  ownBranches: readonly (string | null | undefined)[],
  /** Shared git directory of the section being marked. Null fails closed: no recorded job can become green. */
  repo: string | null,
): Set<string> {
  const own = new Set<string>();
  if (sessionId === '' || sessionId === 'external') return own;
  const folder = ownFolder === null || ownFolder === '' ? null : folderKey(ownFolder);
  const repoKey = repo === null || repo === '' ? null : folderKey(repo);
  if (repoKey !== null) {
    for (const j of jobs) {
      if (folderKey(j.repo) !== repoKey) continue;
      const belongs = j.sessionId === sessionId || (j.sessionId === 'external' && folder !== null && folderKey(j.where) === folder);
      if (!belongs) continue;
      for (const b of [j.branch, j.landedAs]) if (b !== undefined && b !== '') own.add(b);
    }
  }
  if (folder !== null) for (const b of ownBranches) if (typeof b === 'string' && b !== '') own.add(b);
  return own;
}

/**
 * The session each branch came from, by its name -- so the sheet can say
 * "balance coffee AR" under `wip/session-1a2b3c4d` (owner, 2026-10-22).
 *
 * From recorded merge jobs into the integration branch only, never parsed out
 * of the branch name. The newest such job that carried the branch decides: the
 * session's CURRENT title while it exists (a rename shows), the title it had
 * at submit once it is gone. A shell merge counts when it came from a
 * session's own worktree. A branch no record ties to a session gets no entry.
 */
export function shipSessionTitles(
  jobs: readonly MergeJob[],
  sessions: readonly SessionListing[],
  integration: string,
  repo: string | null = null,
): Map<string, string> {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const byFolder = new Map(
    sessions.filter((s) => s.workingIn !== undefined && s.workingIn !== '').map((s) => [folderKey(s.workingIn!), s]),
  );
  const titles = new Map<string, string>();
  const repoKey = repo === null || repo === '' ? null : folderKey(repo);
  const newestFirst = jobs
    .filter((j) => j.target === integration && (repoKey === null || folderKey(j.repo) === repoKey))
    .sort((a, b) => b.at.localeCompare(a.at));
  for (const j of newestFirst) {
    const title =
      j.sessionId === 'external'
        ? byFolder.get(folderKey(j.where))?.title
        : j.sessionId === ''
          ? undefined
          : (byId.get(j.sessionId)?.title ?? j.title);
    if (title === undefined || title.trim() === '') continue;
    for (const b of [j.branch, j.landedAs]) {
      if (b !== undefined && b !== '' && b !== title && !titles.has(b)) titles.set(b, title.trim());
    }
  }
  return titles;
}

/**
 * The OTHER sessions whose work a promotion job shipped: every session whose
 * merge job carried the shipped branch into the integration branch of the same
 * repository. Measured 2026-11-02: Ship it pressed in "Parkiranje sesija" sent
 * the Kimi and Footer branches; "Ship it succeeded" was written three times in
 * the pressing session and never in theirs.
 * The branch is read from the title shipBranches writes ("ship it: <b> → <prod>",
 * "ship only: <b> (...)"); a whole-integration ship names no single session.
 */
export function shipOwners(job: Pick<MergeJob, 'title' | 'repo' | 'target' | 'sessionId'>, jobs: readonly MergeJob[]): string[] {
  const m = /^ship (?:it|only): (\S+)/.exec(job.title);
  if (m === null) return [];
  const branch = m[1];
  const out = new Set<string>();
  for (const j of jobs) {
    if (j.repo !== job.repo || j.target === job.target || j.sessionId === 'external' || j.sessionId === '' || j.sessionId === job.sessionId) continue;
    if (j.branch === branch || j.landedAs === branch) out.add(j.sessionId);
  }
  return [...out];
}

/** Every waiting row with its origin and, when known, its session's name; order and content unchanged. */
export function markShipOrigin(
  waiting: readonly WaitingMerge[],
  own: ReadonlySet<string>,
  titles: ReadonlyMap<string, string> = new Map(),
): MarkedWaiting[] {
  return waiting.map((w) => {
    const sessionTitle = titles.get(w.branch);
    return { ...w, origin: own.has(w.branch) ? 'current' : 'other', ...(sessionTitle !== undefined ? { sessionTitle } : {}) };
  });
}
