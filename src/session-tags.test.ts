import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { parseName } from './auto-name.ts';
import { modelTags, sessionTags, vocabulary } from './session-tags.ts';

const at = '2026-12-25T00:00:00Z';
const user = { t: 'user', at, text: 'Pretraži sesije po tagovima' } as const;

test('model uses the shared vocabulary, one label per topic and up to six', () => {
  const name = parseName('TITLE: Glasovna Senka\nTASK: Isključiti mikrofon u pozadini\nTAGS: #GLAS, voice, mikrofon, pamćenje, unrelated');
  assert.deepEqual(name?.autoTags, ['glas', 'mikrofon', 'memorija']);
  assert.deepEqual(modelTags(vocabulary), vocabulary.split(', ').slice(0, 6));
  for (const tag of vocabulary.split(', ')) assert.deepEqual(modelTags(tag), [tag]);
  const renamed = { t: 'rename', at, title: 'Novo ime' } as const;
  assert.deepEqual(sessionTags([user, { ...renamed, ...name }, renamed], renamed.title), name?.autoTags);
});

test('old logs, failed naming and invalid tags use the visible request alone', () => {
  assert.deepEqual(sessionTags([], 'session'), []);
  const legacy = [{ ...user, shown: 'Pretraga sesija po tagovima', text: 'private video prompt' }];
  const expected = ['pretraga', 'sesije', 'tagovi'];
  assert.deepEqual(sessionTags(legacy, 'session'), expected);
  assert.deepEqual(sessionTags([...legacy, { ...user, text: 'Mikrofon' }], 'session'), [...expected, 'mikrofon']);
  const invalid = parseName('TITLE: Sesije\nTAGS: 12345, <tag>, unknown');
  assert.deepEqual(invalid, { title: 'Sesije' });
  assert.deepEqual(sessionTags([...legacy, { t: 'rename', at, title: 'session', autoTags: [] }], 'session'), expected);
  assert.deepEqual(sessionTags([user], 'Pokretanje plejbuka'), ['automatizacija', ...expected]);
});

test('rail combines exact automatic and private tags without editing either', async () => {
  const source = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('  function filterSessions(');
  const body = source.slice(start, source.indexOf('\n  }', start) + 4);
  const state = { personal: { tags: { a: ['moje'] } } };
  const filter = new Function('state', 'localStorage', 'key', body + '; return filterSessions;')(state, { getItem: () => '1' }, String);
  const rows = [{ id: 'a', title: 'Naziv', autoTags: sessionTags([user], 'Naziv') }, { id: 'b', title: 'Pretraga' }];
  assert.deepEqual(filter(rows, '#PRETRAGA #moje', ''), [rows[0]]);
  assert.deepEqual(filter(rows, '#pretr', ''), []);
  assert.deepEqual(filter(rows, 'tagovi', ''), [rows[0]]);
  assert.deepEqual(state.personal.tags.a, ['moje']);
});
