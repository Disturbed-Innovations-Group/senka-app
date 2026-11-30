/**
 * The folder the live daemon runs from is never a merge target; it FOLLOWS.
 *
 * Measured 2026-09-27: `main` was checked out in `senka-wt/live`, the folder
 * the running daemon loads its code from, so mq.ps1 merged straight into it.
 * A conflicting merge (twice that day, 00:18 and 17:00) left that folder
 * mid-merge with conflict markers in src/state.ts: the daemon kept running on
 * what it had already loaded, and the next restart would have failed to load
 * at all.
 *
 * So the live folder sits DETACHED at the tip of the integration branch, the
 * way Stvorio's preview worktree does. Nothing holds the branch, mq.ps1 merges
 * in a throwaway folder it removes on a conflict, and after a green merge the
 * live folder is moved onto the new tip -- by checkout, never by merge.
 */

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { realpathSync } from 'node:fs';
import { gitBin } from './git-bin.ts';

function git(args: readonly string[], cwd: string): Promise<{ code: number; text: string }> {
  return new Promise((done) => {
    const child = spawn(gitBin(), [...args], { cwd, windowsHide: true });
    let text = '';
    child.stdout.on('data', (d: Buffer) => (text += d.toString()));
    child.stderr.on('data', (d: Buffer) => (text += d.toString()));
    child.on('error', (e) => done({ code: -1, text: e.message }));
    child.on('close', (code) => done({ code: code ?? -1, text: text.trim() }));
  });
}

/**
 * Two paths naming the same folder, as Windows compares them.
 *
 * Through the real path first: the same folder arrives as `C:\Users\KORISN~1\...`
 * (8.3 short name, from tmpdir or an old shortcut) and `C:\Users\Korisnik\...`
 * (from git), and a string comparison let the guard miss the live folder
 * (measured 2026-09-27 in its own test). A folder that does not exist keeps
 * its resolved spelling.
 */
export function sameDir(a: string, b: string): boolean {
  let unreadable = false;
  const norm = (p: string) => {
    let full = resolve(p);
    try {
      full = realpathSync.native(full);
    } catch (e) {
      // Not there (yet): nothing to canonicalise, compare as spelled. Any other
      // failure (EACCES, EBUSY) leaves one side in a spelling the other may not
      // share -- a guard must not read that as "different folder".
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true;
    }
    return full.replace(/[\\/]+$/, '').toLowerCase();
  };
  const same = norm(a) === norm(b);
  // Fails closed: a guard that cannot tell treats the two as the same folder.
  return same || unreadable;
}

export type Follow =
  | { readonly moved: true; readonly from: string; readonly to: string; readonly reinstall: boolean }
  | { readonly moved: false; readonly current: true; readonly at: string }
  | { readonly moved: false; readonly current: false; readonly why: string };

/**
 * Move a DETACHED, clean checkout onto the tip of `target`.
 *
 * Refuses rather than guesses: a folder on a branch is someone's working
 * checkout, and a folder with changes holds someone's work -- neither is moved.
 * Every refusal says why, so "live did not follow" is never silent.
 */
export async function followDetached(dir: string, target: string): Promise<Follow> {
  const onBranch = await git(['symbolic-ref', '-q', '--short', 'HEAD'], dir);
  // symbolic-ref -q: 0 on a branch, 1 detached, anything else is git failing.
  if (onBranch.code === 0) {
    return { moved: false, current: false, why: `${dir} is on branch ${onBranch.text}; only a detached checkout follows ${target}` };
  }
  if (onBranch.code !== 1) return { moved: false, current: false, why: `git did not answer in ${dir}: ${onBranch.text}` };

  const dirty = await git(['status', '--porcelain', '--untracked-files=no'], dir);
  if (dirty.code !== 0) return { moved: false, current: false, why: `git did not answer in ${dir}: ${dirty.text}` };
  if (dirty.text !== '') return { moved: false, current: false, why: `${dir} has uncommitted changes, so it was not moved` };

  const from = await git(['rev-parse', 'HEAD'], dir);
  const to = await git(['rev-parse', '--verify', '--quiet', `${target}^{commit}`], dir);
  if (from.code !== 0) return { moved: false, current: false, why: `git did not answer in ${dir}: ${from.text}` };
  if (to.code !== 0 || to.text === '') return { moved: false, current: false, why: `${target} does not resolve in ${dir}` };
  if (from.text === to.text) return { moved: false, current: true, at: to.text };

  const co = await git(['checkout', '-q', '--detach', to.text], dir);
  if (co.code !== 0) return { moved: false, current: false, why: `checkout failed in ${dir}: ${co.text}` };
  // node_modules in the live folder is not versioned: a merge that changes the
  // dependency list needs an install before the next restart can load.
  const deps = await git(['diff', '--name-only', from.text, to.text, '--', 'package.json', 'package-lock.json'], dir);
  return { moved: true, from: from.text, to: to.text, reinstall: deps.code !== 0 || deps.text !== '' };
}

/**
 * Serialises follows of one folder. mq.ps1's lock orders the MERGES, but a
 * follow runs after the lock is released: two of them could read the tip in
 * one order and check out in the other, leaving the folder a merge behind.
 * Each follow waits for the previous one, and a follow that finds the tip
 * moved again while it ran goes once more.
 */
const chains = new Map<string, Promise<unknown>>();
export function followInOrder(
  dir: string,
  target: string,
  /** The follow itself; a test injects one it can hold open. */
  follow: (dir: string, target: string) => Promise<Follow> = followDetached,
): Promise<Follow> {
  const key = resolve(dir).toLowerCase();
  const run = async (): Promise<Follow> => {
    const first = await follow(dir, target);
    if (!first.moved) return first;
    const second = await follow(dir, target);
    return second.moved ? { ...second, from: first.from, reinstall: first.reinstall || second.reinstall } : first;
  };
  const next = (chains.get(key) ?? Promise.resolve()).then(run, run);
  chains.set(key, next.catch(() => undefined));
  return next;
}

/**
 * One line for a person: what happened to the live folder after a merge.
 * Honest about timing: the web UI and helper scripts are read from disk per
 * request, so they are new at once; the server code itself on its next restart.
 */
export function describeFollow(f: Follow): string {
  if (f.moved) {
    return (
      `live folder moved ${f.from.slice(0, 7)} -> ${f.to.slice(0, 7)}: web UI and scripts are new now, server code after the next restart` +
      (f.reinstall ? '; package.json changed, so run npm install there before restarting' : '')
    );
  }
  if (f.current) return `live folder already at ${f.at.slice(0, 7)}`;
  return `live folder NOT moved: ${f.why}`;
}
