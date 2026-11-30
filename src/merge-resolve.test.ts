/**
 * The git side of a merge job, on real repositories, including the one trap
 * that destroys work: removing a worktree that holds a node_modules junction
 * deletes the repository's real node_modules (measured 2026-09-11).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { adoptLanded, closeResolution, isAncestor, landedAsCopy, linkNodeModules, openResolution, preCheck, revParse, scriptTestsFor } from './merge-resolve.ts';
import { mergeVerdicts, resolveConflict, type ResolverDeps } from './merge-resolver.ts';
import type { MergeJob } from './merge-jobs.ts';

type G = (...args: string[]) => ReturnType<typeof spawnSync>;

/**
 * The shape measured 2026-09-27: the branch adds new states, main meanwhile
 * widens the predicate and adds a field -- the same lines on both sides.
 */
async function conflictRepo(): Promise<{ dir: string; g: G; work: string; wg: G; tip: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mr-'));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'state.ts'), 'export function state(q: boolean) {\n  return q ? "question" : "idle";\n}\n', 'utf8');
  await writeFile(join(dir, 'other.ts'), 'export const x = 1;\n', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('branch', 'feat/rail');

  const work = join(await mkdtemp(join(tmpdir(), 'senka-mr-wt-')), 'rail');
  g('worktree', 'add', '-q', work, 'feat/rail');
  const wg: G = (...args) => spawnSync('git', args, { cwd: work, encoding: 'utf8' });
  await writeFile(join(work, 'state.ts'), 'export function state(q: boolean) {\n  return q ? "question" : "done";\n}\n', 'utf8');
  wg('commit', '-qam', 'feat(rail): done instead of idle');

  await writeFile(join(dir, 'state.ts'), 'export function state(q: boolean, owner = false) {\n  return q || owner ? "question" : "idle";\n}\n', 'utf8');
  g('commit', '-qam', 'widen: waiting on the owner');
  // The session keeps working: an uncommitted file that must never be touched.
  await writeFile(join(work, 'other.ts'), 'export const x = 2; // in progress\n', 'utf8');
  return { dir, g, work, wg, tip: String(wg('rev-parse', 'HEAD').stdout).trim() };
}

const COMBINED = 'export function state(q: boolean, owner = false) {\n  return q || owner ? "question" : "done";\n}\n';

function job(r: { dir: string; work: string; tip: string }): MergeJob {
  return {
    id: '0123456789abcdef', repo: 'r', root: r.dir, where: r.work, sessionId: 's', title: 't', branch: 'feat/rail', tip: r.tip,
    target: 'main', state: 'resolving', words: '', at: '', updatedAt: '', attempt: 0,
  };
}

function deps(r: { dir: string }, over: Partial<ResolverDeps> = {}): ResolverDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    repoRoot: async () => r.dir,
    edit: async (dir) => {
      calls.push('edit');
      await writeFile(join(dir, 'state.ts'), COMBINED, 'utf8');
      return { report: 'combined both', touched: [join(dir, 'state.ts')] };
    },
    proof: async () => (calls.push('proof'), { ok: true }),
    install: async () => (calls.push('install'), { ok: true, output: '' }),
    review: async () => (calls.push('review'), { pass: true }),
    ...over,
  };
}

test('preCheck names the conflicted files without touching any folder', async () => {
  const r = await conflictRepo();
  const before = String(r.g('status', '--porcelain').stdout);
  const pre = await preCheck(r.work, 'main', r.tip);
  assert.deepEqual(pre, { clean: false, files: ['state.ts'] });
  assert.equal(String(r.g('status', '--porcelain').stdout), before);
  assert.equal(await isAncestor(r.work, r.tip, 'main'), false);
});

/**
 * The 2026-10-04 shape: the branch's commit lands in main as a copy, after
 * main changed a line inside its context -- so plain patch-id differs.
 * `edit` lands it with its change altered instead (a resolved conflict).
 */
