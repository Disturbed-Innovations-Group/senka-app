/**
 * Fixing a merge whose code is red (mq.ps1 exit 30), on real repositories. What
 * is under test is what gets COMMITTED: exactly what the checks saw, never a
 * weakened check, never a test changed without a stated reason, and the copy
 * gone afterwards. Every case is a way the first version got it wrong
 * (silent-failure-hunter, 2026-10-06).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { fixRedIntegration, type ResolverDeps } from './merge-resolver.ts';
import { resolutionDir, resolvedBranch } from './merge-resolve.ts';
import type { MergeJob, RedIntegration } from './merge-jobs.ts';

type G = (...args: string[]) => string;

async function repo(): Promise<{ dir: string; g: G; tip: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-fr-'));
  const g: G = (...args) => String(spawnSync('git', args, { cwd: dir, encoding: 'utf8' }).stdout).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1;\n', 'utf8');
  await writeFile(join(dir, 'src', 'app.test.ts'), 'expect(a).toBe(1);\n', 'utf8');
  await writeFile(join(dir, 'tsconfig.json'), '{ "strict": true }\n', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'feat/x');
  await writeFile(join(dir, 'src', 'b.ts'), 'export const b = 2;\n', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'feat: b');
  const tip = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
  await writeFile(join(dir, 'src', 'm.ts'), 'export const m = 3;\n', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'main moves on');
  return { dir, g, tip };
}

function job(r: { dir: string; tip: string }): MergeJob {
  return {
    id: 'fedcba9876543210', repo: 'r', root: r.dir, where: r.dir, sessionId: 's', title: 't', branch: 'feat/x', tip: r.tip,
    target: 'main', state: 'resolving', words: '', at: '', updatedAt: '', attempt: 0,
  };
}

const RED: RedIntegration = { kind: 'code', phase: 'proof', files: ['src/app.test.ts'], detail: 'proof.ps1 failed (exit 4)', log: 'FAIL src/app.test.ts' };

/** Scripted deps: `proofs` answers in order; `edits` writes files straight to disk and reports NOTHING touched. */
function deps(r: { dir: string }, proofs: boolean[], edits: ((dir: string) => Promise<string>)[], over: Partial<ResolverDeps> = {}): ResolverDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    repoRoot: async () => r.dir,
    edit: async (dir) => {
      calls.push('edit');
      const step = edits.shift();
      const report = step === undefined ? 'nothing' : await step(dir);
      return { report, touched: [] };
    },
    proof: async () => {
      calls.push('proof');
      const ok = proofs.length > 0 ? (proofs.shift() as boolean) : true;
      return ok ? { ok: true } : { ok: false, why: 'exit 4', output: 'FAIL src/app.test.ts > a' };
    },
    install: async () => ({ ok: true, output: '' }),
    review: async (_j, diff) => {
      calls.push(`review ${diff.includes('diff --git') ? 'diff' : 'empty'}`);
      return { pass: true };
    },
    ...over,
  };
}

function committed(r: { g: G }, branch: string): string[] {
  return r.g('show', '--name-only', '--pretty=format:', branch).split('\n').map((l) => l.trim()).filter((l) => l !== '');
}

test('checks green on a fresh run: the copy goes back unchanged, no model runs, and it says so', async () => {
  const r = await repo();
  const d = deps(r, [true], []);
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(res.ok && res.edited, false);
  assert.deepEqual(d.calls, ['proof']);
  await res.cleanup();
  assert.ok(!existsSync(resolutionDir(r.dir, job(r).id, 11)), 'the copy folder is gone');
});

test('a file written without being reported is still committed -- what the checks saw is what lands', async () => {
  const r = await repo();
  const d = deps(r, [false, true], [async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1; // fixed\n'), 'fixed app')]);
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok && res.edited === true, JSON.stringify(res));
  assert.ok(res.ok && committed(r, res.branch).includes('src/app.ts'), 'the unreported write is in the commit');
  assert.ok(d.calls.includes('review diff'), 'the reviewer saw a real diff');
  await res.cleanup();
});

test('round 1 and round 2 edits are BOTH committed (the checks ran on both)', async () => {
  const r = await repo();
  const d = deps(r, [false, false, true], [
    async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 10;\n'), 'round 1'),
    async (dir) => (await writeFile(join(dir, 'src', 'm.ts'), 'export const m = 30;\n'), 'round 2'),
  ]);
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok, JSON.stringify(res));
  const files = res.ok ? committed(r, res.branch) : [];
  assert.ok(files.includes('src/app.ts') && files.includes('src/m.ts'), files.join(', '));
  await res.cleanup();
});

