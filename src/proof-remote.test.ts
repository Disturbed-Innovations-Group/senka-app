/**
 * The remote split judges the Linux test half, not the redundant typecheck that
 * heavy-proof starts beside it. The real typecheck still runs locally below.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a killed remote typecheck does not discard clean remote tests; local typecheck still runs', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-proof-remote-'));
  const profile = join(dir, 'profile');
  try {
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await mkdir(join(profile, '.claude', 'bin'), { recursive: true });
    await copyFile(join(import.meta.dirname, '..', 'scripts', 'proof.ps1'), join(dir, 'scripts', 'proof.ps1'));
    await writeFile(join(profile, '.claude', 'bin', 'heavy-proof.sh'), '# fixture: remote-run returns the measured output\n', 'utf8');
    await writeFile(join(profile, '.claude', 'bin', 'remote-run.ps1'), `
param(
  [string]$RepoDir,
  [switch]$Snapshot,
  [string]$CommandB64,
  [int]$TimeoutSec,
  [string]$ResultFile
)
Write-Output 'remote: machine fixture (LAN fixture), 1 s to reach it'
Write-Output '  pass 3482'
Write-Output '  fail 0'
Write-Output 'MQ-STEPS typecheck=137 tests=0 build=skipped'
[IO.File]::WriteAllText($ResultFile, (@{ stage = 'done'; exit = 1; signal = $null } | ConvertTo-Json -Compress))
Write-Output 'remote: exit 1 in 2 s'
exit 1
`, 'utf8');
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      scripts: {
        typecheck: `node -e "require('fs').writeFileSync('typechecked','yes')"`,
        test: 'node -e 0',
        'test:remote': 'node -e 0',
        'test:windows': 'node -e 0',
      },
    }), 'utf8');
    await writeFile(join(dir, 'README.md'), '# fixture\n', 'utf8');

    const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'development');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    git('add', '.');
    git('commit', '-qm', 'fixture');

    // PROOF_FULL: the merge queue's proof -- only it may use the reserve (the server, Fly).
    const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: profile, PROOF_TEST_SLOT_HELD: '1', PROOF_FULL: '1' };
    delete env['NODE_TEST_CONTEXT'];
    delete env['SENKA_PROOF_LOCK_HELD'];
    delete env['SENKA_PROOF_SPLIT'];
    const run = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'scripts', 'proof.ps1')], {
      cwd: dir,
      encoding: 'utf8',
      env,
      timeout: 240_000,
    });
    const out = `${run.stdout}\n${run.stderr}`;
    assert.equal(run.status, 0, out);
    assert.match(out, /remote typecheck exit 137 ignored/);
    assert.match(out, /OK\s+npm run test:remote on Fly \(3482 passed\)/);
    assert.match(out, /PROOF GREEN/);
    assert.equal(await readFile(join(dir, 'typechecked'), 'utf8'), 'yes', 'the local typecheck remains mandatory');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a whole-suite proof a session starts never reaches for the server or Fly, and a flaky rerun cannot hide a part that ran nowhere', { skip: process.platform !== 'win32' }, async () => {
  // The owner's rule (2026-11-20): checks from sessions stay on the computers
  // at home; the rented server and Fly are a reserve for the merge queue.
  const dir = await mkdtemp(join(tmpdir(), 'senka-proof-home-'));
  const profile = join(dir, 'profile');
  const called = join(profile, 'remote-run-was-called');
  const once = join(profile, 'w-failed-once');
  const pRan = join(profile, 'p-ran');
  try {
    const here = join(import.meta.dirname, '..');
    await mkdir(join(dir, 'scripts'), { recursive: true });
    await mkdir(join(dir, 'src'), { recursive: true });
    await mkdir(join(dir, 'config'), { recursive: true });
    await mkdir(join(profile, '.claude', 'bin'), { recursive: true });
    for (const f of ['proof.ps1', 'check.mjs', 'check-worker.mjs', 'check-reporter.mjs', 'run-tests.mjs', 'test-windows.ps1', 'failed-files-reporter.mjs', 'skipped-reporter.mjs']) await copyFile(join(here, 'scripts', f), join(dir, 'scripts', f));
    await copyFile(join(here, 'config', 'check-budget.json'), join(dir, 'config', 'check-budget.json'));
    // The fixture's own lists: w and p need Windows, w needs THIS computer, no skip is allowed.
    await writeFile(join(dir, 'scripts', 'windows-only-tests.txt'), 'src/p.test.ts\nsrc/w.test.ts\n', 'utf8');
    await writeFile(join(dir, 'scripts', 'pc-only-tests.txt'), 'src/w.test.ts\n', 'utf8');
    for (const f of ['windows-skips.txt', 'remote-skips.txt', 'solo-tests.txt']) await writeFile(join(dir, 'scripts', f), '# fixture\n', 'utf8');
    await writeFile(join(dir, 'src', 'a.test.ts'), "import { test } from 'node:test';\ntest('a', () => {});\n", 'utf8');
    await writeFile(join(dir, 'src', 'p.test.ts'), "import { test } from 'node:test';\nimport { writeFileSync } from 'node:fs';\ntest('p', () => { if (process.env.P_RAN) writeFileSync(process.env.P_RAN, ''); });\n", 'utf8');
    // Red the first time it runs with W_ONCE set, green after: a flaky test.
    await writeFile(join(dir, 'src', 'w.test.ts'), "import { test } from 'node:test';\nimport { existsSync, writeFileSync } from 'node:fs';\ntest('w', () => { const m = process.env.W_ONCE; if (m && !existsSync(m)) { writeFileSync(m, ''); throw new Error('red the first time'); } });\n", 'utf8');
    await writeFile(join(profile, '.claude', 'bin', 'heavy-proof.sh'), '# fixture\n', 'utf8');
    // A reserve that says it was used, and answers green.
    await writeFile(join(profile, '.claude', 'bin', 'remote-run.ps1'), `
param([string]$RepoDir, [switch]$Snapshot, [string]$CommandB64, [int]$TimeoutSec, [string]$ResultFile)
[IO.File]::WriteAllText('${called}', 'yes')
Write-Output 'remote: machine fixture (LAN fixture), 1 s to reach it'
Write-Output '  pass 1'
Write-Output '  fail 0'
Write-Output 'MQ-STEPS typecheck=0 tests=0 build=skipped'
[IO.File]::WriteAllText($ResultFile, (@{ stage = 'done'; exit = 0; signal = $null } | ConvertTo-Json -Compress))
exit 0
`, 'utf8');
    // The second PC's Windows side: green, or not answering.
    await writeFile(join(profile, '.claude', 'bin', 'win-run.ps1'), `
param([string]$RepoDir, [switch]$Snapshot, [string]$CommandB64, [int]$TimeoutSec, [string]$ResultFile)
if ($env:SECOND_PC -eq 'down') { Write-Output 'win-run: no worker answered'; exit 1 }
Write-Output '  pass 1'
Write-Output '  fail 0'
[IO.File]::WriteAllText($ResultFile, (@{ stage = 'done'; exit = 0 } | ConvertTo-Json -Compress))
exit 0
`, 'utf8');
    const run = 'node --test --test-concurrency=1 --experimental-strip-types --test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/failed-files-reporter.mjs --test-reporter-destination=stdout';
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      type: 'module',
      scripts: { typecheck: 'node -e 0', test: 'node -e 0', 'test:files': 'node scripts/check.mjs', 'test:rerun': run, 'test:remote': 'node -e 0', 'test:windows': 'node -e 0' },
    }), 'utf8');
    const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'development');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    git('add', '.');
    git('commit', '-qm', 'fixture');

    const proof = (extra: Record<string, string>): { code: number | null; out: string } => {
      // No computer is turned on in this private budget folder: the Linux half runs here.
      const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: profile, PROOF_TEST_SLOT_HELD: '1', SENKA_CHECK_DIR: join(profile, 'budget'), P_RAN: pRan };
      for (const k of ['NODE_TEST_CONTEXT', 'SENKA_PROOF_LOCK_HELD', 'SENKA_PROOF_SPLIT', 'SENKA_PROOF_SCOPE', 'PROOF_DEADLINE_UTC', 'PROOF_FULL', 'SENKA_TEST_WIN_REMOTE', 'SECOND_PC', 'W_ONCE']) delete env[k];
      Object.assign(env, extra);
      const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'scripts', 'proof.ps1')], { cwd: dir, encoding: 'utf8', env, timeout: 240_000 });
      return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
    };

    // A session: the Linux half through the split (here -- no computer is turned on), then the
    // Windows half the way the merge queue runs it: w here, p on the second PC.
    const session = proof({});
    assert.equal(session.code, 0, session.out);
    assert.match(session.out, /RUN\s+node scripts\/check\.mjs --all \(the whole suite: here and on the computers turned on at home, never the server or Fly\)/);
    assert.match(session.out, /check: the Windows half \(2 file\(s\)\)/);
    assert.match(session.out, /test-windows: the second PC ran the portable part green \(1 passed\)/);
    assert.match(session.out, /check: green -- 3 file\(s\)/);
    assert.doesNotMatch(session.out, /on the Fly heavy worker|test:remote on Fly/);
    assert.equal(existsSync(called), false, 'the reserve was not asked');
    // The whole suite ran, and the token says so.
    assert.ok((JSON.parse(await readFile(join(dir, '.proof-green'), 'utf8')) as { stages: string[] }).stages.includes('npm run test'));

    // The second PC does not answer and w is red once. The proof must not run w
    // again alone, see it pass, and call green a suite whose p ran nowhere.
    const hidden = proof({ SECOND_PC: 'down', W_ONCE: once });
    assert.equal(hidden.code, 1, hidden.out);
    assert.match(hidden.out, /not rerun here: the pc-only part is already red/);
    assert.match(hidden.out, /check: RED/);
    assert.doesNotMatch(hidden.out, /FLAKY|PROOF GREEN/);
    assert.equal(existsSync(pRan), false, 'p ran nowhere -- which is why this must stay red');

    // The same flaky w with the second PC answering: run again alone, green, and named as flaky.
    await rm(once, { force: true });
    const flaky = proof({ W_ONCE: once });
    assert.equal(flaky.code, 0, flaky.out);
    assert.match(flaky.out, /FLAKY: src\\w\.test\.ts -- failed in the full run, passed alone on rerun/);

    // The merge queue's proof may use its reserve.
    const merge = proof({ PROOF_FULL: '1' });
    assert.equal(merge.code, 0, merge.out);
    assert.match(merge.out, /OK\s+npm run test:remote on Fly \(1 passed\)/);
    assert.equal(await readFile(called, 'utf8'), 'yes', 'the merge queue\'s proof may use its reserve');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
