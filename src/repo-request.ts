/**
 * A session's worktree in a SECOND repository, for the owner's transfer (the
 * tick in the repo picker, daemon.ts /transfer): read first, then a worktree
 * of the session's own, on a branch named after the session -- the sessions
 * rule ("one session, one branch, one worktree") -- so the main checkout is
 * never touched. (Until 2026-11-23 a worker could ask for one with a tool; the
 * owner removed it with the fence around the session's folder.)
 *
 * The repository is keyed by its one spelling (path-key.ts), so the same
 * repository spelled differently is the same worktree. The worktree is made the way
 * daemon.ts isolate() makes the session's own: beside the repository, in
 * `<repo>-wt/session-<id>`, from the integration branch's tip
 * (worktree.ts sessionStartPoint).
 *
 * What the inspection runs, and why each one is read-only: `git status`
 * under GIT_OPTIONAL_LOCKS=0 (worktree.ts git()), which forbids git the
 * index refresh it would otherwise write; `stash list`, `branch --list`,
 * `rev-parse`, `rev-list`, `config --file .gitmodules`. No fetch, no
 * checkout, no stash: the refusal test compares the repository byte for byte
 * before and after, and a write here would fail it.
 *
 * A dirty repository is a WARNING, not a refusal (the owner confirmed): the
 * work goes into a separate folder, so those files are not touched either
 * way.
 */

import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { bashToNative, pathKey } from './path-key.ts';
import { currentBranch, dirtyPaths, git, repoRoot, sessionStartPoint } from './worktree.ts';

/** What was read about the other repository, for the card and for the grant. */
export interface RepoFacts {
  /** The repository's one spelling (path-key.ts), the approval's key. */
  readonly key: string;
  /** The main checkout, as git names it. */
  readonly top: string;
  /** The folder the worker asked for, resolved. */
  readonly asked: string;
  /** Why the worker asked, in its words. */
  readonly why: string;
  /** The worktree a yes makes, and its branch. */
  readonly dir: string;
  readonly branch: string;
  /** The session's first-choice branch name, when it already existed and `branch` had to be numbered. */
  readonly branchTaken: string | null;
  /** The branch the main checkout holds, 'detached', or null when git could not say. */
  readonly checkedOut: string | null;
  readonly dirty: readonly string[];
  readonly stashes: number;
  readonly submodules: readonly string[];
  /** The checked-out branch's upstream, with how far apart they are; null when it has none. */
  readonly upstream: { readonly name: string; readonly ahead: number; readonly behind: number } | null;
  /** Titles of other sessions working in that repository now. */
  readonly heldBy: readonly string[];
  /** Where the worktree starts (sessionStartPoint); `why` says when it is not the integration branch. */
  readonly start: string;
  readonly startWhy: string | null;
}

export type RepoInspection = RepoFacts | { readonly error: string };

export interface InspectOptions {
  /** The folder a relative `path` is measured from: the session's current work folder. */
  readonly base: string;
  readonly sessionId: string;
  /** The key of the session's own repository, which is refused (the session is already there). */
  readonly ownRepo?: string;
  /** Other sessions working in the repository with this key, by title. Never throws by contract. */
  readonly heldBy?: (key: string) => Promise<readonly string[]>;
  readonly home?: string;
}

/** The worktree folder and branch a session gets beside `top`, numbered when the first choice is taken. */
async function placeFor(top: string, sessionId: string): Promise<{ dir: string; branch: string; branchTaken: string | null }> {
  const base = `session-${sessionId.slice(0, 8)}`;
  const parent = join(dirname(top), `${basename(top)}-wt`);
  let slug = base;
  let taken: string | null = null;
  for (let n = 2; ; n++) {
    const branchExists = (await git(['branch', '--list', `wip/${slug}`], top)).text.trim() !== '';
    if (!branchExists && !existsSync(join(parent, slug))) break;
    if (taken === null) taken = `wip/${slug}`;
    slug = `${base}-${n}`;
  }
  return { dir: join(parent, slug), branch: `wip/${slug}`, branchTaken: taken };
}

/**
 * Read the repository at `path`. Changes nothing. The answer is a VALUE: an
 * error here is told to the worker, never thrown into the turn.
 */
