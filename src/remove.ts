/**
 * `remove`: delete a file or folder WITHOUT asking, when nothing unrecoverable
 * can be lost -- and refuse, with the reason, when something could.
 *
 * Why it exists. A recursive delete through the shell always stops for the
 * owner (policy.ts IRREVERSIBLE). Measured 2026-10-13: most of those stops were
 * a session clearing its own test copy (`state/` in its worktree, gitignored),
 * and the owner approved every one without being able to judge it -- the prompt
 * said only "recursive delete". The owner's words: "ja realno nemam pojma šta
 * odobravam i ne vidim svrhu mog odobravanja". A prompt answered blind is a
 * ceremony, and it trains the reflex that then swallows the one that matters.
 *
 * Why a TOOL and not an exemption in the shell rule. A temp-folder exemption
 * parsed out of the command text was built on 2026-09-26 and removed the same
 * day: silent-failure-hunter walked it out of %TEMP% seven ways (empty $TEMP,
 * brace expansion, comma lists, xargs, junctions...). Here the path is a JSON
 * field, never shell text, and the decision is made by LOOKING AT THE DISK and
 * asking git -- not by reading what a command claims it will touch.
 *
 * Every check below must hold, or nothing is deleted. The first review of this
 * file (silent-failure-hunter, 2026-10-13) measured each hole these close:
 *   - inside the work folder after resolving links, and the resolved path must
 *     equal the asked one -- so no parent folder is a junction (a scope fence
 *     is a string check; a junction in a parent walks past it);
 *   - not the work folder, not `.git` (any case: NTFS folds it), not inside the
 *     folder the running daemon lives in (its ignored `state/` is live sessions);
 *   - no folder between the work folder and the target holds a `.git`: a
 *     nested repository or worktree there has its own uncommitted work, which
 *     git here reports as nothing at all;
 *   - nothing under the target is a link, a nested repository, a secret store
 *     or a file that is valuable although ignored (a database, a credential);
 *   - git is run by absolute path, with every inherited GIT_* variable dropped
 *     and fsmonitor and the untracked cache off, and must name the work folder
 *     as its top level -- a planted git.exe in the work folder, a GIT_DIR left
 *     in the environment, or a stale fsmonitor would otherwise answer "clean";
 *   - "ignored" means ignored by `.gitignore` files ONLY, each of them tracked
 *     and unchanged. `info/exclude` and the global excludes file are not
 *     consulted (`ls-files --exclude-per-directory`, not `--exclude-standard`):
 *     a worker that can write a rule there, or into a .gitignore, could
 *     otherwise make every untracked file "ignored". (Measured: tools write 29
 *     rules into this machine's Stvorio info/exclude -- refusing whenever it
 *     has rules would have refused everything there.);
 *   - nothing under the target is untracked and not ignored, and no tracked
 *     file is modified or staged -- that is work that exists in one place;
 *   - every ignored file sits in a known disposable folder (build output,
 *     caches, test state). Ignored is NOT disposable by itself: git cannot
 *     restore an ignored file, and SESSION.md or a local database are ignored;
 *   - no tracked file is marked skip-worktree or assume-unchanged, whose edits
 *     git is told not to see.
 * What remains is tracked and clean: git holds it.
 *
 * Second review (same day) closed three more:
 *   - a clean filter (`filter.<x>.clean` in any config, bound by attributes)
 *     makes git see an edited tracked file as unchanged: any filter but
 *     git-lfs refuses, and system config/attributes are not read at all;
 *   - an unanchored `state/` or `build/` rule also ignores `src/state/x.ts`,
 *     which a person wrote: authored source (.ts, .py, .sql, .md ...) is never
 *     disposable outside generated-output folders (dist/ emits .d.ts too);
 *     in the ambiguous ones (out, tmp, state) an untracked .gitignore refuses;
 *   - signing material, dumps and service-account files are named valuable.
 *
 * Not closed: the time between the checks and the delete. Dev servers, test
 * runs and the owner's editor DO write into a worktree. The window is kept
 * short instead -- the long walk runs first, the git checks last, and rm
 * immediately after them -- and a file edited inside that last second is lost.
 * The ignore rules are trusted when committed; a worker that commits a
 * broader .gitignore and then removes is a deliberate act this does not stop
 * (authored source is still protected by the rule above).
 */

