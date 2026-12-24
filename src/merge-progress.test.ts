import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MergeJob } from './merge-jobs.ts';
import { etaMinutes, laneBadge, medianMergeMinutes, placeJobs, repoName, stepOf, supersededIds } from './merge-progress.ts';

const job = (id: string, repo: string, state: MergeJob['state'], at: string, branch = id, target = 'development'): MergeJob =>
  ({ id, repo, root: '', where: '', sessionId: 'external', title: id, branch, tip: '', target, state, words: '', at, updatedAt: at, attempt: 0 }) as MergeJob;

test('steps follow the job, and the lock phase splits "merging" into lock and proof', () => {
  assert.equal(stepOf({ state: 'queued' }, null), 'wait');
  assert.equal(stepOf({ state: 'checking' }, null), 'check');
  assert.equal(stepOf({ state: 'resolving' }, null), 'resolve');
  assert.equal(stepOf({ state: 'waiting-lock' }, null), 'lock');
  assert.equal(stepOf({ state: 'merging' }, 'merging'), 'lock');
  assert.equal(stepOf({ state: 'merging' }, 'integration-check'), 'proof');
  assert.equal(stepOf({ state: 'merged' }, null), 'done');
  assert.equal(stepOf({ state: 'failed' }, null), null, 'a stopped job shows its reason, not a step');
});

test('the work order is per repository: the running job is #1, the rest in queue order; finished ones have no place', () => {
  const jobs = [
    job('s-late', 'S', 'queued', '2026-10-07T12:03:00Z'),
    job('s-run', 'S', 'merging', '2026-10-07T12:02:00Z'),
    job('s-early', 'S', 'queued', '2026-10-07T12:01:00Z'),
    job('t-only', 'T', 'queued', '2026-10-07T12:00:00Z'),
    job('t-done', 'T', 'merged', '2026-10-07T11:00:00Z'),
  ];
  const p = placeJobs(jobs);
  assert.equal(p.get('s-run')?.position, 1);
  assert.equal(p.get('s-early')?.position, 2);
  assert.equal(p.get('s-late')?.position, 3);
  assert.equal(p.get('t-only')?.position, 1, 'another repository has its own #1');
  assert.equal(p.has('t-done'), false);
});

test('a stopped attempt is history once the same branch has a newer job into the SAME target', () => {
  const jobs = [
    job('old-dev', 'S', 'failed', '2026-10-06T20:00:00Z', 'fix/pinned', 'development'),
    job('new', 'S', 'queued', '2026-10-07T12:00:00Z', 'fix/pinned', 'development'),
    job('alone', 'S', 'failed', '2026-10-07T09:00:00Z', 'fix/other'),
    // A promotion to main that failed is NOT answered by a merge into development.
    job('main-try', 'S', 'failed', '2026-10-06T21:00:00Z', 'fix/pinned', 'main'),
  ];
  const s = supersededIds(jobs);
  assert.equal(s.has('old-dev'), true);
  assert.equal(s.has('alone'), false, 'a failure with nothing newer still needs the owner');
  assert.equal(s.has('new'), false);
  assert.equal(s.has('main-try'), false, 'a ship-it that never landed stays in sight');
});

test('usual minutes are the median of lock-acquired -> merged in the history; under 3 measured is no number', () => {
  const ev = (event: string, branch: string, min: number) => JSON.stringify({ ts: new Date(Date.UTC(2026, 9, 7, 12, min)).toISOString(), event, data: { branch } });
  const three = [ev('lock-acquired', 'a', 0), ev('merged', 'a', 8), ev('lock-acquired', 'b', 10), ev('merged', 'b', 20), ev('lock-acquired', 'c', 30), ev('merged', 'c', 42), 'not json'];
  assert.equal(medianMergeMinutes(three), 10);
  assert.equal(medianMergeMinutes(three.slice(0, 4)), null);
  // A failed integration (no `merged`) is not a duration.
  assert.equal(medianMergeMinutes([ev('lock-acquired', 'x', 0), ev('integration-failed', 'x', 3), ...three]), 10);
});

test('the estimate is what the running merge has left plus a usual merge per place; none without history', () => {
  assert.equal(etaMinutes({ position: 1, ahead: 0 }, 10, 4), 6);
  assert.equal(etaMinutes({ position: 1, ahead: 0 }, 10, 14), 0, 'overdue is never negative');
  assert.equal(etaMinutes({ position: 3, ahead: 2 }, 10, 4), 26);
  assert.equal(etaMinutes({ position: 2, ahead: 1 }, null, 4), null);
});

test('the repository chip is the main checkout folder name', () => {
  assert.equal(repoName({ repo: 'c:\\users\\a\\documents\\github\\stvorio-development\\.git', root: '' }), 'stvorio-development');
  assert.equal(repoName({ repo: 'C:/Users/a/senka/.git', root: 'C:/Users/a/senka' }), 'senka');
});

test('the lane badge reads the real target and blinks only while the job runs', () => {
  const at = (state: MergeJob['state'], target: string) => laneBadge({ state, target }, 'development');
  assert.deepEqual(at('merging', 'main'), { lane: 'production', active: true, label: 'in production' });
  assert.deepEqual(at('queued', 'development'), { lane: 'development', active: true, label: 'in development' });
  // Finished: the same lane, no longer blinking.
  assert.deepEqual(at('merged', 'main'), { lane: 'production', active: false, label: 'in production' });
  assert.deepEqual(at('already-merged', 'development'), { lane: 'development', active: false, label: 'in development' });
  // Stopped: said, never "in production", and not blinking.
  assert.deepEqual(at('failed', 'main'), { lane: 'production', active: false, label: 'prod · stopped' });
  assert.deepEqual(at('needs-owner', 'development'), { lane: 'development', active: false, label: 'dev · stopped' });
  // Integration branch unreadable: neutral, not a guess.
  assert.deepEqual(laneBadge({ state: 'merging', target: 'main' }, null), { lane: null, active: true, label: 'merge' });
});
