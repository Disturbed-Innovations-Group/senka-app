/**
 * Which Senka this is, and whether a newer one is waiting on GitHub.
 *
 * A colleague's Senka is a plain clone on `main` (scripts/install.ps1). Until
 * 2026-10-07 the only way to a newer one was to remember to double-click
 * Senka-Setup.cmd again; nothing said a newer one existed, and the window never
 * said which one was running, so "what version do you have" had no answer.
 *
 * This reads the version the daemon LOADED (once, at start: the disk can move
 * under a running process, and what matters is the code in memory), and asks
 * GitHub whether the branch moved. The update itself is install.ps1, the same
 * script a double-click runs, so there is one way in and it is the tested one.
 *
 * Offered ONLY where an update is a plain fast-forward of a clean clone:
 *  - on a branch (the owner's live daemon runs detached from senka-wt/live,
 *    which merges move on purpose -- an update button there would fight them)
 *  - that tracks origin/<branch>
 *  - with no modified tracked files (a pull over someone's edits is refused by
 *    git anyway; saying so up front beats a failed button)
 *  - and no local commits (not a fast-forward; that is a merge, not an update)
 * Every other case answers `not-applicable` WITH the reason, never silence.
 */

import { git as realGit } from './worktree.ts';

export type Git = (args: readonly string[], cwd: string, signal?: AbortSignal) => Promise<{ code: number; text: string }>;

export interface Version {
  /** Short commit id, e.g. 8866554. */
  readonly sha: string;
  /** Full commit id, for comparisons. */
  readonly full: string;
  /** Commit date, ISO 8601. */
  readonly date: string;
}

export type UpdateState =
  | { readonly state: 'unchecked' }
  | { readonly state: 'not-applicable'; readonly reason: string }
  | { readonly state: 'current'; readonly checkedAt: string }
  | { readonly state: 'available'; readonly behind: number; readonly latest: Version; readonly checkedAt: string }
  | { readonly state: 'error'; readonly error: string; readonly checkedAt: string }
  /** The update is on disk; the running daemon still has the old code until it restarts. */
  | { readonly state: 'installed'; readonly installed: Version; readonly checkedAt: string };

/** What starting an update answers; `exited` resolves with install.ps1's exit code. */
export interface ApplyResult {
  readonly ok: boolean;
  readonly detail: string;
  readonly exited?: Promise<number | null>;
  readonly log?: string;
}

/** How long a fetch may take before the check gives up (a hung network). */
const FETCH_TIMEOUT_MS = 60_000;

/** The commit at HEAD in `dir`, or null when git cannot say. */
export async function readVersion(dir: string, git: Git = realGit): Promise<Version | null> {
  return commitAt(dir, 'HEAD', git);
}

async function commitAt(dir: string, ref: string, git: Git): Promise<Version | null> {
  const r = await git(['log', '-1', '--format=%H %h %cI', ref], dir);
  if (r.code !== 0) return null;
  const [full, sha, date] = r.text.split(/\s+/);
  if (!full || !sha || !date) return null;
  return { full, sha, date };
}

/**
 * Ask GitHub whether the branch this clone is on has moved. Never throws: a
 * failure is an `error` state with git's own words, so the panel can say why.
 */
export async function checkForUpdate(dir: string, git: Git = realGit, now: () => Date = () => new Date()): Promise<UpdateState> {
  const where = await updatable(dir, git);
  if ('reason' in where) return { state: 'not-applicable', reason: where.reason };
  const { branch } = where;
  const checkedAt = now().toISOString();

  // Never a prompt: this runs in the background with nobody to answer one, and
  // a credential window popping up every hour would be worse than no check.
  const fetched = await git(
    ['-c', 'credential.interactive=never', 'fetch', '--quiet', 'origin', branch],
    dir,
    AbortSignal.timeout(FETCH_TIMEOUT_MS),
  );
  if (fetched.code !== 0) {
    return { state: 'error', error: `could not reach GitHub: ${lastLine(fetched.text) || `git fetch exited ${fetched.code}`}`, checkedAt };
  }

  const counts = await git(['rev-list', '--left-right', '--count', `HEAD...origin/${branch}`], dir);
  const [aheadText, behindText] = counts.text.split(/\s+/);
  const ahead = Number(aheadText);
  const behind = Number(behindText);
  if (counts.code !== 0 || !Number.isInteger(ahead) || !Number.isInteger(behind)) {
    return { state: 'error', error: `could not compare with origin/${branch}: ${lastLine(counts.text)}`, checkedAt };
  }
  if (ahead > 0) {
    return { state: 'not-applicable', reason: `this copy has ${ahead} commit(s) of its own that GitHub does not, so an update would be a merge, not an update` };
  }
  if (behind === 0) return { state: 'current', checkedAt };

  const latest = await commitAt(dir, `origin/${branch}`, git);
  if (latest === null) return { state: 'error', error: `origin/${branch} moved but its commit could not be read`, checkedAt };
  return { state: 'available', behind, latest, checkedAt };
}

/** The branch to update, or why this copy is not one to update. */
async function updatable(dir: string, git: Git): Promise<{ branch: string } | { reason: string }> {
  const head = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], dir);
  if (head.code !== 0 || head.text === '') {
    return { reason: 'this copy is not on a branch (the owner\'s live folder follows merges instead)' };
  }
  const branch = head.text;
  const upstream = await git(['rev-parse', '--abbrev-ref', `${branch}@{upstream}`], dir);
  if (upstream.code !== 0 || upstream.text !== `origin/${branch}`) {
    return { reason: `branch ${branch} does not track origin/${branch}` };
  }
  // Tracked files only: untracked ones (state/, logs) are not touched by a pull.
  const dirty = await git(['status', '--porcelain', '--untracked-files=no'], dir);
  if (dirty.code !== 0) return { reason: `git status failed: ${lastLine(dirty.text)}` };
  // package-lock.json is rewritten by `npm install` itself, not by a person --
  // measured 2026-10-07: every install left app/package-lock.json modified, so
  // no colleague's copy would ever have been offered an update. install.ps1
  // puts the lockfiles back before it pulls (step 2), so they are not in the way.
  const changed = dirty.text.split('\n').filter((l) => l.trim() !== '' && !/(^|\/)package-lock\.json$/.test(l.slice(3).trim()));
  if (changed.length > 0) {
    return { reason: `${changed.length} file(s) in this copy were changed by hand, and an update would have to overwrite them` };
  }
  return { branch };
}

function lastLine(text: string): string {
  return text.trim().split('\n').pop()?.trim() ?? '';
}
