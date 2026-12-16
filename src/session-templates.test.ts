/**
 * Session templates (owner, 2026-12-05): the answer's header chip says its
 * state in a word, older answers fold (one switch), an approval still waiting
 * is never folded, and the approval offers Approve alone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

type Chip = [string, string, string];
const { mount } = (await import('../web/app.js' as string)) as {
  mount: { outcomeChip: (e: unknown, asked: boolean) => Chip; checkWords: (e: unknown) => Chip | null };
};
const app = async () => (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');

test('the header chip says the state in a word', () => {
  const c = mount.outcomeChip;
  assert.deepEqual(c({ status: 'done', proof: { kind: 'pass' } }, false), ['ok', 'Done · proven', 'Gotovo · dokazano']);
  assert.deepEqual(c({ status: 'done', proof: { kind: 'unavailable' } }, false)[0], 'warn');
  assert.deepEqual(c({ status: 'done', openSteps: ['a', 'b'] }, false), ['warn', '2 open', '2 otvoreno']);
  assert.deepEqual(c({ status: 'done', pending: {} }, false)[2], 'Čeka tebe');
  assert.deepEqual(c({ status: 'done' }, true)[2], 'Čeka tebe');
  assert.deepEqual(c({ status: 'failed' }, false)[0], 'bad');
  assert.deepEqual(c({ status: 'blocked' }, false)[0], 'warn');
});

test('the line under an answer says what the code check found, live and after a reload', () => {
  const w = mount.checkWords;
  assert.equal(w({ status: 'done' }), null, 'no check ran: nothing is claimed');
  assert.deepEqual(w({ proof: 'checking' }), ['run', 'Code check still running…', 'Provera koda još teče…']);
  assert.equal(w({ proof: { kind: 'pass' } })![2], 'Provera koda: potvrđeno');
  assert.equal(w({ proof: 'fail', proofStep: 'typecheck' })![2], 'Provera koda: palo (typecheck) — popravka ide dalje');
  const late = 'Provera koda: nije potvrđeno — računar je zauzet, provera nije stigla do kraja (test)';
  assert.equal(w({ proof: { kind: 'unverified', why: 'timeout', step: 'test' } })![2], late);
  assert.equal(w({ proof: 'unverified', proofWhy: 'timeout', proofStep: 'test' })![2], late);
  for (const proofWhy of ['busy', 'stopped', 'message', 'restart', 'unknown']) assert.equal(w({ proof: 'unverified', proofWhy })![0], 'warn');
  assert.deepEqual(mount.outcomeChip({ status: 'done', proof: 'unverified' }, false), ['warn', 'Not confirmed', 'Nije potvrđeno']);
});

test('folding older answers is one switch, and skips a waiting approval', async () => {
  const src = await app();
  assert.match(src, /\nconst FOLD_OLDER_TURNS = (true|false);/, 'one constant decides it');
  const fn = src.slice(src.indexOf('function foldOlderTurns('), src.indexOf('function taskCard('));
  assert.match(fn, /\[data-approval\] button:not\(:disabled\)/, 'an answer whose Approve is still pressable stays open');
  assert.doesNotMatch(fn, /\.remove\(\)/, 'nothing is removed, only folded');
});

test('the approval has Approve and no refusal button', async () => {
  const src = await app();
  const fn = src.slice(src.indexOf('function approvalActions('), src.indexOf('const FAILURE_WORDS'));
  assert.doesNotMatch(fn, /No, find another way|Ne, nađi drugi put/, 'no refusal button');
  assert.match(fn, /box\.append\(stopCardEl\(card\), yes\);/, 'Approve alone');
  const card = await readFile(join(process.cwd(), 'src', 'stop-card.ts'), 'utf8');
  assert.doesNotMatch(card, /No, find another way|Ne, nađi drugi put/, 'the card does not name a button that is gone');
});