import { existsSync } from 'node:fs';
import { lstat, readdir, realpath, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { looksSecret } from './policy.ts';
import { resolveGit } from './git-bin.ts';

export type RemoveResult = { readonly ok: true; readonly content: string } | { readonly ok: false; readonly error: string };

/** A walk past this many entries is not judged; the shell route asks instead. */
export const REMOVE_MAX_ENTRIES = 200_000;

/** The folder the running daemon was started from: src/.. of this file. */
const DAEMON_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Folders whose ignored contents are rebuilt, re-downloaded or re-run, never
 * authored. An ignored file counts as disposable only with one of these as a
 * path segment. An allow-list: an ignored folder nobody thought of refuses.
 */
export const GENERATED_DIRS: ReadonlySet<string> = new Set([
  'node_modules', 'dist', 'build', 'coverage', '.nyc_output', '.cache', '.vite', '.turbo', '.next', '.nuxt',
  '.parcel-cache', '.svelte-kit', '.scratch', 'test-results', 'playwright-report', '__pycache__', '.pytest_cache', '.mypy_cache',
]);

/**
 * Folders that usually hold disposable files but where a person may also put
 * something by hand (an export in tmp/, a render in out/, a fixture in state/).
 * Inside these, authored source is never disposable, and an ignore file git
 * does not track refuses -- it could be hiding exactly that.
 */
export const AMBIGUOUS_DIRS: ReadonlySet<string> = new Set(['out', 'tmp', 'temp', '.tmp', 'state']);

export const DISPOSABLE_DIRS: ReadonlySet<string> = new Set([...GENERATED_DIRS, ...AMBIGUOUS_DIRS]);

/** Ignored single files that are always regenerated. */
const DISPOSABLE_FILE = /\.(log|tsbuildinfo)$/i;

/** Files that are valuable whether or not git ignores them; never deleted unattended. */
const VALUABLE_FILE = new RegExp(
  [
    // databases and dumps
    '\\.(sqlite3?|db|db3|sql|dump|bak)$',
    // keys, certificates, signing material, vaults
    '\\.(pfx|p12|p8|p7b|cer|crt|der|mobileprovision|kdbx|keystore|jks|ovpn|gpg|asc)$',
    // credential files by name
    '^credentials.*\\.json$', '^secrets?\\.json$', '^service-?account.*\\.json$', '-sa\\.json$',
    '^google-services\\.json$', '^googleservice-info\\.plist$',
    '^\\.npmrc$', '^\\.netrc$', '^\\.pgpass$', '^\\.htpasswd$', '^known_hosts$', '^authorized_keys$', '^id_(ecdsa|dsa)$',
    '^session\\.md$',
  ].join('|'),
  'i',
);

/**
 * Files a person writes. Ignored or not, in a "build" folder or not, these are
 * never disposable outside node_modules: an unanchored `state/` rule ignores
 * `src/state/store.ts` too, and that file exists nowhere else. Output a build
 * emits (.js, .css, .map, .html) and test state (.json) are not on this list.
 */
const AUTHORED_SOURCE =
  /\.(ts|tsx|mts|cts|jsx|vue|svelte|astro|py|go|rs|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|rb|php|sql|md|mdx|ipynb|ps1|sh|bat|cmd)$/i;

const FALLBACK = 'Nothing was deleted. If it really must go, delete it with bash (rm -r / Remove-Item -Recurse): that runs without asking, unless the target is or holds a secret store.';

const posix = (p: string): string => p.split(sep).join('/');
const fold = (p: string): string => posix(p).toLowerCase().replace(/\/$/, '');

function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function disposable(relPath: string): boolean {
  const segments = fold(relPath).split('/');
  const name = segments[segments.length - 1] ?? '';
  // Under a generated-output folder, .ts and .md are emitted too (tsc's
  // .d.ts, a README copied into dist/), so the authored-source rule would
  // refuse the very cleanup this tool is for.
  if (segments.some((s) => GENERATED_DIRS.has(s))) return true;
  if (AUTHORED_SOURCE.test(name)) return false;
  return segments.some((s) => AMBIGUOUS_DIRS.has(s)) || DISPOSABLE_FILE.test(name);
}

const generated = (relPath: string): boolean => fold(relPath).split('/').some((s) => GENERATED_DIRS.has(s));

/**
 * git by ABSOLUTE path, strict (git-bin.ts): never a PATH folder under the
 * user's profile, and null -- a refusal -- when nothing qualifies. A delete is
 * not judged by a git a worker could have put there.
 */
let gitAbs: string | undefined;
function gitExecutable(): string | null {
  // A miss is not remembered: one failed lookup must not refuse every later delete.
  if (gitAbs === undefined) gitAbs = resolveGit({ strict: true }) ?? undefined;
  return gitAbs ?? null;
}

/** Paths git will never find: the global attributes file is then not read. */
const NO_ATTRIBUTES = join(tmpdir(), 'senka-remove-no-attributes-does-not-exist');

/** An environment without anything that steers git to another repository, index or config. */
function gitEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  env['GIT_CEILING_DIRECTORIES'] = dirname(root);
  // Paths are paths: `*`, `?`, `[` or a leading `:` in a name never become a pattern.
  env['GIT_LITERAL_PATHSPECS'] = '1';
  env['GIT_OPTIONAL_LOCKS'] = '0';
  // System-wide config and attributes can bind a filter that hides edits.
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_ATTR_NOSYSTEM'] = '1';
  return env;
}