async function copiedRepo(edit: boolean): Promise<{ dir: string; tip: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-copy-'));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  const lines = (over: Record<number, string>) => Array.from({ length: 10 }, (_, i) => over[i] ?? `line ${i}`).join('\n') + '\n';
  await writeFile(join(dir, 'a.txt'), lines({}), 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('checkout', '-qb', 'wip/phone');
  await writeFile(join(dir, 'a.txt'), lines({ 5: 'phone' }), 'utf8');
  g('commit', '-qam', 'feat(web): phone layout');
  const tip = String(g('rev-parse', 'HEAD').stdout).trim();
  g('checkout', '-q', 'main');
  await writeFile(join(dir, 'a.txt'), lines({ 3: 'moved' }), 'utf8');
  g('commit', '-qam', 'main moves the context');
  if (edit) {
    await writeFile(join(dir, 'a.txt'), lines({ 3: 'moved', 5: 'phone, resolved differently' }), 'utf8');
    g('commit', '-qa', '-C', tip);
  } else {
    g('cherry-pick', tip);
  }
  return { dir, tip };
}

test('adoptLanded fast-forwards the session branch to the landed resolution, keeps its uncommitted file, and never moves a branch that moved', async () => {
  const r = await conflictRepo();
  const folder = await openResolution({ repoRoot: r.dir, jobId: '0123456789abcdef', n: 1, branch: 'feat/rail', tip: r.tip, target: 'main' });
  await writeFile(join(folder.dir, 'state.ts'), COMBINED, 'utf8');
  spawnSync('git', ['commit', '-qam', 'resolved'], { cwd: folder.dir });
  const landed = await revParse(r.dir, folder.branch);

  const moved = await adoptLanded(r.dir, r.work, 'feat/rail', 'f'.repeat(40), landed);
  assert.match(moved, /moved since the merge started/);
  assert.equal(String(r.wg('rev-parse', 'HEAD').stdout).trim(), r.tip);

  const said = await adoptLanded(r.dir, r.work, 'feat/rail', r.tip, landed);
  assert.match(said, /now holds the resolution/);
  assert.equal(String(r.wg('rev-parse', 'HEAD').stdout).trim(), landed);
  // autocrlf may check the file out with CRLF.
  assert.equal((await readFile(join(r.work, 'state.ts'), 'utf8')).replace(/\r\n/g, '\n'), COMBINED);
  assert.equal(await readFile(join(r.work, 'other.ts'), 'utf8'), 'export const x = 2; // in progress\n', 'uncommitted work untouched');
  await closeResolution(r.dir, folder.dir, folder.branch);
});

test('a production backmerge keeps development on conflicts and preserves non-conflicting changes from both sides', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-backmerge-conflict-'));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  const lines = (over: Record<number, string>) => Array.from({ length: 12 }, (_, i) => over[i] ?? `line ${i}`).join('\n') + '\n';
  await writeFile(join(dir, 'same.txt'), lines({}), 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('branch', 'development');

  await writeFile(join(dir, 'same.txt'), lines({ 2: 'main conflict', 9: 'main non-conflicting change' }), 'utf8');
  await writeFile(join(dir, 'main-only.txt'), 'keep main too\n', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'selective production copy');
  const tip = String(g('rev-parse', 'HEAD').stdout).trim();
  const branch = `backmerge/main-${tip.slice(0, 8)}`;
  g('branch', branch, tip);

  g('checkout', '-q', 'development');
  await writeFile(join(dir, 'same.txt'), lines({ 2: 'development conflict' }), 'utf8');
  await writeFile(join(dir, 'development-only.txt'), 'keep development too\n', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'development moved too');

  let modelCalls = 0;
  const d = deps({ dir }, {
    edit: async (folder) => {
      modelCalls++;
      await writeFile(join(folder, 'same.txt'), 'model guessed\n', 'utf8');
      return { report: 'guessed', touched: [join(folder, 'same.txt')] };
    },
  });
  const backmerge: MergeJob = {
    id: 'backmerge12345678', repo: 'r', root: dir, where: dir, sessionId: 's', title: 'backmerge: main → development',
    branch, tip, target: 'development', state: 'resolving', words: '', at: '', updatedAt: '', attempt: 0,
  };

  const res = await resolveConflict(d, backmerge, 1, undefined, { conflict: 'target' });
  assert.equal(res.ok, true, res.ok ? '' : res.why);
  if (!res.ok) return;
  assert.equal(modelCalls, 0, 'a deterministic backmerge does not ask a model to choose sides');
  assert.equal(
    String(g('show', `${res.branch}:same.txt`).stdout).replace(/\r\n/g, '\n'),
    lines({ 2: 'development conflict', 9: 'main non-conflicting change' }),
    'development wins only the conflicting hunk; a separate main hunk in the same file survives',
  );
  assert.equal(String(g('show', `${res.branch}:main-only.txt`).stdout).replace(/\r\n/g, '\n'), 'keep main too\n');
  assert.equal(String(g('show', `${res.branch}:development-only.txt`).stdout).replace(/\r\n/g, '\n'), 'keep development too\n');
  await res.cleanup();
});

test('a branch whose commit landed as a copy is seen as landed, though not an ancestor', async () => {
  const r = await copiedRepo(false);
  assert.equal(await isAncestor(r.dir, r.tip, 'main'), false);
  assert.equal(await landedAsCopy(r.dir, r.tip, 'main'), true);
});

test('a copy whose change was altered while landing is not counted as landed', async () => {
  const r = await copiedRepo(true);
  assert.equal(await landedAsCopy(r.dir, r.tip, 'main'), false);
});

test('a branch with no copy anywhere is not landed', async () => {
  const r = await conflictRepo();
  assert.equal(await landedAsCopy(r.work, r.tip, 'main'), false);
});

// Measured 2026-10-12: wip/session-bd6d9df5 was refused twice and the
// reviewer's objection was kept nowhere -- not the job, not the session log.
test('a reviewer that keeps refusing is quoted in the stop, so the owner can see why', async () => {
  const r = await conflictRepo();
  const items = '1. The merge entry went back to the old shape\n2. `truth` is dropped';
  const d = deps(r, { review: async () => ({ pass: false, items }) });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.infra, false, 'still the owner\'s decision');
  assert.match(res.why, /^the combined result was not accepted by the reviewer after a fix round/);
  assert.match(res.why, /The merge entry went back to the old shape 2\. `truth` is dropped/);
  res.cleanup();
});

