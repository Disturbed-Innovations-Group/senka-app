/**
 * Which folder a session's git questions are asked in, when the worktree it
 * moved into may have been deleted since.
 *
 * Measured 2026-10-11 (TODO -321): a session's last `moved` record named
 * `senka-wt/session-2c6c5315`, a worktree that no longer existed. Every git
 * call the daemon made for it -- auto-commit, auto-merge, the merge button,
 * ship it, Repair -- ran with that folder as its cwd, and Node answered
 * `spawn git ENOENT`, which reads as "git is not installed". Git was fine;
 * the folder was gone.
 *
 * Two answers, on purpose not one:
 *   - questions about the REPOSITORY (its root, its queue, what ship it could
 *     publish) are the same from any folder of it, so they fall back to the
 *     folder the session started in;
 *   - actions on the session's BRANCH (commit, merge) refuse and say why. A
 *     silent fallback to the shared main checkout is how an auto-commit landed
 *     on another session's branch on 2026-10-01 (daemon.ts, hydrateWorkRoot).
 */

import { existsSync } from 'node:fs';

export interface Placed {
  readonly workDir: string;
  readonly movedTo?: { readonly dir: string };
}

/** The recorded move's folder when it is gone from disk; null when there is no move or it still exists. */
export function lostFolder(snap: Placed, exists: (p: string) => boolean = existsSync): string | null {
  const dir = snap.movedTo?.dir;
  return dir !== undefined && !exists(dir) ? dir : null;
}

/** Where repository-wide questions are asked: the work folder, or the session's own folder when that is gone. */
export function repoFolder(snap: Placed, exists: (p: string) => boolean = existsSync): string {
  return lostFolder(snap, exists) === null ? (snap.movedTo?.dir ?? snap.workDir) : snap.workDir;
}

/**
 * Whether a turn wrote files since the session's last `moved` record -- in the
 * folder it is in now. Writes from before a move were made somewhere else.
 */
export function writtenSinceLastMove(records: readonly { readonly t: string }[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i] as { t: string; work?: { files: number } | null } | undefined;
    if (r === undefined) continue;
    if (r.t === 'moved') return false;
    if (r.t === 'outcome' && r.work != null && r.work.files > 0) return true;
  }
  return false;
}

/** What a branch action says instead of running git in a folder that does not exist. */
export function lostFolderSays(dir: string): string {
  return `this session's folder ${dir} no longer exists, so git cannot run there -- press Repair to bring the session back to a folder that exists`;
}
