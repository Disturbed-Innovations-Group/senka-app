/**
 * The git side of a merge job: read-only checks, and the throwaway folder a
 * conflict is resolved in.
 *
 * The resolution happens on a COPY of the session's branch -- `<branch>--resolved-<n>`,
 * cut from the tip that was submitted -- in `<repo>-wt/senka-merge-<id>-<n>`.
 * The session's own folder and branch are never written: the session may be
 * mid-work, and its uncommitted files are its own. The daemon runs git here;
 * the resolving model only edits files (it has no shell).
 */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, rmdirSync, symlinkSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { gitBin } from './git-bin.ts';
import { headFromFiles } from './worktree.ts';

export function git(args: readonly string[], cwd: string, timeoutMs = 120_000): Promise<{ code: number; text: string }> {
  return new Promise((done) => {
    const child = spawn(gitBin(), [...args], { cwd, windowsHide: true });
    let text = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', (d: Buffer) => (text += d.toString()));
    child.stderr.on('data', (d: Buffer) => (text += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      done({ code: -1, text: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      done({ code: code ?? -1, text: text.trim() });
    });
  });
}

/**
 * The ref to COMPARE against for a target branch: the local one, or the
 * remote-tracking one when only origin has it. mq.ps1 makes the local branch
 * from origin when it lands; the checks before it must not fail for want of
 * it (measured in this module's own test, 2026-09-27).
 */
export async function refFor(where: string, target: string): Promise<string> {
  const local = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${target}`], where);
  if (local.code === 0) return target;
  const remote = await git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${target}`], where);
  return remote.code === 0 ? `origin/${target}` : target;
}

/** `tip` contained in `target`? Throws when git cannot say -- "no" would start a merge on a guess. */
export async function isAncestor(where: string, tip: string, target: string): Promise<boolean> {
  const ref = await refFor(where, target);
  const r = await git(['merge-base', '--is-ancestor', tip, ref], where);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new Error(`git merge-base --is-ancestor ${tip} ${ref} failed: ${r.text}`);
}

/**
 * Every commit `tip` adds is already in `target` as a COPY: same author, same
 * author time, same subject, and the same change once context lines are set
 * aside. That is what a cherry-pick or a rebase onto the target leaves.
 *
 * Measured 2026-10-04: "Mobilni UI prikaz" landed in main as a rebased copy
 * under another branch name, and auto-merge kept re-trying the original five
 * times over a day -- each time a model was asked to combine the change with
 * itself, conflicted on context lines alone, and the panel showed the work as
 * unmerged. Plain patch-id could not see it either: it hashes context lines,
 * and those had moved.
 *
 * Strict on content on purpose. A copy whose change was edited while landing
 * (a resolved conflict, an amended commit) is NOT counted: what landed is not
 * what the branch holds, so that stays a merge for the owner to see.
 * Throws when git cannot say, like isAncestor.
 */
export async function landedAsCopy(where: string, tip: string, target: string, base?: string): Promise<boolean> {
  const ref = await refFor(where, target);
  const from = base === undefined ? ref : await refFor(where, base);
  const FORMAT = '--format=%H%x1f%an%x1f%ae%x1f%at%x1f%s';
  const rows = async (range: string, extra: readonly string[] = []) => {
    const r = await git(['log', '--no-merges', FORMAT, ...extra, range], where);
    if (r.code !== 0) throw new Error(`git log ${range} failed: ${r.text}`);
    return r.text
      .split(/\r?\n/)
      .filter((l) => l !== '')
      .map((l) => {
        const [hash = '', name = '', mail = '', at = '', subject = ''] = l.split('\u001f');
        return { hash, key: `${name}\u001f${mail}\u001f${at}\u001f${subject}`, at: Number(at) };
      });
  };
  const own = await rows(`${from}..${tip}`);
  // Nothing of its own (only merge commits): not this question.
  if (own.length === 0) return false;
  // A copy is committed no earlier than the original was authored. --since
  // filters on COMMITTER date, which is exactly why this window is safe.
  const since = Math.min(...own.map((c) => c.at));
  const copies = new Map<string, string[]>();
  for (const c of await rows(`${tip}..${ref}`, [`--since=@${since}`])) copies.set(c.key, [...(copies.get(c.key) ?? []), c.hash]);
  for (const c of own) {
    const found = copies.get(c.key);
    if (found === undefined) return false;
    const mine = await changeId(where, c.hash);
    let same = false;
    for (const h of found) if ((await changeId(where, h)) === mine) same = true;
    if (!same) return false;
  }
  return true;
}

