/**
 * A private copy of the repo per worker.
 *
 * Fan-out without this is not fan-out: N workers in one folder overwrite each
 * other, and the result looks like models being bad rather than like a broken
 * setup. A git worktree gives each one a real working directory over the same
 * .git, so branches stay cheap and nothing is copied.
 *
 * What this module deliberately does NOT do:
 *
 *   - merge, promote, or touch the integration branch. The owner's orchestrator
 *     owns that path and a second one would defeat its lock.
 *   - remove a worktree that has work in it. A worker's branch is the only
 *     record of what it did; cleaning up on its behalf is how that disappears.
 *   - reuse a directory that already exists. A stale worktree from a previous
 *     run holds someone else's files, and a worker starting there would report
 *     on work it did not do.
 */

import { spawn } from 'node:child_process';
import { childScope } from './child-scope.ts';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, isAbsolute, dirname, basename } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { gitBin } from './git-bin.ts';

export interface Worktree {
  readonly dir: string;
  readonly branch: string;
}

export interface WorktreeOptions {
  /** The repo that owns .git. */
  readonly repoDir: string;
  /** Where the per-worker folders go. Outside repoDir, so they are never scanned as source. */
  readonly parentDir: string;
  /** Commit-ish every worker branches from. The caller measures it once, so all workers start level. */
  readonly base: string;
  /** Distinguishes one fan-out run from the next in branch names. */
  readonly runId: string;
  /** First segment of the branch name. Absent: `fanout`. Write delegates use `delegate`. */
  readonly branchPrefix?: string;
}

/**
 * The environment every git here runs with.
 *
 * GIT_OPTIONAL_LOCKS=0: `git status` and `git diff` otherwise take the index
 * lock to write back a refreshed index -- a READ that queues behind every other
 * session's git on the same repository. Measured 2026-09-29 with seven sessions
 * on one machine: a turn's `git-before` phase took 1242 s. Git documents the
 * variable for exactly this (background status readers); commands that must
 * lock (`worktree add`, `branch -D`) still do, the variable only drops the
 * optional ones.
 *
 * Built on EVERY call, never once at load: the daemon seals its keys out of
 * `process.env` after this module is loaded (mcp.ts sealReferencedVars), and
 * a copy taken earlier would hand them to every git -- and to every hook and
 * credential helper a repository makes git run.
 */
function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
}

/**
 * Run git; never rejects. With `signal`, an abort KILLS the child and the call
 * answers code -1 at once -- used by callers that gave up waiting.
 */
export function git(args: readonly string[], cwd: string, signal?: AbortSignal): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    const scope = childScope.getStore();
    signal = scope === undefined ? signal : signal === undefined ? scope.signal : AbortSignal.any([scope.signal, signal]);
    if (signal?.aborted === true) return resolve({ code: -1, text: 'aborted before start' });
    const child = spawn(gitBin(), [...args], { cwd, windowsHide: true, detached: scope !== undefined && process.platform !== 'win32', env: gitEnv(), ...(signal !== undefined ? { signal } : {}) });
    scope?.track(child);
    let text = '';
    child.stdout.on('data', (d: Buffer) => (text += d.toString()));
    child.stderr.on('data', (d: Buffer) => (text += d.toString()));
    child.on('error', (e) => resolve({ code: -1, text: e.message }));
    child.on('close', (code) => resolve({ code: code ?? -1, text: text.trim() }));
  });
}

/**
 * Where HEAD stands, read from git's own files -- no process started. The
 * branch watch asks this for every active session twice a minute; as a git
 * each it started 80 programs a second and held the computer at 100%
 * (2026-12-14). `common` is the repository's shared git folder, the same for
 * all its worktrees. Null: the files do not settle it (no repository, a bare
 * one, a branch without a commit, another ref format) -- ask git.
 */
export async function headFromFiles(dir: string): Promise<{ readonly common: string; readonly branch: string } | { readonly common: string; readonly commit: string } | null> {
  try {
    let top = resolve(dir);
    await stat(top); // a deleted folder inside a repository is not on its parent's branch
    let info = await stat(join(top, '.git')).catch(() => null);
    while (info === null) {
      if (dirname(top) === top) return null;
      top = dirname(top);
      info = await stat(join(top, '.git')).catch(() => null);
    }
    let own = join(top, '.git');
    if (!info.isDirectory()) {
      const link = /^gitdir: (.+)$/m.exec(await readFile(own, 'utf8'))?.[1]?.trim();
      if (link === undefined) return null;
      own = resolve(top, link);
    }
    const common = resolve(own, (await readFile(join(own, 'commondir'), 'utf8').catch(() => '.')).trim());
    const head = (await readFile(join(own, 'HEAD'), 'utf8')).trim();
    if (/^[0-9a-f]{40,64}$/.test(head)) return { common, commit: head };
    if (!head.startsWith('ref: refs/heads/')) return null;
    const full = head.slice('ref: '.length);
    const hasCommit = existsSync(join(common, full)) || (await readFile(join(common, 'packed-refs'), 'utf8').catch(() => '')).includes(` ${full}\n`);
    return hasCommit ? { common, branch: full.slice('refs/heads/'.length) } : null;
  } catch {
    return null;
  }
}

/**
 * What branch a directory is on, for the header.
 *
 * Null for anything that is not a working branch: a directory that is not a
 * repository, and a detached HEAD. The second is not an error -- the preview
 * worktree lives detached on purpose -- but "detached" and "main" must not
 * read the same, because the whole reason to show a branch is to know where
 * work is landing.
 *
 * Never throws. A header that cannot render because git is missing is worse
 * than a header with one field absent.
 */
export async function currentBranch(dir: string, signal?: AbortSignal): Promise<string | null> {
  const head = await headFromFiles(dir);
  if (head !== null) return 'branch' in head ? head.branch : 'detached';
  const r = await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir, signal);
  if (r.code !== 0) return null;
  const name = r.text.split('\n')[0]?.trim() ?? '';
  // `HEAD` is what git answers on a detached checkout. Reported as detached
  // rather than as a branch called HEAD, which would be a lie in the one
  // place a lie costs most.
  if (name === '' || name === 'HEAD') return name === 'HEAD' ? 'detached' : null;
  return name;
}

/**
 * The main checkout of the repository `dir` is in: the folder holding the
 * shared `.git`, the same answer from every worktree of it.
 *
 * This is how Senka knows which repository a session works in. Nothing on this
 * machine names one: the folder the owner picked IS the repository, and merge,
 * commit, ship it, preview and memory all follow from it. Until 2026-09-25 the
 * merge queue, the preview and the memory folder were all Stvorio's, whatever
 * folder was picked -- a merge pressed in a Senka session went to Stvorio's
 * queue.
 *
 * Null when the folder is not in a repository, or its `.git` is not a plain
 * folder beside a checkout (a bare repository has no main checkout to name).
 * THROWS when git itself failed: "git could not answer" must not read as
 * "this repository has no queue", which would send the owner the wrong way.
 */
export async function repoRoot(dir: string, signal?: AbortSignal): Promise<string | null> {
  if (dir === '') return null;
  const r = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir, signal);
  if (r.code !== 0) {
    if (/not a git repository/i.test(r.text)) return null;
    throw new Error(`git failed in ${dir} (exit ${r.code}): ${r.text || 'no output'}`);
  }
  const common = r.text.split('\n').map((l) => l.trim()).find((l) => isAbsolute(l)) ?? '';
  if (common === '' || !/[\\/]\.git$/i.test(common)) return null;
  return resolve(common, '..');
}

/**
 * Every worktree of the repository `dir` is in, with the branch each holds.
 *
 * Parsed from `--porcelain`, whose lines are stable by contract. A detached
 * worktree (the preview) has a null branch. Throws when git fails, so a
 * failure never reads as "no such worktree".
 */
export async function listWorktrees(
  dir: string,
): Promise<readonly { dir: string; branch: string | null; prunable: boolean }[]> {
  const r = await git(['worktree', 'list', '--porcelain'], dir);
  if (r.code !== 0) throw new Error(`git worktree list failed in ${dir} (exit ${r.code}): ${r.text || 'no output'}`);
  const out: { dir: string; branch: string | null; prunable: boolean }[] = [];
  for (const block of r.text.split(/\r?\n\r?\n/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1]?.trim();
    if (path === undefined) continue;
    const ref = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1]?.trim() ?? null;
    out.push({ dir: resolve(path), branch: ref, prunable: /^prunable\b/m.test(block) });
  }
  return out;
}

