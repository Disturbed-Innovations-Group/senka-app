/**
 * A wait never outlasts what it waits for.
 *
 * Measured 2026-10-08: a session waited 600 s for `proof: GREEN|proof: FAIL`
 * on Senka's proof, which prints `PROOF GREEN`, then waited again and was
 * flagged as stuck after 22 minutes. Real child processes, as background.test.ts.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BackgroundProcs, FAIL_LINE, patternHint, runBgTool, type BgBinding } from './background.ts';
import type { PolicyContext } from './policy.ts';

const made: BackgroundProcs[] = [];
async function make(): Promise<BackgroundProcs> {
  const p = new BackgroundProcs({ dir: await mkdtemp(join(tmpdir(), 'senka-bgw-')), shell: { file: process.execPath, args: (c: string) => ['-e', c] }, log: () => {}, startGraceMs: 300 });
  made.push(p);
  return p;
}
after(async () => {
  for (const p of made) await p.shutdown().catch(() => undefined);
});

const ctx = (workDir: string): PolicyContext => ({ workDir, scope: [], commitGate: false });

// A suite that passes one test, fails the next, then keeps running for a minute.
const SUITE = "console.log('  ✔ first (3ms)'); setTimeout(()=>console.log('  ✖ second (5ms)'),1500); setInterval(()=>console.log('  ✔ more'),200); setTimeout(()=>process.exit(1),60000)";

test('the first failure ends the wait while the process keeps running', async () => {
  const procs = await make();
  const r = procs.start({ sessionId: 's', command: SUITE, cwd: tmpdir() });
  assert.ok(r.ok);
  const t0 = Date.now();
  const w = await procs.wait(r.rec.id, { pattern: 'PROOF GREEN', timeoutMs: 30_000, failFast: true });
  assert.ok(w.ok);
  assert.equal(w.why, 'failure');
  assert.ok(Date.now() - t0 < 10_000, 'seconds, not the whole run');
  assert.ok(w.lines.some((l) => /✖ second/.test(l)), 'the failing line is handed back');
  assert.equal(w.rec.state, 'running');
  await procs.stop(r.rec.id);
});

test('without failFast a failure line is just output (the internal start grace keeps its old meaning)', async () => {
  const procs = await make();
  const r = procs.start({ sessionId: 's', command: SUITE, cwd: tmpdir() });
  assert.ok(r.ok);
  const w = await procs.wait(r.rec.id, { timeoutMs: 1_500 });
  assert.ok(w.ok);
  assert.equal(w.why, 'timeout');
  await procs.stop(r.rec.id);
});

test('a silent process is reported as quiet long before the timeout', async () => {
  const procs = await make();
  const r = procs.start({ sessionId: 's', command: "console.log('started'); setInterval(()=>{},1000)", cwd: tmpdir() });
  assert.ok(r.ok);
  const t0 = Date.now();
  const w = await procs.wait(r.rec.id, { timeoutMs: 30_000, quietMs: 1_000 });
  assert.ok(w.ok);
  assert.equal(w.why, 'quiet');
  assert.ok(Date.now() - t0 < 10_000);
  await procs.stop(r.rec.id);
});

test('a process that keeps printing is never called quiet', async () => {
  const procs = await make();
  const r = procs.start({ sessionId: 's', command: "setInterval(()=>console.log('tick'),100)", cwd: tmpdir() });
  assert.ok(r.ok);
  // Ticks every 100 ms against a 5 s silence bar: a loaded machine (event loop
  // measured 2.4 s late during a proof) must not read as silence.
  const w = await procs.wait(r.rec.id, { timeoutMs: 7_000, quietMs: 5_000 });
  assert.ok(w.ok);
  assert.equal(w.why, 'timeout');
  await procs.stop(r.rec.id);
});

test('FAIL_LINE: real failure lines in, test NAMES about failure out', () => {
  for (const yes of ['  ✖ second (5ms)', 'not ok 3 - x', 'PROOF FAIL', 'proof: FAILED at tests', "src/a.ts(3,5): error TS2322: Type 'x'", 'npm ERR! code 1', 'error TS2307: Cannot find']) {
    assert.ok(FAIL_LINE.test(yes), yes);
  }
  for (const no of ['  ✔ a FAILING proof does not end the turn (22957ms)', 'PROOF GREEN', 'ok 3 - not ok in the name', '# fail 0']) {
    assert.ok(!FAIL_LINE.test(no), no);
  }
});

test('patternHint: a pattern from the wrong proof is named on the FIRST timeout', () => {
  const out = { ok: true as const, text: 'head\n19:24:48.092   ✔ x\n19:30:00.001   PROOF GREEN' };
  assert.match(patternHint(out, 'proof: GREEN|proof: FAIL'), /matched NO line .* WITHOUT pattern/);
  assert.match(patternHint(out, 'proof green'), /only ignoring case: .*PROOF GREEN/);
});

test('bg_wait, the tool: fails fast by default and says so in words', async () => {
  const procs = await make();
  const mine: BgBinding = { procs, sessionId: 'mine' };
  const work = tmpdir();
  const started = await runBgTool({ tool: 'bg_start', input: { command: SUITE, name: 'suite' } }, ctx(work), mine);
  assert.ok(started.ok, 'error' in started ? started.error : '');
  const id = /started (bg-[0-9a-f]+)/.exec((started as { content: string }).content)![1]!;
  const w = await runBgTool({ tool: 'bg_wait', input: { id, pattern: 'proof: GREEN', timeoutSec: 30 } }, ctx(work), mine);
  // A failed call, so the stall check counts it (2026-10-10: a proof failing
  // twice was invisible to it, and the owner could not be asked).
  assert.equal(w.ok, false);
  assert.match((w as { error: string }).error, /a FAILURE was printed; the process is still running[\s\S]*✖ second/);
  await procs.stop(id);
});

test('bg_wait, the tool: a pattern that matches the failure line is still a failed call', async () => {
  // A pattern such as `PROOF` also matches `PROOF FAIL`; returned as ok, the
  // stall check would be blind to the failure again (silent-failure review, 2026-10-10).
  const procs = await make();
  const mine: BgBinding = { procs, sessionId: 'mine' };
  const work = tmpdir();
  const started = await runBgTool({ tool: 'bg_start', input: { command: SUITE, name: 'suite' } }, ctx(work), mine);
  assert.ok(started.ok, 'error' in started ? started.error : '');
  const id = /started (bg-[0-9a-f]+)/.exec((started as { content: string }).content)![1]!;
  const w = await runBgTool({ tool: 'bg_wait', input: { id, pattern: 'second', timeoutSec: 30 } }, ctx(work), mine);
  assert.equal(w.ok, false);
  assert.match((w as { error: string }).error, /matched \/second\/[\s\S]*✖ second/);
  await procs.stop(id);
});

test('a second wait on a process already reported quiet waits the quiet span again, not 5 s', async () => {
  // Measured 2026-11-07, session cb9327ac: the second bg_wait on a silent proof
  // returned in 5 s, so the worker fell back to polling bg_output.
  const procs = await make();
  const r = procs.start({ sessionId: 's', command: "console.log('started'); setInterval(()=>{},1000)", cwd: tmpdir() });
  assert.ok(r.ok);
  // Above the 5 s check interval, as the real 4 min is: below it, both read the same.
  const first = await procs.wait(r.rec.id, { timeoutMs: 30_000, quietMs: 6_000 });
  assert.ok(first.ok);
  assert.equal(first.why, 'quiet');
  const t0 = Date.now();
  const second = await procs.wait(r.rec.id, { timeoutMs: 30_000, quietMs: 6_000 });
  assert.ok(second.ok);
  assert.equal(second.why, 'quiet');
  assert.ok(Date.now() - t0 >= 5_900, `waited ${Date.now() - t0} ms`);
  await procs.stop(r.rec.id);
});
