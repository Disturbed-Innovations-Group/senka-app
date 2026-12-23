import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gitBin } from './git-bin.ts';
import { applyShipOnly, applyShipOnlyPackage } from './ship-only.ts';
import { waitingForShip, type WaitingMerge } from './worktree.ts';
import { Daemon } from './daemon.ts';

function command(dir: string, ...args: string[]): string {
  return execFileSync(gitBin(), args, { cwd: dir, encoding: 'utf8' }).trim();
}

function status(dir: string, ...args: string[]) {
  return spawnSync(gitBin(), args, { cwd: dir, encoding: 'utf8' });
}

async function clean(t: TestContext, dir: string, label: string): Promise<void> {
  const tree = command(dir, 'status', '--porcelain');
  const pick = status(dir, 'rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD');
  const amPath = command(dir, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-apply');
  t.diagnostic(`${label}: git status = ${tree || '<clean>'}; CHERRY_PICK_HEAD = ${pick.status === 0 ? 'present' : 'absent'}; git am state = ${existsSync(resolve(amPath)) ? 'present' : 'absent'}`);
  assert.equal(tree, '');
  assert.notEqual(pick.status, 0);
  assert.equal(existsSync(resolve(amPath)), false);
}

async function repo(t: TestContext, file = 'problem ü file.txt') {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ship-only-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  command(dir, 'init', '-b', 'main');
  command(dir, 'config', 'user.name', 'Senka Test');
  command(dir, 'config', 'user.email', 'senka@test.invalid');
  await writeFile(join(dir, file), 'base\n', 'utf8');
  command(dir, 'add', '--', file);
  command(dir, 'commit', '-m', 'base');
  const base = command(dir, 'rev-parse', 'HEAD');

  command(dir, 'checkout', '-b', 'feature');
  await writeFile(join(dir, file), 'feature\n', 'utf8');
  command(dir, 'add', '--', file);
  command(dir, 'commit', '-m', 'feature change');
  const feature = command(dir, 'rev-parse', 'HEAD');

  return { dir, file, base, feature };
}

async function resolvedFixture(t: TestContext) {
  const r = await repo(t);
  command(r.dir, 'checkout', '-b', 'development', r.base);
  await writeFile(join(r.dir, r.file), 'main\n', 'utf8');
  await writeFile(join(r.dir, 'other-session.txt'), 'must not ship\n', 'utf8');
  command(r.dir, 'add', '--', r.file, 'other-session.txt');
  command(r.dir, 'commit', '-m', 'other development work');
  const merged = status(r.dir, 'merge', '--no-ff', 'feature', '-m', "Merge branch 'feature'");
  assert.notEqual(merged.status, 0, 'fixture must conflict');
  await writeFile(join(r.dir, r.file), 'main\nfeature\n', 'utf8');
  command(r.dir, 'add', '--', r.file);
  command(r.dir, 'commit', '-m', "Merge branch 'feature'");
  const merge = command(r.dir, 'rev-parse', 'HEAD');
  command(r.dir, 'checkout', 'main');
  return { ...r, merge };
}

test('a clean cherry-pick succeeds without reading or invoking the fallback', async (t) => {
  const r = await repo(t);
  command(r.dir, 'checkout', 'main');
  const result = await applyShipOnly(r.dir, [r.feature], 'missing-resolved-merge');
  assert.deepEqual(result, { ok: true, method: 'cherry-pick' });
  assert.equal(command(r.dir, 'show', 'HEAD:' + r.file), 'feature');
  await clean(t, r.dir, 'clean cherry-pick');
});

test('a failed cherry-pick applies only the resolved contribution and leaves a clean tree', async (t) => {
  const r = await resolvedFixture(t);
  await writeFile(join(r.dir, r.file), 'main\n', 'utf8');
  command(r.dir, 'add', '--', r.file);
  command(r.dir, 'commit', '-m', 'production moved');

  const result = await applyShipOnly(r.dir, [r.feature], r.merge);
  assert.deepEqual(result, { ok: true, method: 'resolved' });
  assert.equal(command(r.dir, 'show', 'HEAD:' + r.file), 'main\nfeature');
  assert.equal(existsSync(join(r.dir, 'other-session.txt')), false, 'the integration branch\'s unrelated file must stay out');
  await clean(t, r.dir, 'resolved fallback');
});

test('a missing unpublished dependency becomes a verified minimal package, while unrelated carried work stays out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ship-package-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  command(dir, 'init', '-b', 'main');
  command(dir, 'config', 'user.name', 'Senka Test');
  command(dir, 'config', 'user.email', 'senka@test.invalid');
  await writeFile(join(dir, 'base.txt'), 'base\n', 'utf8');
  command(dir, 'add', '--', 'base.txt');
  command(dir, 'commit', '-m', 'base');
  const base = command(dir, 'rev-parse', 'HEAD');

  command(dir, 'checkout', '-b', 'dependency');
  await writeFile(join(dir, 'cards.txt'), 'model cards\n', 'utf8');
  command(dir, 'add', '--', 'cards.txt');
  command(dir, 'commit', '-m', 'model cards');
  command(dir, 'checkout', '-b', 'development', base);
  command(dir, 'merge', '--no-ff', 'dependency', '-m', "Merge branch 'dependency'");

  // The same branch lands again. The waiting sheet keeps only this newest merge,
  // whose delta does not name cards.txt; package discovery must still inspect all
  // of the branch's own commits.
  command(dir, 'checkout', 'dependency');
  await writeFile(join(dir, 'model-doc.txt'), 'how model cards work\n', 'utf8');
  command(dir, 'add', '--', 'model-doc.txt');
  command(dir, 'commit', '-m', 'model card docs');
  const dependencyTip = command(dir, 'rev-parse', 'HEAD');
  command(dir, 'checkout', 'development');
  command(dir, 'merge', '--no-ff', 'dependency', '-m', "Merge branch 'dependency'");
  const dependencyMerge = command(dir, 'rev-parse', 'HEAD');

  command(dir, 'checkout', '-b', 'unrelated');
  await writeFile(join(dir, 'other.txt'), 'other work\n', 'utf8');
  command(dir, 'add', '--', 'other.txt');
  command(dir, 'commit', '-m', 'other work');
  const unrelated = command(dir, 'rev-parse', 'HEAD');
  command(dir, 'checkout', 'development');
  command(dir, 'merge', '--no-ff', 'unrelated', '-m', "Merge branch 'unrelated'");
  const unrelatedMerge = command(dir, 'rev-parse', 'HEAD');

  command(dir, 'checkout', '-b', 'seedream');
  await writeFile(join(dir, 'cards.txt'), 'model cards\nseedream 5.5\n', 'utf8');
  command(dir, 'add', '--', 'cards.txt');
  command(dir, 'commit', '-m', 'seedream card');
  const seedream = command(dir, 'rev-parse', 'HEAD');
  command(dir, 'checkout', 'development');
  command(dir, 'merge', '--no-ff', 'seedream', '-m', "Merge branch 'seedream'");
  const seedreamMerge = command(dir, 'rev-parse', 'HEAD');
  command(dir, 'checkout', 'main');

  const waiting = [
    { branch: 'dependency', tip: dependencyTip, merge: dependencyMerge, at: '2026-11-13T10:00:00Z', carries: [] },
    { branch: 'unrelated', tip: unrelated, merge: unrelatedMerge, at: '2026-11-13T11:00:00Z', carries: ['dependency'] },
    { branch: 'seedream', tip: seedream, merge: seedreamMerge, at: '2026-11-13T12:00:00Z', carries: ['dependency', 'unrelated'] },
  ];

  const alone = await applyShipOnly(dir, [seedream], seedreamMerge);
  assert.equal(alone.ok, false, 'the selected card cannot modify a file production does not have');
  const packaged = await applyShipOnlyPackage(dir, 'main', waiting[2]!, waiting);
  assert.deepEqual(packaged, { ok: true, plan: { selected: 'seedream', branches: ['dependency', 'seedream'] } });
  assert.equal(command(dir, 'show', 'HEAD:cards.txt'), 'model cards\nseedream 5.5');
  assert.equal(existsSync(join(dir, 'other.txt')), false, 'unrelated carried work is not silently packaged');
  await clean(t, dir, 'dependency package');
});