/**
 * The folder where `branch` is checked out in `dir`'s repository, or null.
 * A worktree git marks prunable (its folder is gone) is not a place to merge
 * into, so it is skipped rather than handed to a process that cannot start.
 */
export async function worktreeOn(dir: string, branch: string): Promise<string | null> {
  return (await listWorktrees(dir)).find((w) => w.branch === branch && !w.prunable)?.dir ?? null;
}

/**
 * Does `dir`'s repository keep a preview worktree -- one whose folder is
 * named `name`?
 *
 * The preview is a FACT OF THE REPOSITORY, not of the machine. Stvorio's
 * lives in `stvorio-development-wt/preview`, detached; a repository without
 * such a worktree has no preview, and its sessions are told so rather than
 * being sent to another project's server.
 */
export async function hasPreviewWorktree(dir: string, name: string): Promise<boolean> {
  const want = name.toLowerCase();
  return (await listWorktrees(dir)).some((w) => (w.dir.split(/[\\/]/).pop() ?? '').toLowerCase() === want);
}

/** Which repository a folder is in -- or that it is in none, or that git could not say. */
export type RepoIdentity =
  | { readonly repo: string }
  | { readonly notRepo: true }
  | { readonly error: string };

/**
 * Which repository a folder belongs to, the same answer for every worktree of it.
 *
 * The shared git directory, absolute and case-folded: a session that moved into
 * `stvorio-development-wt/x` is still in Stvorio, and a path comparison would
 * say it is not.
 *
 * STDOUT only. The shared `git()` helper mixes stderr into its text, and a
 * warning git prints for every repository (a config permission, say) would
 * make two different repositories compare equal. And three answers, not two:
 * "not a repository" only when git says so in its own words; anything else --
 * git missing, the folder gone, an old git, dubious ownership -- is a failure,
 * reported as one rather than as a fact about the folder.
 */
export function repoIdentity(dir: string): Promise<RepoIdentity> {
  return new Promise((done) => {
    const child = spawn(gitBin(), ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => done({ error: `git could not run in ${dir}: ${e.message}` }));
    child.on('close', (code) => {
      const path = out.trim().split('\n')[0]?.trim() ?? '';
      if (code === 0 && isAbsolute(path)) return done({ repo: resolve(path).toLowerCase() });
      if (code === 128 && /not a git repository/i.test(err)) return done({ notRepo: true });
      done({ error: `git failed in ${dir} (exit ${code ?? '?'}): ${err.trim() || out.trim() || 'no output'}` });
    });
  });
}

/** The commit every worker in a run starts from, resolved once so they are comparable. */
export async function resolveBase(repoDir: string, ref: string, signal?: AbortSignal): Promise<string> {
  const r = await git(['rev-parse', '--verify', `${ref}^{commit}`], repoDir, signal);
  if (r.code !== 0) throw new Error(`cannot resolve ${ref}: ${r.text}`);
  return r.text.split('\n')[0]?.trim() ?? '';
}

/**
 * Create one worker's worktree and branch.
 *
 * `git worktree add -b` fails loudly if either the branch or the directory
 * already exists, and that failure is kept rather than worked around: both mean
 * a previous run left something behind, and writing into it would mix two runs'
 * work under one name.
 */
export async function makeWorktree(opts: WorktreeOptions, workerId: string): Promise<Worktree> {
  const branch = `${opts.branchPrefix ?? 'fanout'}/${opts.runId}/${workerId}`;
  const dir = join(opts.parentDir, `${opts.runId}-${workerId}`);

  const r = await git(['worktree', 'add', '-b', branch, dir, opts.base], opts.repoDir);
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.text}`);

  return { dir, branch };
}

/**
 * Remove a worktree whose branch holds nothing.
 *
 * Only ever called for workers that wrote nothing at all: an empty folder with
 * a branch pointing at base is noise, while a folder with edits is the only
 * copy of that worker's answer. The commit check is what separates them, and it
 * is done here rather than trusted from the loop's report -- a worker that says
 * it did nothing may still have written a file.
 */
export async function removeIfUntouched(repoDir: string, wt: Worktree, base: string): Promise<boolean> {
  const head = await git(['rev-parse', 'HEAD'], wt.dir);
  if (head.code !== 0) return false;
  if (head.text.trim() !== base) return false;

  const dirty = await git(['status', '--porcelain'], wt.dir);
  if (dirty.code !== 0 || dirty.text !== '') return false;

  const rm = await git(['worktree', 'remove', wt.dir], repoDir);
  if (rm.code !== 0) return false;

  // The branch went nowhere; leaving it would fill the list with empty names.
  await git(['branch', '-D', wt.branch], repoDir);
  return true;
}

/** What a fan-out run left behind, for the human deciding what to keep. */
export async function listFanoutBranches(repoDir: string, runId: string): Promise<readonly string[]> {
  const r = await git(['branch', '--list', `fanout/${runId}/*`, '--format=%(refname:short)'], repoDir);
  if (r.code !== 0) return [];
  return r.text.split('\n').map((s) => s.trim()).filter((s) => s !== '');
}

/**
 * Where a fan-out branch began.
 *
 * Not the same as the repository's current HEAD, and the difference is not
 * academic: measured 2026-09-20, comparing week-old worktrees against a main
 * that had moved eleven commits reported every one of those commits as lines
 * the WORKER had deleted. Three workers returned identical numbers, which is
 * the only reason it was noticed rather than believed.
 *
 * Returns null when there is no common ancestor to find, so the caller can say
 * so instead of reporting a diff against nothing.
 */
export async function mergeBase(dir: string, branch: string): Promise<string | null> {
  // Against the branch's upstream-ish anchor rather than a named branch: a
  // worktree is created from a commit, and `main` may not even exist in every
  // repository this daemon is pointed at.
  for (const against of ['main', 'master', 'HEAD@{upstream}']) {
    const r = await git(['merge-base', 'HEAD', against], dir);
    if (r.code === 0 && r.text.trim() !== '') return r.text.trim();
  }
  return null;
}

/** One file a worker touched, and by how much. */
export interface ChangedFile {
  readonly path: string;
  readonly added: number;
  readonly removed: number;
  /** True when the file did not exist before this worker wrote it. */
  readonly isNew: boolean;
}

/**
 * What one worker actually produced, read from its worktree.
 *
 * The report a run prints says how many STEPS each worker spent, which is a
 * measure of effort and not of result. Measured 2026-09-20 on run mu9fjk8v:
 * three workers were reported as `exhausted, 40 steps` and one of those had
 * written 356 lines across 8 files -- more than anyone else in the run. Read
 * as a failure, and left untouched for a week.
 *
 * So this reports the artefact instead: which files, how many lines, whether
 * any of it is committed. `git diff` against the run's base rather than
 * against HEAD, so committed and uncommitted work are counted the same way --
 * a worker that committed and one that did not have produced the same thing,
 * and the difference belongs in `committed`, not in whether the work appears
 * at all.
 */
export interface WorkerWork {
  readonly files: readonly ChangedFile[];
  readonly added: number;
  readonly removed: number;
  /** Commits this worker made. Zero is normal: most never commit. */
  readonly committed: number;
  /** Whether anything is still only in the working tree. */
  readonly uncommitted: boolean;
}

/**
 * How many untracked files `inspect` reads at once.
 *
 * Node has four threads for file work unless told otherwise, and every
 * `fs.stat` in the daemon waits behind whatever holds them. Measured
 * 2026-09-29: a folder with hundreds of untracked files, read one after
 * another, and a stall probe that saw a single `fs.stat` take 29 s. A small
 * cap keeps a big folder from taking every thread for itself.
 */
const UNTRACKED_READS = 4;

/** Lines in a file's bytes, the way `text.split('\n').length` counts them. */
export function countLines(body: Uint8Array): number {
  let n = 1;
  for (let i = 0; i < body.length; i++) if (body[i] === 0x0a) n++;
  return n;
}

/** `items.map(fn)`, with at most `limit` calls in flight; results in input order. */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

/**
 * Measure what a worker left behind.
 *
 * Returns null when the directory is gone -- a worker that could not get a
 * worktree has nothing to measure, and an empty result would read as "did
 * nothing" rather than "never started".
 */
