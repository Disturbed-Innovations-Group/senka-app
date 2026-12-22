// Which test files a change can break -- the fast proof behind `done`.
//
// Measured 2026-10-23: the full suite behind every `done` in this repository
// averaged 10.4 min (418 runs, 104 red), a third of all session time. The
// merge queue proves the WHOLE suite on the merged tree before anything enters
// development (owner's choice 2026-10-23), so while a session works only the
// tests that can see its change run.
//
// A test can see a file when the file is in its reference closure: anything it
// imports, or names by file name ('web/app.js', 'proof.ps1'), and so on through
// those files. Names are matched by basename, so the closure over-approximates
// -- a test run for nothing costs seconds; a test skipped by mistake is only
// caught at the merge.
//
// Prints one line: `FULL <why>`, `NONE <why>`, or `FILES <n>` followed by one
// test path per line. After NONE or FILES comes `TYPECHECK run|skip <why>`:
// whether the change can alter the typecheck's verdict at all (2026-11-20: a
// session that changed no TypeScript paid a typecheck behind every `done`).
// Exit 0 in every case; the caller decides.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join, posix, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

/** A change to any of these can change how EVERY test runs. */
const EVERYTHING = /^(package(-lock)?\.json|tsconfig[^/]*\.json|scripts\/(run-tests\.mjs|failed-files-reporter\.mjs|skipped-reporter\.mjs|affected-tests\.mjs|check(-reporter|-worker)?\.mjs|proof\.ps1|[^/]*-(tests|skips)\.txt))$/;
/**
 * Above this share of the suite the change is BROAD: it still runs only the
 * tests that reach it, said as broad. It used to mean the whole suite, which a
 * session's proof runs holding this computer's whole check budget with no CPU
 * cap; two at once kept the PC at 100% (TODO -452, 2026-11-15). A picked list
 * runs sized and capped (scripts/check.mjs) and hands what can run on Linux to
 * the second computer. The merge queue still proves the whole suite.
 */
const MAX_SHARE = 0.6;
/** Tests that run for every change, whatever it reaches. */
const ALWAYS = ['src/systems.test.ts'];
const NAME = /[\w-]+(?:\.[\w-]+)*\.(?:ts|mts|mjs|cjs|js|ps1|sh|json|html|css|md|txt|ya?ml)\b/g;
const SCAN = ['src', 'scripts', 'web', 'app', 'extension/src'];
const IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g;
/** A module importing more than this many others is a hub the walk stops at. */
const HUB_IMPORTS = 40;
/**
 * What `tsc` reads: tsconfig.json includes src/**\/*.ts and nothing else (no
 * allowJs, no resolveJsonModule), so only a TypeScript file -- changed, added
 * or deleted -- can change its verdict. package.json, the lockfile and
 * tsconfig are in EVERYTHING above and never reach this question.
 */
const TYPED = /\.[cm]?tsx?$/;

/** Whether the typecheck has anything to say about this change, and why. */
export function typecheckFor(changed) {
  if (changed.length === 0) return { run: false, why: 'no file changed against the integration branch' };
  const ts = changed.filter((c) => TYPED.test(c)).length;
  if (ts > 0) return { run: true, why: `${ts} TypeScript file(s) changed` };
  return { run: false, why: `none of the ${changed.length} changed file(s) is TypeScript` };
}

/**
 * The pure part: given every scanned file's text and the changed paths, which tests.
 * @param {Map<string, string>} files repo-relative path (forward slashes) -> text
 * @param {readonly string[]} changed repo-relative paths
 * @returns {{ kind: 'FULL' | 'NONE', why: string } | { kind: 'FILES', tests: string[], broad?: string }}
 */
