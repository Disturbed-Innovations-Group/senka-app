/**
 * The approval card keeps its shape: every field filled, one line each, at
 * most six rows, the words that stopped the work named, and no hint written
 * for the worker (owner, 2026-10-16: "ja ni ne znam o čemu se radi").
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, type PolicyContext } from './policy.ts';
import { approvalCard, questionCard, stepsCard, failedCard, stopCardProblems, triggerOf, NO_INTENT } from './stop-card.ts';

const ctx: PolicyContext = { workDir: 'C:\\work\\repo', scope: [] };

function askReason(command: string): string {
  const d = decide({ tool: 'bash', input: { command } }, ctx);
  assert.equal(d.kind, 'ask', command);
  return d.kind === 'ask' ? d.reason : '';
}

test('an approval card for a real TRUNCATE names the statement and says the rows are gone for good', () => {
  const cmd = 'psql "$DB" -c "TRUNCATE users"';
  const card = approvalCard(askReason(cmd), cmd, 'čistim test bazu pre seed-a');
  assert.deepEqual(stopCardProblems(card), []);
  assert.match(card.why, /^U komandi stoji „TRUNCATE u”\./);
  assert.match(card.why, /ne mogu vratiti/);
  assert.equal(card.where, 'čistim test bazu pre seed-a');
  assert.equal(card.exact, cmd, 'the exact text stays whole, folded, because the approval binds to it');
});

test('an English-speaking person gets the approval card in English, Serbian left out', () => {
  const cmd = 'psql "$DB" -c "TRUNCATE users"';
  const card = approvalCard(askReason(cmd), cmd, NO_INTENT, 'en');
  assert.deepEqual(stopCardProblems(card), []);
  assert.match(card.why, /^The command contains “TRUNCATE u”\. The command deletes data/);
  assert.equal(card.where, 'the worker did not say why it needs this');
  assert.match(card.ask, /Approve/);
  for (const t of [card.why, card.where, card.ask, card.ifYes, card.ifNo]) assert.doesNotMatch(t, /[čćžšđ]|radnik|komanda/i, t);
  const git = approvalCard('reset --hard discards uncommitted work', 'git reset --hard', NO_INTENT, 'en');
  assert.match(git.why, /changes or removes work in git/);
});

test('no language given (a Copilot session, no profile): the card stays Serbian, as the owner always saw it', () => {
  const cmd = 'psql "$DB" -c "TRUNCATE users"';
  const card = approvalCard(askReason(cmd), cmd, NO_INTENT, undefined);
  assert.match(card.why, /^U komandi stoji „TRUNCATE u”\./);
  assert.equal(card.where, NO_INTENT);
  assert.match(card.ask, /Odobri/);
});

test('a reason without a matched fragment still makes a whole card', () => {
  const card = approvalCard('reset --hard discards uncommitted work', 'git reset --hard', NO_INTENT);
  assert.deepEqual(stopCardProblems(card), []);
  assert.equal(triggerOf('reset --hard discards uncommitted work'), null);
});

test('the matched fragment is read from the LAST marker, not from the command shown before it', () => {
  const reason = 'deleting rows: `echo "-- matched `nope`"; DELETE FROM a` in C:\\x -- matched `DELETE FROM a`';
  assert.equal(triggerOf(reason), 'DELETE FROM a');
});

test('every kind of stop card is well formed', () => {
  for (const card of [
    stepsCard('urađeno 3 od 5', 'test'),
    failedCard('stall', 'urađeno 1 od 2', 'commit'),
    failedCard('nepoznato', 'x', 'y'),
    questionCard({ problem: 'nema ključa', question: 'Koji nalog?', options: ['lični', 'firmin'] }),
  ]) {
    assert.deepEqual(stopCardProblems(card), [], card.kind);
  }
});
