import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, restoreShipRefs, waitingForShip } from './worktree.ts';

/**
 * A ship by squash or cherry-pick gives production new SHAs for the same
 * content. The waiting list must know by CONTENT (TODO -347), neither offering
 * the work again nor naming it as something new work carries.
 */
async function repo(t: { after: (f: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-ship-content-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const g = async (...args: string[]): Promise<string> => {
    const r = await git(args, dir);
    assert.equal(r.code, 0, `git ${args.join(' ')}: ${r.text}`);
    return r.text.trim();
  };
  const commitFile = async (file: string, content: string, message: string) => {
    await writeFile(join(dir, file), content, 'utf8');
    await g('add', '--', file);
    await g('commit', '-qm', message);
  };
  await g('init', '-q', '-b', 'main');
  await g('config', 'user.email', 'test@example.invalid');
  await g('config', 'user.name', 'test');
  await g('config', 'commit.gpgsign', 'false');
  await g('config', 'core.autocrlf', 'false');
  await commitFile('base.txt', 'base\n', 'initial');
  await g('branch', 'development');
  return { dir, g, commitFile };
}

test('waitingForShip: equal production and integration trees have nothing waiting despite merge history', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  await g('checkout', '-qb', 'feat/shipped', 'development');
  await commitFile('shipped.txt', 'already live\n', 'shipped work');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'feat/shipped', '-m', "Merge branch 'feat/shipped' into development");
  await g('checkout', '-q', 'main');
  await g('cherry-pick', 'development^2');

  assert.deepEqual(await waitingForShip(dir, 'main', 'development'), {
    waiting: [],
    aheadCount: 0,
    skippedMerges: 0,
  });
});

for (const how of ['squash', 'cherry-pick'] as const) {
  test(`waitingForShip: work shipped by ${how} is neither offered again nor carried`, async (t) => {
    const { dir, g, commitFile } = await repo(t);
    await g('checkout', '-qb', 'feat/mail-redesign', 'development');
    await commitFile('mail.txt', 'layout\n', 'mail layout');
    await commitFile('mail.txt', 'layout and colors\n', 'mail colors');
    await g('checkout', '-q', 'development');
    await g('merge', '--no-ff', '-q', 'feat/mail-redesign', '-m', "Merge branch 'feat/mail-redesign' into development");
    await g('checkout', '-q', 'main');
    if (how === 'squash') {
      await g('merge', '--squash', 'feat/mail-redesign');
      await g('commit', '-qm', 'Ship mail redesign');
    } else {
      await g('cherry-pick', 'development^2~1', 'development^2');
    }
    await g('checkout', '-qb', 'feat/copilot-report', 'development');
    await commitFile('copilot.txt', 'new report\n', 'copilot report');
    const pendingTip = await g('rev-parse', 'HEAD');
    await g('checkout', '-q', 'development');
    await g('merge', '--no-ff', '-q', 'feat/copilot-report', '-m', "Merge branch 'feat/copilot-report' into development");

    const q = await waitingForShip(dir, 'main', 'development');
    assert.ok(q !== null);
    assert.deepEqual(
      q.waiting.map((w) => ({ branch: w.branch, tip: w.tip, carries: w.carries, unverified: w.unverified })),
      [{ branch: 'feat/copilot-report', tip: pendingTip, carries: [], unverified: false }],
    );
  });
}

test('waitingForShip: a branch whose OWN files are shipped is not offered, though its tip carries unshipped work (2026-10-14)', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  // feat/big lands in development and is NOT shipped.
  await g('checkout', '-qb', 'feat/big', 'development');
  await commitFile('big.txt', 'big\n', 'big');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'feat/big', '-m', "Merge branch 'feat/big' into development");
  // chore/proof starts from that development, so its tip carries feat/big.
  await g('checkout', '-qb', 'chore/proof', 'development');
  await commitFile('proof.txt', 'x16\n', 'proof x16');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'chore/proof', '-m', "Merge branch 'chore/proof' into development");
  // Only chore/proof's own change reaches main (cherry-pick of its one commit).
  await g('checkout', '-q', 'main');
  await g('cherry-pick', 'development^2');
  const q = await waitingForShip(dir, 'main', 'development');
  assert.deepEqual(q?.waiting.map((w) => w.branch), ['feat/big'], 'chore/proof is done; feat/big still waits');
});

test('waitingForShip: a branch cherry-picked to production and then edited further there is not offered again (2026-10-14)', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  await g('checkout', '-qb', 'feat/big', 'development');
  await commitFile('big.txt', 'big\n', 'big');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'feat/big', '-m', "Merge branch 'feat/big' into development");
  await g('checkout', '-qb', 'fix/desc', 'development');
  await commitFile('desc.txt', 'v1\n', 'desc v1');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'fix/desc', '-m', "Merge branch 'fix/desc' into development");
  // Promoted by cherry-pick, then main moves the same file on.
  await g('checkout', '-q', 'main');
  await g('cherry-pick', 'development^2');
  await commitFile('desc.txt', 'v2 on main\n', 'later edit on main');
  const q = await waitingForShip(dir, 'main', 'development');
  assert.deepEqual(q?.waiting.map((w) => w.branch), ['feat/big'], 'fix/desc already went; feat/big still waits');
});

