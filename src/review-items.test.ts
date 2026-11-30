import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitFixItems, reviewPrompt, MAX_FIX_ROUNDS } from './supervisor.ts';
import { fallbackBrief } from './reject-brief.ts';

// 2026-10-23: the reviewer asked the worker to wait for a merge that had
// already landed and to prove the live app, which only the owner's Ship it moves.
const body = [
  '1. [WAITS] Wait for merge job 81faed07 and attach the proof. done when: git shows the commit.',
  '2. [OWNER] Show the live app uses the new brief. done when: after Ship it.',
].join('\n');

test('a FIX whose items all wait on something else sends nothing back to the worker', () => {
  const s = splitFixItems(body);
  assert.equal(s.worker.length, 0);
  assert.deepEqual(s.other.map((o) => o.tag), ['WAITS', 'OWNER']);
});

test('worker and untagged items go back; continuation lines stay with their item', () => {
  const s = splitFixItems('1. [WORKER] Fix a.\n   done when: x passes\n2. Old style item\n3. [OUT] Extra');
  assert.equal(s.worker.length, 2);
  assert.match(s.worker[0]!, /done when: x passes/);
  assert.equal(s.other[0]!.tag, 'OUT');
});

test('the review prompt asks for tags and carries what the system measured', () => {
  const p = reviewPrompt({ task: 't', klass: 'hard', direction: null, report: 'r', files: [], added: 0, removed: 0, round: 0, landed: 'HEAD abc is already in development.' });
  assert.match(p, /\[WORKER\]/);
  assert.match(p, /already in development/);
  assert.equal(MAX_FIX_ROUNDS, 2, 'owner, 2026-10-27: at most two fix rounds');
});

test('the card names the real open item and asks one concrete question', () => {
  const b = fallbackBrief({ task: 't', report: 'r', items: '1. Add the test for X', kind: 'review', rounds: 3 }, 'sr');
  assert.match(b.proposal, /Add the test for X/);
  assert.doesNotMatch(b.proposal, /Predlažem da se uradi samo ono što recenzent traži/);
});
