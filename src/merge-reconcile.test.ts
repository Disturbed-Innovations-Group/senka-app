/**
 * Stopped merges whose work landed some other way leave "needs you"
 * (2026-10-14): ship/2026-10-14c and ship/all-441ecb71 stopped on a 23-file
 * conflict at 18:05, their tip reached main at 18:27 through another ship,
 * and both rows still said "needs you" with "try again" -- a stopped job was
 * never read from git again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listedJobs, MergeJobStore, MergeQueue, type MergeDeps, type MergeJob } from './merge-jobs.ts';

const REQ = { repo: 'r', root: 'C:\\repo', where: 'C:\\w', sessionId: 'external', title: 'Ship', branch: 'ship/2026-10-14c', tip: '441e', target: 'main' };

/** What git answers, changed by the test between steps. */
interface Git {
  /** Tips that are in the target. */
  inTarget: Set<string>;
  /** Tips that landed as a copy. */
  copies: Set<string>;
  /** The branch tip now; null = the branch is gone. */
  branch: string | null;
  /** isAncestor throws (git cannot say). */
  broken?: boolean;
  /** branchTip throws although the branch exists (git failing, not a deleted branch). */
  tipBroken?: boolean;
}

function deps(git: Git): MergeDeps {
  let t = 0;
  return {
    branchTip: async () => {
      if (git.branch === null) throw new Error('unknown revision');
      if (git.tipBroken === true) throw new Error('git rev-parse failed');
      return git.branch;
    },
    branchGone: async () => git.branch === null,
    isAncestor: async (_j, tip) => {
      if (git.broken === true) throw new Error('git could not say');
      return git.inTarget.has(tip);
    },
    landedAsCopy: async (_j, tip) => git.copies.has(tip),
    promotion: async () => true,
    // The ship conflicts, so the job stops as needs-owner, like the real one.
    preCheck: async () => ({ clean: false, files: ['apps/review/src/lib/data.ts'] }),
    land: async () => ({ code: 0, output: '' }),
    resolve: async () => ({ ok: false, why: 'x', infra: true, cleanup: async () => null }),
    cleanupLeftovers: async () => null,
    after: async () => null,
    sleep: async () => undefined,
    now: () => new Date(Date.parse('2026-10-14T18:05:00Z') + 1000 * t++),
  };
}

async function stopped(git: Git) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-reconcile-'));
  const store = new MergeJobStore(dir);
  const changes: MergeJob[] = [];
  const q = new MergeQueue(store, deps(git), (j) => changes.push(j), 30_000);
  const job = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(q.get(job.id)?.state, 'needs-owner', 'the setup: it stopped on the conflict');
  return { q, store, job, changes };
}

test('a stopped promotion whose tip later reached the target is shown as landed, and saved so', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, store, job, changes } = await stopped(git);
  assert.deepEqual((await q.reconcileStopped()).cleared, [], 'nothing landed yet: the row stays');
  assert.equal(q.get(job.id)?.state, 'needs-owner');

  git.inTarget.add('441e');
  const r = await q.reconcileStopped();
  assert.deepEqual(r, { cleared: [job.id], unread: [] });
  const now = q.get(job.id);
  assert.equal(now?.state, 'already-merged');
  assert.match(now?.words ?? '', /^already in main -- it landed after this stopped$/);
  assert.match(now?.reason ?? '', /^before it landed: .*conflicts with main/, 'the old stop stays as history');
  assert.equal(now?.files, undefined, 'the conflict files do not read as still open on a landed row');
  assert.equal((await store.all()).jobs.find((j) => j.id === job.id)?.state, 'already-merged', 'on disk: a restart does not bring "needs you" back');
  assert.equal(changes.at(-1)?.state, 'already-merged', 'the panel is told');
  assert.deepEqual((await q.reconcileStopped()).cleared, [], 'a second sweep finds nothing to do');
});

test('a branch that moved on after the stop keeps the row until its new commits are in too', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, job } = await stopped(git);
  // The stopped tip landed, but the branch got a commit after the stop.
  git.inTarget.add('441e');
  git.branch = 'beef';
  assert.deepEqual((await q.reconcileStopped()).cleared, [], 'beef is not in main: still needs the owner');
  assert.equal(q.get(job.id)?.state, 'needs-owner');
  git.inTarget.add('beef');
  assert.deepEqual((await q.reconcileStopped()).cleared, [job.id]);
});

test('a branch swept after landing is judged by the tip it stopped on', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, job } = await stopped(git);
  git.inTarget.add('441e');
  git.branch = null;
  assert.deepEqual((await q.reconcileStopped()).cleared, [job.id]);
});

test('a branch git fails to read is not taken for deleted: the row stays and the failure is said', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, job } = await stopped(git);
  git.inTarget.add('441e');
  git.tipBroken = true;
  const r = await q.reconcileStopped();
  assert.deepEqual(r.cleared, []);
  assert.match(r.unread[0] ?? '', /git rev-parse failed$/);
  assert.equal(q.get(job.id)?.state, 'needs-owner');
});

