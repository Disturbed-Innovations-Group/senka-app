/**
 * A session starting in a shared, dirty checkout is told whose files are there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { measureScope, scopeNotice } from './scope-guard.ts';

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scope-'));
  const git = (...a: string[]): void => void execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(dir, 'a.txt'), 'x', 'utf8');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');
  return dir;
}

test('a clean folder says nothing', async () => {
  const facts = await measureScope(await repo());
  assert.notEqual(facts, null);
  assert.equal(scopeNotice(facts!), null);
});

test("the main checkout with another session's files gets the warning, with the count and paths", async () => {
  const dir = await repo();
  await writeFile(join(dir, 'a.txt'), 'changed by someone else', 'utf8');
  await writeFile(join(dir, 'theirs.ts'), 'new', 'utf8');

  const facts = await measureScope(dir);
  assert.equal(facts?.mainCheckout, true);
  const notice = scopeNotice(facts!) ?? '';
  assert.match(notice, /SESSION SCOPE WARNING/);
  assert.match(notice, /2 uncommitted file/);
  assert.match(notice, /theirs\.ts/);
  // The modified tracked file is the FIRST porcelain line (` M a.txt`), the
  // one whose leading space the git helper trims away.
  assert.deepEqual([...facts!.dirty].sort(), ['a.txt', 'theirs.ts'], 'paths are whole, not cut by a column offset');
  assert.match(notice, /git worktree add/, 'no new-session.ps1 here, so the plain git form');
});

test('a repository with new-session.ps1 is told to use it', async () => {
  const dir = await repo();
  await mkdir(join(dir, 'scripts'));
  await writeFile(join(dir, 'scripts', 'new-session.ps1'), '# x', 'utf8');
  const notice = scopeNotice((await measureScope(dir))!) ?? '';
  assert.match(notice, /new-session\.ps1 <slug>/);
});

test('a dirty WORKTREE gets the milder note, not the shared-checkout warning', async () => {
  const dir = await repo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-scope-wt-')), 'wt');
  execFileSync('git', ['worktree', 'add', '-q', wt, '-b', 'feat/x'], { cwd: dir, stdio: 'ignore' });
  await writeFile(join(wt, 'left-over.ts'), 'x', 'utf8');

  const facts = await measureScope(wt);
  assert.equal(facts?.mainCheckout, false);
  const notice = scopeNotice(facts!) ?? '';
  assert.match(notice, /SESSION SCOPE NOTE/);
  assert.doesNotMatch(notice, /WARNING/);
});

test('outside any repository nothing is said', async () => {
  assert.equal(await measureScope(await mkdtemp(join(tmpdir(), 'senka-norepo-'))), null);
});