export async function inspect(dir: string, base: string, signal?: AbortSignal): Promise<WorkerWork | null> {
  const ok = await git(['rev-parse', '--git-dir'], dir, signal);
  if (ok.code !== 0) return null;

  // Against the BASE, and including untracked files: a new file is the most
  // significant thing a worker can produce, and it is exactly what a plain
  // `git diff` leaves out.
  //
  // The four reads are independent, so they run side by side: one after the
  // other they cost four git launches in a row on every turn, twice.
  const [tracked, untracked, commits, dirty] = await Promise.all([
    git(['diff', '--numstat', base], dir, signal),
    git(['ls-files', '--others', '--exclude-standard'], dir, signal),
    git(['rev-list', '--count', `${base}..HEAD`], dir, signal),
    git(['status', '--porcelain'], dir, signal),
  ]);
  // Given up on: what came back is partial, and a partial "before" is the
  // measurement that claims the folder. Nothing, rather than part. A function,
  // because the answer changes while this runs.
  const abandoned = (): boolean => signal?.aborted === true;
  if (abandoned()) return null;

  const files: ChangedFile[] = [];

  for (const line of tracked.text.split('\n')) {
    // `added<TAB>removed<TAB>path`. A binary file reports "-" for both, which
    // Number() turns into NaN -- counted as zero rather than poisoning the sum.
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line.trim());
    if (m === null) continue;
    files.push({
      path: m[3] as string,
      added: Number(m[1]) || 0,
      removed: Number(m[2]) || 0,
      isNew: false,
    });
  }

  const newPaths = untracked.text.split('\n').map((s) => s.trim()).filter((s) => s !== '');
  const newLines = await mapLimited(newPaths, UNTRACKED_READS, async (path) => {
    // An abandoned measurement stops reading instead of holding the threads.
    if (abandoned()) return 0;
    // Counted by reading it: a file git has never seen has no diff to ask for.
    // Newline BYTES, not a decoded string split: the same count (0x0A never
    // occurs inside a UTF-8 sequence) without building the text of every file.
    const body = await readFile(join(dir, path)).catch(() => null);
    return body === null ? 0 : countLines(body);
  });
  if (abandoned()) return null;
  newPaths.forEach((path, i) => {
    files.push({ path, added: newLines[i] ?? 0, removed: 0, isNew: true });
  });

  return {
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
    committed: commits.code === 0 ? Number(commits.text.trim()) || 0 : 0,
    uncommitted: dirty.code === 0 && dirty.text.trim() !== '',
  };
}

/**
 * Measured work without what a sync with the integration branch brought in.
 *
 * `inspect` compares with the base, so after `sync_branch` every file of the
 * merged-in commits read as changed by the turn: the reviewer and the verifier
 * were handed other sessions' files, and the work went back for a fix in code
 * it never touched (TODO -475, session cf5a3257). A file stays when a commit
 * of the branch itself touched it, or it is changed or new in the folder now.
 */
