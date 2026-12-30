/**
 * The split suite (scripts/run-tests.mjs): `remote` on the Linux heavy worker,
 * `windows` on the PC. Together they must be the WHOLE suite -- nothing run
 * twice, nothing dropped -- and the Windows-only list must not rot.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error -- a plain .mjs script
import { allTests, windowsOnly, filesFor, skipsAllowed, unexpectedSkips, testTempBase, sweepStaleRuns, testEnv, pcOnly, pcSplit, parseArgs, soloTests, splitSolo } from '../scripts/run-tests.mjs';
import { mkdirSync, mkdtempSync, existsSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('the test process gets its own temp folder, outside %TEMP% on Windows (TODO -311)', () => {
  const win = join('C:\\Users\\KORISN~1\\AppData\\Local', 'Temp');
  assert.equal(testTempBase(win, 'win32'), join('C:\\Users\\KORISN~1\\AppData\\Local', 'senka-test-tmp'), 'beside %TEMP%, in its own (8.3) spelling');
  assert.equal(testTempBase('/tmp', 'linux'), join('/tmp', 'senka-test-tmp'));
  const env = testEnv({ PATH: 'p', TEMP: 'old' }, '/run/x', '/skips.json');
  assert.deepEqual([env.TEMP, env.TMP, env.TMPDIR, env.RUN_TESTS_SKIPS_FILE, env.PATH], ['/run/x', '/run/x', '/run/x', '/skips.json', 'p']);
  assert.equal('NODE_COMPILE_CACHE' in env, false, 'no behaviour switched on beyond the temp folder');
});

test('only run-* folders older than a day are swept; a live run and other folders are kept', () => {
  const base = mkdtempSync(join(tmpdir(), 'run-tests-sweep-'));
  const old = join(base, 'run-1-old');
  const live = join(base, 'run-2-live');
  const other = join(base, 'keep-me');
  for (const d of [old, live, other]) mkdirSync(d);
  writeFileSync(join(old, 'f.txt'), 'x');
  const now = Date.now();
  const twoDays = (now - 2 * 24 * 3600_000) / 1000;
  utimesSync(old, twoDays, twoDays);
  utimesSync(other, twoDays, twoDays);
  const r = sweepStaleRuns(base, now);
  assert.deepEqual(r.removed, ['run-1-old']);
  assert.deepEqual(r.failed, []);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(live), true, 'a run still going is never swept');
  assert.equal(existsSync(other), true, 'only run-* folders are ours');
  assert.deepEqual(sweepStaleRuns(join(base, 'missing')), { removed: [], failed: [] }, 'no base yet: nothing to do, no error');
  const notDir = join(base, 'a-file');
  writeFileSync(notDir, 'x');
  assert.equal(sweepStaleRuns(notDir).failed.length, 1, 'a base that cannot be listed is said, not read as empty');
});

test('remote and windows together are exactly the whole suite, with no file in both', () => {
  const all: string[] = allTests();
  const listed: string[] = windowsOnly();
  const remote = filesFor('remote', all, listed);
  const win = filesFor('windows', all, listed);
  assert.ok('files' in remote && 'files' in win, JSON.stringify({ remote, win }));
  const both = [...remote.files, ...win.files].sort();
  assert.deepEqual(both, all, 'every test file runs in exactly one place');
  assert.equal(new Set(both).size, both.length, 'no file runs twice');
  assert.ok(remote.files.length > all.length / 2, 'most of the suite runs remotely');
});

test('a listed file that does not exist is an error, not a silently smaller run', () => {
  const r = filesFor('remote', ['src/a.test.ts'], ['src/gone.test.ts']);
  assert.ok('error' in r);
  assert.match(r.error, /gone\.test\.ts/);
});

test('--pc and --not-pc together are exactly the Windows half, with no file in both', () => {
  const win = filesFor('windows', allTests(), windowsOnly());
  assert.ok('files' in win);
  const pcList: string[] = pcOnly();
  const pc = pcSplit(win, 'pc', pcList);
  const rest = pcSplit(win, 'not-pc', pcList);
  assert.ok('files' in pc && 'files' in rest, JSON.stringify({ pc, rest }));
  const both = [...pc.files, ...rest.files].sort();
  assert.deepEqual(both, win.files, 'every Windows-only file runs in exactly one place');
  assert.equal(new Set(both).size, both.length, 'no file runs twice');
  assert.equal(pc.files.length, new Set(pcList).size, 'every pc-only line is a Windows-only file');
});

// The second PC runs the --not-pc half, and only its skips are guarded: a test
// that RETURNS early when this PC's environment is missing (a key, a tool, a
// file under the home folder, an 8.3 name) passes there and runs nowhere.
// So an environment-gated early return in a --not-pc file must be read and
// named here with why it is fine there -- or the file goes to pc-only-tests.txt.
const ENV_RETURN_READ = new Map([
  ['src/agy-gate-media.test.ts', 'returns when the volume makes no 8.3 names; the second PC makes them (measured 2026-10-15: C:\\Users\\KORISN~1 exists there), so the full branch runs'],
  ['src/browser.test.ts', 'line 174 returns when the test server is already started -- a lazy init, not an environment gate'],
]);
const ENV_WORDS = /process\.env|existsSync|homedir|USERPROFILE|APPDATA|LOCALAPPDATA|which|where\.exe|ffmpeg|\.claude|Obsidian|vault|secrets|short|undefined/i;

test('a --not-pc file that returns early on a missing environment has been read', async () => {
  const { readFile } = await import('node:fs/promises');
  const win = filesFor('windows', allTests(), windowsOnly());
  assert.ok('files' in win);
  const rest = pcSplit(win, 'not-pc', pcOnly());
  assert.ok('files' in rest);
  const unread: string[] = [];
  for (const f of rest.files as string[]) {
    const lines = (await readFile(new URL(`../${f}`, import.meta.url), 'utf8')).split(/\r?\n/);
    lines.forEach((l, i) => {
      const m = /^\s*if\s*\((.*)\)\s*(\{|return\b)/.exec(l);
      if (!m || !ENV_WORDS.test(m[1] ?? '')) return;
      const window = [l, ...lines.slice(i + 1, i + 4)];
      // A bare return ends the test; `return <value>` is a helper's answer (a
      // stub model), and a t.skip() before the return is seen by the skip guard.
      const bare = window.some((w) => /(^|[\s{;])return\s*(;|\}|$)/.test(w.replace(/^\s*if\s*\(.*?\)\s*/, ' ')));
      const skipped = window.some((w) => /\bskip\s*\(/.test(w));
      if (bare && !skipped && !ENV_RETURN_READ.has(f)) unread.push(`${f}:${i + 1}: ${l.trim()}`);
    });
  }
  assert.deepEqual(unread, [], 'read each one: if the second PC lacks what it checks, move the file to scripts/pc-only-tests.txt; otherwise add it to ENV_RETURN_READ with why');
});

