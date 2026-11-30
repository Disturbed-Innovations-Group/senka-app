/**
 * Is a subtask's work whole in its task's branch? (owner, 2026-11-29)
 *
 * The one check behind a subtask inheriting its task's delivery and behind
 * holding that task's ship it. A commit of the subtask counts as held only on
 * proof in git, never on "looks the same":
 *   - the task's branch contains it as it is, or a copy with the same patch
 *     (`git cherry`, so a merge, a rebase and an exact pick all count), or
 *   - a commit of the task's branch names it: git's own `(cherry picked from
 *     commit <sha>)` line, or a `Subtask-commit: <sha>` line the task writes
 *     when it brought the work in reworked (a squash, a hand-merged change).
 */
import { git } from './worktree.ts';

/** The notice written on a subtask whose work its task does not hold whole. */
export const SUBTASK_HELD = 'subtask-held';

export interface SubtaskHeld {
  /** The subtask commit measured. */
  readonly tip: string;
  readonly complete: boolean;
  /** Subtask commits the task's branch does not hold, oldest first. */
  readonly missing: readonly string[];
}

const NAMED = /^\s*(?:Subtask-commit:\s*|\(cherry picked from commit\s+)([0-9a-f]{7,40})\b/gim;

/**
 * `sub` (a branch, or the recorded tip when the branch is gone) against `into`,
 * from `base`. Null when the subtask has no commits of its own: nothing to
 * adopt. Throws when git did not answer, so a failed read is never an answer.
 */
export async function subtaskWorkIn(dir: string, into: string, sub: string, base: string): Promise<SubtaskHeld | null> {
  const [tip, own, list, log] = await Promise.all([
    git(['rev-parse', '--verify', `${sub}^{commit}`], dir),
    git(['rev-list', '--count', `${base}..${sub}`], dir),
    git(['cherry', into, sub, base], dir),
    git(['log', '--format=%B', `${base}..${into}`], dir),
  ]);
  for (const [what, r] of [['rev-parse', tip], ['rev-list', own], ['cherry', list], ['log', log]] as const) {
    if (r.code !== 0) throw new Error(`git ${what} failed (exit ${r.code}): ${r.text.trim().slice(0, 200)}`);
  }
  if (Number(own.text.trim()) === 0) return null;
  const named = [...log.text.matchAll(NAMED)].map((m) => m[1]!.toLowerCase());
  // `git cherry` leaves out commits the task contains as they are, and marks patch copies "-".
  const missing = list.text
    .split('\n')
    .filter((x) => x.trim().startsWith('+ '))
    .map((x) => x.trim().slice(2).trim())
    .filter((sha) => !named.some((n) => sha.toLowerCase().startsWith(n)));
  return { tip: tip.text.trim(), complete: missing.length === 0, missing };
}