export async function withoutMergedIn(work: WorkerWork, dir: string, base: string, signal?: AbortSignal): Promise<WorkerWork> {
  const merges = await git(['rev-list', '--first-parent', '--merges', '-1', `${base}..HEAD`], dir, signal);
  if (merges.code !== 0 || merges.text.trim() === '') return work;
  const [own, dirty] = await Promise.all([
    git(['log', '--first-parent', '--no-merges', '--name-only', '--format=', `${base}..HEAD`], dir, signal),
    git(['diff', '--name-only', 'HEAD'], dir, signal),
  ]);
  // Unsure which files are whose: the whole measurement, never a part of it.
  if (own.code !== 0 || dirty.code !== 0) return work;
  const mine = new Set(`${own.text}\n${dirty.text}`.split('\n').map((s) => s.trim()).filter((s) => s !== ''));
  const files = work.files.filter((f) => f.isNew || mine.has(f.path));
  if (files.length === work.files.length) return work;
  return { ...work, files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
}

export interface AbandonedWorktree {
  readonly dir: string;
  readonly branch: string;
  /** Uncommitted files sitting in it. Zero means only committed work, or none. */
  readonly dirtyFiles: number;
  /** Commits it holds that the base does not. */
  readonly commitsAhead: number;
}

/**
 * Fan-out worktrees nobody is using any more.
 *
 * A run cleans up after itself, but only when it finishes: `removeIfUntouched`
 * is called inside the fan-out, so a daemon that dies mid-run leaves every
 * worker's folder behind. Measured 2026-09-19 -- five of them, each holding an
 * uncommitted file, from runs whose daemon was killed days apart.
 *
 * NOT removing them is correct: that folder is the only copy of that worker's
 * answer. The defect is that nothing ever SAYS they are there. It is the same
 * failure as a turn with no outcome -- state that exists while the system stays
 * silent about it -- fixed for sessions this morning and not for these.
 *
 * Read-only. It reports; the human decides.
 */
export async function findAbandoned(repoDir: string, options: { signal?: AbortSignal; onUnreadable?: (error: string) => void; branch?: string } = {}): Promise<readonly AbandonedWorktree[]> {
  const { signal, onUnreadable, branch } = options;
  const listed = await git(['worktree', 'list', '--porcelain'], repoDir, signal);
  // A plain folder (sessions open on any directory) has no fan-out worktrees: nothing, not a failure.
  if (listed.code !== 0 && /not a git repository \(or any of the parent directories\)/i.test(listed.text)) return [];
  // Thrown, never []: "could not look" is not "none left behind" (that folder may be a worker's only copy).
  if (listed.code !== 0) throw new Error(`git worktree list failed in ${repoDir}: ${listed.text.trim().slice(0, 200) || `exit ${listed.code}`}`);

  // --porcelain emits blank-line-separated stanzas: `worktree <path>`, `HEAD
  // <sha>`, `branch refs/heads/<name>`. Parsed rather than split on whitespace
  // because a path can contain spaces.
  const out: AbandonedWorktree[] = [];
  for (const stanza of listed.text.split(/\n\s*\n/)) {
    const dir = /^worktree (.+)$/m.exec(stanza)?.[1]?.trim();
    const ref = /^branch refs\/heads\/(.+)$/m.exec(stanza)?.[1]?.trim();
    if (dir === undefined || ref === undefined || !ref.startsWith('fanout/') || (branch !== undefined && ref !== branch)) continue;

    try {
      await stat(dir);
      const dirty = await git(['status', '--porcelain'], dir, signal);
      if (dirty.code !== 0) throw new Error(`git status failed in ${dir}: ${dirty.text || `exit ${dirty.code}`}`);
      const ahead = await git(['rev-list', '--count', 'HEAD', '--not', '--exclude=refs/heads/fanout/*', '--branches'], dir, signal);
      if (ahead.code !== 0) throw new Error(`git rev-list failed in ${dir}: ${ahead.text || `exit ${ahead.code}`}`);
      out.push({
        dir,
        branch: ref,
        dirtyFiles: dirty.text === '' ? 0 : dirty.text.split('\n').length,
        commitsAhead: Number(ahead.text.trim()),
      });
    } catch (e) {
      signal?.throwIfAborted();
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') continue;
      if (onUnreadable === undefined) throw e;
      onUnreadable(e instanceof Error ? e.message : String(e));
    }
  }
  return out;
}

/**
 * What a turn ADDED, given what was already changed before it ran.
 *
 * `inspect` answers "how does this folder differ from that commit", which is
 * the right question inside a fresh fan-out worktree where every difference is
 * the worker's. It is the wrong question in the owner's own repository, where
 * the folder is usually already dirty: measured 2026-09-22, a turn in which a
 * model read two files and wrote nothing reported eighteen changed files and
 * +13780 lines -- the owner's own uncommitted work -- and advised him to review
 * and commit it.
 *
 * So the state is captured before the turn and subtracted after. What survives:
 *
 *   - a file nothing had touched before: kept whole, it is the turn's
 *   - a file already changed, and larger now: kept, with only the GROWTH
 *     claimed, because the model editing a file the owner had also edited is
 *     still the model's work
 *   - a file already changed and no larger: dropped, nothing here is new
 *
 * `committed` is left as measured. A commit count against the base is already
 * the turn's own: commits do not accumulate in a working folder the way edits
 * do, and a pre-existing one would have moved the base.
 */
export function subtractPrior(
  now: WorkerWork,
  before: ReadonlyMap<string, { added: number; removed: number }>,
): WorkerWork {
  const files: ChangedFile[] = [];

  for (const f of now.files) {
    const was = before.get(f.path);
    if (was === undefined) {
      files.push(f);
      continue;
    }
    const added = f.added - was.added;
    const removed = f.removed - was.removed;
    // Only growth counts. A file that shrank, or is unchanged since the turn
    // began, contributed nothing to this turn whatever its absolute size.
    if (added <= 0 && removed <= 0) continue;
    files.push({
      path: f.path,
      added: Math.max(0, added),
      removed: Math.max(0, removed),
      // No longer NEW to the repository -- it was already changed when the turn
      // started, whoever changed it.
      isNew: false,
    });
  }

  return {
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
    committed: now.committed,
    // About THIS turn's work: is any of what it produced still loose. With
    // nothing produced there is nothing loose, whatever else the folder holds.
    uncommitted: files.length > 0 && now.uncommitted,
  };
}

/**
 * Split a turn's measured work into what ITS OWN tools changed and the rest.
 *
 * `work` is the folder's diff, which in a checkout other sessions write in also
 * holds their work. `touched` is what the agent loop saw its own calls change
 * (agent-loop `onTouched`), as ABSOLUTE paths. A diff path (relative to the
 * repository's `top`) counts as the turn's only when both name exactly the
 * same file -- a suffix match once filed another session's `src/a/index.ts`
 * under a turn that wrote `index.ts`.
 *
 * '*' in `touched` means a call changed something the loop could not name:
 * then everything is the turn's, because "could not tell" must be reviewed,
 * never filed as someone else's.
 */
export function splitByTouched(
  work: WorkerWork,
  touched: ReadonlySet<string>,
  top: string,
): { readonly own: WorkerWork; readonly foreign: readonly string[] } {
  if (touched.has('*')) return { own: work, foreign: [] };
  const mine = new Set([...touched].map(canonicalPath));
  const matches = (p: string): boolean => mine.has(canonicalPath(join(top, p)));
  const own = work.files.filter((f) => matches(f.path));
  const foreign = work.files.filter((f) => !matches(f.path)).map((f) => f.path);
  return {
    own: {
      files: own,
      added: own.reduce((n, f) => n + f.added, 0),
      removed: own.reduce((n, f) => n + f.removed, 0),
      // Commits cannot be split by path here; kept only when the turn changed
      // something of its own, so another session's commit is not claimed.
      committed: own.length > 0 ? work.committed : 0,
      uncommitted: own.length > 0 && work.uncommitted,
    },
    foreign,
  };
}

/**
 * One spelling per file, for comparing paths as text.
 *
 * Windows gives the same folder two names -- the loop's
 * `C:\Users\KORISN~1\...` and git's `C:/Users/Korisnik/...` -- and comparing
 * them as text files the turn's own work as foreign. A file that is gone is
 * spelled through its folder. Forward slashes, no trailing slash, and
 * lower-cased on win32, whose file system does not tell case apart.
 *
 * Shared by `splitByTouched` and the stall guard's read counter
 * (stall-guard.ts), so "the same file" means one thing in both.
 */
export function canonicalPath(p: string): string {
  const abs = resolve(p);
  let real: string;
  try {
    real = realpathSync.native(abs);
  } catch {
    try {
      real = join(realpathSync.native(dirname(abs)), basename(abs));
    } catch {
      real = abs;
    }
  }
  const r = real.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * The bytes of a working-tree file, as a hash; null when it cannot be read.
 *
 * Null is a value, not a failure to report: a leftover that was deleted reads
 * null at baseline or now, and two nulls are the same state.
 */
export async function contentHash(dir: string, path: string): Promise<string | null> {
  const body = await readFile(join(dir, path)).catch(() => null);
  return body === null ? null : createHash('sha1').update(body).digest('hex');
}

/**
 * Split what is uncommitted in a folder into files changed since the session
 * began (`own`) and leftovers untouched since (`before`).
 *
 * `now` is `inspect(dir, 'HEAD')` -- the loose files at this moment, with
 * `hashes` their current content. A file is a leftover only when it was in the
 * baseline AND its content is identical. A baseline written before hashes
 * existed falls back to the turn compass's rule (`subtractPrior`: only growth
 * counts), which misses a same-size edit -- the better of two imperfect answers
 * for records that cannot be re-measured.
 */
export function splitDirty(
  now: WorkerWork,
  hashes: ReadonlyMap<string, string | null>,
  baseline: ReadonlyMap<string, { added: number; removed: number; hash?: string | null }>,
): { own: number; before: number } {
  let own = 0;
  for (const f of now.files) {
    const was = baseline.get(f.path);
    if (was === undefined) own++;
    else if (was.hash !== undefined) {
      if (hashes.get(f.path) !== was.hash) own++;
    } else if (subtractPrior({ ...now, files: [f] }, new Map([[f.path, was]])).files.length > 0) own++;
  }
  return { own, before: now.files.length - own };
}

/** The last merge on this branch: what came in, and when. */
export interface LastMerge {
  /** The branch that was merged in, as its merge commit records it. */
  readonly branch: string;
  /** When it landed, ISO, for saying how long ago. */
  readonly at: string;
}

/**
 * What was merged into this branch most recently.
 *
 * Exists for one message. Pressing "merge" while the folder sits on the
 * integration branch used to answer "there is nothing to merge from" -- true,
 * and unreadable at the moment it matters. Measured 2026-09-23: the owner's
 * session had merged its own branch a minute earlier, which is exactly WHY the
 * folder was on development, and the refusal read as the button failing.
 *
 * "Nothing to merge because you never merged" and "nothing to merge because it
 * just landed" are different situations and must not share a sentence.
 *
 * `--first-parent` so only merges INTO this branch are seen, never merges that
 * arrived inside someone else's history. Null whenever the answer is not
 * certain -- no merges yet, a subject line that is not git's own wording, a
 * repository that will not answer -- because a confident guess about what was
 * merged is worse here than saying nothing.
 */
export async function lastMerge(dir: string): Promise<LastMerge | null> {
  const r = await git(['log', '--first-parent', '--merges', '-1', '--format=%aI%x00%s'], dir);
  if (r.code !== 0) return null;

  const [at, subject] = r.text.trim().split('\0');
  if (at === undefined || subject === undefined || at === '') return null;

  // Git's own wording for a merge it made. A subject someone rewrote by hand
  // is not parsed into a claim about which branch came in.
  const m = /^Merge branch '([^']+)'/.exec(subject);
  return m === null ? null : { branch: m[1] as string, at };
}

/** One branch sitting in the integration branch that production does not have yet. */
export interface WaitingMerge {
  /** The branch, as git's own merge subject names it. */
  readonly branch: string;
  /** The merge commit that brought it into the integration branch. */
  readonly merge: string;
  /** The branch's tip at that merge -- the merge's second parent. */
  readonly tip: string;
  readonly subject: string;
  /** When it landed, ISO. */
  readonly at: string;
  /** More than one first-parent merge names this branch in the unshipped range. */
  readonly multipleLandings?: true;
  /**
   * The OTHER waiting branches this one would drag along.
   *
   * Promotion merges a branch's tip, and everything reachable from that tip
   * goes with it. A branch cut from a development that already held an
   * unticked branch carries that branch into production whether or not it
   * was ticked -- the ancestor drag the owner has already been bitten by.
   */
  readonly carries: readonly string[];
  /**
   * True when git could not say whether this tip is already in production
   * (merge-base exited with something other than 0 or 1). Shown, not hidden,
   * and marked, so "waiting" is never claimed on a check that did not run.
   */
  readonly unverified: boolean;
}

/** Everything the ship sheet needs to be honest about what it can and cannot offer. */
export interface ShipQueue {
  readonly waiting: readonly WaitingMerge[];
  /** Commits in prod..integration, however they got there. */
  readonly aheadCount: number;
  /**
   * First-parent merges into the integration branch that name no branch --
   * a subject git did not write, or no second parent. Their work is waiting
   * too, and cannot be ticked here.
   */
  readonly skippedMerges: number;
}

/**
 * True when merging `tip` into `prod` would change nothing: the three-way
 * merge is clean and its tree is production's own tree. Covers cherry-pick and
 * squash ships, whose commits have new SHAs so `--is-ancestor` says no.
 * Any doubt (conflict, git failing) is false: the branch stays on the list.
 */
