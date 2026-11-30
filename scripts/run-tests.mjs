// The suite, split by where it can run.
//
//   node scripts/run-tests.mjs remote    every test file EXCEPT the Windows-only list
//   node scripts/run-tests.mjs windows   ONLY the Windows-only list
//
// Why (2026-10-09): the whole suite takes 32 min on the PC idle and past 50 min
// under load -- merges timed out mid-proof. On the Linux heavy worker
// (senka-heavy, 16 cores, Node 24) it takes 120 s, and only the files listed in
// scripts/windows-only-tests.txt fail there, because they need Windows. The
// merge proof runs `remote` there and `windows` here; together they are the
// whole suite, nothing skipped.
//
// The list cannot rot quietly: a listed file that does not exist is an error,
// and so is an unknown mode. Exits with the test run's own code -- or 3 when a
// run skipped a test that scripts/<mode>-skips.txt does not name: a test that
// skips itself on Linux inside a file that is not Windows-only, or a
// Windows-only test that skips on the PC too, would otherwise run nowhere
// (scripts/skipped-reporter.mjs). The pass count alone cannot tell: node:test
// reports a skipped test as passed.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Every src/**\/*.test.ts, as repo-relative posix paths, sorted. */
export function allTests(root = ROOT) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(p);
      } else if (e.name.endsWith('.test.ts')) out.push(relative(root, p).split(sep).join('/'));
    }
  };
  walk(join(root, 'src'));
  return out.sort();
}

