/**
 * Git with hooks OFF, for one command -- and what in a work tree git would RUN.
 *
 * Senka runs git in the owner's checkout on work it did not write: the box's
 * commits (box-runner.ts fetch + fast-forward) and every write delegate's
 * commits (write-delegate.ts adopt, and the commit it makes on a delegate's
 * behalf). If those commits put files where git looks for programs, git runs
 * them -- on this machine, with the owner's rights -- at the next commit.
 * Measured 2026-10-03: a box-written `.husky/post-merge` ran on the host during
 * a plain pull until hooks were turned off for that pull (TODO -252).
 *
 * Hooks are turned off per COMMAND (`git -c core.hooksPath=<empty dir>`),
 * never in the repository's or the owner's config: the owner's own commits
 * keep running his hooks.
 */

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { gitBin } from './git-bin.ts';

/** `git -c` arguments that point hooks at an EMPTY folder and keep fsmonitor (another program git runs) off. */
export function noHooksConfig(emptyDir: string): string[] {
  return ['-c', `core.hooksPath=${emptyDir}`, '-c', 'core.fsmonitor=false'];
}

/** A fresh empty folder for {@link noHooksConfig}, and how to remove it when the commands are done. */
export async function openNoHooks(): Promise<{ readonly config: string[]; dispose(): Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-no-hooks-'));
  return {
    config: noHooksConfig(dir),
    dispose: () => rm(dir, { recursive: true, force: true }).catch((e: unknown) => console.error(`no-hooks folder ${dir} not removed: ${String(e)}`)),
  };
}

function gitText(args: readonly string[], cwd: string): Promise<{ code: number; out: string; err: string }> {
  return new Promise((done) => {
    const c = spawn(gitBin(), ['-c', 'core.quotepath=false', ...args], { cwd, windowsHide: true });
    let out = '';
    let err = '';
    // Decoded as a stream: a multi-byte character split across two chunks stays whole.
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (d: string) => (out += d));
    c.stderr.on('data', (d: string) => (err += d));
    c.on('error', (e) => done({ code: -1, out, err: `${err}${e.message}` }));
    c.on('close', (code) => done({ code: code ?? -1, out, err }));
  });
}

const posix = (p: string): string => p.replace(/\\/g, '/');
/** Folded always: refusing a little too often is cheap, and a case-blind file system (Windows, macOS, /mnt/c under WSL) makes `.HUSKY/x` the hook `.husky/x`. */
const fold = (p: string): string => posix(p).toLowerCase();

/** The long, real form of a path, or of its nearest existing parent (8.3 short names and junctions resolved). */
function real(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...tail.reverse());
    } catch {
      const up = dirname(cur);
      if (up === cur) return resolve(p);
      tail.push(basename(cur));
      cur = up;
    }
  }
}

/** `abs` as a repo-relative posix path when it is inside `top` ('' = top itself), else null. */
function inside(top: string, abs: string): string | null {
  const rel = posix(relative(real(top), real(abs)));
  if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null;
  return rel;
}

/**
 * Hook managers that read their commands from a TRACKED file and are started
 * by an installed hook (pre-commit, lefthook, husky v4, lint-staged,
 * simple-git-hooks). Matched by file name anywhere in the tree.
 */
export const HOOK_MANAGER_FILES: readonly RegExp[] = [
  /^\.pre-commit-config\.ya?ml$/,
  /^\.?lefthook(-local)?\.ya?ml$/,
  /^\.huskyrc(\.(json|js|cjs|ya?ml))?$/,
  /^husky\.config\.c?js$/,
  /^\.lintstagedrc(\.(json|js|cjs|mjs|ya?ml))?$/,
  /^lint-staged\.config\.(c|m)?js$/,
  /^\.?simple-git-hooks\.(json|c?js)$/,
];

/**
 * package.json keys that never make anything run -- an ALLOW-list, so a key
 * nobody thought of (a hook manager's config: husky, lint-staged,
 * simple-git-hooks, gitHooks, pre-commit, nano-staged, config.ghooks ...) is
 * a change that counts. Any package.json counts, not only the root one:
 * lint-staged reads the nearest one upward. TODO -256.
 */
export const INERT_PACKAGE_KEYS: ReadonlySet<string> = new Set([
  'name', 'version', 'description', 'keywords', 'license', 'author', 'contributors', 'repository', 'homepage', 'bugs', 'private',
  'dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'peerDependenciesMeta',
  'engines', 'files', 'main', 'module', 'types', 'typings', 'exports', 'type', 'workspaces', 'publishConfig', 'browserslist',
  'sideEffects', 'packageManager',
]);