export function pickTests(files, changed) {
  const tests = [...files.keys()].filter((f) => /^src\/.*\.test\.ts$/.test(f)).sort();
  if (tests.length === 0) return { kind: 'FULL', why: 'no test files found' };
  const all = changed.find((c) => EVERYTHING.test(c));
  if (all !== undefined) return { kind: 'FULL', why: `${all} changed` };
  if (changed.length === 0) return { kind: 'NONE', why: 'no file changed against the integration branch' };

  // Changed paths count as nodes too: a deleted module, or a file outside the
  // scanned folders (config/x.json) that a test reads, is still reached.
  const byName = new Map();
  for (const f of new Set([...files.keys(), ...changed])) {
    const b = basename(f);
    if (!byName.has(b)) byName.set(b, []);
    byName.get(b).push(f);
  }
  // Import edges, resolved by path. A test's own text also counts every file
  // it names ('web/app.js', 'fanout.ts' read as text), matched by basename.
  const edges = new Map();
  for (const [f, text] of files) {
    const out = new Set();
    for (const m of text.matchAll(IMPORT)) {
      const p = posix.normalize(posix.join(posix.dirname(f), m[1]));
      // Kept when the file is gone: a test importing a deleted module is one to run.
      if (p !== f) out.add(p);
    }
    if (tests.includes(f)) for (const m of text.matchAll(NAME)) for (const g of byName.get(basename(m[0])) ?? []) if (g !== f) out.add(g);
    edges.set(f, out);
  }
  // The walk does not go THROUGH a hub (daemon.ts imports nearly every
  // module): every test that starts the daemon would otherwise run for every
  // change. A test still runs when the hub itself, or what it imports
  // directly from the test, changed.
  const hubs = new Set([...edges].filter(([f, out]) => !tests.includes(f) && out.size > HUB_IMPORTS).map(([f]) => f));
  const hit = new Set(changed);
  const picked = tests.filter((t) => {
    if (hit.has(t)) return true;
    const seen = new Set([t]);
    const todo = [t];
    while (todo.length > 0) {
      for (const n of edges.get(todo.pop()) ?? []) {
        if (seen.has(n)) continue;
        if (hit.has(n)) return true;
        seen.add(n);
        if (!hubs.has(n)) todo.push(n);
      }
    }
    return false;
  });
  // Every change can add a file with no place (TIM or KREATOR, owner 2026-12-22): the registry check runs for all of them.
  for (const t of ALWAYS) if (tests.includes(t) && !picked.includes(t)) picked.push(t);
  if (picked.length === 0) return { kind: 'NONE', why: `no test reaches the ${changed.length} changed file(s)` };
  if (picked.length > tests.length * MAX_SHARE) return { kind: 'FILES', tests: picked, broad: `${picked.length} of ${tests.length} tests reach the change, above ${MAX_SHARE * 100}%` };
  return { kind: 'FILES', tests: picked };
}

function git(args, cwd) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function walk(root, dir, out) {
  let names;
  try {
    names = readdirSync(join(root, dir));
  } catch (e) {
    // A folder this repository does not have is fine; one that cannot be read
    // would leave the graph incomplete, so main() answers FULL.
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const n of names) {
    if (n === 'node_modules' || n.startsWith('.')) continue;
    const rel = `${dir}/${n}`;
    const st = statSync(join(root, rel));
    if (st.isDirectory()) walk(root, rel, out);
    else if (st.size < 2_000_000 && /\.(ts|mts|mjs|cjs|js|ps1|sh|html|css|json)$/.test(n)) out.set(rel, readFileSync(join(root, rel), 'utf8'));
  }
}

function main() {
  const root = process.argv[2] ?? process.cwd();
  const say = (line) => process.stdout.write(`${line}\n`);
  // The integration branch this work will be merged into: development, else origin/HEAD.
  const base = git(['merge-base', 'HEAD', 'development'], root) ?? git(['merge-base', 'HEAD', 'origin/HEAD'], root);
  if (base === null) return say('FULL no integration branch to compare against');
  const diff = git(['-c', 'core.quotepath=false', 'diff', '--name-only', '--no-renames', base], root);
  const untracked = git(['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard'], root);
  if (diff === null || untracked === null) return say('FULL git could not list the changed files');
  const changed = [...new Set([...diff.split('\n'), ...untracked.split('\n')].map((s) => s.trim()).filter((s) => s !== '' && s !== '.proof-green'))];
  const files = new Map();
  try {
    for (const d of SCAN) walk(root, d, files);
  } catch (e) {
    return say(`FULL the source tree could not be read whole: ${e.message}`);
  }
  const r = pickTests(files, changed);
  if (r.kind === 'FULL') return say(`FULL ${r.why}`);
  if (r.kind === 'NONE') say(`NONE ${r.why}`);
  else {
    say(`FILES ${r.tests.length} (of the change: ${changed.length} file(s))${r.broad !== undefined ? ` BROAD ${r.broad}` : ''}`);
    for (const t of r.tests) say(relative(root, join(root, t)).replace(/\\/g, '/'));
  }
  const types = typecheckFor(changed);
  say(`TYPECHECK ${types.run ? 'run' : 'skip'} ${types.why}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
