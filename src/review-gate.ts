/**
 * Auto-merge's question to a session's log: did the supervisor's last word on
 * this work leave it NOT accepted?
 *
 * TODO -348 (2026-10-13): a FIX whose fix round never ran -- a newer message
 * took over (`fix-skipped`) -- or the last round's `rejected`, was followed by
 * a turn that changed nothing of its own. That turn is not reviewed, its end
 * runs auto-commit and auto-merge, and the work the reviewer sent back landed
 * on the integration branch with nobody deciding it. Since then auto-merge
 * holds such work until something accepts it:
 *
 *   - a later review that passed (PASS, or a verification that held) -- not
 *     a PASS whose verification right after it could not run (NOT VERIFIED,
 *     UNAVAILABLE: the daemon itself calls that "NOT accepted"),
 *   - the owner's "Accept as it is" (the accept-review route also takes it
 *     while this holds, not only right after a rejection),
 *   - a merge of this branch the owner queued by hand after the hold and that
 *     landed (checked by the caller against the merge queue). Not the log's
 *     `merge-landed` note: it is also written when a stopped merge was only
 *     dismissed or replaced.
 *
 * Read from the end: the newest word counts, so a later PASS clears an older
 * FIX and a later rejection holds again after an older PASS.
 */

import type { Record_ } from './state.ts';

export interface HeldReview {
  /** When the supervisor's not-accepting outcome was written. */
  readonly at: string;
  readonly status: 'rejected' | 'fix-skipped';
}

const HOLDS = new Set(['rejected', 'fix-skipped']);
/** A verification after a PASS that could not run: that PASS is not acceptance. */
const UNVERIFIED = new Set(['NOT VERIFIED', 'UNAVAILABLE']);

/**
 * The merge queue's question (TODO -351): must a job queued at `queuedAt` stop
 * before landing? Only when the hold came AFTER it was queued -- a job queued
 * after the hold is the owner's hand (nothing automatic queues while held).
 * The reason, for the owner, or null.
 */
export function heldBeforeQueued(records: readonly Record_[], queuedAt: string): string | null {
  const held = heldByReview(records);
  if (held === null || Date.parse(queuedAt) >= Date.parse(held.at)) return null;
  return held.status === 'rejected'
    ? "the supervisor rejected this session's work after this merge was queued -- Accept it, or press merge again to land it anyway"
    : 'the supervisor asked for fixes after this merge was queued, and they were skipped for a newer message -- press merge again to land it anyway, or let a review pass first';
}

/**
 * The hold as merges see it. With auto-merge on, the owner has already said
 * yes to landing (2026-10-23: "kad je namešteno na auto, zašto bih ja bilo šta
 * radio ručno") -- the reviewer's "no" stays on screen but does not wait for
 * an Accept. The merge queue's own proof and conflict stop still apply.
 */
export function mergeHold(snap: { readonly autoMerge: boolean; readonly records: readonly Record_[] }): HeldReview | null {
  return snap.autoMerge ? null : heldByReview(snap.records);
}

export function heldByReview(records: readonly Record_[]): HeldReview | null {
  /** The review word written AFTER the one being read (we read backwards). */
  let newer: string | null = null;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'supervisor' && r.stage === 'review') {
      if (r.verdict === 'VERIFIED') return null;
      if (r.verdict === 'PASS' && (newer === null || !UNVERIFIED.has(newer))) return null;
      newer = r.verdict;
      continue;
    }
    if (r.t === 'outcome') {
      if (r.provider === 'owner' && r.status === 'accepted') return null;
      if (r.provider === 'supervisor' && HOLDS.has(r.status)) return { at: r.at, status: r.status as HeldReview['status'] };
    }
  }
  return null;
}