function git(root: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const exe = gitExecutable();
  if (exe === null) return Promise.resolve({ code: 1, stdout: '', stderr: 'no trusted git was found (install location, or an absolute PATH folder outside the user profile)' });
  const hardened = [
    '-c', 'core.fsmonitor=false',
    '-c', 'core.untrackedCache=false',
    '-c', 'core.ignoreStat=false',
    '-c', 'core.quotepath=false',
    '-c', `core.attributesFile=${NO_ATTRIBUTES}`,
    ...args,
  ];
  return new Promise((done) => {
    execFile(exe, hardened, { cwd: root, env: gitEnv(root), windowsHide: true, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      // A non-zero exit carries its number in `code`; a git that could not be
      // started carries a string (ENOENT) -- still a failure, never a 0.
      const raw = (err as { code?: unknown } | null)?.code;
      const code = err === null ? 0 : typeof raw === 'number' && raw !== 0 ? raw : 1;
      done({ code, stdout: String(stdout), stderr: String(stderr) || (err?.message ?? '') });
    });
  });
}

/** git's answer as NUL-separated paths, or the refusal text when it could not answer. */
async function gitList(root: string, args: readonly string[], what: string): Promise<{ error: string } | { items: string[] }> {
  const r = await git(root, args);
  if (r.code !== 0) return { error: `git could not ${what} (${r.stderr.trim().slice(0, 200) || `exit ${r.code}`})` };
  return { items: r.stdout.split('\0').filter((s) => s !== '') };
}

/** Whether a folder holds an entry named `.git` in any case (NTFS: `.GIT` is the same folder). */
async function holdsGit(dir: string): Promise<boolean> {
  const names = await readdir(dir);
  return names.some((n) => n.toLowerCase() === '.git');
}

/**
 * Walk without following links. Returns the first reason the tree may not be
 * removed unattended, or the number of entries when it may. A file git does
 * not track is ignored by now (untracked-and-not-ignored refuses earlier) and
 * must sit in a disposable folder.
 */
async function inspectTree(abs: string, root: string, tracked: ReadonlySet<string>): Promise<{ refused: string } | { entries: number }> {
  let entries = 0;
  const stack: string[] = [abs];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    const list = await readdir(dir, { withFileTypes: true });
    for (const e of list) {
      entries++;
      if (entries > REMOVE_MAX_ENTRIES) return { refused: `it holds more than ${REMOVE_MAX_ENTRIES} entries, too many to check one by one` };
      const full = join(dir, e.name);
      const rel = posix(relative(root, full));
      // On Windows a junction is reported as a symbolic link by lstat/Dirent.
      if (e.isSymbolicLink()) return { refused: `${rel} is a link or junction; deleting through it could reach outside` };
      if (e.name.toLowerCase() === '.git') return { refused: `${rel} is a nested repository, whose own uncommitted work git here cannot see` };
      if (looksSecret(rel) || looksSecret(e.name)) return { refused: `${rel} looks like a secret store` };
      if (VALUABLE_FILE.test(e.name)) return { refused: `${rel} is the kind of file that is valuable even when git ignores it` };
      if (e.isDirectory()) {
        stack.push(full);
        continue;
      }
      // Every untracked file is judged here by WHERE it is, whatever ignored
      // it: an untracked .gitignore can only hide files in its own subtree,
      // and each of those must pass this same line.
      // Exact spelling: ls-files gives the index's, readdir the disk's. A
      // case-sensitive folder may hold `FOO/a` untracked beside tracked `foo/a`.
      if (tracked.has(rel)) continue;
      // An untracked ignore file outside generated output may be what hides an
      // untracked file from the "untracked work" check below; its siblings in
      // out/ or tmp/ would then pass on location alone.
      if (e.name.toLowerCase() === '.gitignore' && !generated(rel)) {
        return { refused: `${rel} is an ignore file git does not track, so what it hides cannot be trusted` };
      }
      if (!disposable(rel)) return { refused: `${rel} is not committed and is not a build, cache or test file -- git cannot restore it` };
    }
  }
  return { entries };
}

