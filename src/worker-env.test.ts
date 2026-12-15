/**
 * A worker's own commands do not inherit the daemon's SENKA_REAL_CLI.
 *
 * run-daemon.ps1 sets SENKA_REAL_CLI=1 so the daemon may start the
 * subscription CLIs. Inherited by a worker's `npm test`, it switched on the
 * tests that call the REAL Codex: on 2026-10-01, with that quota spent, every
 * proof run from a Senka session failed on tiers.test.ts and blocked the commit
 * eight times in an hour, while the same proof run from a terminal passed.
 *
 * Measured by running the actual paths with the variable set in THIS process,
 * the way the daemon has it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, copyFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runProcess, workerEnv } from './proc.ts';
import { runProof, lockWaitSec, proofBudgetEnv } from './proof.ts';
import { mergeWithMq } from './jobq.ts';

/** Run `fn` with SENKA_REAL_CLI=1 in this process, as the live daemon has it. */
async function asDaemon<T>(fn: () => Promise<T>): Promise<T> {
  const before = process.env['SENKA_REAL_CLI'];
  process.env['SENKA_REAL_CLI'] = '1';
  try {
    return await fn();
  } finally {
    if (before === undefined) delete process.env['SENKA_REAL_CLI'];
    else process.env['SENKA_REAL_CLI'] = before;
  }
}

const PRINT = `console.log('real=' + (process.env.SENKA_REAL_CLI ?? 'unset'))`;

test('workerEnv drops SENKA_REAL_CLI and keeps everything else', async () => {
  await asDaemon(async () => {
    const env = workerEnv({ EXTRA: 'x' });
    assert.equal(env['SENKA_REAL_CLI'], undefined);
    assert.equal(env['EXTRA'], 'x');
    assert.equal(env['PATH'] ?? env['Path'], process.env['PATH'] ?? process.env['Path'], 'the rest is passed through');
    assert.equal(process.env['SENKA_REAL_CLI'], '1', "the daemon's own copy is untouched");
  });
});

test("a worker's command (the bash/powershell path) does not see SENKA_REAL_CLI", async () => {
  const r = await asDaemon(() => runProcess(process.execPath, ['-e', PRINT]));
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /real=unset/);
});

test("the daemon's proof gate runs the suite without SENKA_REAL_CLI", async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-worker-env-'));
  // A "suite" that fails exactly when the switch leaks, the way tiers.test.ts did.
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ scripts: { test: `node -e "process.exit(process.env.SENKA_REAL_CLI ? 7 : 0)"` } }),
    'utf8',
  );
  const r = await asDaemon(() => runProof({ workDir: dir, timeoutMs: 240_000 }));
  assert.equal(r.kind, 'pass', JSON.stringify(r));
});

/**
 * The merge path too: mq.ps1 runs the orchestrator, and the orchestrator runs
 * the suite on the merged tree. On 2026-10-05 the panel's merge of
 * fix/pinned-user-message into main failed twice with exit 30 -- the inherited
 * switch ran the real-Codex test in tiers.test.ts inside that proof.
 */
test('mq.ps1, started for a merge, does not see SENKA_REAL_CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mq-env-'));
  // A stand-in mq.ps1 that fails exactly when the switch leaks.
  const fake = join(dir, 'mq.ps1');
  await writeFile(fake, `if ($env:SENKA_REAL_CLI) { Write-Output 'real=leaked'; exit 7 }\nWrite-Output 'real=unset'\nexit 0\n`, 'utf8');
  const r = await asDaemon(() => mergeWithMq(fake, dir, 'fix/x', 'main', 240_000));
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.match(r.output, /real=unset/);
});

/**
 * The class, not one more instance: once the daemon seals the switch, a child
 * started with NO env option at all -- the spawn somebody will forget next --
 * still does not see it, while the CLIs stay offered. Run in a fresh process,
 * because the sealed switch is process-wide and would leak into later tests.
 */
test('a sealed SENKA_REAL_CLI reaches no child, even one spawned without an env', () => {
  const mod = new URL('./cli-command.ts', import.meta.url).href;
  const script = `
    import { spawnSync } from 'node:child_process';
    const { sealRealCli, commandCandidate, cliCheckEnv } = await import(${JSON.stringify(mod)});
    const on = sealRealCli();
    const child = spawnSync(process.execPath, ['-e', ${JSON.stringify(PRINT)}], { encoding: 'utf8' }).stdout.trim();
    console.log(JSON.stringify({ on, env: process.env.SENKA_REAL_CLI ?? 'unset', child, codex: commandCandidate('codex') !== null, check: cliCheckEnv().SENKA_REAL_CLI ?? 'unset' }));
  `;
  const r = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: { ...process.env, SENKA_REAL_CLI: '1', SENKA_FAKE_CLI_JS: '' },
  });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '{}');
  assert.deepEqual(got, { on: true, env: 'unset', child: 'real=unset', codex: true, check: '1' });
});