/**
 * Is what THIS merge brought into the integration branch already in
 * production, file for file? Every path the merge changed (merge^1 .. merge)
 * must have the same blob -- or be absent on both sides -- in production.
 *
 * contentInProduction asks about the whole tip, and a tip that stands on other
 * unshipped integration work always "changes" production: measured 2026-10-14,
 * chore/merge-proof-x16 had both of its files identical on main and was still
 * offered, because its tip carried 18 commits of other branches. Any doubt
 * (git failing, an empty merge) answers no -- the branch stays offered.
 */
export async function contributionInProduction(dir: string, prod: string, merge: string): Promise<boolean> {
  // First by PATCH: the commits this merge brought (in merge^2, not in
  // merge^1), each with an equivalent patch in production. Measured 2026-10-14
  // on Stvorio: 8 branches shipped by a combined cherry-pick promotion and then
  // edited further on main gave all-"-" here, while their files no longer
  // matched blob for blob; the two unshipped controls gave "+".
  if (await commitsInProduction(dir, prod, merge)) return true;
  // Then file for file: a squash that folds several commits into one has no
  // patch-equivalent commit, but its files can still match.
  // --no-renames: with rename detection a moved file lists only its NEW path,
  // and the deletion of the old one would never be compared -- a branch could
  // vanish from the list with that deletion unshipped (silent-failure review,
  // 2026-10-14). It also keeps git's rename warning out of the parsed text.
  const changed = await git(['diff', '--no-renames', '--name-only', '-z', `${merge}^1`, merge], dir);
  if (changed.code !== 0) return false;
  const files = changed.text.split('\0').filter((f) => f !== '');
  if (files.length === 0) return false;
  const blobs = async (rev: string): Promise<Map<string, string> | null> => {
    const r = await git(['ls-tree', '-r', '-z', rev, '--', ...files], dir);
    if (r.code !== 0) return null;
    const out = new Map<string, string>();
    for (const entry of r.text.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      out.set(entry.slice(tab + 1), entry.slice(0, tab).split(' ')[2] ?? '');
    }
    return out;
  };
  const here = await blobs(merge);
  const before = await blobs(`${merge}^1`);
  const there = await blobs(prod);
  if (here === null || before === null || there === null) return false;
  return files.every((f) => {
    const mine = here.get(f);
    // Added or changed by the merge: production must hold the same blob.
    if (mine !== undefined) return there.get(f) === mine;
    // Deleted by the merge: it existed before it, and production must not have it.
    if (before.has(f)) return !there.has(f);
    // In neither tree: a name this parse did not understand -- never proof.
    return false;
  });
}

/** Every commit the merge brought has a patch-equivalent commit in production (`git cherry` all "-"). None, or any doubt: false. */
async function commitsInProduction(dir: string, prod: string, merge: string): Promise<boolean> {
  const r = await git(['cherry', prod, `${merge}^2`, `${merge}^1`], dir);
  if (r.code !== 0) return false;
  const lines = r.text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length === 0) return false;
  return lines.every((l) => /^- [0-9a-f]{7,64}$/.test(l));
}

/**
 * Give back a ticked branch's name when the branch itself is gone, at the
 * exact commit the integration branch merged (its row's `tip`). A resolved
 * copy (`<b>--resolved-<job>-<n>`) is merged and then deleted, but its merge
 * is still listed by name; measured 2026-10-14, jobq.ps1 blocked a whole
 * 9-branch ship it on `job-blocked-no-branch` for one such name, and the panel
 * showed nothing. Only a missing name is created; an existing one is never
 * moved. Returns the names it restored, or the first failure.
 */