/** Tracked and modified or staged, among `paths` (renames carry their source as the next entry). */
async function trackedChanges(root: string, paths: readonly string[]): Promise<{ error: string } | { items: string[] }> {
  const r = await gitList(root, ['status', '--porcelain=v1', '-z', '--untracked-files=no', '--ignored=no', '--', ...paths], 'report changed files');
  if ('error' in r) return r;
  const out: string[] = [];
  for (let i = 0; i < r.items.length; i++) {
    const e = r.items[i] as string;
    if (e.length < 4) continue;
    if (e[0] === 'R' || e[0] === 'C') i++;
    out.push(`${e.slice(0, 2).trim()} ${e.slice(3)}`);
  }
  return { items: out };
}

const listed = (paths: readonly string[]): string =>
  `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ` and ${paths.length - 5} more` : ''}`;

/**
 * Delete `path` (relative to `workDir`) when nothing unrecoverable can be lost.
 * Every refusal leaves the disk untouched.
 */
export async function removeSafely(workDir: string, path: string, daemonRoot: string = DAEMON_ROOT): Promise<RemoveResult> {
  const refuse = (why: string): RemoveResult => ({ ok: false, error: `Not removed: ${path} -- ${why}. ${FALLBACK}` });

  if (path.trim() === '') return refuse('no path given');

  let root: string;
  try {
    root = await realpath(workDir);
  } catch (e) {
    return refuse(`the work folder could not be resolved (${(e as Error).message})`);
  }

  const asked = resolve(root, path);
  let st;
  try {
    st = await lstat(asked);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, error: `Nothing to remove: ${path} does not exist.` };
    return refuse(`it could not be inspected (${(e as Error).message})`);
  }
  if (st.isSymbolicLink()) return refuse('it is a link or junction; deleting through it could reach outside');

  let real: string;
  try {
    real = await realpath(asked);
  } catch (e) {
    return refuse(`it could not be resolved (${(e as Error).message})`);
  }
  if (!inside(root, real)) return refuse(`it resolves outside the session work folder (${root})`);
  if (real === root) return refuse('it is the work folder itself');
  // Resolved must equal asked: otherwise a parent folder is a junction (or an
  // 8.3 short name), and a scope checked on the asked string says nothing.
  if (fold(real) !== fold(asked)) return refuse(`a folder on its path is a link or junction (it resolves to ${real})`);
  const rel = posix(relative(root, real));
  if (rel.split('/').some((s) => s.toLowerCase() === '.git')) return refuse('it is inside .git');
  if (looksSecret(rel)) return refuse('it looks like a secret store');
  if (VALUABLE_FILE.test(rel.split('/').pop() ?? '')) return refuse('it is the kind of file that is valuable even when git ignores it');

  let daemon: string;
  try {
    daemon = await realpath(daemonRoot);
  } catch {
    daemon = resolve(daemonRoot);
  }
  if (inside(daemon, real) || inside(real, daemon)) {
    return refuse(`it is part of the folder Senka itself runs from (${daemon}), whose ignored files are live state`);
  }

  // Every folder from the work folder down to the target's parent. A `.git`
  // below the work folder is a nested repository or worktree git here does not
  // look into; a .gitignore anywhere on the chain decides what is ignored.
  const chain: string[] = [];
  for (let d = dirname(real); inside(root, d); d = dirname(d)) {
    chain.push(d);
    if (d === root) break;
  }
  const chainIgnores: string[] = [];
  try {
    for (const d of chain) {
      if (d !== root && (await holdsGit(d))) {
        return refuse(`${posix(relative(root, d))} is a nested repository, whose own uncommitted work git here cannot see`);
      }
      if (existsSync(join(d, '.gitignore'))) chainIgnores.push(posix(relative(root, join(d, '.gitignore'))));
    }
  } catch (e) {
    return refuse(`a folder on its path could not be listed (${(e as Error).message})`);
  }

  const top = await git(root, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) return refuse(`git could not name the repository (${top.stderr.trim().slice(0, 200) || `exit ${top.code}`})`);
  let topReal: string;
  try {
    topReal = await realpath(top.stdout.trim());
  } catch {
    topReal = resolve(top.stdout.trim());
  }
  if (fold(topReal) !== fold(root)) return refuse(`git answers for ${topReal}, not for the session work folder ${root}`);

  // A clean filter rewrites what git compares, so an edited tracked file can
  // read as unchanged. git-lfs is the one filter expected in a normal repo.
  const filters = await git(root, ['config', '--get-regexp', '^filter\\..*\\.(clean|process)$']);
  if (filters.code !== 0 && filters.code !== 1) return refuse(`git could not list its filters (${filters.stderr.trim().slice(0, 200)})`);
  const foreign = filters.stdout.split(/\r?\n/).filter((l) => l.trim() !== '' && !/^filter\.lfs\./i.test(l));
  if (foreign.length > 0) return refuse(`a git filter (${foreign[0]?.split(' ')[0]}) can make an edited file look unchanged`);

  // The ignore files on the path must be ones git holds, unchanged.
  if (chainIgnores.length > 0) {
    const known = await gitList(root, ['ls-files', '-z', '--', ...chainIgnores], 'list tracked ignore files');
    if ('error' in known) return refuse(known.error);
    const held = new Set(known.items.map(fold));
    const loose = chainIgnores.filter((p) => !held.has(fold(p)));
    if (loose.length > 0) return refuse(`${listed(loose)} is an ignore file git does not track, so what it ignores cannot be trusted`);
    const changed = await trackedChanges(root, chainIgnores);
    if ('error' in changed) return refuse(changed.error);
    if (changed.items.length > 0) return refuse(`an ignore file on its path differs from what is committed (${listed(changed.items)})`);
  }

  // Tracked files under the target, with their tags: S = skip-worktree,
  // lowercase = assume-unchanged. Both tell git not to look at edits.
  const tags = await gitList(root, ['ls-files', '-v', '-z', '--', rel], 'list tracked files');
  if ('error' in tags) return refuse(tags.error);
  const tracked = new Set<string>();
  const hidden: string[] = [];
  for (const e of tags.items) {
    if (e.length < 3) continue;
    const tag = e[0] as string;
    if (tag === 'S' || tag !== tag.toUpperCase()) hidden.push(e.slice(2));
    tracked.add(e.slice(2));
  }
  if (hidden.length > 0) return refuse(`git is told to look away from edits in ${listed(hidden)} (skip-worktree / assume-unchanged)`);

  // The long walk FIRST, the git checks on changes LAST and rm right after
  // them: whatever a dev server or editor writes meanwhile, the window in
  // which it is not seen is as short as it can be made.
  let entries = 1;
  if (st.isDirectory()) {
    let tree;
    try {
      tree = await inspectTree(real, root, tracked);
    } catch (e) {
      return refuse(`its contents could not be listed (${(e as Error).message})`);
    }
    if ('refused' in tree) return refuse(tree.refused);
    entries += tree.entries;
  } else if (!tracked.has(rel)) {
    if (rel.split('/').pop()?.toLowerCase() === '.gitignore') return refuse('it is an ignore file git does not track');
    if (!disposable(rel)) return refuse('it is not committed and is not a build, cache or test file -- git cannot restore it');
  }

  // Untracked and NOT ignored by the .gitignore files -- only those: neither
  // info/exclude nor the global excludes file is consulted.
  const loose = await gitList(root, ['ls-files', '-z', '--others', '--exclude-per-directory=.gitignore', '--', rel], 'list untracked files');
  if ('error' in loose) return refuse(loose.error);
  if (loose.items.length > 0) return refuse(`it holds untracked work that exists nowhere else: ${listed(loose.items)}`);

  const changed = await trackedChanges(root, [rel]);
  if ('error' in changed) return refuse(changed.error);
  if (changed.items.length > 0) return refuse(`it holds uncommitted changes: ${listed(changed.items)}`);

  try {
    await rm(real, { recursive: true, force: false });
  } catch (e) {
    return { ok: false, error: `Remove of ${path} failed part way (${(e as Error).message}); some of it may already be gone -- list it before trying again.` };
  }

  // Read back from the disk, not from rm's silence.
  const still = await lstat(real).then(
    () => true,
    (e: NodeJS.ErrnoException) => e.code !== 'ENOENT',
  );
  if (still) return { ok: false, error: `Remove of ${path} reported success but it is still there.` };

  return {
    ok: true,
    content: `removed ${rel} (${entries} ${entries === 1 ? 'entry' : 'entries'}; every file was committed or a build/cache/test file git ignores, so nothing that exists only here was lost)`,
  };
}