/**
 * The proof lock's wait is derived from the gate's timeout, so a proof that
 * took the lock at the last moment still has the whole suite budget before the
 * gate kills it (supervisor finding, 2026-10-01: two independent constants let
 * the longest-waiting run die without a word).
 */
test('the lock wait leaves the suite its budget inside the timeout, and reaches the proof', async () => {
  const forty = 40 * 60_000;
  assert.ok(lockWaitSec(forty) * 1000 + 15 * 60_000 <= forty, 'wait + suite budget fit the default timeout');
  assert.ok(lockWaitSec(forty) > 0, 'and there is a real wait');
  assert.equal(lockWaitSec(60_000), 0, 'a timeout shorter than the suite budget waits not at all');

  const dir = await mkdtemp(join(tmpdir(), 'senka-lock-wait-'));
  const want = String(lockWaitSec(forty));
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ scripts: { test: `node -e "process.exit(process.env.SENKA_PROOF_LOCK_WAIT_SEC === '${want}' ? 0 : 9)"` } }),
    'utf8',
  );
  const r = await runProof({ workDir: dir, timeoutMs: forty });
  assert.equal(r.kind, 'pass', `the proof saw SENKA_PROOF_LOCK_WAIT_SEC=${want}: ${JSON.stringify(r)}`);
});

test("proof.ps1's own stage clocks fire before the gate's timeout: wait + typecheck + suite fit", () => {
  for (const t of [40 * 60_000, 25 * 60_000]) {
    const env = proofBudgetEnv(t);
    const sum = (Number(env['SENKA_PROOF_LOCK_WAIT_SEC']) + Number(env['SENKA_PROOF_TYPECHECK_SEC']) + Number(env['SENKA_PROOF_STAGE_SEC'])) * 1000;
    assert.ok(sum < t, `budgets ${JSON.stringify(env)} fit inside ${t} ms`);
    assert.ok(Number(env['SENKA_PROOF_STAGE_SEC']) > 0 && Number(env['SENKA_PROOF_TYPECHECK_SEC']) > 0);
  }
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * When the gate's timeout fires mid-suite, the whole tree goes -- not only
 * powershell.exe. Before 2026-10-03 child.kill() left npm and node running,
 * still loading the machine for the next proof in line.
 */
test('a gate timeout during a hung suite kills the whole proof tree, grandchildren included', { timeout: 300_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-proof-hang-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  await mkdir(join(dir, 'scripts'));
  await copyFile(join(process.cwd(), 'scripts', 'proof.ps1'), join(dir, 'scripts', 'proof.ps1'));
  const pids = join(dir, 'pids.txt');
  // The "suite": records its pid and a grandchild's, then never ends.
  await writeFile(
    join(dir, 'hang.js'),
    `const { spawn } = require('node:child_process'); const { appendFileSync } = require('node:fs');
const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1e9)'], { stdio: 'ignore' });
appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n' + g.pid + '\\n');
setTimeout(() => {}, 1e9);`,
    'utf8',
  );
  await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { typecheck: 'node -e ""', test: 'node hang.js' } }), 'utf8');

  // 180 s: room for proof.ps1 and npm to start the suite on a loaded machine;
  // the suite's own clock (900 s) is far beyond it, so the GATE's timeout fires.
  const started = Date.now();
  const r = await runProof({ workDir: dir, timeoutMs: 180_000 });
  assert.equal(r.kind, 'fail', JSON.stringify(r));
  if (r.kind !== 'fail') return;
  assert.match(r.output, /TIMED OUT after 180000ms; process tree (killed|kill not confirmed)/, r.output);
  assert.doesNotMatch(r.output, /KILL FAILED/);
  const recorded = (await readFile(pids, 'utf8').catch(() => '')).split(/\s+/).filter(Boolean).map(Number);
  assert.equal(recorded.length, 2, `the hung suite started inside the budget (${Date.now() - started} ms): ${r.output}`);
  // Measured by pid, whatever the message said.
  const until = Date.now() + 15_000;
  while (recorded.some(alive) && Date.now() < until) await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual(recorded.filter(alive), [], 'no part of the hung suite survived the gate timeout');
});
