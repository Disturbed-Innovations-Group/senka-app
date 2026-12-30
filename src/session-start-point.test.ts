/**
 * Where a session's own worktree starts (worktree.ts `sessionStartPoint`),
 * measured on a real repository.
 *
 * Measured 2026-10-10: Senka's main checkout sat detached at a commit from
 * 2026-10-02, `git worktree add -b` with no start point took that HEAD, and
 * wip/session-ef858df9 began 180 commits behind development. Its proof failed
 * on tests the session never touched and its work stayed uncommitted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { sessionStartPoint } from './worktree.ts';

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** main and development; development one commit ahead of the old checkout. */
async function repo(): Promise<{ dir: string; old: string; tip: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ssp-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'f.txt'), 'old\n', 'utf8');
  git(dir, 'add', 'f.txt');
  git(dir, 'commit', '-qm', 'old');
  const old = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'branch', 'development');
  // development moves on through a second worktree, as merges do.
  const merger = join(dir, '..', `${dir.split(/[\\/]/).pop()}-merge`);
  git(dir, 'worktree', 'add', '-q', merger, 'development');
  await writeFile(join(merger, 'f.txt'), 'new\n', 'utf8');
  git(merger, 'commit', '-qam', 'new');
  const tip = git(dir, 'rev-parse', 'development');
  return { dir, old, tip };
}

test('a detached, stale shared checkout starts the session at the integration tip', async () => {
  const { dir, old, tip } = await repo();
  git(dir, 'checkout', '-q', '--detach', old);
  const { start, why } = await sessionStartPoint(dir);
  assert.equal(start, 'development');
  assert.equal(why, null);
  // And git really puts the new worktree there, not at the stale HEAD.
  const wt = `${dir}-wt-s`;
  git(dir, 'worktree', 'add', '-q', wt, '-b', 'wip/session-x', start);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal((await readFile(join(wt, 'f.txt'), 'utf8')).trim(), 'new');
});

test('a checkout on the production branch starts at the integration branch', async () => {
  const { dir } = await repo();
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.deepEqual(await sessionStartPoint(dir), { start: 'development', why: null });
});

test('a stale feature branch with no work of its own starts the session at development', async () => {
  const { dir, tip } = await repo();
  git(dir, 'checkout', '-q', '-b', 'feat/foundation');
  const { start } = await sessionStartPoint(dir);
  const wt = `${dir}-session`;
  git(dir, 'worktree', 'add', '-q', wt, '-b', 'wip/session-new', start);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tip);
  assert.equal(git(dir, 'branch', '--show-current'), 'feat/foundation');
});

test('a branch the owner chose stays the base', async () => {
  const { dir } = await repo();
  git(dir, 'checkout', '-q', '-b', 'feat/chosen');
  await writeFile(join(dir, 'own.txt'), 'own work');
  git(dir, 'add', 'own.txt');
  git(dir, 'commit', '-qm', 'feature work');
  // A chosen base carries no reason: it is not a fallback.
  assert.deepEqual(await sessionStartPoint(dir), { start: 'HEAD', why: null });
});

test('a repo whose only branch is main starts at main, which is its integration branch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ssp-solo-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'f.txt'), 'A\n', 'utf8');
  git(dir, 'add', 'f.txt');
  git(dir, 'commit', '-qm', 'A');
  assert.deepEqual(await sessionStartPoint(dir), { start: 'main', why: null });
});

test('falling back to a detached HEAD says why, so it never reads as a chosen base', async () => {
  // No development, no origin/HEAD, detached: the integration branch cannot be named.
  const dir = await mkdtemp(join(tmpdir(), 'senka-ssp-why-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'f.txt'), 'A\n', 'utf8');
  git(dir, 'add', 'f.txt');
  git(dir, 'commit', '-qm', 'A');
  git(dir, 'checkout', '-q', '--detach', 'HEAD');
  const r = await sessionStartPoint(dir);
  assert.equal(r.start, 'HEAD');
  assert.ok(r.why !== null && r.why !== '', 'a fallback names its reason');
});