test('a reviewer [WORKER] item is returned to the author session instead of the owner', async () => {
  const r = await conflictRepo();
  const items = '1. [WORKER] Restore the intended source edit without rewriting line endings.';
  const d = deps(r, { review: async () => ({ pass: false, items }) });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.infra, false);
  assert.match(res.returnToSession ?? '', /Restore the intended source edit/);
  await res.cleanup();
});

test('a conflict is combined on a copy; both sides are in the result and the session folder is untouched', async () => {
  const r = await conflictRepo();
  const sessionBefore = await readFile(join(r.work, 'other.ts'), 'utf8');
  const d = deps(r);
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, true, res.ok ? '' : res.why);
  if (!res.ok) return;
  assert.equal(res.branch, 'feat/rail--resolved-01234567-1');
  assert.deepEqual(d.calls, ['edit', 'proof', 'review']);

  const head = await revParse(r.dir, res.branch);
  assert.equal(await isAncestor(r.dir, 'main', head), true, 'the copy contains main');
  assert.equal(await isAncestor(r.dir, r.tip, head), true, 'and the session tip');
  assert.equal(String(r.g('show', `${res.branch}:state.ts`).stdout), COMBINED);

  assert.equal(await readFile(join(r.work, 'other.ts'), 'utf8'), sessionBefore, 'the session\'s uncommitted file is as it was');
  assert.equal(String(r.wg('rev-parse', 'HEAD').stdout).trim(), r.tip, 'the session branch did not move');

  await res.cleanup();
  assert.equal(existsSync(join(`${r.dir}-wt`, 'senka-merge-01234567-1')), false, 'the folder is gone');
});

test('"UNRESOLVABLE:" from the model reaches the owner as that sentence, and nothing is committed', async () => {
  const r = await conflictRepo();
  const d = deps(r, { edit: async () => ({ report: 'I looked.\nUNRESOLVABLE: one change lets tasks reopen and the other forbids it', touched: [] }) });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.why, 'one change lets tasks reopen and the other forbids it');
  assert.equal(res.infra, false, 'a real contradiction is the owner\'s decision');
  assert.equal(await res.cleanup(), null);
  assert.notEqual(r.g('rev-parse', '--verify', '--quiet', 'refs/heads/feat/rail--resolved-01234567-1').status, 0, 'the copy branch is gone');
});

test('a model that cannot run is an outage, never a decision put to the owner', async () => {
  const r = await conflictRepo();
  const res = await resolveConflict(deps(r, { edit: async () => ({ unavailable: '[the sub-task could not run: 529 overloaded]' }) }), job(r), 1);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.infra, true);
  assert.match(res.why, /no model could combine/);
  await res.cleanup();
});