test('a weakened check (tsconfig) is put back and never committed', async () => {
  const r = await repo();
  const d = deps(r, [false, true], [
    async (dir) => (await writeFile(join(dir, 'tsconfig.json'), '{ "strict": false }\n'), 'loosened'),
    async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1; // real fix\n'), 'real fix'),
  ]);
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok, JSON.stringify(res));
  const files = res.ok ? committed(r, res.branch) : [];
  assert.ok(!files.includes('tsconfig.json'), 'tsconfig never committed');
  assert.ok(files.includes('src/app.ts'));
  await res.cleanup();
});

test('a test file changed without a TEST CHANGE line is reverted; with one it is kept', async () => {
  const r = await repo();
  const silent = deps(r, [false, false], [
    async (dir) => (await writeFile(join(dir, 'src', 'app.test.ts'), 'expect(a).toBe(a);\n'), 'made it pass'),
    async () => 'gave up',
  ]);
  const a = await fixRedIntegration(silent, job(r), 11, RED);
  assert.equal(a.ok, false, 'never committed');
  await a.cleanup();

  const r2 = await repo();
  const said = deps(r2, [false, true], [
    async (dir) => (await writeFile(join(dir, 'src', 'app.test.ts'), 'expect(a).toBe(2);\n'), 'TEST CHANGE: src/app.test.ts -- the branch makes a equal 2 on purpose'),
  ]);
  const b = await fixRedIntegration(said, job(r2), 11, RED);
  assert.ok(b.ok && committed(r2, b.branch).includes('src/app.test.ts'), JSON.stringify(b));
  await b.cleanup();
});

test('a test justified in round 1 (in backticks) stays in round 2 without repeating the line', async () => {
  const r = await repo();
  const d = deps(r, [false, false, true], [
    async (dir) => (await writeFile(join(dir, 'src', 'app.test.ts'), 'expect(a).toBe(2);\n'), 'TEST CHANGE: `src/app.test.ts` -- a is 2 on purpose now'),
    async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 2;\n'), 'and the code'),
  ]);
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok, JSON.stringify(res));
  const files = res.ok ? committed(r, res.branch) : [];
  assert.ok(files.includes('src/app.test.ts') && files.includes('src/app.ts'), files.join(', '));
  await res.cleanup();
});

test('files the CHECKS write (a snapshot filled in) are never committed unscreened', async () => {
  const r = await repo();
  let calls = 0;
  const d = deps(r, [], [async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1; // fix\n'), 'fixed')], {
    proof: async (dir) => {
      calls++;
      if (calls === 1) return { ok: false, why: 'exit 4', output: 'FAIL' };
      await writeFile(join(dir, 'src', '__snapshots__.snap'), 'written by the run\n');
      return { ok: true };
    },
  });
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.equal(res.ok, false, JSON.stringify(res));
  assert.match(!res.ok ? res.why : '', /changed files nobody screened/);
  await res.cleanup();
});

test('a model that changes nothing is not the end: the checks run again, and green there lands the copy unchanged', async () => {
  // Job f364f3db (2026-11-20): red in mq and on the copy, two rounds changed
  // nothing, and the job ended "the model did not change any file" with the
  // checks never asked again. The same tip landed untouched 85 minutes later
  // (job a8a0b13c): the red was not in the code, and the model was right.
  const r = await repo();
  const d = deps(r, [false, true], [async () => 'nothing in the code is wrong; the failure looks like a timeout']);
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok, JSON.stringify(res));
  assert.equal(res.ok && res.edited, false, 'nothing was edited, and the owner is not told a fix landed');
  assert.deepEqual(d.calls, ['proof', 'edit', 'proof']);
  await res.cleanup();
});

