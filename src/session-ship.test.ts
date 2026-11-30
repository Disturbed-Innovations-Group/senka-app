import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitBin } from './git-bin.ts';
import { sessionFolderFacts, sessionShipPlan } from './session-ship.ts';

const section = { ok: true, integration: 'development', production: 'main', via: 'queue' } as const;

test('sessionShipPlan: only this session\'s branches go, with no ticking; other sessions\' rows stay behind', () => {
  const plan = sessionShipPlan([
    { ...section, label: 'stvorio', waiting: [{ branch: 'wip/session-a', origin: 'current' }, { branch: 'fix/other', origin: 'other' }] },
    { ...section, label: 'senka', repo: 0, via: 'push', waiting: [{ branch: 'fix/stranger', origin: 'other' }] },
  ]);
  assert.deepEqual(plan, [
    { label: 'stvorio', state: 'ready', branches: ['wip/session-a'], only: false, via: 'queue', production: 'main' },
    { label: 'senka', repo: 0, state: 'nothing' },
  ]);
});

test('sessionShipPlan: a repository that is not ready says why, so the owner is asked', () => {
  const plan = sessionShipPlan([
    { label: 'a', ok: false, error: 'git did not answer' },
    { ...section, label: 'b', folder: { ahead: 2, dirty: 0 }, waiting: [{ branch: 'wip/s', origin: 'current' }] },
    { ...section, label: 'c', folder: { ahead: 0, dirty: 1 } },
    { ...section, label: 'd', folder: null },
    { ...section, label: 'e', waiting: [{ branch: 'wip/s', origin: 'current', carries: ['fix/other'] }] },
  ]);
  // e: dragging other work no longer stops it -- it switches to Ship only this (ship-only-queue.test.ts).
  assert.deepEqual(plan.map((x) => x.state), ['not-ready', 'not-ready', 'not-ready', 'not-ready', 'ready']);
  assert.match((plan[1] as { why: string }).why, /2 commits of this session are not in development/);
  assert.equal((plan[4] as { only: boolean }).only, true);
});

test('sessionShipPlan: a branch that drags other work ships its own commits only where the path allows it; one-branch repositories ship whole', () => {
  const plan = sessionShipPlan([
    { ...section, label: 'senka', via: 'push', waiting: [{ branch: 'wip/s', origin: 'current', carries: ['fix/other'] }] },
    { ...section, label: 'hyperme', single: true, aheadCount: 3 },
    { ...section, label: 'quiet', single: true, aheadCount: 0 },
  ]);
  assert.deepEqual(plan, [
    { label: 'senka', state: 'ready', branches: ['wip/s'], only: true, via: 'push', production: 'main', note: "switched to Ship only this -- its branch also carries other work (fix/other), which stays waiting; only this session's own commits go" },
    { label: 'hyperme', state: 'ready', branches: [], only: false, via: 'queue', production: 'main' },
    { label: 'quiet', state: 'nothing' },
  ]);
});

test('sessionShipPlan: Ship it switches to Ship only this for every own branch that drags others, oldest first; other reasons still stop it', () => {
  const own = [
    { branch: 'repair/s-2', origin: 'current', at: '2026-11-16T12:00:00Z', carries: ['wip/s', 'wip/other-a'] },
    { branch: 'wip/s', origin: 'current', at: '2026-11-16T10:00:00Z', carries: ['wip/other-b'] },
    { branch: 'wip/other-a', origin: 'other', at: '2026-11-16T11:00:00Z' },
  ];
  const [a, b] = sessionShipPlan([{ ...section, label: 'senka', via: 'push', waiting: own }]);
  assert.deepEqual([a, b].map((x) => x && x.state === 'ready' && [x.branches, x.only]), [[['wip/s'], true], [['repair/s-2'], true]]);
  assert.match((a as { note: string }).note, /switched to Ship only this.*wip\/other-a, wip\/other-b.*stays waiting/);
  // Never the other sessions' branches, and never swallowing a reason that holds at the same time.
  const blocked = sessionShipPlan([
    { ...section, label: 'dirty', via: 'push', folder: { ahead: 0, dirty: 2 }, waiting: own },
    { ...section, label: 'behind', via: 'push', folder: { ahead: 1, dirty: 0 }, waiting: own },
    { ...section, label: 'clean', via: 'push', waiting: [{ branch: 'wip/s', origin: 'current' }] },
  ]);
  assert.deepEqual(blocked.map((x) => x.state), ['not-ready', 'not-ready', 'ready']);
  assert.match((blocked[0] as { why: string }).why, /2 uncommitted changes/);
  assert.deepEqual(blocked[2], { label: 'clean', state: 'ready', branches: ['wip/s'], only: false, via: 'push', production: 'main' });
});

