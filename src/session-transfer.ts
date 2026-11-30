/**
 * Carrying a session's work from its folder into a worktree of ANOTHER
 * repository (the transfer route in daemon.ts).
 *
 * Files, not patches (owner, 2026-11-20). Until then the session's commits
 * were replayed with `git am --3way`; a patch only lands where the file it
 * edits looks the same, so moving a session out of the wrong repository was
 * refused for any edit of an existing file -- the owner could not tell when it
 * would work. Now the files the session added or changed are copied as they
 * are NOW (commits, staged, unsaved and untracked alike) and committed ONCE in
 * the target. History stays in the old repository until the old worktree goes.
 *
 * The source is only read here: nothing is committed there, so a failure at
 * any point leaves the old repository exactly as it was. A name the target
 * already holds with different content keeps both: the target's file is not
 * touched and the session's gets a suffix. The same content is skipped.
 */

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { gitBin } from './git-bin.ts';
import { currentBranch, dirtyPaths, git, integrationBranch, repoRoot } from './worktree.ts';

const ME = ['-c', 'user.name=Senka', '-c', 'user.email=senka@localhost'];

/** git's stdout alone (worktree.ts git() mixes in stderr, which breaks a -z list). */
function out(args: readonly string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(gitBin(), [...args], { cwd, windowsHide: true, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (e, stdout, stderr) => {
      const code = e === null ? 0 : typeof (e as { code?: unknown }).code === 'number' ? ((e as { code: number }).code) : -1;
      resolve({ code, stdout: String(stdout), stderr: String(stderr || (e?.message ?? '')) });
    });
  });
}

/** `a/b.txt` -> `a/b.session-<tag>.txt`, numbered until the name is free; the extension stays. */
export function suffixed(path: string, tag: string, taken: (p: string) => boolean): string {
  const ext = extname(path);
  const stem = ext === '' || ext === path ? path : path.slice(0, -ext.length);
  for (let n = 1; ; n++) {
    const p = `${stem}.session-${tag}${n === 1 ? '' : `-${n}`}${ext}`;
    if (!taken(p)) return p;
  }
}

/** The session's worktree in the OLD repository, removed only after the target holds its work. */
export interface OldWorktree {
  readonly dir: string;
  readonly top: string;
  readonly branch: string | null;
}

export type CarryResult =
  | {
      readonly ok: true;
      /** Files written into the target, under their own name or a suffixed one. */
      readonly files: number;
      readonly renamed: readonly { readonly from: string; readonly to: string }[];
      /** Same content already there: nothing to write. */
      readonly skipped: readonly string[];
      /** Not a plain file (a submodule, a link to a folder): not carried, so the old worktree must stay. */
      readonly notCopied: readonly string[];
      /** Deleted by the session; never deleted in the target, only named. */
      readonly deleted: readonly string[];
      /** The transfer commit, or null when there was nothing to carry. */
      readonly commit: string | null;
      /** Null when the session worked in the shared main checkout, which is never removed. */
      readonly old: OldWorktree | null;
    }
  | { readonly ok: false; readonly error: string };

const splitZ = (s: string) => s.split('\0').filter((x) => x !== '');

