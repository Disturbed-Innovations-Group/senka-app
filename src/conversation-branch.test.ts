/** The log rules of conversation branching: what a copy takes, what a pick hides, what a delete takes. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { recordsUpTo, pickedRecords, toMessages, fanoutRounds, roundAnswer, type Record_, type SessionSnapshot } from './state.ts';
import { historyText } from './history-tool.ts';
import { deleteSet } from './subsessions.ts';

const at = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, '0')}.000Z`;

test('recordsUpTo takes the conversation before the message, honours a rewind and leaves session facts', () => {
  const log: Record_[] = [
    { t: 'mode', at: at(0), loop: true },
    { t: 'user', at: at(1), text: 'one' },
    { t: 'assistant', at: at(2), provider: 'a', text: 'first' },
    { t: 'moved', at: at(3), workDir: '/w', branch: 'wip/x' },
    { t: 'user', at: at(4), text: 'taken back' },
    { t: 'rewind', at: at(5), toAt: at(4), restored: [], removed: [] },
    { t: 'user', at: at(6), text: 'two' },
    { t: 'assistant', at: at(7), provider: 'a', text: 'second' },
  ];
  assert.deepEqual(recordsUpTo(log, at(6))?.map((r) => r.at), [at(1), at(2)]);
  assert.deepEqual(recordsUpTo(log, at(1)), []);
  assert.equal(recordsUpTo(log, at(4)), null, 'a rewound message is not there to copy from');
  assert.equal(recordsUpTo(log, at(2)), null, 'only a message of the person');
});

/** A run as logged before answers rode the `worker` record, with an untagged comparison. */
const run: Record_[] = [
  { t: 'user', at: at(1), text: 'question' },
  { t: 'fanout', at: at(2), mode: 'consensus', providers: ['a', 'b'] },
  { t: 'assistant', at: at(3), provider: 'a', text: 'ANSWER-A' },
  { t: 'assistant', at: at(4), provider: 'b', text: 'ANSWER-B' },
  { t: 'worker', at: at(5), provider: 'a', ok: true },
  { t: 'worker', at: at(6), provider: 'b', ok: true },
  { t: 'outcome', at: at(7), provider: 'consensus', status: 'done', report: 'summary of ANSWER-A and ANSWER-B' },
  { t: 'assistant', at: at(8), provider: 'c (comparison)', text: 'COMPARED' },
];
const snap = (records: Record_[]) => ({ records }) as unknown as SessionSnapshot;

test('without a pick nothing changes; with one only the chosen answer is left, for messages and history alike', () => {
  assert.equal(pickedRecords(run), run);
  const picked: Record_[] = [...run, { t: 'pick', at: at(9), fanoutAt: at(2), provider: 'b' }];
  const said = JSON.stringify(toMessages(snap(picked)));
  assert.match(said, /question/);
  assert.match(said, /ANSWER-B/);
  assert.doesNotMatch(said, /ANSWER-A|COMPARED/);
  const read = historyText(picked, { from: 0, to: picked.length - 1 }).text;
  assert.doesNotMatch(read, /ANSWER-A|COMPARED/);
  assert.match(read, /ANSWER-B/);
  assert.equal(historyText(picked, { pattern: 'ANSWER-A|COMPARED' }).text.startsWith('no record matches'), true);
});

test('a consensus of three rounds is ONE run, and a worker\'s answer is its last word before the break round', () => {
  const said = (n: number, provider: string, report: string): Record_ => ({ t: 'worker', at: at(n), provider, ok: true, status: 'done', report });
  const closed = (n: number, report: string): Record_ => ({ t: 'outcome', at: at(n), provider: 'consensus', status: 'done', report });
  const log: Record_[] = [
    { t: 'user', at: at(1), text: 'question' },
    { t: 'fanout', at: at(2), mode: 'consensus', providers: ['a', 'b'], judge: 'c' },
    said(3, 'a', 'A-ROUND-1'),
    said(4, 'b', 'B-ROUND-1'),
    closed(5, '2 of 2 answered'),
    { t: 'fanout', at: at(6), mode: 'consensus', providers: ['a', 'b'], continues: at(2), round: 'challenge' },
    said(7, 'a', 'A-FINAL'),
    said(8, 'b', 'B-FINAL'),
    closed(9, 'Round 2 -- challenge: 2 of 2 answered'),
    { t: 'fanout', at: at(10), mode: 'consensus', providers: ['a'], continues: at(2), round: 'break' },
    said(11, 'a', 'A-ATTACK'),
    closed(12, 'Round 3 -- one worker tried to break the agreement: 1 of 1 answered'),
    { t: 'assistant', at: at(13), provider: 'c (judge)', text: 'VERDICT', round: at(2) },
  ];
  const rounds = fanoutRounds(log);
  assert.equal(rounds.length, 1);
  assert.equal(roundAnswer(log, rounds[0]!, 'a'), 'A-FINAL', 'the attack it was set to write is not its answer');
  assert.equal(roundAnswer(log, rounds[0]!, 'b'), 'B-FINAL');
  // Going on from one answer leaves that final position alone: no other answer, no attack, no verdict.
  const next = JSON.stringify(toMessages(snap([...log, { t: 'pick', at: at(14), fanoutAt: at(2), provider: 'a' }])));
  assert.match(next, /A-FINAL/);
  assert.doesNotMatch(next, /A-ROUND-1|B-FINAL|A-ATTACK|VERDICT/);
});

test('deleteSet takes sub-sessions and copies, also a copy with no parent, and nothing beside them', () => {
  const rows = [
    { id: 'root' },
    { id: 'sub', parent: 'root' },
    { id: 'copy', parent: 'root', copiedFrom: 'root' },
    { id: 'deep', copiedFrom: 'copy' },
    { id: 'under-deep', parent: 'deep' },
    { id: 'sibling' },
    { id: 'copy-of-sibling', copiedFrom: 'sibling' },
  ];
  assert.deepEqual(deleteSet(rows, 'root'), { below: ['sub', 'copy', 'deep', 'under-deep'], copies: 2 });
  assert.deepEqual(deleteSet(rows, 'under-deep'), { below: [], copies: 0 });
});