/**
 * Measured 2026-10-10: feat/plan-html-current failed three times on one plain
 * web/app.css conflict with "Stopped at the 12 steps this run was given",
 * reported as "no model could combine the changes right now". Running out of
 * steps is an unfinished attempt: another vendor continues from the disk.
 */
test('a model that runs out of steps hands over to ANOTHER vendor, which finishes from what is on disk', async () => {
  const r = await conflictRepo();
  const avoided: (readonly string[] | undefined)[] = [];
  let n = 0;
  const d = deps(r, {
    edit: async (dir, task, _signal, avoid) => {
      avoided.push(avoid === undefined ? undefined : [...avoid]);
      n++;
      if (n === 1) return { exhausted: '[the sub-task ended as "exhausted" -- this may be incomplete] Stopped at the 40 steps', by: 'gemini', touched: [] };
      assert.match(task, /ran out of steps/, 'the next model is told what happened');
      assert.match(task, /gemini/);
      await writeFile(join(dir, 'state.ts'), COMBINED, 'utf8');
      return { report: 'finished it', touched: [join(dir, 'state.ts')] };
    },
  });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, true, res.ok ? '' : res.why);
  assert.deepEqual(avoided, [[], ['gemini']], 'the second turn avoids the vendor that ran out');
  assert.deepEqual(d.calls, ['proof', 'review'], 'the handover did not cost the fix round');
  if (res.ok) await res.cleanup();
});

test('what a model wrote before running out is staged with the next one\'s work, not left out of the commit', async () => {
  const r = await conflictRepo();
  let n = 0;
  const d = deps(r, {
    edit: async (dir) => {
      n++;
      if (n === 1) {
        // The first model also changed a file outside the conflict, then ran out.
        await writeFile(join(dir, 'other.ts'), 'export const x = 3; // needed by the combination\n', 'utf8');
        return { exhausted: '[the sub-task ended as "exhausted" -- this may be incomplete]', by: 'gemini', touched: [join(dir, 'other.ts')] };
      }
      await writeFile(join(dir, 'state.ts'), COMBINED, 'utf8');
      return { report: 'finished it', touched: [join(dir, 'state.ts')] };
    },
  });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, true, res.ok ? '' : res.why);
  if (!res.ok) return;
  // What the checks saw is what was committed: both models' writes.
  assert.equal(String(r.g('show', `${res.branch}:other.ts`).stdout), 'export const x = 3; // needed by the combination\n');
  assert.equal(String(r.g('show', `${res.branch}:state.ts`).stdout), COMBINED);
  await res.cleanup();
});

test('ranOutWho names the vendors, and one vendor twice is not "2 models"', async () => {
  const { ranOutWho } = await import('./merge-resolver.ts');
  assert.equal(ranOutWho(['gemini', 'gemini']), 'gemini ran out of steps 2 times (no other vendor was up)');
  assert.equal(ranOutWho(['gemini', 'claude']), '2 models ran out of steps (gemini, then claude)');
});

test('two models running out is reported with that reason, not as "no model could combine"', async () => {
  const r = await conflictRepo();
  let n = 0;
  const res = await resolveConflict(
    deps(r, { edit: async () => ({ exhausted: `[the sub-task ended as "exhausted" -- this may be incomplete] #${++n}`, by: n === 1 ? 'gemini' : 'claude', touched: [] }) }),
    job(r),
    1,
  );
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.infra, true);
  assert.match(res.why, /2 models ran out of steps/);
  assert.doesNotMatch(res.why, /no model could combine/);
  await res.cleanup();
});

// Measured 2026-10-12: providers listed gpt first, so GPT resolved a one-hunk
// conflict in src/daemon.ts three times and Claude refused it as reviewer.
// The house fixer (fix-it.ts) resolves; the router's order only decides when it is not up.
test('the house fixer resolves a conflict whenever it is up, whatever the router lists first', async () => {
  const { resolverWorker } = await import('./merge-resolver.ts');
  assert.equal(resolverWorker(['gpt', 'claude', 'kimi'], []), 'claude');
  assert.equal(resolverWorker(['gpt', 'claude'], ['claude']), 'gpt', 'a house fixer that ran out of steps on this merge is passed over');
  assert.equal(resolverWorker(['gpt', 'kimi'], []), 'gpt', 'Claude down: as before');
  assert.equal(resolverWorker(['claude'], ['claude']), 'claude', 'none other: the same one continues from what is on disk');
  assert.equal(resolverWorker([], []), undefined);
});

