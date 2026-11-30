import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
const start = src.indexOf('  function sortSessions(');
const end = src.indexOf('  function sessionPlace(');
const sortSessions = new Function(`${src.slice(start, end)}; return sortSessions;`)() as (s: unknown[], h: string) => { id: string }[];

const rows = [
  { id: 'a', title: 'zeta', at: '3', state: 'done' },
  { id: 'b', title: 'Alfa', at: '2', state: 'running' },
  { id: 'c', title: 'mid', at: '1', state: 'question' },
  { id: 'd', title: 'x', at: '0', state: 'idle', done: true },
];

test('process puts working first, waiting next, finished last', () => {
  assert.deepEqual(sortSessions(rows, 'process').map((r) => r.id), ['b', 'c', 'a', 'd'].sort((x, y) => 0) && ['b', 'c', 'a', 'd']);
});
test('newest keeps the daemon order; oldest and name reorder', () => {
  assert.deepEqual(sortSessions(rows, 'newest').map((r) => r.id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(sortSessions(rows, 'oldest').map((r) => r.id), ['d', 'c', 'b', 'a']);
  assert.deepEqual(sortSessions(rows, 'name').map((r) => r.id), ['b', 'c', 'd', 'a']);
});

test('manual keeps the dragged order and puts never-dragged sessions on top', () => {
  const manual = sortSessions as unknown as (s: unknown[], h: string, o: string[]) => { id: string }[];
  assert.deepEqual(manual(rows, 'manual', ['c', 'a', 'd']).map((r) => r.id), ['b', 'c', 'a', 'd']);
});

const sStart = src.indexOf('  function sessionPlace(');
const sEnd = src.indexOf('  function renderSessions(');
const sessionPlace = new Function(`${src.slice(sStart, sEnd)}; return sessionPlace;`)() as (s: unknown) => string;

test('sessionPlace says where the work landed', () => {
  assert.equal(sessionPlace({}), 'none');
  assert.equal(sessionPlace({ merge: { state: 'merged', target: 'development' } }), 'development');
  assert.equal(sessionPlace({ merge: { state: 'already-merged', target: 'main' } }), 'main');
  assert.equal(sessionPlace({ merge: { state: 'queued', target: 'main' } }), 'merging');
  assert.equal(sessionPlace({ merge: { state: 'failed', target: 'main' } }), 'stuck');
});
