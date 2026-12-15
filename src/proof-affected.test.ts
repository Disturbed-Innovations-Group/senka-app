/**
 * The fast proof behind `done` (SENKA_PROOF_SCOPE=affected): the real
 * scripts/proof.ps1 and scripts/affected-tests.mjs on a throwaway repository,
 * where an UNRELATED test is red on purpose. Fast runs only what the change
 * can reach and says it was not the whole suite; without the variable the
 * whole suite runs and the red test is found -- that is the merge queue's run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = join(import.meta.dirname, '..');
const REPORTERS = '--test-reporter=spec --test-reporter-destination=stdout --test-reporter=./scripts/failed-files-reporter.mjs --test-reporter-destination=stdout';

function proof(dir: string, scope: string | null, budget?: Readonly<Record<string, string>>, who: Readonly<Record<string, string>> = {}): { code: number | null; out: string } {
  // Without this the fixture's own `node --test` sees it runs inside a test and skips every file.
  // PROOF_TEST_SLOT_HELD keeps the fixture out of this computer's check budget;
  // `budget` puts it into a private one instead (SENKA_CHECK_DIR, SENKA_CHECK_POOL).
  const env: NodeJS.ProcessEnv = { ...process.env, ...(budget ?? { PROOF_TEST_SLOT_HELD: '1' }) };
  if (budget !== undefined) for (const k of ['PROOF_TEST_SLOT_HELD', 'VITEST', 'SENKA_PROOF_LOCK_WAIT_SEC', 'SENKA_CHECK_THREADS']) delete env[k];
  // A session's proof unless `who` says otherwise: this suite itself may be running inside the merge queue's.
  for (const k of ['NODE_TEST_CONTEXT', 'SENKA_PROOF_SCOPE', 'PROOF_DEADLINE_UTC', 'PROOF_FULL']) delete env[k];
  Object.assign(env, who);
  if (scope !== null) env['SENKA_PROOF_SCOPE'] = scope;
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'scripts', 'proof.ps1')], { cwd: dir, encoding: 'utf8', env, timeout: 240_000 });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

test('the fast proof runs only the tests the change reaches; the whole suite still finds the unrelated red one', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-affected-'));
  try {
    await mkdir(join(dir, 'scripts'));
    await mkdir(join(dir, 'src'));
    for (const f of ['proof.ps1', 'affected-tests.mjs', 'failed-files-reporter.mjs']) await copyFile(join(here, 'scripts', f), join(dir, 'scripts', f));
    const run = `node --test --test-concurrency=2 --experimental-strip-types ${REPORTERS}`;
    await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { typecheck: 'node -e 0', test: `${run} "src/*.test.ts"`, 'test:files': run, 'test:rerun': run } }), 'utf8');
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await writeFile(join(dir, 'src', 'a.test.ts'), "import { test } from 'node:test';\nimport { a } from './a.ts';\ntest('a', () => { if (a !== 2) throw new Error('a is ' + a); });\n", 'utf8');
    await writeFile(join(dir, 'src', 'b.test.ts'), "import { test } from 'node:test';\ntest('unrelated, red on purpose', () => { throw new Error('b is broken'); });\n", 'utf8');
    const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'development');
    git('config', 'user.email', 't@t');
    git('config', 'user.name', 't');
    git('add', '-A');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'wip/x');
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');

    const fast = proof(dir, 'affected');
    assert.equal(fast.code, 0, fast.out);
    assert.match(fast.out, /FAST\s+1 test file\(s\) reach this change/);
    assert.doesNotMatch(fast.out, /b is broken/, 'the unrelated red test did not run');
    const token = JSON.parse(await readFile(join(dir, '.proof-green'), 'utf8')) as { stages: string[] };
    assert.ok(token.stages.includes('npm run test:affected (1 files)'), JSON.stringify(token.stages));
    assert.ok(!token.stages.includes('npm run test'), 'never marked as the full suite (proof-reuse.ts tokenIsFull)');

    const full = proof(dir, null);
    assert.equal(full.code, 1, 'the whole suite -- the merge queue run -- finds it');
    assert.match(full.out, /b is broken/);

    // A change no test reaches: the tests are skipped, and that is said.
    git('checkout', '-q', '--', 'src/a.ts');
    await writeFile(join(dir, 'NOTES.md'), '# notes\n', 'utf8');
    const none = proof(dir, 'affected');
    assert.equal(none.code, 0, none.out);
    assert.match(none.out, /SKIP\s+tests: no test reaches the 1 changed file/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** A throwaway repository on wip/x over development, with one green test and the given typecheck script. */