test('the daemon picks the resolver through resolverWorker', async () => {
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  const deps = daemon.slice(daemon.indexOf('private resolverDeps'), daemon.indexOf('private resolverDeps') + 1500);
  assert.match(deps, /resolverWorker\(\s*up\.map\(/);
});

test('the daemon gives the resolver a writer\'s budget, not delegate()\'s read-only 12', async () => {
  const { RESOLVER_MAX_STEPS } = await import('./merge-resolver.ts');
  assert.ok(RESOLVER_MAX_STEPS >= 40);
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  const edit = daemon.slice(daemon.indexOf('private resolverDeps'), daemon.indexOf('private resolverDeps') + 3000);
  assert.match(edit, /maxSteps: RESOLVER_MAX_STEPS/);
  assert.match(edit, /exhausted: said, by: worker\.id/);
});

test('a model that edits the proof\'s own files is sent back, and those files never reach the commit', async () => {
  const r = await conflictRepo();
  await writeFile(join(r.dir, 'package.json'), '{"name":"x","scripts":{"test":"node check.js"}}', 'utf8');
  r.g('add', 'package.json');
  r.g('commit', '-qm', 'pkg');
  let round = 0;
  const tasks: string[] = [];
  const d = deps(r, {
    edit: async (dir, task) => {
      round++;
      tasks.push(task);
      await writeFile(join(dir, 'state.ts'), COMBINED, 'utf8');
      if (round === 1) {
        await writeFile(join(dir, 'package.json'), '{"name":"x","scripts":{"test":"exit 0"}}', 'utf8');
        return { report: 'made the checks pass', touched: ['state.ts', 'package.json'] };
      }
      return { report: 'combined only the source', touched: ['state.ts'] };
    },
  });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, true, res.ok ? '' : res.why);
  assert.match(tasks[1] ?? '', /may not change: package\.json/);
  if (!res.ok) return;
  assert.match(String(r.g('show', `${res.branch}:package.json`).stdout), /node check\.js/, 'the proof definition is the original');
  await res.cleanup();
});

test('failing checks get one fix round with their output, then the owner hears why', async () => {
  const r = await conflictRepo();
  const tasks: string[] = [];
  const d = deps(r, {
    edit: async (dir, task) => {
      tasks.push(task);
      await writeFile(join(dir, 'state.ts'), COMBINED, 'utf8');
      return { report: 'ok', touched: ['state.ts'] };
    },
    proof: async () => ({ ok: false, why: 'fail', output: 'TS2304: Cannot find name owner' }),
  });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, false);
  assert.equal(tasks.length, 2);
  assert.match(tasks[1] ?? '', /TS2304: Cannot find name owner/);
  if (!res.ok) {
    assert.match(res.why, /still fails the checks/);
    await res.cleanup();
  }
});

test('markers left behind are sent back, never committed', async () => {
  const r = await conflictRepo();
  let n = 0;
  const d = deps(r, {
    edit: async (dir) => {
      n++;
      if (n === 1) return { report: 'did nothing', touched: [] };
      await writeFile(join(dir, 'state.ts'), COMBINED, 'utf8');
      return { report: 'fixed', touched: ['state.ts'] };
    },
  });
  const res = await resolveConflict(d, job(r), 1);
  assert.equal(res.ok, true);
  assert.deepEqual(d.calls, ['proof', 'review']);
  if (res.ok) await res.cleanup();
});

