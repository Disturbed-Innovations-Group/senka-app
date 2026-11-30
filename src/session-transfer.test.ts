import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { carryWork, ensureFirstCommit, removeOldWorktree, suffixed } from './session-transfer.ts';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', stdio: 'pipe' });

async function repo(content = 'one\n'): Promise<string> {
  const d = await realpath(await mkdtemp(join(tmpdir(), 'senka-carry-')));
  git(d, 'init', '-q', '-b', 'main');
  // A machine with core.autocrlf=true would check a.txt out as CRLF in the target worktree.
  git(d, 'config', 'core.autocrlf', 'false');
  await writeFile(join(d, 'a.txt'), content);
  git(d, 'add', 'a.txt');
  git(d, 'commit', '-qm', 'init');
  git(d, 'branch', 'development');
  return d;
}

/** The session's own worktree of `top`, on wip/s. */
function worktree(top: string, name: string): string {
  const wt = join(top, '..', `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  git(top, 'worktree', 'add', '-q', wt, '-b', 'wip/s', 'development');
  return wt;
}

/** The target worktree the route makes with grantRepo. */
function target(top: string): string {
  const wt = join(top, '..', `to-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  git(top, 'worktree', 'add', '-q', wt, '-b', 'wip/t', 'main');
  return wt;
}

describe('carrying a session to another repository as files', () => {
  it('an edit of a file the target holds differently lands as ONE commit, both kept, with unsaved and untracked files', async () => {
    const top = await repo();
    const to = await repo('different\n');
    const wt = worktree(top, 'wt');
    await writeFile(join(wt, 'a.txt'), 'one\ntwo\n');
    git(wt, 'commit', '-qam', 'feat: two');
    await writeFile(join(wt, 'b.txt'), 'new, committed\n');
    git(wt, 'add', 'b.txt');
    git(wt, 'commit', '-qm', 'b');
    await writeFile(join(wt, 'c.txt'), 'untracked\n');
    const into = target(to);
    const before = Number(git(into, 'rev-list', '--count', 'HEAD').trim());

    const r = await carryWork(wt, into, 'abcd1234');
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(Number(git(into, 'rev-list', '--count', 'HEAD').trim()), before + 1, 'exactly one commit');
    assert.equal(await readFile(join(into, 'a.txt'), 'utf8'), 'different\n', "the target's file is untouched");
    assert.equal(await readFile(join(into, 'a.session-abcd1234.txt'), 'utf8'), 'one\ntwo\n', "the session's gets a suffix");
    assert.equal(await readFile(join(into, 'b.txt'), 'utf8'), 'new, committed\n');
    assert.equal(await readFile(join(into, 'c.txt'), 'utf8'), 'untracked\n');
    assert.equal(git(into, 'status', '--porcelain').trim(), '');
    assert.deepEqual(r.renamed, [{ from: 'a.txt', to: 'a.session-abcd1234.txt' }]);
    assert.match(git(into, 'log', '-1', '--format=%B'), /transfer: session work carried/);
    console.log(`target git log:\n${git(into, 'log', '--format=%h %s', '--name-status')}`);
    // The source was only read.
    assert.match(git(wt, 'status', '--porcelain'), /c\.txt/);
  });

  it('the same content is skipped, not duplicated', async () => {
    const top = await repo();
    const to = await repo();
    const wt = worktree(top, 'wt');
    await writeFile(join(wt, 'same.txt'), 'x\n');
    const into = target(to);
    await writeFile(join(into, 'same.txt'), 'x\n');
    git(into, 'add', 'same.txt');
    git(into, 'commit', '-qm', 'same');
    const r = await carryWork(wt, into, 'abcd1234');
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.deepEqual(r.skipped, ['same.txt']);
    assert.equal(r.commit, null);
    assert.equal(existsSync(join(into, 'same.session-abcd1234.txt')), false);
  });

  it('a suffix never takes a name already there, and keeps the extension', () => {
    const taken = new Set(['a/b.session-x.ts', 'a/b.session-x-2.ts']);
    assert.equal(suffixed('a/b.ts', 'x', (p) => taken.has(p)), 'a/b.session-x-3.ts');
    assert.equal(suffixed('Makefile', 'x', () => false), 'Makefile.session-x');
  });

  it('an empty target gets an empty first commit, then the transfer commit', async () => {
    const top = await repo();
    const wt = worktree(top, 'wt');
    await writeFile(join(wt, 'n.txt'), 'n\n');
    const empty = await realpath(await mkdtemp(join(tmpdir(), 'senka-empty-')));
    git(empty, 'init', '-q', '-b', 'main');
    await writeFile(join(empty, 'stray.txt'), 'not committed\n');
    git(empty, 'add', 'stray.txt');

    const first = await ensureFirstCommit(empty);
    assert.deepEqual(first, { made: true });
    assert.equal(git(empty, 'ls-tree', '-r', '--name-only', 'HEAD').trim(), '', 'the staged stray file did not get in');
    assert.deepEqual(await ensureFirstCommit(empty), { made: false }, 'only once');
    const into = target(empty);
    const r = await carryWork(wt, into, 'abcd1234');
    assert.equal(r.ok, true, JSON.stringify(r));
    const log = git(into, 'log', '--format=%s').trim().split('\n');
    assert.equal(log.length, 2);
    assert.match(log[1] ?? '', /Initial commit/);
    assert.match(log[0] ?? '', /transfer:/);
  });

  it('after success the old worktree and its branch are removed', async () => {
    const top = await repo();
    const to = await repo();
    const wt = worktree(top, 'wt');
    await writeFile(join(wt, 'n.txt'), 'n\n');
    const r = await carryWork(wt, target(to), 'abcd1234');
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok || r.old === null) return assert.fail('the old worktree was not named');
    assert.equal(await removeOldWorktree(r.old), null);
    assert.equal(existsSync(wt), false);
    assert.equal(git(top, 'branch', '--list', 'wip/s').trim(), '');
    assert.doesNotMatch(git(top, 'worktree', 'list'), /wt-/);
  });

  it('a failure leaves the old worktree and its branch exactly as they were', async () => {
    const top = await repo();
    const wt = worktree(top, 'wt');
    await writeFile(join(wt, 'n.txt'), 'n\n');
    const before = git(wt, 'status', '--porcelain');
    const head = git(wt, 'rev-parse', 'HEAD');
    const notRepo = await realpath(await mkdtemp(join(tmpdir(), 'senka-norepo-')));
    const r = await carryWork(wt, notRepo, 'abcd1234');
    assert.equal(r.ok, false);
    assert.equal(existsSync(join(wt, 'n.txt')), true);
    assert.equal(git(wt, 'status', '--porcelain'), before);
    assert.equal(git(wt, 'rev-parse', 'HEAD'), head);
    assert.match(git(top, 'branch', '--list', 'wip/s'), /wip\/s/);
  });

  it('refuses unsaved files in the shared main checkout', async () => {
    const from = await repo();
    git(from, 'checkout', '-qb', 'wip/x');
    await writeFile(join(from, 'dirty.txt'), 'x');
    const r = await carryWork(from, target(await repo()), 'abcd1234');
    assert.equal(r.ok, false);
  });
});
