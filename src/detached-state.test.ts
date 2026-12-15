/**
 * A folder on a detached HEAD (a checkout of one commit, no branch name).
 *
 * Measured 2026-12-11: such a session's rail line read "git did not answer"
 * from 2026-12-09 on, although its work reached production the next evening.
 * It was never measured (no branch), never watched (the watcher skipped it),
 * and the line's time moved only when its text did.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { branchState, deliveryChecked, railLineText, BRANCH_STALE_MS } from './branch-state.ts';
import { BranchWatcher } from './branch-watch.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';

const base = { isRepo: true, gitError: null, branch: 'detached', target: 'development', dirty: 0, production: 'main', headCommit: 'abc' } as const;

test('detached HEAD whose commit is in production and whose sites serve it is live, though development lacks it', () => {
  assert.equal(branchState({ ...base, ahead: 2, inProduction: true, remoteVerified: true, shippedLive: true }), 'live');
  assert.equal(branchState({ ...base, ahead: 2, inProduction: true, remoteVerified: true, shippedLive: null }), 'on-main');
});

test('detached HEAD outside production is committed or in development by its commits; without a commit it is not measured', () => {
  assert.equal(branchState({ ...base, ahead: 2, inProduction: false, remoteVerified: true }), 'committed');
  assert.equal(branchState({ ...base, ahead: 0, inProduction: false, remoteVerified: true }), 'in-development');
  assert.equal(branchState({ ...base, headCommit: null, ahead: 0 }), 'unmeasured');
});

test('the watcher follows a detached HEAD by its commit and the shared refs', () => {
  const w = new BranchWatcher();
  const s = (head: string) => ({ id: 's1', repoDir: 'C:\\r', branch: 'detached', target: 'development', production: 'main', head });
  const refs = new Map([['C:\\r', new Map([['refs/heads/main', 'm1'], ['refs/heads/development', 'd1'], ['refs/remotes/origin/main', 'o1']])]]);
  assert.deepEqual([...w.prepare([s('h1')]).get('C:\\r') ?? []].sort(), ['refs/heads/development', 'refs/heads/main', 'refs/remotes/origin/main']);
  assert.equal(w.changed([s('h1')], refs).size, 0);
  assert.deepEqual([...w.changed([s('h2')], refs)], ['s1'], 'checking out another commit');
  const moved = new Map([['C:\\r', new Map([['refs/heads/main', 'm2'], ['refs/heads/development', 'd1'], ['refs/remotes/origin/main', 'o1']])]]);
  assert.deepEqual([...w.changed([s('h2')], moved)], ['s1'], 'a ship moved main');
});

test('the line carries when it was last checked, and goes stale when nobody checked it', () => {
  const at = '2026-12-09T12:39:35.543Z';
  const now = Date.parse(at) + 2 * 24 * 3600_000;
  assert.equal(deliveryChecked({ at, state: 'unmeasured' }, undefined, now).stale, true);
  const fresh = new Date(now - 60_000).toISOString();
  const d = deliveryChecked({ at, state: 'in-development' }, fresh, now);
  assert.deepEqual([d.checkedAt, d.stale], [fresh, false]);
  assert.equal(deliveryChecked({ at, state: 'in-development' }, new Date(now - BRANCH_STALE_MS - 1).toISOString(), now).stale, true);
  assert.equal(deliveryChecked({ at, state: 'live' }, undefined, now).stale, false, 'live does not come back');
  assert.match(railLineText({ at, state: 'unmeasured', text: 'x' }, undefined, now), /STALE/);
  assert.doesNotMatch(railLineText({ at, state: 'live', text: 'x' }, fresh, now), /STALE/);
});

test('a session on a detached HEAD whose commit is on main is measured, not "git did not answer"', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-detached-'));
  const origin = join(root, 'origin.git');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const dir = join(root, 'repo');
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('remote', 'add', 'origin', origin);
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('branch', 'development');
  // A ship merge: it exists on main only, like 862f1f39 in the owner's session.
  g('checkout', '-q', '-b', 'feat/x');
  await writeFile(join(dir, 'x.txt'), 'x', 'utf8');
  g('add', 'x.txt');
  g('commit', '-qm', 'x');
  g('checkout', '-q', 'main');
  g('merge', '--no-ff', '-q', 'feat/x', '-m', 'Merge branch feat/x into main');
  g('push', '-q', 'origin', 'main');
  const wt = join(root, 'session');
  g('worktree', 'add', '-q', '--detach', wt, 'main');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-detached-state-'));
  const mq = join(root, 'mq.ps1');
  await writeFile(mq, "Write-Output 'stub'", 'utf8'); // only so a ship path exists: production is then read from git
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: mq });
  const { port, close } = await daemon.start();
  try {
    const sid = await new Store(stateRoot).create('detached', wt, []);
    const facts = (await (await fetch(`http://127.0.0.1:${port}/api/session/${sid}/branch`)).json()) as Record<string, unknown>;
    assert.notEqual(facts['state'], 'unmeasured', JSON.stringify(facts['line']));
    assert.equal(facts['inProduction'], true, 'a commit on origin/main is in production although development lacks it');

    // A round that could not measure leaves the old line old: it must never read as just checked.
    const d = daemon as unknown as {
      branchFacts: () => Promise<never>; branchWatchTick(): Promise<void>;
      branchChecked: Map<string, string>; branchAttempted: Map<string, number>; branchReporting: Set<string>;
    };
    d.branchFacts = async () => { throw new Error('git is gone'); };
    while (d.branchReporting.size > 0) await new Promise((r) => setTimeout(r, 20));
    d.branchChecked.clear();
    d.branchAttempted.clear();
    await d.branchWatchTick();
    assert.equal(d.branchAttempted.has(sid), true, 'the round did try this session');
    assert.equal(d.branchChecked.has(sid), false, 'a failed measurement is not a check');
  } finally {
    await close();
  }
});