test('still red after the recheck: round 2 reads the newest output, and a model that changes nothing twice still stops the job', async () => {
  const r = await repo();
  const tasks: string[] = [];
  let proofs = 0;
  const d = deps(r, [], [], {
    proof: async () => ({ ok: false, why: 'exit 4', output: `FAIL run ${++proofs}` }),
    edit: async (_dir, task) => (tasks.push(task), { report: 'nothing to change', touched: [] }),
  });
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.equal(res.ok, false, 'the guard still stops a worker that does nothing about a real failure');
  assert.ok(!res.ok && res.infra, 'not a decision for the owner');
  assert.match(!res.ok ? res.why : '', /failed again when re-run.*did not change any file/);
  assert.deepEqual(!res.ok && res.fixerDiagnostics, {
    report: 'nothing to change',
    checksTail: 'FAIL run 2',
  });
  assert.equal(proofs, 2, 'the checks are asked again once, not after every round');
  assert.equal(tasks.length, 2);
  assert.match(tasks[1] ?? '', /FAIL run 2/, 'round 2 is shown the re-run, not the first output');
  assert.match(tasks[1] ?? '', /run again .* still fail/);
  await res.cleanup();
});

test('a red build with no way to run the build here is a failure, not a model run', async () => {
  const r = await repo();
  const d = deps(r, [true], []);
  const res = await fixRedIntegration(d, job(r), 11, { ...RED, phase: 'build' });
  assert.equal(res.ok, false);
  assert.ok(!res.ok && res.infra, 'infra: the machine, not the owner');
  assert.deepEqual(d.calls, []);
});

test('a red build is checked WITH the build: a green proof alone does not land it', async () => {
  const r = await repo();
  const builds = [false, true];
  const d = deps(r, [true, true], [async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1; // builds\n'), 'fixed build')], {
    build: async () => ({ ok: builds.shift() ?? true, output: 'vite: error' }),
  });
  const res = await fixRedIntegration(d, job(r), 11, { ...RED, phase: 'build', files: [] });
  assert.ok(res.ok && res.edited === true, JSON.stringify(res));
  await res.cleanup();
});

test('built on what landed red: a conflict-resolved copy, not the bare branch', async () => {
  const r = await repo();
  r.g('branch', 'feat/x--resolved-1', r.tip);
  r.g('checkout', '-q', 'feat/x--resolved-1');
  await writeFile(join(r.dir, 'src', 'resolved.ts'), 'export const r = 1;\n', 'utf8');
  r.g('add', '.');
  r.g('commit', '-qm', 'resolution');
  r.g('checkout', '-q', 'main');
  const d = deps(r, [true], []);
  const res = await fixRedIntegration(d, job(r), 11, RED, undefined, 'feat/x--resolved-1');
  assert.ok(res.ok, JSON.stringify(res));
  const tree = res.ok ? r.g('ls-tree', '-r', '--name-only', res.branch) : '';
  assert.match(tree, /src\/resolved\.ts/, 'the fix copy contains the resolution');
  await res.cleanup();
  assert.equal(r.g('branch', '--list', resolvedBranch('feat/x', job(r).id, 11)), '', 'the fix branch is gone after cleanup');
});

test('a fix is committed in a repository that ignores node_modules and .proof-green (git 2.54 refused the old pathspec, 2026-10-16)', async () => {
  const r = await repo();
  await writeFile(join(r.dir, '.gitignore'), 'node_modules\n.proof-green\n', 'utf8');
  r.g('add', '.gitignore');
  r.g('commit', '-qm', 'ignore build output');
  const d = deps(r, [false, true], [
    async (dir) => {
      await mkdir(join(dir, 'node_modules'), { recursive: true });
      await writeFile(join(dir, 'node_modules', 'x.js'), 'x\n', 'utf8');
      await writeFile(join(dir, '.proof-green'), 'token\n', 'utf8');
      await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1; // fixed\n', 'utf8');
      return 'fixed app';
    },
  ]);
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok && res.edited === true, JSON.stringify(res));
  const files = res.ok ? committed(r, res.branch) : [];
  assert.ok(files.includes('src/app.ts'), files.join(', '));
  assert.ok(!files.some((f) => f.startsWith('node_modules') || f === '.proof-green'), files.join(', '));
  await res.cleanup();
});

