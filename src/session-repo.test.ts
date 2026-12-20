/**
 * Which repository a session's folder belongs to, against real git.
 *
 * A real repository and a real worktree rather than a mocked lookup: the whole
 * claim is that git, not the folder name, decides -- a mock would only prove
 * the mock.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionRepos, guessRepo } from './session-repo.ts';

// Real git, with a wait long enough that a loaded machine cannot turn a slow
// answer into a missing one -- the timeout has its own test below.
const real = () => new SessionRepos(process.cwd(), undefined, 60_000, 30_000);

const key = (p: string | undefined) => (p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

async function repoWithWorktree(): Promise<{ root: string; wt: string }> {
  const top = await realpath(await mkdtemp(join(tmpdir(), 'senka-srepo-')));
  const root = join(top, 'proj');
  await mkdir(root);
  const git = (...a: string[]) => execFileSync('git', a, { cwd: root, windowsHide: true, stdio: 'pipe' });
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
  const wt = join(top, 'proj-wt', 'feature');
  git('worktree', 'add', '-q', wt, '-b', 'feature');
  return { root, wt };
}

describe('the repository of a session folder', () => {
  it('answers the main checkout for a worktree, as git sees it', async () => {
    const { root, wt } = await repoWithWorktree();
    const r = real();
    assert.equal(key(await r.repoOf(wt)), key(root));
    assert.equal(key(await r.repoOf(root)), key(root));
  });

  it('gives one answer for every spelling of one folder', async () => {
    const { root } = await repoWithWorktree();
    const r = real();
    const answers = new Set(
      await Promise.all([root, root.replace(/\\/g, '/'), `${root}\\`, `${root}/`].map(async (p) => key(await r.repoOf(p)))),
    );
    assert.equal(answers.size, 1, `one repository, got ${[...answers].join(' | ')}`);
  });

  it('falls back to the <repo>-wt layout for a worktree folder that is gone', async () => {
    const { root, wt } = await repoWithWorktree();
    const gone = join(wt, '..', 'auto-merge');
    assert.equal(key(await guessRepo(gone)), key(root));
    assert.equal(key(await real().repoOf(gone)), key(root));
  });

  it('keeps a gone folder as its own entry when no sibling repository exists', async () => {
    const top = await mkdtemp(join(tmpdir(), 'senka-srepo-'));
    const gone = join(top, 'nothing-wt', 'x');
    assert.equal(key(await real().repoOf(gone)), key(gone));
  });

  it('keeps a plain folder that is not a repository as itself', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-srepo-plain-'));
    assert.equal(key(await real().repoOf(dir)), key(dir));
  });

  it('answers nothing for a session with no folder, rather than inventing one', async () => {
    const r = real();
    assert.equal(await r.repoOf(undefined), undefined);
    assert.equal(await r.repoOf('  '), undefined);
  });

  it('does not report a git failure as the answer, and asks again later', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-srepo-fail-'));
    let calls = 0;
    const r = new SessionRepos(process.cwd(), async () => {
      calls++;
      throw new Error('git exploded');
    }, 0, 5_000);
    assert.equal(key(await r.repoOf(dir)), key(dir), 'falls back to the folder');
    await r.repoOf(dir);
    assert.equal(calls, 2, 'a failure is not cached as truth');
  });

  it('bounds concurrent lookups on a cold rail without dropping results', async () => {
    const root = await mkdtemp(join(tmpdir(), 'senka-srepo-batch-'));
    const dirs = Array.from({ length: 24 }, (_, i) => join(root, String(i)));
    await Promise.all(dirs.map((dir) => mkdir(dir)));
    let active = 0;
    let peak = 0;
    const r = new SessionRepos(root, async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 40));
      active--;
      return root;
    }, 60_000, 5_000);
    assert.deepEqual(await Promise.all(dirs.map((dir) => r.repoOf(dir))), dirs.map(() => root));
    assert.equal(peak, 8);
  });

  it('never holds the poll on a git that hangs, and asks it only once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-srepo-hang-'));
    let calls = 0;
    let finish: (v: string) => void = () => {};
    const r = new SessionRepos(process.cwd(), () => {
      calls++;
      return new Promise<string>((done) => (finish = done));
    }, 60_000, 50);
    const t0 = Date.now();
    assert.equal(await r.repoOf(dir), undefined, 'the row goes out without a repository');
    assert.ok(Date.now() - t0 < 1_000, 'and the poll did not wait on git');
    assert.equal(await r.repoOf(dir), undefined, 'still pending on the next poll');
    assert.equal(calls, 1, 'a slow folder is not asked again while it is still being asked');
    finish('C:\\the\\repo');
    await new Promise((d) => setTimeout(d, 10));
    assert.equal(await r.repoOf(dir), 'C:\\the\\repo', 'the late answer is there for the next poll');
  });

  it('re-asks a folder git called "not a repository", instead of believing it forever', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-srepo-null-'));
    let calls = 0;
    const r = new SessionRepos(process.cwd(), async () => {
      calls++;
      return null;
    }, 0);
    assert.equal(key(await r.repoOf(dir)), key(dir), 'its own entry');
    await r.repoOf(dir);
    assert.equal(calls, 2, 'asked again once the short hold runs out');
  });
});