/** The Windows-only list: one path per line, `#` comments and blanks ignored. */
export function windowsOnly(root = ROOT) {
  return readFileSync(join(root, 'scripts', 'windows-only-tests.txt'), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/** The owner's-PC-only part of the Windows list (scripts/pc-only-tests.txt), same format. */
export function pcOnly(root = ROOT) {
  return readFileSync(join(root, 'scripts', 'pc-only-tests.txt'), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/**
 * Files that run ALONE, one at a time, before the concurrent run:
 * scripts/solo-tests.txt, one path per line, `#` comments ignored. Absent = none.
 *
 * Why (TODO -352, 2026-10-14): bash-timeout.test.ts kills real process trees
 * and waits on them by the clock. Alone it is green every time; beside 8
 * concurrent files and a typecheck on the LAN worker it failed whenever a new
 * test file shifted the schedule -- 4/4 on one branch, 5/5 on another, while
 * the same tree minus one added file was green.
 */
export function soloTests(root = ROOT) {
  let text;
  try {
    text = readFileSync(join(root, 'scripts', 'solo-tests.txt'), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/** `files` split into those run alone first and the rest; a listed file that is not a test file is an error. */
export function splitSolo(files, listed, all) {
  const known = new Set(all);
  const missing = listed.filter((f) => !known.has(f));
  if (missing.length > 0) return { error: `listed in scripts/solo-tests.txt but not a test file: ${missing.join(', ')}` };
  const solo = new Set(listed);
  return { solo: files.filter((f) => solo.has(f)), rest: files.filter((f) => !solo.has(f)) };
}

/**
 * Skips a run may make: scripts/<mode>-skips.txt, `<file> :: <test name>` per
 * line, `#` comments ignored. Both modes are guarded -- a Windows-only test that
 * skips on the PC too (no DPAPI, no ffmpeg) runs nowhere just the same.
 */
export function skipsAllowed(mode = 'remote', root = ROOT) {
  return readFileSync(join(root, 'scripts', `${mode}-skips.txt`), 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
}

/** The skips not on the allowed list, as `<file> :: <test name>` lines. */
export function unexpectedSkips(skips, allowed) {
  const ok = new Set(allowed);
  return [...new Set(skips.map((s) => `${s.file} :: ${s.name}`))].filter((k) => !ok.has(k)).sort();
}

/**
 * Where a run's temp folders go: a fresh `run-*` folder under this root, set as
 * TEMP / TMP / TMPDIR for the test process and removed after it.
 *
 * Why (2026-10-10, TODO -311): the tests leave their mkdtemp folders behind, and
 * the PC's %TEMP% had grown to 1.38 million entries. A git repo anywhere under
 * that %TEMP% took 0.6-2 s per git command (45 ms in a fresh folder), and the
 * tests make hundreds of repos there: the Windows part took 23.7 min with 1-2
 * flaky failures; the same files with TEMP in an empty folder took 4.3 min and
 * failed none. On Windows the root sits beside %TEMP% (its parent), outside it
 * but spelled the same way -- %TEMP% here is an 8.3 short path
 * (C:\Users\USERNA~1\...) and the live daemon runs with it, so the tests keep
 * meeting that spelling. On Linux the system tmpdir is fine.
 */
export function testTempBase(tmp = tmpdir(), platform = process.platform) {
  if (platform === 'win32') return join(dirname(tmp), 'senka-test-tmp');
  return join(tmp, 'senka-test-tmp');
}

/** Removes `run-*` folders under `base` older than `maxAgeMs` (left by runs that died). Returns what it removed and what it could not. */
export function sweepStaleRuns(base, now = Date.now(), maxAgeMs = 24 * 3600_000) {
  const removed = [];
  const failed = [];
  let names = [];
  try {
    names = readdirSync(base);
  } catch (e) {
    // No root yet is nothing to do; anything else (no access) is said.
    if (e.code !== 'ENOENT') failed.push(`${base}: ${e.message}`);
    return { removed, failed };
  }
  for (const n of names) {
    if (!n.startsWith('run-')) continue;
    const p = join(base, n);
    try {
      if (now - statSync(p).mtimeMs < maxAgeMs) continue;
      rmSync(p, { recursive: true, force: true, maxRetries: 3 });
      removed.push(n);
    } catch (e) {
      failed.push(`${n}: ${e.message}`);
    }
  }
  return { removed, failed };
}

/** The env for the test process: its own temp folder, plus where to write the skip record. */
export function testEnv(baseEnv, runDir, skipsFile) {
  return { ...baseEnv, TEMP: runDir, TMP: runDir, TMPDIR: runDir, RUN_TESTS_SKIPS_FILE: skipsFile };
}

/** The files a mode runs, or an error naming what is wrong with the list. */
export function filesFor(mode, all, listed) {
  const known = new Set(all);
  const missing = listed.filter((f) => !known.has(f));
  if (missing.length > 0) return { error: `listed in scripts/windows-only-tests.txt but not a test file: ${missing.join(', ')}` };
  const win = new Set(listed);
  if (mode === 'remote') return { files: all.filter((f) => !win.has(f)) };
  if (mode === 'windows') return { files: listed.slice().sort() };
  return { error: `unknown mode "${mode}" (remote | windows)` };
}

/**
 * The Windows half split once more (2026-10-15, scripts/test-windows.ps1):
 * `--pc` = only scripts/pc-only-tests.txt (needs the owner's PC), `--not-pc` =
 * the rest (runs on the second PC). Together they are the whole Windows half.
 * A pc-only line outside the Windows list is an error, never a smaller run.
 */
export function pcSplit(pick, part, pc) {
  if (part === null || 'error' in pick) return pick;
  const win = new Set(pick.files);
  const stray = pc.filter((f) => !win.has(f));
  if (stray.length > 0) return { error: `listed in scripts/pc-only-tests.txt but not in the Windows half: ${stray.join(', ')}` };
  const set = new Set(pc);
  if (part === 'pc') return { files: pick.files.filter((f) => set.has(f)) };
  if (part === 'not-pc') return { files: pick.files.filter((f) => !set.has(f)) };
  return { error: `unknown part "${part}"` };
}

/** argv after the script: `<mode> [--pc | --not-pc]` (only with `windows`). */
export function parseArgs(argv) {
  const mode = argv[0] ?? '';
  const flags = argv.slice(1);
  if (flags.length === 0) return { mode, part: null };
  if (flags.length === 1 && mode === 'windows' && (flags[0] === '--pc' || flags[0] === '--not-pc')) return { mode, part: flags[0].slice(2) };
  return { mode, part: null, error: `unknown arguments: ${flags.join(' ')} (only "windows --pc" or "windows --not-pc")` };
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  const { mode, part } = parsed;
  let pick = parsed.error ? { error: parsed.error } : filesFor(mode, allTests(), windowsOnly());
  if (part !== null && !('error' in pick)) {
    try {
      pick = pcSplit(pick, part, pcOnly());
    } catch (e) {
      pick = { error: `cannot read scripts/pc-only-tests.txt: ${e.message}` };
    }
  }
  if ('error' in pick) {
    console.error(`run-tests: ${pick.error}`);
    process.exit(2);
  }
  const where = mode === 'remote' ? 'on Linux' : 'on the PC';
  const listName = `scripts/${mode}-skips.txt`;
  let allowed = [];
  try {
    allowed = skipsAllowed(mode);
  } catch (e) {
    console.error(`run-tests: cannot read ${listName}: ${e.message}`);
    process.exit(2);
  }
  let split;
  try {
    split = splitSolo(pick.files, soloTests(), allTests());
  } catch (e) {
    console.error(`run-tests: cannot read scripts/solo-tests.txt: ${e.message}`);
    process.exit(2);
  }
  if ('error' in split) {
    console.error(`run-tests: ${split.error}`);
    process.exit(2);
  }
  console.log(`run-tests: ${mode} -- ${pick.files.length} test file(s)${split.solo.length > 0 ? `, ${split.solo.length} of them alone first` : ''}`);
  // Never more at a time than the threads this run holds in the computer's
  // check budget (scripts/check-budget.ps1): under its hard cap a wider run is
  // only throttled, and timing tests fail (2026-10-09: 70 min instead of 19).
  const held = Number(process.env.SENKA_CHECK_THREADS);
  const concurrency = Math.min(mode === 'remote' ? 8 : 6, Number.isInteger(held) && held > 0 ? held : Infinity);
  const base = testTempBase();
  const swept = sweepStaleRuns(base);
  if (swept.removed.length > 0) console.log(`run-tests: removed ${swept.removed.length} temp folder(s) left by earlier runs`);
  for (const f of swept.failed) console.error(`run-tests: could not remove an old temp folder (${f})`);
  const runDir = join(base, `run-${process.pid}-${Date.now()}`);
  try {
    mkdirSync(runDir, { recursive: true });
  } catch (e) {
    console.error(`run-tests: cannot create the temp folder for this run ${runDir}: ${e.message}`);
    process.exit(2);
  }
  console.log(`run-tests: temp folder for this run: ${runDir}`);

  /** One node:test run of `files`: its exit code and its skip record (null when none was written). */
  const runFiles = (files, conc, tag) =>
    new Promise((done) => {
      const skipsFile = join(tmpdir(), `run-tests-skips-${process.pid}-${Date.now()}-${tag}.json`);
      // A record left by a run that died must never answer for this one.
      rmSync(skipsFile, { force: true });
      const args = [
        '--test', `--test-concurrency=${conc}`, '--test-timeout=600000', '--experimental-strip-types',
        '--test-reporter=spec', '--test-reporter-destination=stdout',
        '--test-reporter=./scripts/failed-files-reporter.mjs', '--test-reporter-destination=stdout',
        '--test-reporter=./scripts/skipped-reporter.mjs', '--test-reporter-destination=stdout',
        ...files,
      ];
      // Piped and forwarded: a caller reading this through a pipe must see the
      // report, whose pass / fail lines are what proves tests ran.
      const child = spawn(process.execPath, args, {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: testEnv(process.env, runDir, skipsFile),
      });
      child.stdout.pipe(process.stdout, { end: false });
      child.stderr.pipe(process.stderr, { end: false });
      let started = true;
      child.on('error', (e) => {
        started = false;
        console.error(`run-tests: could not start the ${tag} test run: ${e.message}`);
        done({ code: 1, skips: null });
      });
      child.on('close', (code) => {
        if (!started) return;
        let skips = null;
        try {
          skips = JSON.parse(readFileSync(skipsFile, 'utf8')).skips;
          rmSync(skipsFile, { force: true });
        } catch (e) {
          console.error(`run-tests: no skip record from the ${tag} run (${e.message})`);
        }
        done({ code: code ?? 1, skips });
      });
    });

  void (async () => {
    // Alone first, one file at a time, so the concurrent run's LAST summary is
    // still the one a caller reads (proof.ps1 takes the last pass/fail lines).
    const runs = [];
    if (split.solo.length > 0) {
      console.log(`run-tests: alone, one at a time: ${split.solo.join(', ')}`);
      runs.push(await runFiles(split.solo, 1, 'solo'));
    }
    if (split.rest.length > 0) runs.push(await runFiles(split.rest, concurrency, 'main'));
    // exitCode, not exit(): the piped output must drain before the process ends.
    process.exitCode = runs.find((r) => r.code !== 0)?.code ?? 0;
    // Said, never swallowed: a folder left here is swept by the next run, but
    // a run that keeps leaving them is how %TEMP% reached 1.38 million entries.
    try {
      rmSync(runDir, { recursive: true, force: true, maxRetries: 3 });
    } catch (e) {
      console.error(`run-tests: could not remove this run's temp folder ${runDir} (${e.message}) -- the next run sweeps it after 24 h`);
    }
    if (runs.some((r) => r.skips === null)) {
      // No record = no way to tell a skip that runs nowhere from one that is fine.
      console.error('run-tests: a run left no skip record -- cannot prove every test ran somewhere');
      process.exitCode = 3;
      return;
    }
    const skips = runs.flatMap((r) => r.skips);
    const bad = unexpectedSkips(skips, allowed);
    if (bad.length === 0) {
      console.log(`run-tests: ${skips.length} skip(s) ${where}, all named in ${listName}`);
      return;
    }
    console.error(`run-tests: ${bad.length} test(s) skipped ${where} that ${listName} does not name -- they would run NOWHERE.`);
    if (mode === 'remote') console.error('  A Windows-only test: move its file to scripts/windows-only-tests.txt. A skip that is not about Windows (a live test without its key): add the line below to scripts/remote-skips.txt.');
    else console.error('  The PC lacks what the test needs (a tool, a key, DPAPI): provide it, or -- only for a skip that is acceptable everywhere -- add the line below to scripts/windows-skips.txt.');
    for (const k of bad) console.error(`${mode.toUpperCase()}-SKIP ${k}`);
    process.exitCode = 3;
  })();
}

// realpath on both sides: through a junction or an 8.3 short path the two
// spellings differ, and a guard that compares spellings would run nothing and exit 0.
const isMain = (() => {
  try {
    return process.argv[1] !== undefined
      && realpathSync(process.argv[1]).toLowerCase() === realpathSync(fileURLToPath(import.meta.url)).toLowerCase();
  } catch {
    return false;
  }
})();
if (isMain) main();
else if (process.argv[1] !== undefined && /run-tests\.mjs$/i.test(process.argv[1])) {
  // Started as the script but the paths did not match: never a silent green.
  console.error('run-tests: started as a script but could not confirm it -- refusing to report green');
  process.exitCode = 2;
}