/** A commit's change with no context lines, no line numbers, no whitespace. */
async function changeId(where: string, hash: string): Promise<string> {
  const r = await git(['show', '-U0', '--format=', '--no-color', '--no-ext-diff', hash], where);
  if (r.code !== 0) throw new Error(`git show ${hash} failed: ${r.text}`);
  return r.text
    .split(/\r?\n/)
    .filter((l) => !l.startsWith('index ') && !l.startsWith('@@'))
    .map((l) => l.replace(/\s+/g, ''))
    .join('\n');
}

/**
 * Would the merge conflict, and in which files -- computed by git in memory,
 * with no folder touched (`merge-tree --write-tree`, git >= 2.38).
 */
export async function preCheck(
  where: string,
  target: string,
  tip: string,
): Promise<{ readonly clean: true } | { readonly clean: false; readonly files: readonly string[] }> {
  const r = await git(['merge-tree', '--write-tree', '--name-only', '--no-messages', await refFor(where, target), tip], where);
  if (r.code === 0) return { clean: true };
  if (r.code === 1) {
    // First line is the tree id; the conflicted paths follow.
    const files = r.text.split(/\r?\n/).slice(1).map((l) => l.trim()).filter((l) => l !== '');
    return { clean: false, files: [...new Set(files)] };
  }
  throw new Error(`git merge-tree failed: ${r.text}`);
}

/** Resolved tip of a ref, or throws. */
export async function revParse(where: string, ref: string): Promise<string> {
  const head = ref === 'HEAD' ? await headFromFiles(where) : null;
  if (head !== null && 'commit' in head) return head.commit;
  const r = await git(['rev-parse', '--verify', `${ref}^{commit}`], where);
  if (r.code !== 0 || r.text === '') throw new Error(`${ref} does not resolve: ${r.text}`);
  return r.text.split(/\r?\n/)[0] ?? '';
}

export interface ResolutionFolder {
  readonly dir: string;
  readonly branch: string;
  /** Files git left conflicted after merging the target in. Empty: it merged clean (target moved). */
  readonly conflicted: readonly string[];
}

/** Where resolution folders for a repository live: beside its other worktrees. */
export function resolutionDir(repoRoot: string, jobId: string, n: number): string {
  return join(dirname(repoRoot), `${basename(repoRoot)}-wt`, `senka-merge-${jobId.slice(0, 8)}-${n}`);
}

/**
 * The copy branch, named for its job: two jobs of one branch must never share
 * a copy name, or a leftover from one blocks every later one (a branch checked
 * out in a folder that failed to be removed cannot be deleted or re-made).
 */
export function resolvedBranch(branch: string, jobId: string, n: number): string {
  return `${branch}--resolved-${jobId.slice(0, 8)}-${n}`;
}

/**
 * Make the copy and merge the target into it, leaving the conflicts for the
 * resolver. A leftover folder or branch of the same name (an earlier daemon
 * died here) is removed first -- both are this job's, by name.
 */
export async function openResolution(o: {
  readonly repoRoot: string;
  readonly jobId: string;
  readonly n: number;
  readonly branch: string;
  readonly tip: string;
  readonly target: string;
  /** Pick the target only in conflicting hunks; non-conflicting changes from both sides remain. */
  readonly conflict?: 'target';
}): Promise<ResolutionFolder> {
  const dir = resolutionDir(o.repoRoot, o.jobId, o.n);
  const branch = resolvedBranch(o.branch, o.jobId, o.n);
  await closeResolution(o.repoRoot, dir, branch);

  const add = await git(['worktree', 'add', '-q', '-b', branch, dir, o.tip], o.repoRoot);
  if (add.code !== 0) throw new Error(`could not make the resolution folder: ${add.text}`);
  const m = await git([
    'merge', '--no-ff', '--no-edit',
    ...(o.conflict === 'target' ? ['-X', 'theirs'] : []),
    await refFor(dir, o.target),
  ], dir);
  if (m.code === 0) return { dir, branch, conflicted: [] };
  const u = await git(['diff', '--name-only', '--diff-filter=U'], dir);
  const conflicted = u.text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
  if (u.code !== 0 || conflicted.length === 0) {
    throw new Error(`merging ${o.target} into the copy failed without a conflict to resolve: ${m.text}`);
  }
  return { dir, branch, conflicted };
}