export async function inspectRepo(path: string, why: string, opts: InspectOptions): Promise<RepoInspection> {
  const raw = path.trim();
  if (raw === '') return { error: 'the repository folder is missing' };
  if (raw.includes('\0')) return { error: 'that folder name contains a character a path cannot hold' };
  const keyOpts = { ...(opts.home !== undefined ? { home: opts.home } : {}) };
  // The spelling the disk uses, so git and the card name a real folder.
  const asked = pathKey(raw, opts.base, keyOpts);
  const native = bashToNative(raw, keyOpts);
  let isDir = false;
  try {
    isDir = statSync(asked).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return { error: `there is no folder at ${native} (resolved to ${asked})` };

  let top: string | null;
  try {
    top = await repoRoot(asked);
  } catch (e) {
    return { error: `git could not answer for ${asked}: ${String(e)}` };
  }
  if (top === null) return { error: `${asked} is not inside a git repository (or it is a bare one), so there is no branch to work on` };
  const key = pathKey(top, opts.base, keyOpts);
  if (opts.ownRepo !== undefined && key === opts.ownRepo) {
    return { error: `${top} is this session's own repository -- the session is already there` };
  }

  const dirty = await dirtyPaths(top);
  if (dirty === null) return { error: `git status failed in ${top}` };
  const stashes = (await git(['stash', 'list'], top)).text.split('\n').filter((l) => l.trim() !== '').length;
  const mods = await git(['config', '--file', join(top, '.gitmodules'), '--get-regexp', String.raw`^submodule\..*\.path$`], top);
  const submodules = mods.code === 0 ? mods.text.split('\n').map((l) => l.split(/\s+/).slice(1).join(' ').trim()).filter((s) => s !== '') : [];
  const checkedOut = await currentBranch(top);
  let upstream: RepoFacts['upstream'] = null;
  const up = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], top);
  if (up.code === 0 && up.text.trim() !== '') {
    const counts = await git(['rev-list', '--left-right', '--count', '@{upstream}...HEAD'], top);
    const [behind, ahead] = counts.code === 0 ? counts.text.trim().split(/\s+/).map((n) => Number(n)) : [NaN, NaN];
    upstream = { name: up.text.trim(), ahead: Number.isFinite(ahead) ? ahead! : -1, behind: Number.isFinite(behind) ? behind! : -1 };
  }
  const place = await placeFor(top, opts.sessionId);
  const { start, why: startWhy } = await sessionStartPoint(top);
  let heldBy: readonly string[] = [];
  if (opts.heldBy !== undefined) {
    try {
      heldBy = await opts.heldBy(key);
    } catch (e) {
      // Said on the card rather than guessed as "nobody".
      heldBy = [`(could not be measured: ${String(e)})`];
    }
  }
  return {
    key,
    top,
    asked,
    why: why.trim(),
    dir: place.dir,
    branch: place.branch,
    branchTaken: place.branchTaken,
    checkedOut,
    dirty,
    stashes,
    submodules,
    upstream,
    heldBy,
    start,
    startWhy,
  };
}

/** What the yes makes. Throws when git refuses; nothing is then left behind by git's own contract (`worktree add -b` is atomic on failure). */
export async function grantRepo(f: RepoFacts): Promise<{ dir: string; branch: string; startSha: string }> {
  const r = await git(['worktree', 'add', f.dir, '-b', f.branch, f.start], f.top);
  if (r.code !== 0) throw new Error(`git worktree add failed in ${f.top}: ${r.text || `exit ${r.code}`}`);
  const sha = (await git(['rev-parse', '--short', f.branch], f.top)).text.trim();
  return { dir: f.dir, branch: f.branch, startSha: sha === '' ? 'sha not measured' : sha };
}

/** Undo a grant whose record could not be written. Best effort; failures are returned, not thrown. */
export async function ungrantRepo(f: RepoFacts): Promise<string | null> {
  const rm = await git(['worktree', 'remove', '--force', f.dir], f.top);
  const br = await git(['branch', '-D', f.branch], f.top);
  const problems = [rm.code === 0 ? null : `worktree remove: ${rm.text}`, br.code === 0 ? null : `branch -D: ${br.text}`].filter((s) => s !== null);
  return problems.length === 0 ? null : problems.join('; ');
}