export async function restoreShipRefs(
  dir: string,
  rows: readonly { readonly branch: string; readonly tip: string }[],
): Promise<{ readonly restored: readonly string[] } | { readonly error: string }> {
  const restored: string[] = [];
  const sofar = (): string => (restored.length > 0 ? ` (already given back: ${restored.join(', ')})` : '');
  for (const row of rows) {
    const has = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${row.branch}`], dir);
    if (has.code === 0) continue;
    if (has.code !== 1) return { error: `git could not say whether ${row.branch} exists: ${has.text.trim()}${sofar()}` };
    // update-ref with an empty old value creates ONLY: atomic against another
    // session creating the name meanwhile, never moves an existing branch, and
    // a name from a commit subject cannot be read as an option.
    const made = await git(['update-ref', `refs/heads/${row.branch}`, row.tip, ''], dir);
    if (made.code !== 0) return { error: `${row.branch} is gone and could not be given back at ${row.tip.slice(0, 8)}: ${made.text.trim()}${sofar()}` };
    restored.push(row.branch);
  }
  return { restored };
}

async function contentInProduction(dir: string, prod: string, tip: string): Promise<boolean> {
  const m = await git(['merge-tree', '--write-tree', prod, tip], dir);
  if (m.code !== 0) return false;
  const merged = m.text.split('\n')[0]?.trim() ?? '';
  if (!/^[0-9a-f]{40,64}$/.test(merged)) return false;
  const own = await git(['rev-parse', `${prod}^{tree}`], dir);
  return own.code === 0 && own.text.trim() === merged;
}

/**
 * Da li putanja odgovara poznatom obrascu za privremene fajlove.
 * Owner 2026-10-24: tmp-frames/ sa 106 probnih kadrova čitao se kao
 * "1 necommitovan fajl" iako radnik s pravom nije hteo da ga commituje.
 */
export function isScratchPath(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  return (
    p.includes('tmp-frames') ||
    p.includes('tmp/') ||
    p.startsWith('tmp') ||
    p.includes('.cdp-') ||
    p.endsWith('.tmp') ||
    p.includes('/scratch/') ||
    p.startsWith('scratch/')
  );
}

/**
 * Da li je ovo izvorni fajl koji nikad ne sme biti proglašen za privremeni.
 * Necommitovan izvorni fajl uvek ostaje upozorenje — nikad siva napomena.
 */
export function isSourcePath(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  return (
    p.startsWith('src/') ||
    p.startsWith('web/') ||
    p.startsWith('scripts/') ||
    p.startsWith('supabase/') ||
    p.startsWith('cloud/') ||
    p.startsWith('test/') ||
    p.startsWith('tests/') ||
    p.endsWith('.ts') ||
    p.endsWith('.tsx') ||
    p.endsWith('.js') ||
    p.endsWith('.mjs') ||
    p.endsWith('.css') ||
    p.endsWith('.sql') ||
    p.endsWith('.ps1') ||
    p.endsWith('.json') && !p.includes('tmp')
  );
}

/**
 * Razdvaja necommitovane fajlove na pravi rad i potvrđeni scratch.
 *
 * `scratchMap` — poslednji `scratch` zapis po putanji iz state.ts.
 * `contentHashOf` — funkcija koja čita sadržaj fajla i vraća hash.
 *
 * Pravilo: putanja mora odgovarati obrascu (isScratchPath) i otisak mora se
 * poklapati sa zapisom. Ako se fajl promenio od kada je označen, više nije
 * scratch — opet je rad. Izvorni fajl (isSourcePath) nikad nije scratch.
 */
export async function splitScratch(
  files: readonly { readonly path: string; readonly isNew: boolean }[],
  scratchMap: ReadonlyMap<string, { readonly hash: string | null; readonly reason: string }>,
  contentHashOf: (path: string) => Promise<string | null>,
): Promise<{ readonly work: readonly string[]; readonly scratch: readonly string[] }> {
  const work: string[] = [];
  const scratch: string[] = [];
  for (const f of files) {
    const rec = scratchMap.get(f.path);
    // Rule-matched scratch may be shown as such on first sight. Once recorded,
    // its bytes decide: a changed file is work again. A worker's explicit
    // confirmation also covers non-source artefacts outside tmp folders.
    const known = rec !== undefined || (f.isNew && isScratchPath(f.path));
    if (known && !isSourcePath(f.path)) {
      const now = await contentHashOf(f.path);
      if (rec === undefined || now === rec.hash) {
        scratch.push(f.path);
        continue;
      }
    }
    work.push(f.path);
  }
  return { work, scratch };
}

/**
 * What ship it could publish: every branch merged into the integration branch
 * whose work production does not have yet.
 *
 * Exists because the ship-it button used to submit a job with no branch named,
 * and the worker then published EVERYTHING in development. The owner's rule
 * since 2026-09-14 is that he ticks what goes -- measured that day, one
 * promotion carried 14 branches and 29 commits, some never meant to ship.
 *
 * The unit is the MERGE COMMIT, never reachability. Measured the same day: four
 * reachability-based attempts all credited someone else's fix to branches that
 * were merely parked on development's merge commit. Git does not tie a commit
 * to a branch; only the merge commit records whose work came in.
 *
 *   - `--first-parent --merges <prod>..<integration>`: only merges INTO the
 *     integration branch, never merges inside someone's history;
 *   - a merge whose second parent is already an ancestor of production is
 *     dropped -- that work shipped, whatever route it took;
 *   - the same branch merged twice is ONE row, the newest, because that is the
 *     tip a promotion would carry;
 *   - a subject git did not write is skipped, never guessed at, the same rule
 *     `lastMerge` keeps -- but COUNTED, so an empty list is not presented as
 *     "nothing waiting" when unnamed work is sitting there.
 *
 * Null when git will not answer at all, so "could not read" never reads as
 * "nothing waiting".
 */
export async function waitingForShip(
  dir: string,
  prod: string,
  integration: string,
): Promise<ShipQueue | null> {
  const r = await git(
    ['log', '--first-parent', '--merges', '--format=%H%x00%P%x00%aI%x00%s', `${prod}..${integration}`],
    dir,
  );
  if (r.code !== 0) return null;
  const count = await git(['rev-list', '--count', `${prod}..${integration}`], dir);
  const aheadCount = Number(count.text.trim());
  if (count.code !== 0 || !Number.isFinite(aheadCount)) return null;
  // Merge commits can differ while every file is already identical in production.
  // In that case nothing is selectable or waiting to ship.
  const sameTree = await git(['diff', '--quiet', prod, integration], dir);
  if (sameTree.code === 0) return { waiting: [], aheadCount: 0, skippedMerges: 0 };
  if (sameTree.code !== 1) return null;

  const mergeLines = r.text.split('\n').filter((line) => line.trim() !== '').map((line) => line.split('\0'));
  const landings = new Map<string, number>();
  for (const [, , , subject] of mergeLines) {
    const branch = /^Merge branch '([^']+)'/.exec(subject ?? '')?.[1];
    if (branch !== undefined) landings.set(branch, (landings.get(branch) ?? 0) + 1);
  }
  // One entry per branch, its merges newest first, as git lists them.
  const byBranch = new Map<string, { at: string; merge: string; tip: string; subject: string; line: number }[]>();
  let skippedMerges = 0;
  for (const [line, [merge, parents, at, subject]] of mergeLines.entries()) {
    const tip = parents?.split(' ')[1];
    const branch = /^Merge branch '([^']+)'/.exec(subject ?? '')?.[1];
    if (merge === undefined || at === undefined || subject === undefined || tip === undefined || tip === '' || branch === undefined) {
      skippedMerges++;
      continue;
    }
    byBranch.set(branch, [...(byBranch.get(branch) ?? []), { at, merge, tip, subject, line }]);
  }

  // Branches are asked about side by side: one after another, 6 rows took 10-13 s
  // on the owner's machine, where one git call costs 100-200 ms (measured 2026-12-27).
  const found = await mapLimited([...byBranch], 6, async ([branch, merges]) => {
    const newest = merges[0]?.tip;
    for (const { at, merge, tip, subject, line } of merges) {
      // The branch's NEWEST merge decides. An older merge whose tip the newest
      // already contains is history, not separate waiting work -- measured
      // 2026-11-10: wip/session-a460b282's newest merge was shipped, yet its
      // older commit (superseded on main by a reworked copy) kept it offered
      // forever, and every press made one more blocked ship-it job.
      if (line !== merges[0]?.line && newest !== undefined && (await git(['merge-base', '--is-ancestor', tip, newest], dir)).code === 0) continue;

      // Exit 0 = already in production; 1 = not. Anything else is git failing:
      // the row is still shown -- ticking it is the owner's call -- but marked
      // `unverified`, because nothing downstream checks it again. The POST
      // recomputes through THIS function, so it would hit the same failure.
      const shipped = await git(['merge-base', '--is-ancestor', tip, prod], dir);
      if (shipped.code === 0) continue;
      // Not an ancestor by SHA. A squash or cherry-pick ship mints new SHAs for
      // the same content, so ask by CONTENT: if merging the tip into production
      // changes nothing (clean merge, resulting tree == production's tree), the
      // work is already there. A conflict, an error or an older git (no
      // `merge-tree --write-tree`) leaves the branch offered -- never hidden.
      if (shipped.code === 1 && (await contentInProduction(dir, prod, tip))) continue;
      // Its own contribution already shipped, though the tip carries other
      // unshipped work (contributionInProduction).
      if (shipped.code === 1 && (await contributionInProduction(dir, prod, merge))) continue;

      return { line, row: { branch, merge, tip, subject, at, unverified: shipped.code !== 1, ...((landings.get(branch) ?? 0) > 1 ? { multipleLandings: true as const } : {}) } };
    }
    return null;
  });
  const rows = found.filter((r) => r !== null).sort((a, b) => a.line - b.line).map((r) => r.row);

  // Which other waiting rows each tip would drag along: those among the commits
  // it would bring to production. A failed check is counted as CARRIED: claiming
  // a branch stays behind when git could not say is the direction that ships
  // unticked work.
  const waiting = await mapLimited(rows, 6, async (row): Promise<WaitingMerge> => {
    const brings = await git(['rev-list', row.tip, `^${prod}`], dir);
    const commits = brings.code === 0 ? new Set(brings.text.split(/\s+/)) : null;
    return { ...row, carries: rows.filter((o) => o !== row && (commits === null || commits.has(o.tip))).map((o) => o.branch) };
  });
  return { waiting, aheadCount, skippedMerges };
}

/** Either a fact about the repository, or git failing to give one. Never both. */
export type GitAnswer<T> = T | { readonly error: string };
export function gitFailed<T>(a: GitAnswer<T>): a is { readonly error: string } {
  return typeof a === 'object' && a !== null && 'error' in a;
}

/**
 * The production branch, when this repository has one of its own.
 *
 * `main`, else `master` -- and 'none' when that is the integration branch too.
 * Measured 2026-09-23: Senka's own repository has no `development`, so `main`
 * is both, and there is nothing separate to promote into.
 *
 * rev-parse --verify --quiet exits 1 for a ref that is absent; anything else
 * is git failing, and that is reported as an error rather than as "this repo
 * has no production branch" -- a false fact that would disable ship it with a
 * reason that is not true.
 */
export async function productionBranch(dir: string, integration: string): Promise<GitAnswer<string>> {
  for (const name of ['main', 'master']) {
    const r = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], dir);
    if (r.code === 0 && r.text.trim() !== '') return name === integration ? 'none' : name;
    if (r.code !== 1) return { error: r.text.trim() || `git exited ${r.code}` };
  }
  return 'none';
}

/**
 * Why ship it cannot run where `branch` is BOTH the integration and the
 * production branch (productionBranch 'none'), or null when it can: there,
 * shipping is pushing `branch` to origin, then building the sites from it.
 *
 * Measured 2026-10-31 (AR-Sense, only `main`): the pill was grey with "nothing
 * separate to ship to" while 5 commits of main were on no GitHub and no site.
 */
export async function singleBranchShipBlock(dir: string, branch: string): Promise<string | null> {
  const r = await git(['remote'], dir);
  if (r.code !== 0) return `git did not answer: ${r.text.trim() || `git exited ${r.code}`}`;
  if (!r.text.split(/\s+/).includes('origin')) {
    return `${branch} is the only branch here and this repository has no GitHub remote (origin), so ship it has nowhere to send it`;
  }
  return null;
}

/**
 * Commits a branch would carry into `target` only because it was built on
 * `prod`: what lies under the branch's fork point from production that
 * `target` lacks. Empty for a branch made from `target`.
 *
 * Measured 2026-10-28 (Stvorio ship/seedance-refvideo-cdn): a branch cut from
 * main, sent into development, dragged main's cherry-picked copies along,
 * conflicted in a file outside its task, the resolver's edit was refused, and
 * the job sat at "needs you" until a branch was rebuilt from development.
 */
export async function builtOnProduction(dir: string, branch: string, target: string, prod: string): Promise<GitAnswer<readonly string[]>> {
  const base = await git(['merge-base', branch, prod], dir);
  // No common history with production: nothing of it can be carried.
  if (base.code === 1) return [];
  if (base.code !== 0) return { error: base.text.trim() || `git exited ${base.code}` };
  const r = await git(['log', '--no-merges', '--format=%h %s', base.text.trim(), `^${target}`], dir);
  if (r.code !== 0) return { error: r.text.trim() || `git exited ${r.code}` };
  return r.text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
}

/** The branch a production -> integration backmerge merges from: production's tip, under a name of its own. */
export function backmergeBranch(prod: string, tip: string): string {
  return `backmerge/${prod}-${tip.slice(0, 8)}`;
}

/**
 * A folder of its own holding `prod`'s tip on a backmerge branch, for the merge
 * queue to merge from. Measured 2026-11-08 (job eabd4d7f): the backmerge was
 * queued as `main` itself, so it ran in the folder holding main and the
 * orchestrator refused it ("Stojis na zasticenoj grani 'main'"), on every retry.
 * The same tip twice gives back the same branch and folder. Nothing here moves
 * production or integration; the queue merges in its own folder and moves
 * integration only when the merge lands.
 */
export async function prepareBackmerge(root: string, prod: string): Promise<{ readonly branch: string; readonly dir: string } | { readonly error: string }> {
  const tip = await git(['rev-parse', '--verify', `refs/heads/${prod}`], root);
  if (tip.code !== 0) return { error: `could not read ${prod}: ${tip.text}` };
  const branch = backmergeBranch(prod, tip.text);
  const held = await worktreeOn(root, branch);
  if (held !== null) return { branch, dir: held };
  const dir = join(dirname(resolve(root)), `${basename(resolve(root))}-wt`, branch.replace(/\//g, '-'));
  const have = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root);
  if (have.code === 0 && have.text !== tip.text) return { error: `${branch} already exists at another commit` };
  // --quiet: exit 1 with nothing said is "no such ref"; anything else is git failing.
  if (have.code !== 0 && have.code !== 1) return { error: `git could not read ${branch} (exit ${have.code}): ${have.text}` };
  const add = await git(have.code === 0 ? ['worktree', 'add', dir, branch] : ['worktree', 'add', '-b', branch, dir, tip.text], root);
  if (add.code !== 0) return { error: `could not make a folder for ${branch} at ${dir}: ${add.text}` };
  // Read back as git names it, so a second call (which finds it held) answers the same.
  return { branch, dir: (await worktreeOn(root, branch)) ?? dir };
}

/**
 * Remove every backmerge branch of `prod` that `target` already holds, with
 * its folder. One that has not landed stays: a retry merges from it. A folder
 * git will not remove plainly (changes in it) is left and said, never forced.
 */
export async function removeLandedBackmerges(root: string, prod: string, target: string): Promise<string | null> {
  const refs = await git(['for-each-ref', '--format=%(refname:short)', `refs/heads/backmerge/${prod}-*`], root);
  if (refs.code !== 0) return `could not list the backmerge branches: ${refs.text}`;
  const problems: string[] = [];
  for (const branch of refs.text.split('\n').map((l) => l.trim()).filter((l) => l !== '')) {
    const landed = await git(['merge-base', '--is-ancestor', branch, target], root);
    if (landed.code === 1) continue;
    if (landed.code !== 0) {
      problems.push(`${branch}: git could not say whether it is in ${target} (${landed.text})`);
      continue;
    }
    const dir = await worktreeOn(root, branch);
    if (dir !== null) {
      const rm = await git(['worktree', 'remove', dir], root);
      if (rm.code !== 0) {
        problems.push(`${branch}: its folder ${dir} was not removed (${rm.text})`);
        continue;
      }
    }
    const del = await git(['branch', '-D', branch], root);
    if (del.code !== 0) problems.push(`${branch}: not deleted (${del.text})`);
  }
  return problems.length === 0 ? null : problems.join('; ');
}

/**
 * Uncommitted files in a folder, the way `inspect` counts them: porcelain lines.
 *
 * 'not-a-repo' only when git SAYS so in its own words; any other failure --
 * a corrupt index, a locked .git, git missing -- is an error, because "not a
 * repository" shown for a broken one sends the owner looking in the wrong
 * place.
 */
export async function dirtyCount(dir: string, opts: { untracked?: boolean } = {}): Promise<GitAnswer<number | 'not-a-repo'>> {
  // --untracked-files=all: bez njega git grupiše ceo nepraćeni folder u jednu
  // liniju ("?? tmp-frames/"), pa broj linija kaže "1 fajl" za 106 fajlova.
  // Owner 2026-10-24: "vidim da commit stoji, a piše 1 fajl". Svaki fajl se
  // broji posebno.
  const r = await git(['status', '--porcelain', ...(opts.untracked === false ? ['--untracked-files=no'] : ['--untracked-files=all'])], dir);
  if (r.code !== 0) {
    return /not a git repository/i.test(r.text) ? 'not-a-repo' : { error: r.text.trim() || `git exited ${r.code}` };
  }
  return r.text === '' ? 0 : r.text.split('\n').length;
}

/**
 * The top of the checkout `dir` is in -- the WORKTREE's own folder, unlike
 * `repoRoot`, which answers the main checkout from every worktree.
 *
 * Null ONLY when git says the folder is not a repository. Any other failure
 * (git missing from PATH, dubious ownership, a locked index) THROWS, like
 * `repoRoot`: "git could not answer" must not read as "no repository here",
 * because a caller then quietly skips the repo's rules.
 */
export async function checkoutTop(dir: string): Promise<string | null> {
  if (dir === '') return null;
  const r = await git(['rev-parse', '--show-toplevel'], dir);
  if (r.code !== 0) {
    if (/not a git repository/i.test(r.text)) return null;
    throw new Error(`git failed in ${dir} (exit ${r.code}): ${r.text || 'no output'}`);
  }
  const top = r.text.split('\n')[0]?.trim() ?? '';
  return top === '' ? null : resolve(top);
}

/**
 * The uncommitted paths in a checkout, from porcelain lines. Null when git
 * cannot say -- never an empty list standing in for "unknown".
 */
export async function dirtyPaths(dir: string): Promise<readonly string[] | null> {
  const r = await git(['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], dir);
  if (r.code !== 0) return null;
  // Parsed by pattern, not by column: `git()` trims its output, so the FIRST
  // line's leading status space is gone (` M a.txt` arrives as `M a.txt`) and
  // a fixed `slice(3)` would cut into the path. Measured writing this.
  const paths: string[] = [];
  for (const raw of r.text.split('\n')) {
    const m = /^[ MTADRCU?!]{1,2} (.+)$/.exec(raw.replace(/\r$/, ''));
    // `XY old -> new` for a rename: the new name is the one on disk.
    const p = m?.[1]?.split(' -> ').pop()?.replace(/^"|"$/g, '');
    if (p !== undefined && p !== '') paths.push(p);
  }
  return paths;
}

/** Commits on HEAD that `target` does not have. Null when git cannot say. */
export async function commitsAhead(dir: string, target: string, signal?: AbortSignal): Promise<number | null> {
  // --cherry-pick: a commit copied into the target (new sha, same patch) is not ahead.
  // shortcut: a copy edited while resolving conflicts has another patch-id and still counts.
  const r = await git(['rev-list', '--count', '--cherry-pick', '--right-only', `${target}...HEAD`], dir, signal);
  if (r.code !== 0) return null;
  const n = Number(r.text.trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * The branch finished work merges INTO, read from the repository itself.
 *
 * Never a constant. Measured 2026-09-23: Senka's own repository has no
 * `development` at all -- `main` is both its integration and its production
 * branch -- while the owner's Stvorio repository has both. A pill that said
 * "merged into development" was telling him something false in one of the two
 * repositories he uses daily, and his own rules already say the integration
 * branch is read from the repo rather than assumed.
 *
 * `development` when it exists, because that is the convention where it does.
 * Otherwise whatever the repository itself calls its default -- `origin/HEAD`
 * where a remote has said so, and the current branch only as a last resort.
 *
 * Null when even that cannot be answered, which is honest: a merge target
 * guessed wrong is a merge into the wrong branch.
 */
export async function integrationBranch(dir: string, signal?: AbortSignal): Promise<string | null> {
  // A local `development` is the strongest signal and costs one cheap call.
  const local = await git(['rev-parse', '--verify', '--quiet', 'refs/heads/development'], dir, signal);
  if (local.code === 0 && local.text.trim() !== '') return 'development';

  // What the remote says its default is. `origin/HEAD` is a symbolic ref, so
  // this answers `origin/main` and the branch name is its last segment.
  const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir, signal);
  if (head.code === 0) {
    const name = head.text.trim().split('/').pop() ?? '';
    if (name !== '') return name;
  }

  // No remote, or none that has declared a default -- a fresh clone, or a repo
  // that only ever lived locally. The branch checked out now is the best
  // answer left, and it is still a measurement rather than a guess.
  const cur = await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir, signal);
  const name = cur.code === 0 ? cur.text.trim() : '';
  return name === '' || name === 'HEAD' ? null : name;
}

/**
 * Where a session's own worktree starts: the integration branch, unless the
 * shared checkout sits on a branch someone chose on purpose.
 *
 * `git worktree add -b` with no start point takes the checkout's HEAD, and a
 * shared checkout's HEAD does not move when merges land elsewhere. Measured
 * 2026-10-10: Senka's main checkout sat detached at 6782a2c (2026-10-02), so
 * wip/session-ef858df9 began 180 commits behind development; its proof ran the
 * whole suite of that week-old tree and failed on tests the four edits never
 * touched, and the work stayed uncommitted.
 *
 * Detached, on the integration branch or on the production branch: the
 * integration branch, by name, so the start is its tip and not a stale
 * checkout of it. Also use integration for a branch strictly behind it.
 * Otherwise keep the branch the owner picked, including any unique commits.
 *
 * Any other 'HEAD' carries `why`: git failed, or the integration branch has
 * no local ref. That fallback is the stale start this exists to prevent, so
 * it is said in the session note -- never indistinguishable from a branch
 * the owner chose.
 */
export async function sessionStartPoint(dir: string, signal?: AbortSignal): Promise<{ start: string; why: string | null }> {
  const integration = await integrationBranch(dir, signal);
  if (integration === null) return { start: 'HEAD', why: 'the integration branch could not be named' };
  const local = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${integration}`], dir, signal);
  if (local.code !== 0) return { start: 'HEAD', why: `${integration} has no local branch` };
  const cur = await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir, signal);
  if (cur.code !== 0) return { start: 'HEAD', why: `git could not say what is checked out: ${cur.text.trim() || `exit ${cur.code}`}` };
  const name = cur.text.trim();
  if (name === 'HEAD' || name === integration) return { start: integration, why: null };
  const production = await productionBranch(dir, integration);
  if (gitFailed(production)) return { start: 'HEAD', why: `git could not read the production branch: ${production.error}` };
  if (production === name) return { start: integration, why: null };
  // A branch strictly behind integration has no work of its own to carry forward.
  const ahead = await git(['rev-list', '--left-right', '--count', `HEAD...refs/heads/${integration}`], dir, signal);
  if (ahead.code !== 0) return { start: 'HEAD', why: 'git could not compare the checked-out branch with integration' };
  return { start: /^0\s+[1-9]/.test(ahead.text) ? integration : 'HEAD', why: null };
}