// Jobs ab948c23 and d5779762 (2026-11-09, 2026-11-20): Claude, then GPT, ran out
// of the 40 steps "fixing the merged code" and the job was given up with
// neither model's work ever checked. Out of steps is not a verdict; the checks are.
test('a model that ran out of steps AFTER writing the fix lands it: the checks judge the disk, not the missing done', async () => {
  const r = await repo();
  let edits = 0;
  const d = deps(r, [false, true], [], {
    edit: async (dir) => {
      edits++;
      if (edits === 1) await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1; // fixed\n', 'utf8');
      return { exhausted: '[the sub-task ended as "exhausted" -- this may be incomplete] Stopped at the 40 steps this run was given, without calling done.', by: edits === 1 ? 'claude' : 'gpt', touched: [] };
    },
  });
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok && res.edited === true, JSON.stringify(res));
  assert.equal(edits, 1, 'no second model was needed');
  assert.ok(res.ok && committed(r, res.branch).includes('src/app.ts'));
  await res.cleanup();
});

test('what a model left that still fails goes to the next vendor with the failing output; two out of steps still stop', async () => {
  const r = await repo();
  const tasks: string[] = [];
  const avoided: string[][] = [];
  const d = deps(r, [false, false, true], [], {
    edit: async (dir, task, _s, avoid) => {
      tasks.push(task);
      avoided.push([...(avoid ?? [])]);
      if (tasks.length === 1) {
        await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 1; // half\n', 'utf8');
        return { exhausted: '[the sub-task ended as "exhausted" -- this may be incomplete] half way', by: 'claude', touched: [] };
      }
      await writeFile(join(dir, 'src', 'm.ts'), 'export const m = 3; // rest\n', 'utf8');
      return { report: 'finished', touched: [] };
    },
  });
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.ok(res.ok, JSON.stringify(res));
  assert.deepEqual(avoided, [[], ['claude']]);
  assert.match(tasks[1] ?? '', /ran out of steps/);
  assert.match(tasks[1] ?? '', /checks still fail/, 'the next model is told what the checks said about the disk');
  const files = res.ok ? committed(r, res.branch) : [];
  assert.ok(files.includes('src/app.ts') && files.includes('src/m.ts'), files.join(', '));
  await res.cleanup();

  const r2 = await repo();
  let n = 0;
  const stuck = deps(r2, [false, false, false], [], {
    edit: async () => ({ exhausted: `[the sub-task ended as "exhausted" -- this may be incomplete] #${++n}`, by: n === 1 ? 'claude' : 'gpt', touched: [] }),
  });
  const res2 = await fixRedIntegration(stuck, job(r2), 11, RED);
  assert.equal(res2.ok, false);
  assert.ok(!res2.ok && res2.infra);
  assert.match(!res2.ok ? res2.why : '', /2 models ran out of steps \(claude, then gpt\) fixing the merged code/);
  assert.equal(n, 2, 'bounded: no third model');
  await res2.cleanup();
});

// Job c61d9529 (2026-12-10, Cellos): two rounds edited code, the checks stayed
// red, and the author session was sent "still fails its proof" with not one
// line of what failed -- its worker had to start by guessing.
test('still red after two edited rounds: the author session gets the newest failing output, not only the verdict', async () => {
  const r = await repo();
  let proofs = 0;
  const d = deps(r, [], [
    async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 10;\n'), 'round 1'),
    async (dir) => (await writeFile(join(dir, 'src', 'app.ts'), 'export const a = 20;\n'), 'round 2'),
  ], { proof: async () => ({ ok: false, why: 'exit 4', output: `FAIL run ${++proofs}: spin did not reach 1 s before the 2 s clock` }) });
  const res = await fixRedIntegration(d, job(r), 11, RED);
  assert.equal(res.ok, false, 'the guard still stops: red code never lands');
  assert.ok(!res.ok && !res.infra);
  assert.match(!res.ok ? res.why : '', /still fails its proof after two fix rounds/);
  const back = !res.ok ? res.returnToSession ?? '' : '';
  assert.match(back, /FAIL run 3: spin did not reach/, 'the newest output, not the first');
  assert.match(back, /feat\/x → main/);
  assert.match(back, /machine/, 'the author is told a load-dependent red is to be measured, not "fixed" blindly');
  await res.cleanup();
});
