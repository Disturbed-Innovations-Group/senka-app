/**
 * Latin script for what the owner reads (latin.ts).
 *
 * The inputs are the shapes measured in state/sessions on 2026-09-26: GPT and
 * Gemini reports in Cyrillic. The controls matter as much: a file a worker
 * writes keeps its Cyrillic, and a Latin answer is returned as the same object.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toLatin, latinTurn } from './latin.ts';
import type { Turn } from './providers.ts';

test('a measured Gemini report reads in Latin', () => {
  assert.equal(
    toLatin('Урађено: Проширено поље за претрагу, а дропдаун скраћен.'),
    'Urađeno: Prošireno polje za pretragu, a dropdaun skraćen.',
  );
});

test('the two-letter sounds follow their neighbours', () => {
  assert.equal(toLatin('Љубав, Њива, Џеп'), 'Ljubav, Njiva, Džep');
  assert.equal(toLatin('ЉУБАВ ЊИВА ЏЕП'), 'LJUBAV NJIVA DŽEP');
  assert.equal(toLatin('љубав'), 'ljubav');
});

test('control: Russian or Ukrainian text is left whole, not half-converted', () => {
  assert.equal(toLatin('Привет, мы готовы'), 'Привет, мы готовы');
  assert.equal(toLatin('Щось є'), 'Щось є');
});

test('control: Latin text, code and numbers are unchanged', () => {
  const s = 'Commit `94f967f` na grani main, 3 fajla.';
  assert.equal(toLatin(s), s);
});

test('the turn: prose and done/ask_owner/plan arguments become Latin', () => {
  const turn: Turn = {
    text: 'Готово.',
    stop: 'tools',
    toolCalls: [
      { id: '1', name: 'done', input: { report: 'Урађено' } },
      { id: '2', name: 'plan', input: { steps: [{ text: 'Корак један', status: 'done' }] } },
      { id: '3', name: 'ask_owner', input: { question: 'Шта да радим?' } },
    ],
  };
  const out = latinTurn(turn, {});
  assert.equal(out.text, 'Gotovo.');
  assert.deepEqual(out.toolCalls[0]?.input, { report: 'Urađeno' });
  assert.deepEqual(out.toolCalls[1]?.input, { steps: [{ text: 'Korak jedan', status: 'done' }] });
  assert.deepEqual(out.toolCalls[2]?.input, { question: 'Šta da radim?' });
});

test('control: a file the worker writes keeps its Cyrillic', () => {
  const turn: Turn = {
    text: '',
    stop: 'tools',
    toolCalls: [
      { id: '1', name: 'write', input: { path: 'sr.json', content: '{"ok":"Потврди"}' } },
      { id: '2', name: 'bash', input: { command: 'echo Здраво > x.txt' } },
    ],
  };
  const out = latinTurn(turn, {});
  assert.deepEqual(out.toolCalls, turn.toolCalls);
});

test('control: a Latin turn is returned as the same object, and SENKA_LATIN=0 turns it off', () => {
  const latin: Turn = { text: 'Gotovo.', stop: 'end', toolCalls: [] };
  assert.equal(latinTurn(latin, {}), latin);
  const cyr: Turn = { text: 'Готово.', stop: 'end', toolCalls: [] };
  assert.equal(latinTurn(cyr, { SENKA_LATIN: '0' }).text, 'Готово.');
});
