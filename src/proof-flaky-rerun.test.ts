/**
 * scripts/proof.ps1 re-runs ONLY the failed test files once, alone; green there is
 * a pass that names them ("FLAKY:"), red stays red (owner's choice 2026-10-07,
 * TODO -291: the full suite had 1-3 failures per run in a different file each time,
 * 1 green run in 11). Real proof.ps1 and reporter, run on throwaway repositories.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const here = join(import.meta.dirname, '..');

const REPORTERS = '--test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/failed-files-reporter.mjs --test-reporter-destination=stdout';

async function fixture(tests: Record<string, string>, rerun = `node --test --test-concurrency=1 ${REPORTERS}`): Promise<{ dir: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-flaky-'));
  await mkdir(join(dir, 'scripts'));
  await mkdir(join(dir, 't'));
  await copyFile(join(here, 'scripts', 'proof.ps1'), join(dir, 'scripts', 'proof.ps1'));
  await copyFile(join(here, 'scripts', 'failed-files-reporter.mjs'), join(dir, 'scripts', 'failed-files-reporter.mjs'));
  const testScript = `node --test --test-concurrency=2 ${REPORTERS} "t/*.test.mjs"`;
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { typecheck: 'node -e 0', test: testScript, 'test:rerun': rerun } }), 'utf8');
  for (const [name, body] of Object.entries(tests)) await writeFile(join(dir, 't', name), body, 'utf8');
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('add', '-A');
  git('commit', '-qm', 'base');
  return { dir, done: () => rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }) };
}

// The machine's hook proof -- the one the merge orchestrator runs on Senka (it has a
// tsconfig) -- carries the same rerun; absent on a machine without it, so skipped there.
const hookProof = join(homedir(), '.claude', 'hooks', 'proof.ps1');

function proof(dir: string, script = join(dir, 'scripts', 'proof.ps1'), extra: string[] = []): { code: number | null; out: string } {
  // Without this the fixture's own `node --test` sees it runs inside a test and
  // skips every file ("run() is being called recursively") -- a vacuous green.
  const env: NodeJS.ProcessEnv = { ...process.env, PROOF_TEST_SLOT_HELD: '1' };
  delete env['NODE_TEST_CONTEXT'];
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...extra], {
    cwd: dir,
    encoding: 'utf8',
    env,
    timeout: 240_000,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const pass = `import { test } from 'node:test';\ntest('fine', () => {});\n`;
// Fails the first time it runs in this folder, passes after: a flake.
const flaky = (marker: string) =>
  `import { test } from 'node:test';\nimport { existsSync, writeFileSync } from 'node:fs';\n` +
  `test('flaky', () => { const m = ${JSON.stringify(marker)}; if (!existsSync(m)) { writeFileSync(m, 'x'); throw new Error('first run fails'); } });\n`;
const broken = `import { test } from 'node:test';\ntest('always red', () => { throw new Error('real failure'); });\n`;

test('a file that fails in the full run and passes alone is a pass that NAMES it', { skip: process.platform !== 'win32' }, async () => {
  const marker = join(tmpdir(), `senka-flaky-marker-${process.pid}-${Date.now()}`);
  const f = await fixture({ 'ok.test.mjs': pass, 'flaky.test.mjs': flaky(marker) });
  try {
    const r = proof(f.dir);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /FLAKY: t[\\/]flaky\.test\.mjs/);
    assert.match(r.out, /has been flaky 1 time\(s\)/, 'the flake is counted across runs');
    assert.match(r.out, /PROOF GREEN/);
  } finally {
    await rm(marker, { force: true });
    await f.done();
  }
});

test('a file that fails again alone keeps the proof red', { skip: process.platform !== 'win32' }, async () => {
  const f = await fixture({ 'ok.test.mjs': pass, 'broken.test.mjs': broken });
  try {
    const r = proof(f.dir);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /rerun is red too/);
    assert.doesNotMatch(r.out, /FLAKY:/);
  } finally {
    await f.done();
  }
});

const hookSkip = process.platform !== 'win32' || !existsSync(hookProof);

test('the merge proof (hook) re-runs a flake alone and passes it, named', { skip: hookSkip }, async () => {
  const marker = join(tmpdir(), `senka-flaky-hook-${process.pid}-${Date.now()}`);
  const f = await fixture({ 'ok.test.mjs': pass, 'flaky.test.mjs': flaky(marker) });
  try {
    const r = proof(f.dir, hookProof, ['-RepoDir', f.dir]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /FLAKY: t[\\/]flaky\.test\.mjs/);
  } finally {
    await rm(marker, { force: true });
    await f.done();
  }
});

test('the merge proof (hook) keeps a real failure red', { skip: hookSkip }, async () => {
  const f = await fixture({ 'ok.test.mjs': pass, 'broken.test.mjs': broken });
  try {
    const r = proof(f.dir, hookProof, ['-RepoDir', f.dir]);
    assert.equal(r.code, 4, r.out);
    assert.match(r.out, /rerun is red too/);
    assert.doesNotMatch(r.out, /FLAKY:/);
  } finally {
    await f.done();
  }
});

test('a rerun that exits 0 but ran no tests is never called flaky (both proofs)', { skip: process.platform !== 'win32' }, async () => {
  const marker = join(tmpdir(), `senka-flaky-empty-${process.pid}-${Date.now()}`);
  // test:rerun that "succeeds" without running anything.
  const f = await fixture({ 'ok.test.mjs': pass, 'flaky.test.mjs': flaky(marker) }, 'node -e 0');
  try {
    const own = proof(f.dir);
    assert.notEqual(own.code, 0, own.out);
    assert.match(own.out, /ran no tests or left no record/);
    if (!hookSkip) {
      await rm(marker, { force: true });
      const hook = proof(f.dir, hookProof, ['-RepoDir', f.dir]);
      assert.equal(hook.code, 4, hook.out);
      assert.match(hook.out, /ran no tests or left no record/);
    }
  } finally {
    await rm(marker, { force: true });
    await f.done();
  }
});

test('a failing test marked todo is not a failed file; a real failure beside it is', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-reporter-'));
  const out = join(dir, 'failed.json');
  try {
    await writeFile(join(dir, 'later.test.mjs'), `import { test } from 'node:test';\ntest('later', { todo: 'deferred' }, () => { throw new Error('x'); });\ntest('fine', () => {});\n`, 'utf8');
    await writeFile(join(dir, 'broken.test.mjs'), broken, 'utf8');
    const env: NodeJS.ProcessEnv = { ...process.env, PROOF_TEST_FAILURES_FILE: out };
    delete env['NODE_TEST_CONTEXT'];
    const reporter = pathToFileURL(join(here, 'scripts', 'failed-files-reporter.mjs')).href;
    spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, '--test-reporter-destination=stdout', 'later.test.mjs', 'broken.test.mjs'], { cwd: dir, env, encoding: 'utf8' });
    const seen = JSON.parse(await readFile(out, 'utf8')) as { files: string[]; pass: number; fail: number };
    assert.deepEqual(seen.files.map((f) => basename(f)), ['broken.test.mjs']);
    assert.deepEqual({ pass: seen.pass, fail: seen.fail }, { pass: 1, fail: 1 });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('more than 5 failing files is never called flaky -- no rerun', { skip: process.platform !== 'win32' }, async () => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 6; i++) files[`b${i}.test.mjs`] = broken;
  const f = await fixture(files);
  try {
    const r = proof(f.dir);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /6 files failed -- too many to call flaky/);
    assert.doesNotMatch(r.out, /RUN\s+rerun/);
  } finally {
    await f.done();
  }
});
