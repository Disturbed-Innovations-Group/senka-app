/**
 * TODO -348: auto-merge holds work the supervisor sent back until something
 * accepts it (review-gate.ts). Before, a FIX skipped for a newer message, or
 * the last round's rejection, was followed by a turn that changed nothing; that
 * turn went unreviewed, and its end merged the rejected work by itself.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { heldBeforeQueued, heldByReview, mergeHold } from './review-gate.ts';
import type { Record_ } from './state.ts';

const at = (s: number): string => new Date(Date.UTC(2026, 9, 13, 20, 0, s)).toISOString();
const outcome = (s: number, provider: string, status: string): Record_ => ({ t: 'outcome', at: at(s), provider, status, report: status });
const review = (s: number, verdict: string): Record_ => ({ t: 'supervisor', at: at(s), stage: 'review', verdict, text: verdict });

test('mergeHold: auto-merge on is the owner\'s yes -- a rejection holds only when it is off', () => {
  const records = [review(1, 'FIX'), outcome(5, 'supervisor', 'rejected')];
  assert.equal(mergeHold({ autoMerge: true, records }), null);
  assert.equal(mergeHold({ autoMerge: false, records })?.status, 'rejected');
});

test('heldBeforeQueued (TODO -351): a job queued before the hold stops; one queued after it is the owner\'s hand', () => {
  const recs = [review(1, 'FIX'), outcome(5, 'supervisor', 'fix-skipped')];
  assert.match(heldBeforeQueued(recs, at(3)) ?? '', /after this merge was queued, and they were skipped/);
  assert.equal(heldBeforeQueued(recs, at(7)), null, 'queued after the hold');
  assert.equal(heldBeforeQueued([...recs, review(9, 'PASS')], at(3)), null, 'a later PASS lifts it');
  assert.match(heldBeforeQueued([outcome(5, 'supervisor', 'rejected')], at(3)) ?? '', /rejected this session's work/);
});

test('heldByReview: nothing from the supervisor holds nothing', () => {
  assert.equal(heldByReview([outcome(1, 'claude', 'done')]), null);
});

test('heldByReview: a fix-skipped or rejected outcome holds, with its time', () => {
  assert.deepEqual(heldByReview([review(1, 'FIX'), outcome(2, 'supervisor', 'fix-skipped'), outcome(3, 'claude', 'done')]), { at: at(2), status: 'fix-skipped' });
  assert.deepEqual(heldByReview([review(1, 'FIX'), outcome(2, 'supervisor', 'rejected')]), { at: at(2), status: 'rejected' });
});

test('heldByReview: a later PASS, verification or Accept clears it; the newest word counts', () => {
  const held = [outcome(2, 'supervisor', 'fix-skipped')];
  assert.equal(heldByReview([...held, review(3, 'PASS')]), null);
  assert.equal(heldByReview([...held, review(3, 'PASS'), review(4, 'VERIFIED')]), null);
  assert.equal(heldByReview([...held, outcome(3, 'owner', 'accepted')]), null);
  // Not acceptance: a PASS whose verification could not run, and the log's
  // merge-landed note (also written for a merge only dismissed or replaced).
  assert.deepEqual(heldByReview([...held, review(3, 'PASS'), review(4, 'NOT VERIFIED')]), { at: at(2), status: 'fix-skipped' });
  assert.deepEqual(heldByReview([...held, review(3, 'PASS'), review(4, 'UNAVAILABLE')]), { at: at(2), status: 'fix-skipped' });
  assert.deepEqual(heldByReview([...held, outcome(3, 'merge', 'merge-landed')]), { at: at(2), status: 'fix-skipped' });
  // An older PASS does not clear a newer rejection.
  assert.deepEqual(heldByReview([review(1, 'PASS'), outcome(2, 'supervisor', 'rejected')]), { at: at(2), status: 'rejected' });
  // A later FIX without its outcome yet does not clear it either.
  assert.deepEqual(heldByReview([...held, review(3, 'FIX')]), { at: at(2), status: 'fix-skipped' });
});
