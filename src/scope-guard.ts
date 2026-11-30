/**
 * At the start of a session: whose uncommitted files are already here?
 *
 * Ported from `~/.claude/hooks/session-scope-guard.ps1`, Claude Code's
 * SessionStart hook on this machine. The owner runs 5-10 sessions at once;
 * sessions sharing one working folder see each other's uncommitted files in
 * `git status`, take them for their own unfinished work, and then stop or
 * "help" -- which is how work gets overwritten (the sessions rule, 2026-08-11).
 *
 * Senka had no equivalent: the first thing a worker learned about the folder
 * was whatever it happened to run. This says it up front, once, on the
 * session's first turn -- informs, never blocks, exactly like the hook. The
 * write fence and the git deny list are what actually refuse.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkoutTop, dirtyPaths, repoRoot } from './worktree.ts';

export interface ScopeFacts {
  /** The folder the session works in is the repository's MAIN checkout, not a worktree. */
  readonly mainCheckout: boolean;
  /** Uncommitted paths present before this session did anything. */
  readonly dirty: readonly string[];
  /** Whether `scripts/new-session.ps1` exists in this repository. */
  readonly hasNewSession: boolean;
}

/** The notice for these facts, or null when there is nothing to warn about. */
export function scopeNotice(f: ScopeFacts): string | null {
  if (f.dirty.length === 0) return null;
  const sample = f.dirty.slice(0, 8).join(', ') + (f.dirty.length > 8 ? `, ... (+${f.dirty.length - 8})` : '');
  const make = f.hasNewSession
    ? './scripts/new-session.ps1 <slug> -Type <fix|feat|chore> -Scope "<paths>" -Install'
    : 'git worktree add ../<repo>-wt/<slug> -b <type>/<slug>';
  if (f.mainCheckout) {
    return [
      `SESSION SCOPE WARNING -- this session is in the repository's MAIN checkout, and ${f.dirty.length} uncommitted file(s) are already here: ${sample}.`,
      'Another session is very likely working in this same folder right now. Those files are ITS work, not yours:',
      'do not edit, stage, commit, stash or "finish" any of them. Say their count to the person once, then leave them alone.',
      `Before substantive work (a feature, a multi-file fix, a migration), create an isolated worktree: ${make}`,
      'Questions, read-only investigation and a single named file do not need one.',
    ].join('\n');
  }
  return [
    `SESSION SCOPE NOTE -- this worktree already has ${f.dirty.length} uncommitted file(s) from before this session: ${sample}.`,
    'They may be a previous session\'s unfinished work. Do not stage or commit them as yours; commit only files you changed, by name.',
  ].join('\n');
}

/**
 * Measure the facts for `dir`. Null only outside a repository, where there is
 * nothing to say. Git FAILING throws, so the caller logs it rather than the
 * check quietly not happening.
 */
export async function measureScope(dir: string): Promise<ScopeFacts | null> {
  const top = await checkoutTop(dir);
  if (top === null) return null;
  const dirty = await dirtyPaths(top);
  if (dirty === null) throw new Error(`git status failed in ${top}`);
  /**
   * When the main checkout cannot be named, the STRONGER wording is used.
   * Guessing "worktree" there turns the shared-checkout warning into a mild
   * note in exactly the folder where other sessions' files are.
   */
  const main = await repoRoot(dir).catch((e: unknown) => {
    console.error(`scope check: main checkout unknown for ${dir}, assuming shared: ${String(e)}`);
    return undefined;
  });
  return {
    mainCheckout: main === undefined || main === null || resolve(main).toLowerCase() === top.toLowerCase(),
    // Per-session scratch (the sessions rule's scope file, the proof token):
    // gitignored on this machine, but not in every repository.
    dirty: dirty.filter((p) => p !== 'SESSION.md' && p !== '.proof-green'),
    hasNewSession: existsSync(join(main ?? top, 'scripts', 'new-session.ps1')),
  };
}
