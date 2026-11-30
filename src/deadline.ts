/**
 * A wait with an end.
 *
 * Every step that prepares a turn -- the project's rules, the vault map, the
 * folder's git state, the merge route -- is a courtesy to the model, and none
 * of them is worth the turn itself. Measured 2026-09-29 on a machine with seven
 * sessions and a typecheck at 100 % CPU: one turn waited 2017 s before the
 * model was asked anything, 1242 s of it in `git-before`. On a quiet machine
 * the same steps take one to nine seconds in total.
 *
 * So each is raced against a clock. What loses is not cancelled -- git and a
 * file read cannot be -- it finishes in the background and its answer is
 * dropped; its REJECTION is swallowed there, so a late failure can never
 * become an unhandled rejection that takes the daemon down.
 *
 * A rejection that arrives IN TIME is passed through untouched: the caller
 * already decides what a failure means, and "late" must not be confused with
 * "failed" -- they are said differently to the owner.
 */

export type Timed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly afterMs: number };

export function withDeadline<T>(work: Promise<T>, ms: number): Promise<Timed<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Timed<T>>((done) => {
    timer = setTimeout(() => done({ ok: false, afterMs: ms }), ms);
    timer.unref?.();
  });
  // The loser's rejection lands here, not on the process.
  work.catch(() => undefined);
  return Promise.race([work.then((value): Timed<T> => ({ ok: true, value })), late]).finally(() => clearTimeout(timer));
}

/**
 * `withDeadline` for work that CAN be stopped: it is handed a signal, and a
 * late answer aborts it. git children started with that signal are killed
 * (worktree.ts `git`), so a turn that gave up on git does not leave four more
 * git processes feeding the very load that made it late.
 */
export async function withDeadlineAbort<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<Timed<T>> {
  const ctl = new AbortController();
  const r = await withDeadline(work(ctl.signal), ms);
  if (!r.ok) ctl.abort();
  return r;
}

/**
 * How long each preparation step may take before the turn goes without it.
 *
 * Several times the quiet-machine cost, measured on the owner's `turn-prep`
 * lines 2026-09-29 (git-before 0.5-2 s, context 0.1-1.4 s, queue 0-1 s): long
 * enough that a merely busy machine still gets every step, short enough that
 * the stalls measured that day (minutes) cannot reach the model.
 */
export const PREP_DEADLINE_MS = {
  /** The folder's changed files before the turn -- the compass's baseline. */
  gitBefore: 10_000,
  /** Metadata check for the context worker's cached knowledge. */
  freshness: 3_000,
  /** The checkout's top folder and its CLAUDE.md files. */
  projectRules: 10_000,
  /** A warm repository index is quick. A new one can finish after the turn starts. */
  repoMap: 1_500,
  /** The project's Obsidian map. */
  vault: 5_000,
  /** Whose uncommitted files were already here, on a session's first turn. */
  scope: 5_000,
  /** The live Playbook brief, when the session was opened from one. */
  playbook: 8_000,
  /** Where submit_merge goes. */
  mergeRoute: 10_000,
  /** The branch's own commits and its distance from the integration branch (branch-facts.ts). */
  branch: 10_000,
  /** The shell profile's noise -- waited for only on the daemon's first turn (shell-noise.ts). */
  shellNoise: 5_000,
} as const;