async function fixture(dir: string, typecheck: string, extraScripts: readonly string[] = []): Promise<(...a: string[]) => unknown> {
  await mkdir(join(dir, 'scripts'));
  await mkdir(join(dir, 'src'));
  for (const f of ['proof.ps1', 'affected-tests.mjs', 'failed-files-reporter.mjs', ...extraScripts]) await copyFile(join(here, 'scripts', f), join(dir, 'scripts', f));
  if (extraScripts.includes('check-budget.ps1')) {
    // The budget's defaults live beside the scripts folder.
    await mkdir(join(dir, 'config'));
    await copyFile(join(here, 'config', 'check-budget.json'), join(dir, 'config', 'check-budget.json'));
  }
  const run = `node --test --test-concurrency=2 --experimental-strip-types ${REPORTERS}`;
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', scripts: { typecheck, test: `${run} "src/*.test.ts"`, 'test:files': run, 'test:rerun': run } }), 'utf8');
  await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 2;\n', 'utf8');
  await writeFile(join(dir, 'src', 'a.test.ts'), "import { test } from 'node:test';\nimport { a } from './a.ts';\ntest('a', () => { if (a !== 2) throw new Error('a is ' + a); });\n", 'utf8');
  // A second, unrelated test: with one file a change to a.ts reaches the whole suite, and the whole suite runs.
  await writeFile(join(dir, 'src', 'b.test.ts'), "import { test } from 'node:test';\ntest('b', () => {});\n", 'utf8');
  const git = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'development');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('checkout', '-qb', 'wip/x');
  return git;
}