test('a pc-only line outside the Windows half, or unknown arguments, are errors', () => {
  const pick = { files: ['src/a.test.ts', 'src/b.test.ts'] };
  const stray = pcSplit(pick, 'pc', ['src/a.test.ts', 'src/gone.test.ts']);
  assert.ok('error' in stray && /gone\.test\.ts/.test(stray.error));
  assert.deepEqual(pcSplit(pick, null, ['src/zz.test.ts']), pick, 'no part: the whole half, the list is not read');
  assert.deepEqual(parseArgs(['windows']), { mode: 'windows', part: null });
  assert.deepEqual(parseArgs(['windows', '--pc']), { mode: 'windows', part: 'pc' });
  assert.deepEqual(parseArgs(['windows', '--not-pc']), { mode: 'windows', part: 'not-pc' });
  assert.ok(parseArgs(['remote', '--pc']).error, '--pc only splits the Windows half');
  assert.ok(parseArgs(['windows', '--pc', 'x']).error, 'nothing after the part');
  assert.ok(parseArgs(['windows', '--only', 'src/a.test.ts']).error);
});

test('an unknown mode is an error', () => {
  const r = filesFor('everything', ['src/a.test.ts'], []);
  assert.ok('error' in r);
});

test('solo files run alone first and are not also in the concurrent run (TODO -352)', () => {
  const all = ['src/a.test.ts', 'src/b.test.ts', 'src/bash-timeout.test.ts'];
  const r = splitSolo(all, ['src/bash-timeout.test.ts'], all);
  assert.ok(!('error' in r));
  assert.deepEqual(r.solo, ['src/bash-timeout.test.ts']);
  assert.deepEqual(r.rest, ['src/a.test.ts', 'src/b.test.ts']);
  // A Windows-only solo file is simply not in the remote mode's files: nothing to run alone there.
  const remote = splitSolo(['src/a.test.ts'], ['src/bash-timeout.test.ts'], all);
  assert.ok(!('error' in remote));
  assert.deepEqual(remote.solo, []);
});

test('a solo file that is not a test file is an error, not a test that runs nowhere', () => {
  const r = splitSolo(['src/a.test.ts'], ['src/gone.test.ts'], ['src/a.test.ts']);
  assert.ok('error' in r);
  assert.match(r.error, /gone\.test\.ts/);
});

test('the real solo list names only test files, and bash-timeout is on it', () => {
  const listed = soloTests();
  assert.ok(listed.includes('src/bash-timeout.test.ts'));
  const r = splitSolo(allTests(), listed, allTests());
  assert.ok(!('error' in r), 'error' in r ? r.error : '');
});

test('a Linux skip the allowed list does not name is reported, a named one is not', () => {
  const skips = [
    { file: 'src/a.test.ts', name: 'needs DPAPI', reason: '' },
    { file: 'src/a.test.ts', name: 'needs DPAPI', reason: '' },
    { file: 'src/live.test.ts', name: 'live cloud', reason: 'no key' },
  ];
  assert.deepEqual(unexpectedSkips(skips, ['src/live.test.ts :: live cloud']), ['src/a.test.ts :: needs DPAPI']);
  assert.deepEqual(unexpectedSkips([], []), []);
});

