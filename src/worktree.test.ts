/**
 * Against a real repository, not a mock of git.
 *
 * The behaviours that matter here -- refusing a name that already exists,
 * refusing to remove a folder that holds work -- are git's own, and a double
 * that reimplements them would only prove I can restate my own assumptions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { makeWorktree, removeIfUntouched, resolveBase, listFanoutBranches, syncWithIntegration, commitsAhead, inspect, withoutMergedIn } from './worktree.ts';

function git(args: readonly string[], cwd: string): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    const c = spawn('git', [...args], { cwd, windowsHide: true });
    let text = '';
    c.stdout.on('data', (d: Buffer) => (text += d.toString()));
    c.stderr.on('data', (d: Buffer) => (text += d.toString()));
    c.on('error', (e) => resolve({ code: -1, text: e.message }));
    c.on('close', (code) => resolve({ code: code ?? -1, text: text.trim() }));
  });
}

/** A repo with exactly one commit, so `base` is a real sha rather than a label. */
async function repo(): Promise<{ dir: string; parent: string; base: string }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-wt-'));
  const dir = join(root, 'repo');
  const parent = join(root, 'workers');
  await mkdir(dir, { recursive: true });
  await mkdir(parent, { recursive: true });

  await git(['init', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  await git(['add', 'a.txt'], dir);
  await git(['commit', '-m', 'first'], dir);

  const base = await resolveBase(dir, 'HEAD');
  return { dir, parent, base };
}

test('each worker gets its own directory and branch off the same base', async () => {
  const { dir, parent, base } = await repo();

  const a = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r1' }, 'claude');
  const b = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r1' }, 'gemini');

  assert.notEqual(a.dir, b.dir);
  assert.equal(a.branch, 'fanout/r1/claude');
  assert.equal(b.branch, 'fanout/r1/gemini');

  // Both start from the identical commit -- otherwise their answers are not comparable.
  assert.equal((await git(['rev-parse', 'HEAD'], a.dir)).text, base);
  assert.equal((await git(['rev-parse', 'HEAD'], b.dir)).text, base);
});

test('workers do not see each other, even editing the same path', async () => {
  const { dir, parent, base } = await repo();
  const a = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r2' }, 'a');
  const b = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r2' }, 'b');

  await writeFile(join(a.dir, 'a.txt'), 'from a', 'utf8');
  await writeFile(join(b.dir, 'a.txt'), 'from b', 'utf8');

  assert.match((await git(['status', '--porcelain'], a.dir)).text, /a\.txt/);
  assert.match((await git(['status', '--porcelain'], b.dir)).text, /a\.txt/);
  // And the repo they came from is untouched by either.
  assert.equal((await git(['status', '--porcelain'], dir)).text, '');
});

test('a run id that was already used is refused, not silently reused', async () => {
  // A stale worktree holds a previous run's files; starting there would make a
  // worker report on work it did not do.
  const { dir, parent, base } = await repo();
  await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r3' }, 'a');

  await assert.rejects(
    makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r3' }, 'a'),
    /git worktree add failed/,
  );
});

test('an untouched worktree is cleaned up, branch and all', async () => {
  const { dir, parent, base } = await repo();
  const a = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r4' }, 'idle');

  assert.equal(await removeIfUntouched(dir, a, base), true);
  assert.deepEqual(await listFanoutBranches(dir, 'r4'), [], 'the empty branch goes too');
});

test('a worktree holding UNCOMMITTED work is never removed', async () => {
  // This is the only copy of that worker's answer.
  const { dir, parent, base } = await repo();
  const a = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r5' }, 'busy');
  await writeFile(join(a.dir, 'new.txt'), 'work', 'utf8');

  assert.equal(await removeIfUntouched(dir, a, base), false);
  assert.ok((await readdir(a.dir)).includes('new.txt'), 'the work is still there');
  assert.deepEqual(await listFanoutBranches(dir, 'r5'), ['fanout/r5/busy']);
});

test('a worktree holding a COMMIT is never removed', async () => {
  const { dir, parent, base } = await repo();
  const a = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r6' }, 'committed');
  await writeFile(join(a.dir, 'new.txt'), 'work', 'utf8');
  await git(['add', 'new.txt'], a.dir);
  await git(['commit', '-m', 'worker commit'], a.dir);

  assert.equal(await removeIfUntouched(dir, a, base), false);
  assert.deepEqual(await listFanoutBranches(dir, 'r6'), ['fanout/r6/committed']);
});

test('the branches of a run can be listed, which is how the human chooses', async () => {
  const { dir, parent, base } = await repo();
  for (const id of ['claude', 'gemini', 'kimi']) {
    const wt = await makeWorktree({ repoDir: dir, parentDir: parent, base, runId: 'r7' }, id);
    await writeFile(join(wt.dir, `${id}.txt`), id, 'utf8');
  }

  const found = [...(await listFanoutBranches(dir, 'r7'))].sort();
  assert.deepEqual(found, ['fanout/r7/claude', 'fanout/r7/gemini', 'fanout/r7/kimi']);
  // Another run's branches are not mixed in.
  assert.deepEqual(await listFanoutBranches(dir, 'r8'), []);
});

test('an unresolvable base fails loudly rather than defaulting to HEAD', async () => {
  const { dir } = await repo();
  await assert.rejects(resolveBase(dir, 'no-such-branch'), /cannot resolve no-such-branch/);
});

test('sync brings development into the session branch, and a conflict leaves nothing half-merged', async () => {
  const { dir } = await repo();
  await git(['branch', 'development'], dir);
  await git(['checkout', '-b', 'wip/s'], dir);
  await writeFile(join(dir, 'mine.txt'), 'mine', 'utf8');
  await git(['add', 'mine.txt'], dir);
  await git(['commit', '-m', 'mine'], dir);
  await git(['checkout', 'development'], dir);
  await writeFile(join(dir, 'theirs.txt'), 'theirs', 'utf8');
  await git(['add', 'theirs.txt'], dir);
  await git(['commit', '-m', 'theirs'], dir);
  await git(['checkout', 'wip/s'], dir);

  const r = await syncWithIntegration(dir);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal((await git(['merge-base', '--is-ancestor', 'development', 'HEAD'], dir)).code, 0);

  // Both sides change a.txt: refused, aborted, named.
  await writeFile(join(dir, 'a.txt'), 'session', 'utf8');
  await git(['commit', '-am', 'session a'], dir);
  await git(['checkout', 'development'], dir);
  await writeFile(join(dir, 'a.txt'), 'integration', 'utf8');
  await git(['commit', '-am', 'dev a'], dir);
  await git(['checkout', 'wip/s'], dir);
  const before = (await git(['rev-parse', 'HEAD'], dir)).text;
  const c = await syncWithIntegration(dir);
  assert.equal(c.ok, false);
  assert.deepEqual(c.ok ? [] : c.conflicts, ['a.txt']);
  assert.equal((await git(['rev-parse', 'HEAD'], dir)).text, before);
  assert.equal((await git(['status', '--porcelain'], dir)).text, '', 'nothing half-merged');

  await git(['checkout', 'development'], dir);
  assert.equal((await syncWithIntegration(dir)).ok, false, 'never on the integration branch itself');
});

test('commitsAhead does not count a commit that was cherry-picked into the target', async () => {
  const { dir } = await repo();
  await git(['checkout', '-b', 'sub'], dir);
  await writeFile(join(dir, 'b.txt'), 'b', 'utf8');
  await git(['add', 'b.txt'], dir);
  await git(['commit', '-m', 'sub work'], dir);
  assert.equal(await commitsAhead(dir, 'main'), 1);
  const sha = (await git(['rev-parse', 'HEAD'], dir)).text;
  await git(['checkout', 'main'], dir);
  await git(['cherry-pick', sha], dir);
  await git(['checkout', 'sub'], dir);
  assert.equal(await commitsAhead(dir, 'main'), 0);
});

test('TODO -475: the files of a turn are its own -- what a sync with development brought in is not among them', async () => {
  const { dir } = await repo();
  await git(['branch', 'development'], dir);
  await git(['checkout', '-b', 'wip/s'], dir);
  const base = (await git(['rev-parse', 'HEAD'], dir)).text;
  const commit = async (file: string, text: string, branch: string): Promise<void> => {
    await git(['checkout', branch], dir);
    await writeFile(join(dir, file), text, 'utf8');
    await git(['add', file], dir);
    await git(['commit', '-m', `${branch}: ${file}`], dir);
  };
  const names = async (): Promise<string[]> => {
    const all = await inspect(dir, base);
    assert.ok(all);
    return (await withoutMergedIn(all, dir, base)).files.map((f) => f.path).sort();
  };

  await commit('a.ts', 'mine\n', 'wip/s');
  assert.deepEqual(await names(), ['a.ts'], 'no sync yet: the measurement as it is');
  await commit('b.ts', 'theirs\n', 'development');
  await git(['checkout', 'wip/s'], dir);
  assert.equal((await syncWithIntegration(dir)).ok, true);
  assert.deepEqual((await inspect(dir, base))?.files.map((f) => f.path).sort(), ['a.ts', 'b.ts'], 'against the base both read as changed');
  assert.deepEqual(await names(), ['a.ts'], 'the verifier is given a.ts and not b.ts');

  // The turn's own work that landed in development and came back with the next sync is still its own.
  await git(['checkout', 'development'], dir);
  await git(['merge', '--no-ff', 'wip/s', '-m', 'queue: wip/s'], dir);
  await commit('c.ts', 'theirs again\n', 'development');
  await git(['checkout', 'wip/s'], dir);
  assert.equal((await syncWithIntegration(dir)).ok, true);
  assert.deepEqual(await names(), ['a.ts']);

  // Changed after the sync, committed or not, and a new file: all the turn's.
  await commit('b.ts', 'theirs, then mine\n', 'wip/s');
  await writeFile(join(dir, 'c.ts'), 'edited, not committed\n', 'utf8');
  await writeFile(join(dir, 'new.ts'), 'new\n', 'utf8');
  const work = await withoutMergedIn((await inspect(dir, base))!, dir, base);
  assert.deepEqual(work.files.map((f) => f.path).sort(), ['a.ts', 'b.ts', 'c.ts', 'new.ts']);
  assert.equal(work.added, work.files.reduce((n, f) => n + f.added, 0), 'the totals are of the files kept');
});