export async function carryWork(fromDir: string, toDir: string, tag: string): Promise<CarryResult> {
  const dirty = await dirtyPaths(fromDir);
  if (dirty === null) return { ok: false, error: `git status failed in ${fromDir}` };
  const gd = await git(['rev-parse', '--path-format=absolute', '--git-dir'], fromDir);
  const cd = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], fromDir);
  if (gd.code !== 0 || cd.code !== 0) return { ok: false, error: `git could not name the repository of ${fromDir}` };
  const own = gd.text.trim() !== cd.text.trim();
  // In the shared main checkout the unsaved files may be other sessions'.
  if (dirty.length > 0 && !own) {
    return { ok: false, error: `${dirty.length} unsaved file(s) in the shared checkout ${fromDir}, which may hold other sessions' work -- commit yours first, then transfer` };
  }
  const top = await repoRoot(fromDir);
  if (top === null) return { ok: false, error: `${fromDir} is not in a git repository` };
  const start = await integrationBranch(top);
  // No integration branch to measure from: 'which files are the session's' would be a guess.
  if (start === null) return { ok: false, error: 'cannot tell which files belong to this session: the integration branch could not be named' };
  const base = await git(['merge-base', start, 'HEAD'], fromDir);
  const baseSha = base.text.trim();
  if (base.code !== 0 || !/^[0-9a-f]{40,64}$/.test(baseSha)) return { ok: false, error: `could not find where this session's branch left ${start}: ${baseSha}` };

  // Working tree against the base: committed, staged and unsaved changes in one list.
  const diff = await out(['diff', '--name-status', '--no-renames', '-z', baseSha, '--'], fromDir);
  if (diff.code !== 0) return { ok: false, error: `could not list the session's files: ${diff.stderr.trim()}` };
  const untracked = await out(['ls-files', '--others', '--exclude-standard', '-z'], fromDir);
  if (untracked.code !== 0) return { ok: false, error: `could not list the session's new files: ${untracked.stderr.trim()}` };
  const carry: string[] = [];
  const deleted: string[] = [];
  const t = splitZ(diff.stdout);
  for (let i = 0; i + 1 < t.length; i += 2) ((t[i] ?? '').startsWith('D') ? deleted : carry).push(t[i + 1] ?? '');
  for (const p of splitZ(untracked.stdout)) if (!carry.includes(p)) carry.push(p);

  const old: OldWorktree | null = own ? { dir: fromDir, top, branch: await currentBranch(fromDir) } : null;
  const written: { src: string; dest: string }[] = [];
  const renamed: { from: string; to: string }[] = [];
  const skipped: string[] = [];
  const notCopied: string[] = [];
  const isFile = (p: string) => existsSync(join(toDir, p)) && statSync(join(toDir, p)).isFile();
  try {
    for (const p of carry) {
      const src = join(fromDir, p);
      // lstat: a link would otherwise travel as its target's bytes and the link itself be lost with the old worktree.
      if (!existsSync(src) || !lstatSync(src).isFile()) {
        notCopied.push(p);
        continue;
      }
      const bytes = await readFile(src);
      let dest = p;
      if (existsSync(join(toDir, p))) {
        if (isFile(p) && (await readFile(join(toDir, p))).equals(bytes)) {
          skipped.push(p);
          continue;
        }
        dest = suffixed(p, tag, (q) => existsSync(join(toDir, q)));
        renamed.push({ from: p, to: dest });
      }
      await mkdir(dirname(join(toDir, dest)), { recursive: true });
      // 'wx': a file that appeared there meanwhile fails the transfer instead of being overwritten.
      await writeFile(join(toDir, dest), bytes, { flag: 'wx' });
      written.push({ src: p, dest });
    }
  } catch (e) {
    return { ok: false, error: `copying the files failed: ${String(e)}` };
  }
  if (written.length === 0) return { ok: true, files: 0, renamed, skipped, notCopied, deleted, commit: null, old };

  const tmp = await mkdtemp(join(tmpdir(), 'senka-carry-'));
  try {
    const list = join(tmp, 'paths');
    await writeFile(list, written.map((w) => w.dest).join('\0'));
    // -f: a path the target ignores is still carried, never dropped quietly.
    const add = await out(['add', '-f', `--pathspec-from-file=${list}`, '--pathspec-file-nul'], toDir);
    if (add.code !== 0) return { ok: false, error: `git add failed in ${toDir}: ${add.stderr.trim()}` };
    const msg = join(tmp, 'msg');
    const lines = [
      `transfer: session work carried from ${top}${old?.branch ? ` (${old.branch})` : ''}`,
      '',
      ...written.map((w) => (w.src === w.dest ? w.dest : `${w.dest} (was ${w.src}; ${w.src} already existed here)`)),
      ...(deleted.length > 0 ? ['', 'Deleted by the session, left here untouched:', ...deleted] : []),
    ];
    await writeFile(msg, lines.join('\n') + '\n');
    const com = await out([...ME, 'commit', '--no-verify', '-q', '-F', msg], toDir);
    if (com.code !== 0) return { ok: false, error: `the transfer commit failed in ${toDir}: ${(com.stderr || com.stdout).trim()}` };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }

  // Read back: every carried file is in the commit, byte for byte the source.
  const head = (await git(['rev-parse', 'HEAD'], toDir)).text.trim();
  const status = await out(['status', '--porcelain', '-z', '--untracked-files=all'], toDir);
  if (status.code !== 0 || status.stdout !== '') return { ok: false, error: `after the transfer commit ${toDir} still shows changes: ${status.stdout.replace(/\0/g, ' ') || status.stderr}` };
  for (const w of written) {
    const a = await readFile(join(fromDir, w.src));
    const b = await readFile(join(toDir, w.dest)).catch(() => null);
    if (b === null || !a.equals(b)) return { ok: false, error: `${w.dest} in ${toDir} is not the session's ${w.src}` };
  }
  return { ok: true, files: written.length, renamed, skipped, notCopied, deleted, commit: /^[0-9a-f]{40,64}$/.test(head) ? head : null, old };
}