test('every allowed Linux skip names a file that runs remotely -- the list cannot name what is gone or Windows-only', () => {
  const all = new Set<string>(allTests());
  const win = new Set<string>(windowsOnly());
  for (const line of skipsAllowed('remote') as string[]) {
    const file = line.split(' :: ')[0] ?? '';
    assert.ok(line.includes(' :: '), `not "<file> :: <name>": ${line}`);
    assert.ok(all.has(file), `remote-skips.txt names a file that is not a test: ${line}`);
    assert.ok(!win.has(file), `remote-skips.txt names a Windows-only file (it never runs remotely): ${line}`);
  }
  for (const line of skipsAllowed('windows') as string[]) {
    const file = line.split(' :: ')[0] ?? '';
    assert.ok(win.has(file), `windows-skips.txt names a file the PC does not run: ${line}`);
  }
});

// The skip guard sees only tests that DECLARE a skip. A test registered only on
// Windows (`if (process.platform === 'win32') test(...)`) or one that returns
// early on Linux passes there and runs nowhere -- discovery.test.ts did exactly
// that. So a remote file may mention the platform only after being read: the
// files below were, on 2026-10-09, and use it to pick a command, not to gate.
const PLATFORM_READ = new Map([
  ['src/cloud-schedules.test.ts', 'picks the shell command per platform; every test runs on both'],
  ['src/check.test.ts', "names 'win32' and 'linux' as keys of what earlier checks took per platform; every test runs on both"],
  ['src/run-tests.test.ts', 'this guard: the words are in its own comment and pattern'],
  ['src/preview-serve.test.ts', 'stops its test servers with taskkill or a process-group kill per platform; every test runs on both'],
  ['src/accounts.test.ts', "passes platform 'win32' to read a Windows-shaped fixture home; every test runs on both"],
  ['src/git-bin.test.ts', "passes platform 'win32' to resolve Windows-shaped paths with path.win32; every test runs on both"],
  ['src/voice-chatgpt.test.ts', "passes platform 'win32' to list the screen tools beside the voice's own; every test runs on both"],
  ['src/availability-service.test.ts', 'one test picks a process-group kill (POSIX) or a plain kill (Windows); every test runs on both'],
  ['src/bash-timeout.test.ts', 'reads /proc on Linux so an unreaped zombie counts as dead; every test runs on both'],
  ['src/http2-daemon.test.ts', "passes platform 'win32' to effectiveRemote with a stub lookup; every test runs on both"],
  ['src/keys-keyfile.test.ts', 'skips only its two permission-bit tests on Windows; the rest runs on both, and Linux is where the 0600 checks count'],
  ['src/outside-paths.test.ts', 'spells its made-up folders per platform (a C: drive or /srv); every test runs on both'],
  ['src/secret-fence.test.ts', 'adds case and Git Bash spelling assertions on Windows, and makes a junction there (a symlink elsewhere), inside tests that run on both; nothing is gated'],
  ['src/repo-request.test.ts', 'adds the drive-letter and case spellings to the one-key test on Windows; every test runs on both'],
  ['src/app-boot-mode.test.ts', "hands main.js a stand-in process with platform 'win32' inside a vm; every test runs on both"],
  ['src/restart-hold.test.ts', 'the proof-exit test stands in a bash function for PowerShell off Windows; every test runs on both'],
  ['src/colleague-sessions.test.ts', 'adds the upper-case spelling of an id where the disk takes it for the same file; every test runs on both'],
  ['src/cloud-sign-in.test.ts', 'the live-daemon test names a key file on Linux, where the key store needs one; every test runs on both'],
]);

test('a remotely-run test file that mentions the platform has been read for a hidden Windows-only test', async () => {
  const { readFile } = await import('node:fs/promises');
  const listed: string[] = windowsOnly();
  const remote = filesFor('remote', allTests(), listed);
  assert.ok('files' in remote);
  const unread: string[] = [];
  for (const f of remote.files as string[]) {
    const text = await readFile(new URL(`../${f}`, import.meta.url), 'utf8');
    if (/process\.platform|['"`]win32['"`]/.test(text) && !PLATFORM_READ.has(f)) unread.push(f);
  }
  assert.deepEqual(unread, [], 'read each one: a Windows-only test inside goes to windows-only-tests.txt (whole file), otherwise add it to PLATFORM_READ with why');
});

test('package.json runs the split through this script', async () => {
  const { readFile } = await import('node:fs/promises');
  const { join, dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const pkg = JSON.parse(await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['test:remote'], 'node scripts/run-tests.mjs remote');
  assert.equal(pkg.scripts['test:windows'], 'node scripts/run-tests.mjs windows');
  // The proof runs the Windows half through the second PC; the worker itself runs plain test:windows.
  assert.equal(pkg.scripts['test:windows:split'], 'powershell -NoProfile -ExecutionPolicy Bypass -File scripts/test-windows.ps1');
  assert.match(pkg.engines.node, />=24/, 'the remote worker reads engines.node to pick Node 24');
});