test('without a way to tell a deleted branch, a branch that does not resolve keeps the row', async () => {
  const git: Git = { inTarget: new Set(['441e']), copies: new Set(), branch: null };
  const dir = await mkdtemp(join(tmpdir(), 'senka-reconcile-'));
  const store = new MergeJobStore(dir);
  const at = '2026-10-14T18:05:00Z';
  await store.save({ ...REQ, id: 'j1', state: 'needs-owner', words: 'needs you', at, updatedAt: at, attempt: 0 });
  const { branchGone: _absent, ...noGone } = deps(git);
  const q = new MergeQueue(store, noGone, undefined, 30_000);
  await q.recover();
  const r = await q.reconcileStopped();
  assert.deepEqual(r.cleared, []);
  assert.match(r.unread[0] ?? '', /unknown revision$/);
});

test('a deadline verdict not yet on disk is left alone: its late save would put "failed" back', async () => {
  const git: Git = { inTarget: new Set(['441e']), copies: new Set(), branch: '441e' };
  const dir = await mkdtemp(join(tmpdir(), 'senka-reconcile-'));
  const store = new MergeJobStore(dir);
  const at = '2026-10-14T18:05:00Z';
  await store.save({ ...REQ, id: 'j1', state: 'failed', words: 'could not finish', reason: 'a step took longer than 180 minutes (not saved to disk: x)', at, updatedAt: at, attempt: 0 });
  const q = new MergeQueue(store, deps(git), undefined, 30_000);
  await q.recover();
  assert.deepEqual(await q.reconcileStopped(), { cleared: [], unread: [] });
});

test('work that landed as a copy says so', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, job } = await stopped(git);
  git.copies.add('441e');
  await q.reconcileStopped();
  assert.match(q.get(job.id)?.words ?? '', /\(landed as a copy\)/);
});

test('a git that cannot answer leaves the row and is reported', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, job } = await stopped(git);
  git.broken = true;
  const r = await q.reconcileStopped();
  assert.deepEqual(r.cleared, []);
  assert.equal(r.unread.length, 1);
  assert.match(r.unread[0] ?? '', /\(ship\/2026-10-14c -> main\): git could not say$/);
  assert.equal(q.get(job.id)?.state, 'needs-owner');
});

test('a dismissed row is not brought back, and another repository is left alone when one is named', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, job } = await stopped(git);
  git.inTarget.add('441e');
  assert.deepEqual((await q.reconcileStopped('other-repo')).cleared, [], 'only the named repository');
  await q.dismiss(job.id);
  assert.deepEqual((await q.reconcileStopped()).cleared, [], 'dismissed: not listed, not touched');
  assert.equal(q.get(job.id)?.state, 'needs-owner');
});

test('only the row the list shows is looked at, not older attempts behind it', async () => {
  const git: Git = { inTarget: new Set(), copies: new Set(), branch: '441e' };
  const { q, job } = await stopped(git);
  const second = await q.enqueue(REQ);
  await q.idle('r');
  git.inTarget.add('441e');
  const r = await q.reconcileStopped();
  assert.deepEqual(r.cleared, [second.id]);
  assert.equal(q.get(job.id)?.state, 'needs-owner', 'the older attempt is history, left as it was');
  assert.deepEqual(listedJobs(q.list(), Date.parse('2026-10-14T19:00:00Z')).map((j) => j.id), [second.id]);
});

// The daemon's own sweep, through its real git, is in session-merge.test.ts
// (sweptRepo): a deleted branch whose stopped tip landed, and one whose did not.
// The landing trigger stays checked here by its wiring only.
test('the daemon sweeps after every landing, and clears its clock at close', async () => {
  const { readFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const src = (await readFile(join(dirname(fileURLToPath(import.meta.url)), 'daemon.ts'), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(src, /if \(\(job\.state === 'merged' \|\| job\.state === 'already-merged'\) && fresh\) this\.sweepStoppedMerges\(job\.repo\);/);
  // The same slow clock also runs the two-hour ship fuse (shipFuseTick) and the look at computers that refuse checks (workerTroubleTick).
  assert.match(src, /if \(this\.opts\.sweepStoppedMerges !== false\) \{\n\s*this\.sweepStoppedMerges\(\);\n\s*this\.staleMergeTimer = setInterval\(\(\) => \{\n\s*this\.sweepStoppedMerges\(\);\n\s*void this\.track\(\(\) => this\.shipFuseTick\(\)\);\n\s*void this\.track\(\(\) => this\.workerTroubleTick\(\)\);\n\s*\}, 10 \* 60_000\);\n\s*this\.staleMergeTimer\.unref\(\);/);
  assert.match(src, /clearInterval\(this\.staleMergeTimer\);/);
  assert.match(src, /await this\.merges\.reconcileStopped\(repo\)/);
});