/**
 * A repository with no commit has no branch a worktree can start from: give it
 * an empty first commit (owner, 2026-11-20). Plumbing only -- the main
 * checkout's index and files are not read, so nothing staged there lands in it.
 */
export async function ensureFirstCommit(dir: string): Promise<{ made: boolean } | { error: string }> {
  if ((await git(['rev-parse', '--verify', '--quiet', 'HEAD'], dir)).code === 0) return { made: false };
  const ref = await git(['symbolic-ref', '-q', 'HEAD'], dir);
  if (ref.code !== 0 || !ref.text.trim().startsWith('refs/heads/')) return { error: `${dir} has no commit and no branch to give one` };
  const tmp = await mkdtemp(join(tmpdir(), 'senka-first-'));
  try {
    const empty = join(tmp, 'empty');
    await writeFile(empty, '');
    const tree = (await out(['hash-object', '-t', 'tree', '-w', empty], dir)).stdout.trim();
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return { error: `could not write an empty tree in ${dir}` };
    const c = await out([...ME, 'commit-tree', tree, '-m', 'Initial commit (empty, made by Senka before a transfer)'], dir);
    const sha = c.stdout.trim();
    if (c.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return { error: `could not make the first commit in ${dir}: ${c.stderr.trim()}` };
    // '' as the old value: only created, never moved, if someone made a commit meanwhile.
    const u = await git(['update-ref', ref.text.trim(), sha, ''], dir);
    if (u.code !== 0) return { error: `could not record the first commit in ${dir}: ${u.text}` };
    return { made: true };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * The last step: the old worktree and its branch, once the target holds the
 * work. The folder is RENAMED away first -- one move that either happens or
 * does not (Windows refuses it while a file in it is open) -- so a locked file
 * never leaves the worktree half deleted. Returns what could not be done.
 */
export async function removeOldWorktree(w: OldWorktree): Promise<string | null> {
  const trash = join(dirname(w.dir), `.senka-removed-${basename(w.dir)}-${Date.now()}`);
  try {
    await rename(w.dir, trash);
  } catch (e) {
    return `the old worktree ${w.dir} could not be removed (a file in it is in use: ${(e as Error).message}); it and its branch were left as they are -- the work is already in the new repository`;
  }
  const problems: string[] = [];
  const prune = await git(['worktree', 'prune'], w.top);
  if (prune.code !== 0) problems.push(`git worktree prune: ${prune.text}`);
  let folderGone = true;
  try {
    await rm(trash, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    folderGone = false;
    problems.push(`the old folder is moved aside to ${trash} but could not be fully deleted (${(e as Error).message}); its branch is kept -- delete both when nothing uses the folder`);
  }
  // The branch goes only once the folder is gone, so a half-deleted folder never loses its branch too.
  if (folderGone && w.branch !== null && w.branch !== 'detached') {
    const br = await git(['branch', '-D', w.branch], w.top);
    if (br.code !== 0) problems.push(`the old branch ${w.branch} stays: ${br.text}`);
  }
  return problems.length === 0 ? null : problems.join('; ');
}