test('the fast proof typechecks only a change the typecheck can see; a session that changed nothing pays for neither stage', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-affected-types-'));
  try {
    // A typecheck that is RED whenever it runs: green below means it did not run.
    const git = await fixture(dir, 'node -e "process.exit(1)"');
    const stages = async (): Promise<string[]> => (JSON.parse(await readFile(join(dir, '.proof-green'), 'utf8')) as { stages: string[] }).stages;

    // Nothing changed against the integration branch: neither stage runs, and the token says so.
    const same = proof(dir, 'affected');
    assert.equal(same.code, 0, same.out);
    assert.match(same.out, /SKIP\s+typecheck: no file changed against the integration branch/);
    assert.deepEqual((await stages()).slice(0, 2), ['typecheck: not needed (no file changed against the integration branch)', 'tests: none affected (no file changed against the integration branch)']);

    // Only a file the typecheck never reads changed: still not run.
    await writeFile(join(dir, 'NOTES.md'), '# notes\n', 'utf8');
    const notes = proof(dir, 'affected');
    assert.equal(notes.code, 0, notes.out);
    assert.ok((await stages()).includes('typecheck: not needed (none of the 1 changed file(s) is TypeScript)'), JSON.stringify(await stages()));
    assert.ok(!(await stages()).includes('npm run typecheck'), 'never recorded as a typecheck that ran');

    // The merge queue's proof (it names its deadline) always typechecks, even if a fast scope leaked into it...
    const merge = proof(dir, 'affected', undefined, { PROOF_DEADLINE_UTC: new Date(Date.now() + 3_600_000).toISOString() });
    assert.equal(merge.code, 1, merge.out);
    assert.match(merge.out, /npm run typecheck exited 1/);
    // ...and a proof asked for in full is never the fast one.
    const forced = proof(dir, 'affected', undefined, { PROOF_FULL: '1' });
    assert.equal(forced.code, 1, forced.out);
    assert.doesNotMatch(forced.out, /SKIP\s+(typecheck|tests)|FAST\s/);

    // A TypeScript file changed: the typecheck runs -- and here it is red.
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 2; // touched\n', 'utf8');
    const typed = proof(dir, 'affected');
    assert.equal(typed.code, 1, typed.out);
    assert.match(typed.out, /npm run typecheck exited 1/);

    // The whole suite always typechecks, changed or not.
    git('checkout', '-q', '--', 'src/a.ts');
    const full = proof(dir, null);
    assert.equal(full.code, 1, full.out);
    assert.match(full.out, /npm run typecheck exited 1/);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a fast proof takes ONE place in the check budget for its typecheck and its tests; no room is a red that ran nothing', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-affected-budget-'));
  // Outside the repository: a file in it would be part of the change.
  const state = await mkdtemp(join(tmpdir(), 'senka-affected-budget-state-'));
  const budget = { SENKA_CHECK_DIR: state, SENKA_CHECK_POOL: `senka-proof-test-${process.pid}`, SENKA_CHECK_WAIT_SEC: '3' };
  let holder: ReturnType<typeof spawn> | undefined;
  try {
    const git = await fixture(dir, 'node -e 0', ['check-budget.ps1']);
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 2; // touched\n', 'utf8');

    const ok = proof(dir, 'affected', budget);
    assert.equal(ok.code, 0, ok.out);
    // One take for both stages: a small check (one test file) asks for two threads.
    assert.equal(ok.out.match(/check-budget: 2 of \d+ thread\(s\) taken/g)?.length, 1, ok.out);
    const events = (await readFile(join(state, 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(events.length, 1);
    assert.deepEqual([events[0]?.['kind'], events[0]?.['scope'], events[0]?.['files'], events[0]?.['ok'], events[0]?.['threads']], ['check', 'fast', 1, true, 2]);

    // The same code again: nothing runs, whatever the folder's git state -- here it was committed in between.
    git('add', '-A');
    git('commit', '-qm', 'touched');
    const same = proof(dir, 'affected', budget);
    assert.equal(same.code, 0, same.out);
    assert.match(same.out, /SAME\s+exactly this code already passed/);
    assert.doesNotMatch(same.out, /RUN\s+npm run|thread\(s\) taken/);
    const token = JSON.parse(await readFile(join(dir, '.proof-green'), 'utf8')) as { stages: string[] };
    assert.ok(!token.stages.includes('npm run test'), 'the token never says the suite ran in this proof');
    // A merge's proof runs whole, remembered or not.
    const merge = proof(dir, 'affected', budget, { PROOF_FULL: '1', SENKA_PROOF_SPLIT: '0' });
    assert.equal(merge.code, 0, merge.out);
    assert.match(merge.out, /RUN\s+npm run typecheck/);
    // One changed letter is new code.
    await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 2; // touched!\n', 'utf8');

    // Another check holds the whole budget: this proof does not start a single stage.
    const file = join(state, 'hold.ps1');
    await writeFile(file, `. '${join(here, 'scripts', 'check-budget.ps1')}'\n$t = Enter-CheckBudget -Threads 0 -NoCap -What 'holder'\nWrite-Host "HELD $script:CheckBudgetOutcome"\nStart-Sleep -Seconds 900\n`, 'utf8');
    const env: NodeJS.ProcessEnv = { ...process.env, ...budget };
    for (const k of ['NODE_TEST_CONTEXT', 'PROOF_TEST_SLOT_HELD', 'VITEST', 'PROOF_DEADLINE_UTC']) delete env[k];
    holder = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let said = '';
    holder.stdout?.on('data', (d: Buffer) => (said += d.toString()));
    for (let i = 0; i < 600 && !/HELD acquired/.test(said); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(said, /HELD acquired/, `the holder did not take the budget: ${said}`);

    const none = proof(dir, 'affected', budget);
    assert.equal(none.code, 75, none.out); // not 1: nothing was found wrong
    const mergeNone = proof(dir, 'affected', budget, { PROOF_FULL: '1', SENKA_PROOF_SPLIT: '0' });
    assert.equal(mergeNone.code, 75, mergeNone.out);
    assert.doesNotMatch(mergeNone.out, /RUN\s+npm run typecheck/, "a merge's proof does not run outside the line either");
    assert.match(none.out, /no room in this computer's check budget/);
    assert.doesNotMatch(none.out, /RUN\s+npm run typecheck/, 'nothing ran outside the budget');
    await assert.rejects(readFile(join(dir, '.proof-green'), 'utf8'), 'no token for a proof that did not run');

    // The holder dies: its threads come back and the same proof is green.
    spawnSync('taskkill', ['/T', '/F', '/PID', String(holder.pid)], { stdio: 'ignore' });
    const again = proof(dir, 'affected', budget);
    assert.equal(again.code, 0, again.out);
  } finally {
    if (holder?.pid !== undefined) spawnSync('taskkill', ['/T', '/F', '/PID', String(holder.pid)], { stdio: 'ignore' });
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