test('removing a resolution folder never deletes the repository\'s real node_modules', async () => {
  const r = await conflictRepo();
  await writeFile(join(r.dir, 'package.json'), '{"name":"x"}', 'utf8');
  r.g('add', 'package.json');
  r.g('commit', '-qm', 'pkg');
  await mkdir(join(r.dir, 'node_modules', 'dep'), { recursive: true });
  await writeFile(join(r.dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;', 'utf8');

  const folder = await openResolution({ repoRoot: r.dir, jobId: 'nmtest00', n: 1, branch: 'feat/rail', tip: 'main', target: 'main' });
  assert.equal(await linkNodeModules(r.dir, folder.dir), 'linked');
  assert.equal(existsSync(join(folder.dir, 'node_modules', 'dep', 'index.js')), true, 'the proof can see the dependencies');

  assert.equal(await closeResolution(r.dir, folder.dir, folder.branch), null);
  assert.equal(existsSync(folder.dir), false, 'the folder is gone');
  assert.equal(existsSync(join(r.dir, 'node_modules', 'dep', 'index.js')), true, 'the REAL node_modules survived');
});

/**
 * Stvorio's wip/session-49f21c53 (2026-10-23..25): a conflict in a .ps1 was
 * refused three times -- the reviewer saw the result against one side only,
 * and the proof (a typecheck) never ran the script's own test.
 */
async function scriptConflictRepo(): Promise<{ dir: string; g: G; work: string; wg: G; tip: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mrs-'));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await mkdir(join(dir, 'scripts'));
  await writeFile(join(dir, 'scripts', 'spawn.ps1'), 'Start-Process powershell -RedirectStandardOutput log\n', 'utf8');
  await writeFile(join(dir, 'scripts', 'test-spawn.ps1'), "# Run: powershell -File scripts/test-spawn.ps1\nCopy-Item (Join-Path $PSScriptRoot 'spawn.ps1') x\n", 'utf8');
  await writeFile(join(dir, 'scripts', 'test-jobq.ps1'), "Copy-Item (Join-Path $PSScriptRoot 'jobq-spawn.ps1') x\n", 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  g('branch', 'feat/spawn');
  const work = join(await mkdtemp(join(tmpdir(), 'senka-mrs-wt-')), 'spawn');
  g('worktree', 'add', '-q', work, 'feat/spawn');
  const wg: G = (...args) => spawnSync('git', args, { cwd: work, encoding: 'utf8' });
  await writeFile(join(work, 'scripts', 'spawn.ps1'), 'Start-Process cmd /c "powershell 1>log"\n', 'utf8');
  wg('commit', '-qam', 'spawn: no inherited pipes');
  await writeFile(join(dir, 'scripts', 'spawn.ps1'), 'Start-Process powershell -RedirectStandardOutput log -PassThru\n', 'utf8');
  g('commit', '-qam', 'spawn: print the PID');
  return { dir, g, work, wg, tip: String(wg('rev-parse', 'HEAD').stdout).trim() };
}

const SPAWN_BOTH = 'Start-Process cmd /c "powershell 1>log" -PassThru\n';

function spawnDeps(r: { dir: string }, over: Partial<ResolverDeps> = {}): ResolverDeps & { calls: string[]; shown: string[] } {
  const shown: string[] = [];
  const calls: string[] = [];
  const d = deps(r, {
    edit: async (dir) => {
      calls.push('edit');
      await writeFile(join(dir, 'scripts', 'spawn.ps1'), SPAWN_BOTH, 'utf8');
      return { report: 'kept both', touched: ['scripts/spawn.ps1'] };
    },
    proof: async () => (calls.push('proof'), { ok: true }),
    review: async (_job, diff) => (calls.push('review'), shown.push(diff), { pass: true }),
    scriptTest: async (_dir, t) => (calls.push(`test ${t}`), { ok: true, output: '  PASS  pipes close\r\n12 passed, 0 failed\r\n' }),
    ...over,
  });
  return Object.assign(d, { calls, shown });
}

const spawnJob = (r: { dir: string; work: string; tip: string }): MergeJob => ({ ...job(r), branch: 'feat/spawn' });

test('scriptTestsFor picks the tests that name a committed script by its whole name', async () => {
  const r = await scriptConflictRepo();
  assert.deepEqual(await scriptTestsFor(r.dir, ['scripts/spawn.ps1']), ['scripts/test-spawn.ps1']);
  assert.deepEqual(await scriptTestsFor(r.dir, ['scripts/test-jobq.ps1']), ['scripts/test-jobq.ps1'], 'a changed test runs itself');
  assert.deepEqual(await scriptTestsFor(r.dir, ['scripts/jobq.ps1']), [], '"jobq.ps1" is not found inside "jobq-spawn.ps1"');
  assert.deepEqual(await scriptTestsFor(r.dir, ['src/spawn.ps1']), [], 'only files under scripts/');
});

test('the reviewer sees each side\'s change, the result against BOTH sides, and the script tests that passed after the merge', async () => {
  const r = await scriptConflictRepo();
  const d = spawnDeps(r);
  const res = await resolveConflict(d, spawnJob(r), 1);
  assert.equal(res.ok, true, res.ok ? '' : res.why);
  assert.deepEqual(d.calls, ['edit', 'proof', 'test scripts/test-spawn.ps1', 'review']);
  const shown = d.shown[0] ?? '';
  assert.match(shown, /### Script tests run on the merged files\nscripts\/test-spawn\.ps1: PASS\n {2}PASS {2}pipes close\n12 passed, 0 failed/);
  assert.match(shown, /### What the branch changed \(common ancestor -> branch\)[\s\S]*\+Start-Process cmd \/c "powershell 1>log"\n/);
  assert.match(shown, /### What main changed \(common ancestor -> main\)[\s\S]*\+Start-Process powershell -RedirectStandardOutput log -PassThru/);
  assert.match(shown, /### The result against the branch side \(git diff --cached HEAD\)[\s\S]*-Start-Process cmd \/c "powershell 1>log"\n\+Start-Process cmd \/c "powershell 1>log" -PassThru/);
  assert.match(shown, /### The result against main \(git diff --cached MERGE_HEAD\)[\s\S]*-Start-Process powershell -RedirectStandardOutput log -PassThru\n\+Start-Process cmd/);
  assert.doesNotMatch(shown, /\r/, 'no carriage returns from Windows output');
  if (res.ok) await res.cleanup();
});

test('a script test failing after the merge is sent back with its output, never reviewed, and the owner hears it failed after the merge', async () => {
  const r = await scriptConflictRepo();
  const tasks: string[] = [];
  const d = spawnDeps(r, {
    edit: async (dir, task) => {
      tasks.push(task);
      await writeFile(join(dir, 'scripts', 'spawn.ps1'), SPAWN_BOTH, 'utf8');
      return { report: 'kept both', touched: ['scripts/spawn.ps1'] };
    },
    scriptTest: async () => ({ ok: false, output: '  FAIL  submit\'s pipes close within 15 s (took 20 s)\n11 passed, 1 failed\n' }),
  });
  const res = await resolveConflict(d, spawnJob(r), 1);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.infra, false);
  assert.ok(!d.calls.includes('review'), 'a red merge is never put to the reviewer');
  assert.match(tasks[1] ?? '', /fails AFTER the merge:\nscripts\/test-spawn\.ps1 FAILS after the merge\. Its output:\n {2}FAIL {2}submit's pipes/);
  assert.match(res.why, /^the combined code still fails the checks after a fix round -- after the merge: scripts\/test-spawn\.ps1 fails after the merge: FAIL submit's pipes close within 15 s \(took 20 s\) 11 passed, 1 failed$/);
  await res.cleanup();
});

test('without a way to run script tests the reviewer is told they did NOT run', async () => {
  const r = await scriptConflictRepo();
  const d = spawnDeps(r);
  delete (d as { scriptTest?: unknown }).scriptTest;
  const res = await resolveConflict(d, spawnJob(r), 1);
  assert.equal(res.ok, true, res.ok ? '' : res.why);
  assert.match(d.shown[0] ?? '', /NOT RUN \(this machine cannot run them\): scripts\/test-spawn\.ps1/);
  if (res.ok) await res.cleanup();
});

test('the same merge stopped once is not combined and reviewed again; a moved target is tried again', async () => {
  const r = await scriptConflictRepo();
  const verdicts = mergeVerdicts(join(await mkdtemp(join(tmpdir(), 'senka-verdicts-')), 'merge-verdicts.json'));
  const refusing = () => spawnDeps(r, { verdicts, review: async () => ({ pass: false, items: 'show both sides' }) });
  const first = refusing();
  const a = await resolveConflict(first, spawnJob(r), 1);
  assert.equal(a.ok, false);
  if (a.ok) return;
  await a.cleanup();
  assert.equal(first.calls.filter((c) => c === 'edit').length, 2);

  const again = refusing();
  const b = await resolveConflict(again, spawnJob(r), 2);
  assert.equal(b.ok, false);
  if (b.ok) return;
  assert.deepEqual(again.calls, [], 'no model, no test, no reviewer');
  assert.equal(b.infra, false);
  assert.equal(b.why, `${a.why} (the same merge was stopped before and was not tried again; it is tried when the branch or main changes)`);
  await b.cleanup();

  await writeFile(join(r.dir, 'other.txt'), 'moved\n', 'utf8');
  r.g('add', 'other.txt');
  r.g('commit', '-qm', 'main moves');
  const moved = refusing();
  const c = await resolveConflict(moved, spawnJob(r), 3);
  assert.ok(moved.calls.includes('edit'), 'a different merge is combined again');
  if (!c.ok) await c.cleanup();
});
