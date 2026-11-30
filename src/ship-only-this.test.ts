/**
 * "Ship only this": the sheet offers it when the session's branch carries
 * other waiting work, the route passes `only` through without the ancestor-
 * drag refusal, and the daemon cherry-picks the branch's own commits.
 * Source-pattern checks, like the other panel tests: this project has no DOM.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitBin } from './git-bin.ts';
import { applyShipOnly, ownCommits } from './ship-only.ts';
import { sessionShipPlan } from './session-ship.ts';

const read = (p: string) => readFile(new URL(p, import.meta.url), 'utf8');

test('the Ship it pill opens a choice first, and posts only:true for the first answer', async () => {
  const app = await read('../web/app.js');
  assert.match(app, /function openShipChoice\(/);
  assert.match(app, /Ship only this/);
  assert.match(app, /const payload = \{ branches: picked, \.\.\.\(only \? \{ only: true \} : \{\}\)/);
  assert.match(app, /body: JSON\.stringify\(payload\)/);
});

test('the route skips the carries refusal for only, and the daemon cherry-picks own commits', async () => {
  const routes = await read('./merge-routes.ts');
  assert.match(routes, /plan\.waiting\.map\(\(w\) => \(\{ \.\.\.w, carries: \[\] \}\)\)/);
  assert.match(routes, /shipThroughMerges\(id, shipSnap, root, chosen\.branches, plan, only, packageBranches\)/);
  const daemon = await read('./daemon.ts');
  const helper = await read('./ship-only.ts');
  // --cherry-pick --right-only: commits production already holds as copies are not picked again (2026-10-30).
  assert.match(daemon, /const commits = await ownCommits\(root, plan\.production, row, plan\.waiting\);/);
  assert.match(helper, /'rev-list', '--reverse', '--no-merges', '--cherry-pick', '--right-only', `\$\{production\}\.\.\.\$\{row\.tip\}`/);
  // One landing's delta is all of a session's work only when it landed once (2026-11-16).
  assert.match(daemon, /applyShipOnly\(tmp, commits, landings === 1 \? row\.merge : null\)/);
  assert.match(helper, /'cherry-pick', '-x', commit/);
  assert.match(helper, /`\$\{resolvedMerge\}\^1`, resolvedMerge/);
  // Every partial ship, not only "ship only this" (2026-11-11: per-branch ships left main 11 commits outside development).
  assert.match(daemon, /isPartialShip\(job\.branch, integration\)\) \{\s*const queued = await this\.queueBackmerge\(job, integration\);/, 'a partial ship schedules the production backmerge');
  assert.match(daemon, /healPromotion: async \(job, runNow\) => \{[\s\S]{0,1800}this\.queueBackmerge\(job, integration\)/, 'a blocked ship merges production back through the same function');
  // The retried ship carries the backmerge and nothing else (owner's rule: only what was ticked ships).
  assert.match(daemon, /'rev-list', '--count', '--first-parent', `\$\{job\.tip\}\.\.\$\{tip\}`\][\s\S]{0,80}since\.text\.trim\(\) !== '1'/);
  assert.match(daemon, /this\.enqueueMerge\(job\.sessionId, `backmerge:/, 'the backmerge uses the same merge queue');
  // Its own branch and folder (2026-11-08): queued as main from the folder holding main, the orchestrator refused it.
  assert.match(daemon, /const from = await prepareBackmerge\(job\.root, job\.target\);/);
  assert.match(daemon, /from\.dir, from\.branch, integration\)/);
  assert.doesNotMatch(daemon, /enqueueMerge\([^)]*at\(job\), job\.target, integration\)/, 'never production itself from the ship folder');
  assert.match(daemon, /removeLandedBackmerges\(job\.root, prod, job\.target\)/, 'a landed backmerge leaves no branch or folder behind');
  assert.match(daemon, /finally \{\s*await run\(\['worktree', 'remove', '--force', tmp\]\);\s*\}/, 'the detached scratch checkout is removed on success and failure');
});

test('a failed solo preflight offers the verified package in a card and waits for its answer', async () => {
  const app = await read('../web/app.js');
  const routes = await read('./merge-routes.ts');
  const daemon = await read('./daemon.ts');
  const helper = await read('./ship-only.ts');
  assert.match(helper, /export async function applyShipOnlyPackage/);
  assert.match(daemon, /const proposal = await applyShipOnlyPackage\(tmp, plan\.production, row, plan\.waiting\)/);
  assert.match(daemon, /JSON\.stringify\(packageBranches\) !== JSON\.stringify\(proposal\.plan\.branches\)/);
  assert.match(routes, /else if \('needsShipPackage' in r\) d\.json\(res, 200, r\)/);
  assert.match(app, /function openShipPackage\(/);
  assert.match(app, /needsShipPackage === true/);
  assert.match(app, /payload\.packageBranches = approved/);
  assert.match(app, /Ship together/);
  assert.match(app, /It will not add anything unless you choose Ship together/);
});

test('a refused Ship it is shown in a window and written to the daemon log, not only one trace line', async () => {
  const app = await read('../web/app.js');
  assert.match(app, /function showShipRefusal\(error\)/);
  assert.match(app, /Ship it: NOTHING was shipped/);
  assert.match(app, /showShipRefusal\(String\(r\.error \?\? 'ship it was not queued'\)\)/);
  const routes = await read('./merge-routes.ts');
  assert.match(routes, /console\.error\(`ship it: session \$\{id\.slice\(0, 8\)\} NOT shipped -- \$\{error\}`\)/);
  assert.doesNotMatch(routes, /: \{ ok: false, error: r\.(output|error) \}/);
});

// A real repository: the session landed twice -- its branch, then the resolved
// copy Senka made when its second submission conflicted (same file and lines
// as the first, a different patch). Both carry other sessions' work. Ship it
// sends them one after the other as the plan orders them, through the same
// commit list and the same apply the daemon's "only" path uses.
test('two own branches that drag others ship one after the other: the work lands once, no one else\'s', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ship-two-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const g = (...args: string[]) => execFileSync(gitBin(), args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = async (file: string, text: string, msg: string) => {
    await writeFile(join(dir, file), text, 'utf8');
    g('add', '--', file);
    g('commit', '-q', '-m', msg);
    return g('rev-parse', 'HEAD');
  };
  g('init', '-q', '-b', 'main');
  g('config', 'user.name', 'Senka Test');
  g('config', 'user.email', 'senka@test.invalid');
  g('config', 'core.autocrlf', 'false');
  await commit('f.txt', 'base\n', 'base');
  g('branch', 'development');
  // Other session A lands.
  g('checkout', '-q', '-b', 'wip/other-a', 'main');
  const otherA = await commit('other-a.txt', 'must not ship\n', 'other a');
  g('checkout', '-q', 'development');
  g('merge', '-q', '--no-ff', '-m', "Merge branch 'wip/other-a' into development", 'wip/other-a');
  const mergeA = g('rev-parse', 'HEAD');
  // This session syncs development in (so it carries A), then lands its first change.
  g('checkout', '-q', '-b', 'wip/s', 'main');
  g('merge', '-q', '--no-ff', '-m', "Merge branch 'development' into wip/s", 'development');
  const s1 = await commit('f.txt', 's1\n', 'session change 1');
  g('checkout', '-q', 'development');
  g('merge', '-q', '--no-ff', '-m', "Merge branch 'wip/s' into development", 'wip/s');
  const mergeS1 = g('rev-parse', 'HEAD');
  // Other session B rewrites the same line on development.
  g('checkout', '-q', '-b', 'wip/other-b', 'development');
  const otherB = await commit('f.txt', 'b\n', 'other b');
  g('checkout', '-q', 'development');
  g('merge', '-q', '--no-ff', '-m', "Merge branch 'wip/other-b' into development", 'wip/other-b');
  const mergeB = g('rev-parse', 'HEAD');
  // This session changes the same line again: the submission conflicts, so a
  // resolved copy is cut from its tip and development is merged into it.
  g('checkout', '-q', 'wip/s');
  await commit('f.txt', 's2\n', 'session change 2');
  g('checkout', '-q', '-b', 'repair/s--resolved-x-1');
  assert.throws(() => g('merge', '-q', '--no-ff', '-m', "Merge branch 'development' into repair/s--resolved-x-1", 'development'), 'the fixture must conflict');
  await writeFile(join(dir, 'f.txt'), 'b\ns2\n', 'utf8');
  g('add', '--', 'f.txt');
  g('commit', '-q', '--no-edit');
  const repair = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'development');
  g('merge', '-q', '--no-ff', '-m', "Merge branch 'repair/s--resolved-x-1' into development", 'repair/s--resolved-x-1');
  const mergeS2 = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');

  const waiting = [
    { branch: 'wip/other-a', origin: 'other' as const, merge: mergeA, tip: otherA, at: '2026-11-16T09:00:00Z', carries: [] },
    { branch: 'repair/s--resolved-x-1', origin: 'current' as const, merge: mergeS2, tip: repair, at: '2026-11-16T12:00:00Z', carries: ['wip/other-a', 'wip/s', 'wip/other-b'] },
    { branch: 'wip/s', origin: 'current' as const, merge: mergeS1, tip: s1, at: '2026-11-16T10:00:00Z', carries: ['wip/other-a'] },
    { branch: 'wip/other-b', origin: 'other' as const, merge: mergeB, tip: otherB, at: '2026-11-16T11:00:00Z', carries: ['wip/other-a', 'wip/s'] },
  ];
  const refsBefore = g('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/wip', 'refs/heads/repair', 'refs/heads/development');
  const items = sessionShipPlan([{ label: 'senka', ok: true, via: 'push', waiting }]);
  const order = items.map((x) => (x.state === 'ready' ? x.branches : []));
  assert.deepEqual(order, [['wip/s'], ['repair/s--resolved-x-1']], 'oldest landing first, one branch per ship');

  for (const b of order.flat()) {
    const row = waiting.find((w) => w.branch === b)!;
    const commits = await ownCommits(dir, 'main', row, waiting);
    assert.ok(commits !== null && commits.length > 0, `${b} has its own commits to ship`);
    const tmp = join(dir, '..', `${b.replace(/\W+/g, '-')}-${Date.now()}`);
    g('worktree', 'add', '-q', '--detach', tmp, 'main');
    try {
      const landings = waiting.filter((w) => w.branch === b).length;
      const applied = await applyShipOnly(tmp, commits, landings === 1 ? row.merge : null);
      t.diagnostic(`${b}: ${commits.length} own commit(s) -> ${JSON.stringify(applied)}`);
      assert.equal(applied.ok, true, `${b} applies without a conflict`);
      g('branch', `ship/only-${b.replace(/\W+/g, '-')}`, execFileSync(gitBin(), ['rev-parse', 'HEAD'], { cwd: tmp, encoding: 'utf8' }).trim());
    } finally {
      g('worktree', 'remove', '--force', tmp);
    }
    g('merge', '-q', '--ff-only', `ship/only-${b.replace(/\W+/g, '-')}`);
  }

  // (b) the session's work is on main exactly once; (c) no other session's commit or file went.
  const subjects = g('log', '--format=%s', 'main').split('\n');
  assert.deepEqual(subjects.filter((s) => s.startsWith('session change')), ['session change 2', 'session change 1']);
  assert.equal(g('show', 'main:f.txt'), 's2');
  assert.equal(subjects.some((s) => s.startsWith('other') || s.startsWith('Merge')), false);
  assert.throws(() => g('cat-file', '-e', 'main:other-a.txt'));
  for (const other of [otherA, otherB]) assert.throws(() => g('merge-base', '--is-ancestor', other, 'main'));
  // (d) every branch -- the session's and the others' -- points where it did.
  assert.equal(g('for-each-ref', '--format=%(refname:short) %(objectname)', 'refs/heads/wip', 'refs/heads/repair', 'refs/heads/development'), refsBefore);
});