/**
 * node_modules for the proof, without an install when nothing changed: a
 * junction to the repository's own. Measured 2026-09-10 (Stvorio's
 * orchestrator): a fresh worktree has none, and its proof failed on green code.
 * Null when there is nothing to link or the dependency files differ -- the
 * caller installs instead.
 */
export async function linkNodeModules(repoRoot: string, dir: string): Promise<'linked' | 'install' | 'none'> {
  if (!existsSync(join(dir, 'package.json'))) return 'none';
  const src = join(repoRoot, 'node_modules');
  if (!existsSync(src)) {
    // A package.json that declares no dependencies has nothing to install --
    // and `npm ci` without a lock file fails, which would read as "the checks
    // could not run" for a repository that needs no install at all.
    const pkg = await readFile(join(dir, 'package.json'), 'utf8').catch(() => '{}');
    let declared = true;
    try {
      const p = JSON.parse(pkg.replace(/^﻿/, '')) as Record<string, unknown>;
      declared = ['dependencies', 'devDependencies', 'optionalDependencies'].some(
        (k) => typeof p[k] === 'object' && p[k] !== null && Object.keys(p[k] as object).length > 0,
      );
    } catch {
      // Unreadable: let the install try and report its own failure.
    }
    return declared ? 'install' : 'none';
  }
  for (const f of ['package.json', 'package-lock.json']) {
    const a = await readFile(join(repoRoot, f), 'utf8').catch(() => null);
    const b = await readFile(join(dir, f), 'utf8').catch(() => null);
    if (a !== b) return 'install';
  }
  symlinkSync(src, join(dir, 'node_modules'), 'junction');
  return 'linked';
}

/**
 * Remove the folder and the copy branch. The node_modules junction goes
 * FIRST, on its own: `git worktree remove --force` follows a junction and
 * deletes the repository's real node_modules (measured 2026-09-11).
 * Never throws; what it could not remove it reports, so a leftover is seen.
 */
export async function closeResolution(repoRoot: string, dir: string, branch: string, keepBranch = false): Promise<string | null> {
  const problems: string[] = [];
  const nm = join(dir, 'node_modules');
  try {
    if (lstatSync(nm).isSymbolicLink()) rmdirSync(nm);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`junction ${nm}: ${String(e)}`);
  }
  if (existsSync(nm) && lstatSync(nm).isSymbolicLink()) {
    // Still there: removing the worktree now would follow it. Stop here.
    return `left ${dir} in place: its node_modules link could not be removed`;
  }
  if (existsSync(dir)) {
    await git(['merge', '--abort'], dir).catch(() => undefined);
    const rm = await git(['worktree', 'remove', '--force', dir], repoRoot);
    if (rm.code !== 0) problems.push(`worktree ${dir}: ${rm.text}`);
  }
  await git(['worktree', 'prune'], repoRoot);
  if (!keepBranch) {
    const has = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoRoot);
    if (has.code === 0) {
      const del = await git(['branch', '-D', branch], repoRoot);
      if (del.code !== 0) problems.push(`branch ${branch}: ${del.text}`);
    }
  }
  return problems.length === 0 ? null : problems.join('; ');
}

/**
 * After a resolved (or red-fixed) copy landed: bring the session's branch to
 * that copy, fast-forward only, so the next merge of the branch does not hit
 * the same conflict again. Measured 2026-11-02, Stvorio wip/session-98e75316:
 * three copies landed in development, the branch never got them, and the next
 * 16 merges failed on the resolution Senka itself had written.
 * Moves nothing when the branch moved since `oldTip`, or when git refuses the
 * fast-forward (overlapping uncommitted files) -- that is reported, never forced.
 * `folder` is the worktree holding the branch, or null when none does.
 */
export async function adoptLanded(repoDir: string, folder: string | null, branch: string, oldTip: string, landedTip: string): Promise<string> {
  const now = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoDir);
  if (now.code !== 0) return `${branch} not brought up to the resolution: it could not be read`;
  if (now.text.trim() !== oldTip) return `${branch} not brought up to the resolution: it moved since the merge started`;
  const r = folder !== null
    ? await git(['merge', '--ff-only', '--quiet', landedTip], folder)
    : await git(['update-ref', `refs/heads/${branch}`, landedTip, oldTip], repoDir);
  return r.code === 0
    ? `${branch} now holds the resolution (${landedTip.slice(0, 8)}), so its next merge starts from it`
    : `${branch} not brought up to the resolution: ${r.text.slice(0, 200)}`;
}

