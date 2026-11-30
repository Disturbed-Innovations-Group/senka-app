/** The log rules of conversation branching: what a copy takes, what a pick hides, what a delete takes. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { recordsUpTo, pickedRecords, toMessages, type Record_, type SessionSnapshot } from './state.ts';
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