/**
 * The commit a branch was created at (its oldest reflog entry), or null when
 * git cannot say. What a session moved into its own worktree is measured from:
 * measuring from the shared checkout it left credited it with everyone else's
 * commits (271 files, 2026-10-21).
 */
/** The last commit on `branch` made at or before `at` (an ISO time), or null when there is none. */
export async function commitAtOrBefore(dir: string, branch: string, at: string): Promise<string | null> {
  const r = await git(['log', '-1', '--format=%H', `--before=${at}`, `refs/heads/${branch}`], dir);
  const sha = r.code === 0 ? r.text.trim() : '';
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

export async function branchStart(dir: string, branch: string): Promise<string | null> {
  const r = await git(['reflog', 'show', '--format=%H', `refs/heads/${branch}`], dir);
  if (r.code !== 0) return null;
  const last = r.text.trim().split('\n').pop()?.trim() ?? '';
  return /^[0-9a-f]{40}$/.test(last) ? last : null;
}

/**
 * The default branch the remote declares (`origin/HEAD`), or null when none
 * is declared or git cannot say. No fallback to a name: a guessed default is
 * an assumption about someone else's repository.
 */
export async function defaultBranch(dir: string): Promise<string | null> {
  const head = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], dir);
  if (head.code !== 0) return null;
  const name = head.text.trim().split('/').slice(1).join('/');
  return name === '' ? null : name;
}

