/**
 * Branch facts (branch-facts.ts), measured on a real repository: the block a
 * worker reads before the task must name the branch's own commits, how far the
 * integration branch has moved, and where a trial merge conflicts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { measureBranchFacts, branchFactsText, branchFactsUnmeasured } from './branch-facts.ts';

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

test('a repository that declares no integration branch is not told its feature branch IS one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-bf-none-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'f.txt'), 'A\n', 'utf8');
  git(dir, 'add', 'f.txt');
  git(dir, 'commit', '-qm', 'A');
  git(dir, 'checkout', '-q', '-b', 'feat/x');
  // No development, no origin/HEAD: integrationBranch falls back to feat/x itself.
  const facts = await measureBranchFacts(dir);
  assert.equal(facts.targetGuessed, true);
  const text = branchFactsText(facts) ?? '';
  assert.doesNotMatch(text, /This IS the integration branch/);
  assert.match(text, /No integration branch is declared here/);
});

test('a branch whose target moved on names its own commit and the conflicting file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-bf-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'f.txt'), 'A\n', 'utf8');
  git(dir, 'add', 'f.txt');
  git(dir, 'commit', '-qm', 'A: start');
  // B on the work branch...
  git(dir, 'checkout', '-q', '-b', 'wip/session-x');
  await writeFile(join(dir, 'f.txt'), 'B\n', 'utf8');
  git(dir, 'commit', '-qam', 'feat: the task, already done here');
  // ...and C on main, touching the same line.
  git(dir, 'checkout', '-q', 'main');
  await writeFile(join(dir, 'f.txt'), 'C\n', 'utf8');
  git(dir, 'commit', '-qam', 'C: main moves on');
  git(dir, 'checkout', '-q', 'wip/session-x');
  // No `development` and no remote: the remote's declared default is how
  // this repository names its integration branch (worktree.ts).
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');

  const facts = await measureBranchFacts(dir);
  assert.equal(facts.branch, 'wip/session-x');
  assert.equal(facts.target, 'main');
  assert.equal(facts.ahead, 1);
  assert.equal(facts.behind, 1);
  assert.deepEqual(facts.conflicts, ['f.txt']);

  const text = branchFactsText(facts) ?? '';
  assert.match(text, /^BRANCH STATE FROM SENKA \(measured \d\d:\d\d:\d\d\): /, 'with the time it was measured');
  assert.match(text, /1 commit main does not have/);
  assert.match(text, /feat: the task, already done here/);
  assert.match(text, /main is 1 commit ahead of this branch; a trial merge conflicts in 1 file: f\.txt/);
  assert.match(text, /the task may already be done here/);
  // Read-only: the trial merge moved nothing.
  assert.equal(git(dir, 'status', '--porcelain').trim(), '');
  assert.equal(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'wip/session-x');
});

test('a plain folder gets no block; a measurement that did not finish is said, not dropped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-bf-plain-'));
  assert.equal(branchFactsText(await measureBranchFacts(dir)), null);
  assert.match(branchFactsUnmeasured(dir, 'git did not answer within 10000 ms'), /not measured \(git did not answer within 10000 ms\)/);
});