/** Conflict markers left in a file the resolver was given. */
export async function leftoverMarkers(dir: string, files: readonly string[]): Promise<readonly string[]> {
  const bad: string[] = [];
  for (const f of files) {
    const text = await readFile(join(dir, f), 'utf8').catch(() => null);
    // Including diff3/zdiff3's base section marker.
    if (text !== null && /^(<{7}|={7}|>{7}|\|{7})( |$)/m.test(text)) bad.push(f);
  }
  return bad;
}

/** Subjects of the commits each side brought, for the resolver to read intent from. */
export async function sidesLog(dir: string, target: string, tip: string): Promise<{ readonly ours: string; readonly theirs: string }> {
  const ref = await refFor(dir, target);
  const a = await git(['log', '--oneline', '--no-merges', '-20', `${ref}..${tip}`], dir);
  const b = await git(['log', '--oneline', '--no-merges', '-20', `${tip}..${ref}`], dir);
  return { ours: a.text, theirs: b.text };
}

/**
 * What a reviewer of a resolved conflict needs to see that NEITHER side was
 * dropped: each side's own change from the common ancestor, and the staged
 * result against each parent. Only the result against the branch side was
 * shown, and Stvorio's wip/session-49f21c53 was refused three times for it
 * ("show the resolved diff against BOTH parents", 2026-10-23..25).
 * Run in a folder whose merge is in progress (MERGE_HEAD = the target).
 */
export async function bothSidesDiff(dir: string, target: string, files: readonly string[], cap = 15_000): Promise<string> {
  const base = await git(['merge-base', 'HEAD', 'MERGE_HEAD'], dir);
  const part = async (title: string, args: readonly string[]): Promise<string> => {
    const d = await git(['diff', ...args, '--', ...files], dir);
    const t = d.code !== 0 ? `(git could not show it: ${d.text.slice(0, 300)})` : d.text === '' ? '(no difference)' : d.text;
    return `### ${title}\n${t.length > cap ? `${t.slice(0, cap)}\n... (cut at ${cap} characters)` : t}`;
  };
  const sides =
    base.code === 0
      ? [
          await part('What the branch changed (common ancestor -> branch)', [base.text, 'HEAD']),
          await part(`What ${target} changed (common ancestor -> ${target})`, [base.text, 'MERGE_HEAD']),
        ]
      : [`### The common ancestor could not be read: ${base.text.slice(0, 300)}`];
  return [
    ...sides,
    await part('The result against the branch side (git diff --cached HEAD)', ['--cached', 'HEAD']),
    await part(`The result against ${target} (git diff --cached MERGE_HEAD)`, ['--cached', 'MERGE_HEAD']),
  ].join('\n\n');
}

/**
 * The repository's own script tests (scripts/test-*.ps1, each run on its own
 * as its header says) that cover a file this merge commits: the test itself,
 * or one that names a committed scripts/ file. The proof never runs them, so
 * a conflict in a .ps1 was "proven" by a typecheck that never touched it.
 * shortcut: coverage is read from the test naming the file; a test that loads
 * it some other way is missed -- upgrade to a map in the repository if one appears.
 */
export async function scriptTestsFor(dir: string, files: readonly string[]): Promise<string[]> {
  const entries = await readdir(join(dir, 'scripts')).catch(() => [] as string[]);
  const changed = files.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, ''));
  const scripts = changed.filter((f) => f.startsWith('scripts/')).map((f) => basename(f).toLowerCase());
  const picked: string[] = [];
  for (const n of entries.filter((x) => /^test-.+\.ps1$/i.test(x)).sort()) {
    const rel = `scripts/${n}`;
    const text = (await readFile(join(dir, rel), 'utf8').catch(() => '')).toLowerCase();
    // A whole file name: "jobq.ps1" is not found inside "jobq-spawn.ps1".
    const names = (s: string) => new RegExp(`(^|[^\\w.-])${s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text);
    if (changed.includes(rel) || scripts.some((s) => s !== n.toLowerCase() && names(s))) picked.push(rel);
  }
  return picked;
}