/** A checkout of this repository, and the branch it holds. */
export interface Checkout {
  readonly dir: string;
  readonly branch: string;
}

/**
 * Every checkout of this repository, main one included.
 *
 * Exists because a session's `workDir` is fixed when the session is created,
 * and the work often is not there. The owner's own rules say a substantial task
 * gets its own worktree and its own branch -- so a model that follows them
 * leaves the session pointing at the main checkout while the work sits in a
 * sibling folder.
 *
 * Measured 2026-09-23: a session on Senka's main checkout reported "main,
 * 9 files" -- stale scratch files nobody had cleaned up -- while its actual
 * work was committed on `feat/compact-work` in `senka-wt/feat-compact-work`.
 * The merge pill read the wrong branch and the compass counted the wrong files.
 *
 * Detached checkouts are omitted: they have no branch to merge, and naming one
 * would only offer the owner something that cannot be done.
 */
export async function checkouts(dir: string): Promise<readonly Checkout[]> {
  const listed = await git(['worktree', 'list', '--porcelain'], dir);
  if (listed.code !== 0) return [];

  const out: Checkout[] = [];
  for (const stanza of listed.text.split(/\n\s*\n/)) {
    const path = /^worktree (.+)$/m.exec(stanza)?.[1]?.trim();
    const ref = /^branch refs\/heads\/(.+)$/m.exec(stanza)?.[1]?.trim();
    if (path === undefined || ref === undefined) continue;
    out.push({ dir: path, branch: ref });
  }
  return out;
}

export type SyncResult =
  | { readonly ok: true; readonly said: string }
  | { readonly ok: false; readonly error: string; readonly conflicts?: readonly string[] };

/**
 * Bring the integration branch INTO the session's own branch (plan "Isporuka
 * bez pitanja", faza 3), so a conflict is resolved by the worker that knows the
 * work, in its own folder -- not by the queue on a copy. Only this direction:
 * the integration and production branches are never written here. A conflict
 * is aborted, nothing is left half-merged, and the files are named.
 */
export async function syncWithIntegration(dir: string, signal?: AbortSignal): Promise<SyncResult> {
  const into = await integrationBranch(dir, signal);
  if (into === null) return { ok: false, error: 'the integration branch of this repository could not be read' };
  const cur = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], dir, signal)).text.trim();
  if (cur === '' || cur === 'HEAD') return { ok: false, error: 'this folder is not on a branch (detached HEAD)' };
  if (cur === into || cur === 'main' || cur === 'master') return { ok: false, error: `this folder is on ${cur}; only a session's own branch is synced` };
  const dirty = await git(['status', '--porcelain', '--untracked-files=no'], dir, signal);
  if (dirty.code !== 0) return { ok: false, error: `git status failed: ${dirty.text}` };
  if (dirty.text.trim() !== '') return { ok: false, error: 'commit the changed files first: a sync never mixes uncommitted work into a merge' };
  const behind = await git(['rev-list', '--count', `HEAD..${into}`], dir, signal);
  if (behind.code === 0 && behind.text.trim() === '0') return { ok: true, said: `${cur} already holds everything in ${into}` };
  const m = await git(['merge', '--no-edit', '--no-ff', into], dir, signal);
  if (m.code === 0) return { ok: true, said: `${into} (${behind.text.trim()} commit(s)) merged into ${cur}; run the proof, then submit_merge` };
  const files = (await git(['diff', '--name-only', '--diff-filter=U'], dir, signal)).text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const abort = await git(['merge', '--abort'], dir, signal);
  if (abort.code !== 0) return { ok: false, error: `the merge stopped and could not be aborted: ${abort.text}`, conflicts: files };
  return {
    ok: false,
    conflicts: files,
    error: files.length > 0
      ? `${into} conflicts with ${cur} in ${files.length} file(s): ${files.join(', ')}. Nothing was changed. Bring those files in line with ${into} (read \`git show ${into}:<file>\`), commit, and sync again.`
      : `merging ${into} failed and was aborted: ${m.text.slice(0, 400)}`,
  };
}