/**
 * Script names npm runs by itself (install, pack, publish) or that old hook
 * managers run at a commit (husky 0.x `precommit` ...). Hyphens are ignored
 * when matching: `pre-commit` and `precommit` are the same here.
 */
export const RUN_BY_ITSELF_SCRIPTS: ReadonlySet<string> = new Set([
  'preinstall', 'install', 'postinstall', 'prepare', 'prepublish', 'prepublishonly', 'prepack', 'postpack',
  'precommit', 'prepush', 'commitmsg', 'postcheckout', 'postmerge', 'prerebase', 'applypatchmsg', 'preapplypatch', 'postcommit',
  'preautogc', 'postrewrite', 'preparecommitmsg', 'postapplypatch', 'pushtocheckout', 'prereceive', 'postreceive', 'update',
]);

/** Key order never makes a change; values are compared whole. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    return `{${Object.keys(v as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'undefined';
}

type Obj = Record<string, unknown>;

/** One package.json text as an object (null = no file). Throws on anything else: refused, not guessed. */
function parsePackage(text: string | null, where: string): Obj | null {
  if (text === null) return null;
  let j: unknown;
  try {
    j = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    throw new Error(`${where} is not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error(`${where} is not a JSON object`);
  return j as Obj;
}

/**
 * What a package.json change could make run, as `path "key"` / `path scripts.<name>`:
 * - always: any top-level key outside {@link INERT_PACKAGE_KEYS} (other than scripts);
 * - always: a changed script named in {@link RUN_BY_ITSELF_SCRIPTS};
 * - with hooks installed: ANY script change (a hook may run `npm test`).
 */
export function packageChanges(before: Obj | null, after: Obj | null, path: string, hooksOn: boolean): string[] {
  const b = before ?? {};
  const a = after ?? {};
  const out: string[] = [];
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (stable(b[k]) === stable(a[k])) continue;
    if (k === 'scripts') {
      if (hooksOn) {
        out.push(`${path} "scripts" (hooks are installed and may run any script)`);
        continue;
      }
      const sb = (b[k] !== null && typeof b[k] === 'object' ? b[k] : {}) as Obj;
      const sa = (a[k] !== null && typeof a[k] === 'object' ? a[k] : {}) as Obj;
      for (const s of new Set([...Object.keys(sb), ...Object.keys(sa)])) {
        if (stable(sb[s]) !== stable(sa[s]) && RUN_BY_ITSELF_SCRIPTS.has(s.toLowerCase().replace(/-/g, ''))) out.push(`${path} scripts.${s}`);
      }
      continue;
    }
    if (!INERT_PACKAGE_KEYS.has(k)) out.push(`${path} "${k}"`);
  }
  return out;
}

const isPackageJson = (p: string): boolean => /(^|\/)package\.json$/i.test(posix(p));
/** Package manifests in a format read here as "cannot check": refused. */
const isOtherManifest = (p: string): boolean => /(^|\/)package\.(ya?ml|json5)$/i.test(posix(p));

/** A file at a commit: its text (null = absent) and whether it is a symlink. Literal paths: no pathspec magic. Throws when git cannot answer. */
async function blobAt(top: string, rev: string, path: string): Promise<{ text: string | null; symlink: boolean }> {
  const ls = await gitText(['--literal-pathspecs', 'ls-tree', '--full-tree', '-z', rev, '--', path], top);
  if (ls.code !== 0) throw new Error(`git could not look up ${path} at ${rev}: ${ls.err.trim()}`);
  const entry = ls.out.split('\0').find((e) => e.endsWith(`\t${path}`));
  if (entry === undefined) return { text: null, symlink: false };
  const symlink = entry.startsWith('120000 ');
  const cat = await gitText(['cat-file', 'blob', `${rev}:${path}`], top);
  if (cat.code !== 0) throw new Error(`git could not read ${path} at ${rev}: ${cat.err.trim()}`);
  return { text: cat.out, symlink };
}

/**
 * What the given commits change in package manifests that could make
 * something run (see {@link packageChanges}) -- per commit against each
 * parent, so a change made and later undone still shows. A package.json that
 * is or becomes a symlink, and a package.yaml/json5, are refused outright.
 * Throws when git cannot answer or a package.json will not parse.
 */
export async function packageHookChanges(top: string, shas: readonly string[], hooksOn: boolean): Promise<string[]> {
  const found = new Set<string>();
  for (const sha of shas) {
    const touched = await touchedPaths(top, [sha]);
    for (const p of touched.filter(isOtherManifest)) found.add(`${p} (a package manifest this check cannot read)`);
    const pkgs = touched.filter(isPackageJson);
    if (pkgs.length === 0) continue;
    const parents = await gitText(['rev-list', '--parents', '-n', '1', sha], top);
    if (parents.code !== 0) throw new Error(`git could not read the parents of ${sha}: ${parents.err.trim()}`);
    const ps = parents.out.trim().split(/\s+/).slice(1);
    for (const path of pkgs) {
      const after = await blobAt(top, sha, path);
      if (after.symlink) {
        found.add(`${path} (a symlink)`);
        continue;
      }
      const a = parsePackage(after.text, `${path} at ${sha.slice(0, 8)}`);
      for (const p of ps.length > 0 ? ps : [null]) {
        const before = p === null ? { text: null, symlink: false } : await blobAt(top, p, path);
        if (before.symlink) {
          found.add(`${path} (was a symlink)`);
          continue;
        }
        for (const c of packageChanges(parsePackage(before.text, `${path} at ${(p ?? '').slice(0, 8)}`), a, path, hooksOn)) found.add(c);
      }
    }
  }
  return [...found];
}

/** The same for UNCOMMITTED files: HEAD against what is on disk. */
export async function packageHookChangesWorking(top: string, paths: readonly string[], hooksOn: boolean): Promise<string[]> {
  const found: string[] = [];
  for (const p of paths.filter(isOtherManifest)) found.push(`${p} (a package manifest this check cannot read)`);
  for (const path of paths.filter(isPackageJson)) {
    const abs = join(top, path);
    let disk: string | null;
    try {
      if (existsSync(abs) && lstatSync(abs).isSymbolicLink()) {
        found.push(`${path} (a symlink)`);
        continue;
      }
      disk = existsSync(abs) ? readFileSync(abs, 'utf8') : null;
    } catch (e) {
      throw new Error(`${path} could not be read: ${String(e)}`);
    }
    const head = await blobAt(top, 'HEAD', path);
    if (head.symlink) {
      found.push(`${path} (was a symlink)`);
      continue;
    }
    found.push(...packageChanges(parsePackage(head.text, `${path} at HEAD`), parsePackage(disk, path), path, hooksOn));
  }
  return found;
}

/**
 * Files that package.json SYMLINKS at `rev` point to: editing one edits that
 * package.json without touching a file of that name. Repo-relative, folded.
 */
export async function symlinkedPackageTargets(top: string, rev = 'HEAD'): Promise<string[]> {
  const ls = await gitText(['ls-tree', '-r', '--full-tree', '-z', rev], top);
  if (ls.code !== 0) throw new Error(`git could not list ${rev}: ${ls.err.trim()}`);
  const out: string[] = [];
  for (const e of ls.out.split('\0')) {
    const m = /^120000 blob \S+\t(.+)$/.exec(e);
    if (m?.[1] === undefined || !isPackageJson(m[1])) continue;
    const link = await gitText(['cat-file', 'blob', `${rev}:${m[1]}`], top);
    if (link.code !== 0) throw new Error(`git could not read the symlink ${m[1]}: ${link.err.trim()}`);
    out.push(fold(posix(join(dirname(m[1]), link.out.trim())).replace(/^\.\//, '')));
  }
  return out;
}

/** Hooks run in this repository at all: an in-tree hooks folder, or installed hooks. The trigger for the package.json key check. */
export function hooksInstalled(s: HookSurface): boolean {
  return s.managers || s.dirs.length > 0;
}

/** Everything in a work tree that git (or a hook it runs) would execute, repo-relative and folded. */
export interface HookSurface {
  /** Folders whose files are hooks ('' = the whole tree). */
  readonly dirs: readonly string[];
  /** Single files git runs or reads commands from (fsmonitor script, in-tree config files). */
  readonly files: readonly string[];
  /** Hooks are installed, so hook-manager config files count too. */
  readonly managers: boolean;
  /** Why each entry is there, for the refusal text. */
  readonly why: readonly string[];
}

async function configPath(top: string, key: string): Promise<string | null> {
  const r = await gitText(['config', '--type=path', '--get', key], top);
  if (r.code === 1 && r.out.trim() === '') return null; // not set
  if (r.code !== 0) throw new Error(`git could not read ${key} in ${top}: ${(r.err || r.out).trim() || `exit ${r.code}`}`);
  return r.out.replace(/\r?\n$/, '');
}

/**
 * What in `top` git would run. Throws when git cannot answer: the caller must
 * refuse rather than guess.
 *
 * - core.hooksPath inside the tree (`~/` expanded the way git expands it). An
 *   EMPTY value is read as the whole tree -- refusing everything, said so.
 *   husky v9's `.husky/_` runs the scripts in `.husky/`, so the parent counts.
 * - core.fsmonitor naming a script inside the tree.
 * - any git config FILE inside the tree (an `[include]` the owner pointed at a
 *   tracked file): changing it can set a new hooksPath.
 * - when hooks are installed at all: hook-manager config files.
 */
export async function hookSurface(top: string): Promise<HookSurface> {
  const dirs: string[] = [];
  const files: string[] = [];
  const why: string[] = [];

  const hp = await configPath(top, 'core.hooksPath');
  if (hp !== null) {
    if (hp.trim() === '') {
      dirs.push('');
      why.push('core.hooksPath is set but EMPTY, so this repository cannot be checked and nothing is adopted');
    } else {
      const rel = inside(top, isAbsolute(hp) ? hp : resolve(top, hp));
      if (rel !== null) {
        dirs.push(fold(rel));
        if (basename(rel) === '_') {
          const parent = posix(dirname(rel));
          dirs.push(parent === '.' ? '' : fold(parent));
        }
        why.push(`core.hooksPath=${hp}`);
      }
    }
  }

  const fm = await configPath(top, 'core.fsmonitor');
  if (fm !== null && fm.trim() !== '' && !/^(true|false|yes|no|on|off|0|1)$/i.test(fm.trim())) {
    const rel = inside(top, isAbsolute(fm) ? fm : resolve(top, fm));
    if (rel !== null && rel !== '') {
      files.push(fold(rel));
      why.push(`core.fsmonitor=${fm}`);
    }
  }

  const origins = await gitText(['config', '--list', '--show-origin', '--name-only'], top);
  if (origins.code !== 0) throw new Error(`git could not list its config files in ${top}: ${origins.err.trim()}`);
  for (const line of origins.out.split(/\r?\n/)) {
    const m = /^file:(.+?)\t/.exec(line);
    if (m?.[1] === undefined) continue;
    const rel = inside(top, isAbsolute(m[1]) ? m[1] : resolve(top, m[1]));
    // .git/config itself is inside the main checkout but no commit can write .git/.
    if (rel !== null && rel !== '' && !/^\.git(\/|$)/i.test(rel) && !files.includes(fold(rel))) {
      files.push(fold(rel));
      why.push(`git reads its config from ${rel}`);
    }
  }

  // Installed hooks (anything but *.sample in the hooks folder git uses).
  const hd = await gitText(['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], top);
  if (hd.code !== 0) throw new Error(`git could not name its hooks folder in ${top}: ${hd.err.trim()}`);
  const hooksDir = hp !== null && hp.trim() !== '' ? (isAbsolute(hp) ? hp : resolve(top, hp)) : hd.out.trim();
  let managers = false;
  try {
    managers = existsSync(hooksDir) && readdirSync(hooksDir).some((f) => !f.endsWith('.sample') && f !== '.gitignore');
  } catch (e) {
    throw new Error(`the hooks folder ${hooksDir} could not be read: ${String(e)}`);
  }
  if (managers) why.push(`hooks are installed in ${hooksDir}, so hook-manager config files count as hooks`);

  return { dirs: [...new Set(dirs)], files, managers, why };
}

/**
 * Every path the given commits touch -- per commit, so a hook added and later
 * removed still shows; merges listed against each parent. Exactly these
 * commits: the caller passes the list it is about to pick. Throws when git
 * cannot list them.
 */
export async function touchedPaths(top: string, shas: readonly string[]): Promise<string[]> {
  if (shas.length === 0) return [];
  const r = await gitText(['log', '--no-walk=unsorted', '--no-renames', '--diff-merges=separate', '--name-only', '-z', '--format=', ...shas], top);
  if (r.code !== 0) throw new Error(`git could not list the files of ${shas.length} commit(s): ${(r.err || r.out).trim()}`);
  // Names are NOT trimmed: " package.json" is another file. Only the newline
  // that the empty --format puts before each commit's list is dropped.
  return [...new Set(r.out.split('\0').map((s) => s.replace(/^\n+/, '')).filter((s) => s !== ''))];
}

/**
 * The paths that are (or would replace) something git runs: inside a hook
 * folder, a PARENT of one (a symlink or submodule put there swaps the whole
 * folder), one of the surface's files, or a hook-manager file while hooks are
 * installed.
 */
export function hookPaths(paths: readonly string[], s: HookSurface): string[] {
  return paths.filter((p) => {
    const q = fold(p);
    if (s.dirs.some((d) => d === '' || q === d || q.startsWith(`${d}/`) || d.startsWith(`${q}/`))) return true;
    if (s.files.some((f) => q === f || f.startsWith(`${q}/`))) return true;
    return s.managers && HOOK_MANAGER_FILES.some((re) => re.test(basename(q)));
  });
}