test('waitingForShip: a merge that MOVES a file stays offered while production still has the old path', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n';
  await g('checkout', '-q', 'main');
  await commitFile('legacy.txt', body, 'legacy file on both');
  await g('checkout', '-q', 'development');
  await g('merge', '-q', 'main');
  await g('checkout', '-qb', 'feat/move', 'development');
  await g('mv', 'legacy.txt', 'moved.txt');
  await g('commit', '-qm', 'move legacy to moved');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'feat/move', '-m', "Merge branch 'feat/move' into development");
  // Production gets the NEW path but keeps the old one: the move is not shipped.
  await g('checkout', '-q', 'main');
  await commitFile('moved.txt', body, 'copy only the new path');
  const q = await waitingForShip(dir, 'main', 'development');
  assert.ok(q?.waiting.some((w) => w.branch === 'feat/move'), 'the deletion of legacy.txt is not in production');
});

test('restoreShipRefs: a gone branch name comes back at the merged commit; an existing one is never moved', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  await g('checkout', '-qb', 'chore/x--resolved-ab12-1', 'development');
  await commitFile('x.txt', 'x\n', 'x');
  const tip = await g('rev-parse', 'HEAD');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'chore/x--resolved-ab12-1', '-m', "Merge branch 'chore/x--resolved-ab12-1' into development");
  await g('branch', '-D', 'chore/x--resolved-ab12-1');
  const mainTip = await g('rev-parse', 'main');
  const r = await restoreShipRefs(dir, [
    { branch: 'chore/x--resolved-ab12-1', tip },
    { branch: 'main', tip },
  ]);
  assert.deepEqual(r, { restored: ['chore/x--resolved-ab12-1'] });
  assert.equal(await g('rev-parse', 'chore/x--resolved-ab12-1'), tip);
  assert.equal(await g('rev-parse', 'main'), mainTip, 'an existing branch is left where it is');
});

test('restoreShipRefs: a failure mid-list is reported, naming what was already given back', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  await commitFile('y.txt', 'y\n', 'y');
  const tip = await g('rev-parse', 'HEAD');
  const r = await restoreShipRefs(dir, [
    { branch: 'gone/one', tip },
    { branch: 'gone/two', tip: '0'.repeat(39) + '1' },
  ]);
  assert.ok('error' in r, JSON.stringify(r));
  assert.match(r.error, /gone\/two is gone and could not be given back/);
  assert.match(r.error, /already given back: gone\/one/);
  assert.equal(await g('rev-parse', 'gone/one'), tip, 'the first one stays given back, and is named');
});

test('waitingForShip: a branch whose content production does NOT have stays offered', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  await g('checkout', '-qb', 'feat/a', 'development');
  await commitFile('a.txt', 'a\n', 'a');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'feat/a', '-m', "Merge branch 'feat/a' into development");
  await g('checkout', '-q', 'main');
  await commitFile('other.txt', 'unrelated\n', 'unrelated prod work');
  const q = await waitingForShip(dir, 'main', 'development');
  assert.deepEqual(q?.waiting.map((w) => w.branch), ['feat/a']);
});

test('waitingForShip: a branch merged twice whose NEWEST merge shipped is not offered for its older, superseded commit (2026-11-10)', async (t) => {
  const { dir, g, commitFile } = await repo(t);
  await g('checkout', '-qb', 'fix/bind', 'development');
  await commitFile('bind.txt', 'v1\n', 'bind prompts');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'fix/bind', '-m', "Merge branch 'fix/bind' into development");
  // Production got a reworked copy of that commit, not the same patch or blob.
  await g('checkout', '-q', 'main');
  await commitFile('bind.txt', 'v1 reworked\n', 'bind prompts (reworked)');
  // The branch goes on, is merged again, and that newest work is promoted.
  await g('checkout', '-q', 'fix/bind');
  await commitFile('login.txt', 'hint\n', 'login hint');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'fix/bind', '-m', "Merge branch 'fix/bind' into development");
  await g('checkout', '-q', 'main');
  await g('cherry-pick', 'development^2');
  // Control: unshipped work stays offered.
  await g('checkout', '-qb', 'feat/open', 'development');
  await commitFile('open.txt', 'open\n', 'open work');
  await g('checkout', '-q', 'development');
  await g('merge', '--no-ff', '-q', 'feat/open', '-m', "Merge branch 'feat/open' into development");
  const q = await waitingForShip(dir, 'main', 'development');
  assert.deepEqual(q?.waiting.map((w) => w.branch), ['feat/open']);
});
