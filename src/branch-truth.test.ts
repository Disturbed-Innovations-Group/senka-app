/**
 * Three things the pills were getting wrong, all of them by assuming.
 *
 * Measured 2026-09-23 on the owner's screen. A session reported:
 *
 *   WHERE  main - 9 files, +291 -1
 *   FILES  before_turn.txt, fix_again.cjs, fix_css.cjs, patch_app.py ...
 *
 * Its actual work was committed on `feat/compact-work`, in a sibling worktree.
 * Those nine files were stale scratch nobody had cleaned up in the main
 * checkout. And the merge pill said "into development" -- a branch Senka's
 * repository does not have.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { integrationBranch, checkouts } from './worktree.ts';
import { Store } from './state.ts';

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');

async function repo(defaultBranch: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-branch-'));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', defaultBranch);
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  await writeFile(join(dir, 'a.txt'), 'x', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'first');
  return dir;
}

test('a repository WITH development merges into development', async () => {
  const dir = await repo('main');
  spawnSync('git', ['branch', 'development'], { cwd: dir });
  assert.equal(await integrationBranch(dir), 'development');
});

test('a repository WITHOUT development merges into its own default', async () => {
  /**
   * Senka's own case, and the reason this is read rather than named. Its
   * repository has no `development` -- `main` is both the integration and the
   * production branch -- so a pill saying "merged into development" was telling
   * the owner something false in one of the two repos he uses daily.
   */
  const dir = await repo('main');
  assert.equal(await integrationBranch(dir), 'main');
});

test('a repository on a differently-named default is not forced to main either', async () => {
  // The guard against swapping one hard-coded name for another.
  const dir = await repo('trunk');
  assert.equal(await integrationBranch(dir), 'trunk');
});

test('a folder that is not a repository answers null, never a guess', async () => {
  assert.equal(await integrationBranch(await mkdtemp(join(tmpdir(), 'senka-plain-'))), null);
});

test('every checkout of a repository is listed, with its branch', async () => {
  // The measurement that replaced guessing. That machine has fifteen
  // worktrees, most abandoned; "the most recently touched one" would be a
  // lottery, so the answer comes from git.
  const dir = await repo('main');
  const wt = join(dir, '..', `wt-${Math.random().toString(36).slice(2, 8)}`);
  spawnSync('git', ['worktree', 'add', wt, '-b', 'feat/thing'], { cwd: dir, encoding: 'utf8' });

  const all = await checkouts(dir);
  assert.ok(all.some((c) => c.branch === 'main'), 'the main checkout is there');
  assert.ok(all.some((c) => c.branch === 'feat/thing'), 'and so is the worktree');
});

test('a session remembers where its work moved', async () => {
  /**
   * The heart of it. A session's `workDir` is fixed at creation and the work
   * usually is not there: the owner's rules say a substantial task gets its own
   * worktree and branch.
   *
   * Recorded rather than asked for. A tool the model calls to report a move is
   * a tool the model forgets -- measured 2026-09-20 on the rename tool: 46
   * session logs held exactly ONE record, and that one came from the panel.
   */
  const root = await mkdtemp(join(tmpdir(), 'senka-store-'));
  await mkdir(join(root, 'sessions'), { recursive: true });
  const store = new Store(root);

  const id = await store.create('t', 'C:\\repo', []);
  let snap = await store.load(id);
  assert.equal(snap?.movedTo, undefined, 'a session that never moved carries nothing');

  await store.append(id, {
    t: 'moved',
    at: new Date().toISOString(),
    workDir: 'C:\\repo-wt\\thing',
    branch: 'feat/thing',
  });

  snap = await store.load(id);
  assert.equal(snap?.movedTo?.dir, 'C:\\repo-wt\\thing', 'the folder is remembered');
  assert.equal(snap?.movedTo?.branch, 'feat/thing', 'and the branch with it');
  assert.equal(snap?.workDir, 'C:\\repo', 'the original repository is NOT overwritten');
});

test('the last move wins, because work can move twice', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-store-'));
  await mkdir(join(root, 'sessions'), { recursive: true });
  const store = new Store(root);
  const id = await store.create('t', 'C:\\repo', []);

  for (const [dir, branch] of [['C:\\wt\\one', 'feat/one'], ['C:\\wt\\two', 'feat/two']]) {
    await store.append(id, { t: 'moved', at: new Date().toISOString(), workDir: dir as string, branch: branch as string });
  }

  const snap = await store.load(id);
  assert.equal(snap?.movedTo?.branch, 'feat/two', 'the latest move is the one that counts');
});

// "The daemon notices a worktree the model makes" used to live here as a
// source-text match on daemon.ts. Since 2026-09-24 the move is where writes
// go, so it is proven by RUNNING it instead: src/session-roots.test.ts makes
// a real repository, has a scripted model run `git worktree add` through the
// daemon, and checks where the next write lands on disk -- including a
// failed add, a pre-existing folder, and both argument orders.

test('ship it refuses to publish a repository that is not the session\'s', async () => {
  /**
   * The chain belongs to ONE repository -- the queue is configured with its
   * script and its folder. Pressing the button from a session working somewhere
   * else used to submit that chain anyway, publishing a different project than
   * the one on screen. Nothing about the panel could have predicted that.
   */
  const { sameRepo } = await import('./daemon.ts');

  // RUN, not read. A first version of this test asserted on the source text
  // `owns !== mine` and passed against `false && owns !== mine` -- the string
  // was still there. A guard checked by eye is a guard that can be switched off
  // with nothing noticing.
  assert.equal(sameRepo('C:\\repo', 'C:\\repo'), true, 'the same folder is the same repo');
  assert.equal(sameRepo('C:\\repo', 'C:\\other'), false, 'a different one is not');
  assert.equal(sameRepo('C:\\repo', 'C:\\repo\\'), true, 'a trailing separator is the same folder');
  assert.equal(sameRepo('c:\\repo', 'C:\\REPO'), true, 'and so is a differently-cased drive');

  const src = await read('src', 'daemon.ts');
  // The route lives in merge-routes.ts since 2026-10-02; the daemon hands it
  // its own queueFor and its own refusal sentence.
  const routes = await read('src', 'merge-routes.ts');
  const at = routes.indexOf("path.endsWith('/ship-it')");
  assert.notEqual(at, -1, 'ship it is bound to a session');
  const block = routes.slice(at, at + 2400);

  // Since 2026-09-25 the queue is THIS session's repository's own, found
  // from the folder -- never one fixed path -- and a repository without one
  // is refused in words.
  assert.match(block, /await d\.queueFor\(snap\)/, 'the route asks for the session repository\'s queue');
  assert.match(src, /queueFor: \(snap\) => this\.queueFor\(snap\)/, 'which is the daemon\'s own queueFor');
  assert.match(block, /error: d\.noShipPath/, 'and says why it refused');
  assert.match(src, /noShipPath: NO_SHIP_PATH/);
  assert.match(src, /const NO_SHIP_PATH =\s*'[^']*no production path here'/);
});

test('the panel names the real destination, never the word development', async () => {
  const app = await read('web', 'app.js');
  const fn = app.slice(app.indexOf('async function pillMerge('));
  const body = fn.slice(0, fn.indexOf('\n  /**\n   * Ship it'));

  assert.match(body, /r\.target/, 'it uses the destination the daemon measured');
  assert.equal(
    /into development —/.test(body),
    false,
    'and does not hard-code a branch name that one repo does not have',
  );
});