test('when both paths conflict the exact file is named and every Git operation is aborted', async (t) => {
  const r = await resolvedFixture(t);
  await writeFile(join(r.dir, r.file), 'production\n', 'utf8');
  command(r.dir, 'add', '--', r.file);
  command(r.dir, 'commit', '-m', 'production diverged');

  const result = await applyShipOnly(r.dir, [r.feature], r.merge);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.conflicts, [r.file]);
  assert.match(result.error, new RegExp(r.file.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&')));
  await clean(t, r.dir, 'double conflict');
});

test('selective ship refuses to publish only the last of three landings when the first conflicts', async (t) => {
  const r = await resolvedFixture(t);
  for (const n of [2, 3]) {
    command(r.dir, 'checkout', 'feature');
    const file = `part-${n}.txt`;
    await writeFile(join(r.dir, file), `part ${n}\n`, 'utf8');
    command(r.dir, 'add', '--', file);
    command(r.dir, 'commit', '-m', `part ${n}`);
    command(r.dir, 'checkout', 'development');
    command(r.dir, 'merge', '--no-ff', 'feature', '-m', "Merge branch 'feature'");
  }
  command(r.dir, 'checkout', 'main');
  await writeFile(join(r.dir, r.file), 'main\n', 'utf8');
  command(r.dir, 'add', '--', r.file);
  command(r.dir, 'commit', '-m', 'production moved');
  const head = command(r.dir, 'rev-parse', 'HEAD');

  const waiting = (await waitingForShip(r.dir, 'main', 'development'))?.waiting ?? [];
  assert.equal(waiting.length, 1, 'the sheet shows one row');
  assert.equal(waiting[0]?.multipleLandings, true);
  const daemon = new Daemon({ port: 0, stateRoot: join(r.dir, '.git', 'senka-proof'), providers: [], system: 'test' });
  const internal = daemon as unknown as {
    shipOnlyRef(dir: string, branches: string[], plan: { production: string; waiting: readonly WaitingMerge[] }):
      Promise<{ ok: boolean; error?: string }>;
  };
  const result = await internal.shipOnlyRef(r.dir, ['feature'], { production: 'main', waiting });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /all landings of feature: .*nothing was shipped/);
  assert.equal(command(r.dir, 'rev-parse', 'main'), head);
  assert.equal(command(r.dir, 'for-each-ref', 'refs/heads/ship/'), '');
  await clean(t, r.dir, 'no partial promotion');
});

test('a session that landed more than once gets no one-merge fallback: the conflict is said, not a partial ship', async (t) => {
  const r = await resolvedFixture(t);
  await writeFile(join(r.dir, r.file), 'main\n', 'utf8');
  command(r.dir, 'add', '--', r.file);
  command(r.dir, 'commit', '-m', 'production moved');

  const result = await applyShipOnly(r.dir, [r.feature], null);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.conflicts, [r.file]);
  await clean(t, r.dir, 'no fallback');
});