test('Ship it reports only missing exact changes even when copies have different commit IDs', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ship-facts-'));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });

  const git = (...args: string[]) => execFileSync(gitBin(), args, { cwd: dir, stdio: 'pipe' });
  async function commit(text: string, subject: string) {
    await writeFile(join(dir, 'same.txt'), text);
    git('add', 'same.txt');
    git('commit', '-m', subject);
  }

  git('init', '-b', 'development');
  git('config', 'user.email', 'ship-test@example.com');
  git('config', 'user.name', 'Ship Test');
  git('config', 'commit.gpgsign', 'false');
  await commit('const value = "base";\n', 'base');
  git('switch', '-c', 'session');
  await commit('const value = "a b";\n', 'first original');
  await commit('const value = "next";\n', 'second original');

  async function check(integration: string, missing: number) {
    const folder = await sessionFolderFacts(dir, 'session', integration);
    assert.deepEqual(folder, { ahead: missing, dirty: 0 });
    const [item] = sessionShipPlan([{
      ...section, label: 'test repo', folder, waiting: [{ branch: 'session', origin: 'current' }],
    }]);
    assert.equal(item?.state, missing === 0 ? 'ready' : 'not-ready');
    if (item?.state === 'not-ready') {
      assert.match(item.why, new RegExp(`^${missing} commits? of this session`));
    }
  }

  git('switch', 'development');
  await check('development', 2);
  git('switch', '-c', 'similar');
  await commit('const value = "ab";\n', 'first original');
  await check('similar', 2);

  git('switch', 'development');
  await commit('const value = "a b";\n', 'first copy');
  git('revert', '--no-edit', 'HEAD');
  await commit('const value = "a b";\n', 'another first copy');
  await check('development', 1);
  await commit('const value = "next";\n', 'second copy');
  await check('development', 0);
});

test('ship button: a multi-repository task asks nothing -- fixed order, own repository last, not-ready ones said and left', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const fn = app.slice(app.indexOf('async function shipSession('), app.indexOf('One approval card for the exact deletion set'));
  assert.ok(app.includes('await shipSession(sid, w.session)'));
  assert.doesNotMatch(fn, /openRepoChoice|host\.confirm|openShipSheet/);
  assert.match(fn, /ready\.filter\(\(x\) => x\.repo !== undefined\), \.\.\.ready\.filter\(\(x\) => x\.repo === undefined\)/);
  assert.match(fn, /Not ready, left waiting/);
  // The switch to Ship only this is said in the log before that ship is sent.
  assert.match(fn, /if \(x\.note\) turn\('trace', '', `\$\{x\.label\} \(\$\{x\.branches\.join\(', '\)\}\): \$\{x\.note\}`\);\s*const r = await postShip/);
});

test('ship button: no second confirmation and no ship-only submenu before a ship', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const fn = app.slice(app.indexOf('async function pillShipIt('), app.indexOf('async function postShip('));
  assert.doesNotMatch(fn, /Ship it publishes to PRODUCTION: it merges the ticked|openShipChoice\(/);
});
