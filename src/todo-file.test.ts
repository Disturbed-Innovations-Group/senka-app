/**
 * The TODO list keeps its own shape: numbers from the whole file, newest on top
 * of Otvoreno, closed items MOVED to Zatvoreno with a resolution.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nextNumber, addTodo, closeTodo, missingFields, renumberTodo } from './todo-file.ts';

const LIST = [
  '# TODO',
  '',
  '## Kako se piše stavka',
  '',
  '- pravila',
  '',
  '## Otvoreno',
  '',
  '### -154. Stvorio: nešto (2026-09-25)',
  '- **REPO:** stvorio',
  '- **status:** OTVORENO',
  '',
  '### -153. Stvorio: drugo (2026-09-25)',
  '- **REPO:** stvorio',
  '- **status:** OTVORENO',
  '',
  '## Staro pravilo kao H2 stavka',
  '',
  'tekst',
  '',
  '## Zatvoreno',
  '',
  '### -12. Staro (2026-08-01) — ZATVORENO 2026-08-02',
  '- **status:** ZATVORENO 2026-08-02',
  '',
].join('\n');

const FIELDS = {
  title: 'Senka: test stavka',
  repo: 'senka',
  where: 'src/x.ts:1',
  what: 'izmereno',
  why: 'van opsega',
  next: 'prvi korak',
  proof: 'test prolazi',
};

async function list(text = LIST): Promise<string> {
  const f = join(await mkdtemp(join(tmpdir(), 'senka-todo-')), 'TODO.md');
  await writeFile(f, text, 'utf8');
  return f;
}

test('the next number comes from the WHOLE file, closed items included', () => {
  assert.equal(nextNumber(LIST), 155);
  assert.equal(nextNumber(''), 1);
});

test('a new item goes to the TOP of Otvoreno, with every field in the file\'s own words', async () => {
  const f = await list();
  const r = await addTodo(f, FIELDS, new Date(2026, 8, 25));
  assert.deepEqual(r, { number: 155 });
  const text = await readFile(f, 'utf8');
  const lines = text.split('\n');
  const open = lines.indexOf('## Otvoreno');
  assert.equal(lines[open + 2], '### -155. Senka: test stavka (2026-09-25)');
  assert.deepEqual(lines.slice(open + 3, open + 10), [
    '- **REPO:** senka',
    '- **GDE:** src/x.ts:1',
    '- **ŠTA:** izmereno',
    '- **ZAŠTO SE ODLAŽE:** van opsega',
    '- **SLEDEĆI KORAK:** prvi korak',
    '- **DOKAZ:** test prolazi',
    '- **status:** OTVORENO',
  ]);
  assert.ok(lines.indexOf('### -154. Stvorio: nešto (2026-09-25)') > open + 10, 'the older items follow, untouched');
  // The same problem added again (a provider that failed mid-turn, then the
  // one that redid the task) stays one entry.
  assert.deepEqual(await addTodo(f, FIELDS), { number: 155, existing: true });
  // A different problem gets the next number -- never a reused one. (Same
  // `where` as -155, so -155 is named as related; that is information, not
  // a refusal.)
  assert.deepEqual(await addTodo(f, { ...FIELDS, title: 'Senka: druga stavka' }), { number: 156, related: ['-155 Senka: test stavka (2026-09-25)'] });
});

test('a missing field is refused, not guessed', async () => {
  const f = await list();
  const r = await addTodo(f, { ...FIELDS, why: '  ' });
  assert.ok('error' in r && /why/.test(r.error));
  assert.equal(await readFile(f, 'utf8'), LIST, 'the file is untouched');
  assert.deepEqual(missingFields({}), ['title', 'repo', 'where', 'what', 'why', 'next', 'proof']);
});

test('closing MOVES the item to the top of Zatvoreno, marked, with its resolution', async () => {
  const f = await list();
  assert.deepEqual(await closeTodo(f, 153, 'popravljeno u abc123', new Date(2026, 8, 26)), { ok: true, title: 'Stvorio: drugo (2026-09-25)' });
  const text = await readFile(f, 'utf8');
  const lines = text.split('\n');
  const closed = lines.indexOf('## Zatvoreno');
  assert.equal(lines.filter((l) => l.startsWith('### -153.')).length, 1, 'moved, not copied');
  assert.equal(lines[closed + 2], '### -153. Stvorio: drugo (2026-09-25) — ZATVORENO 2026-09-26');
  assert.equal(lines[closed + 4], '- **status:** ZATVORENO 2026-09-26');
  assert.equal(lines[closed + 5], '- **rešenje:** popravljeno u abc123');
  assert.ok(lines.indexOf('### -154. Stvorio: nešto (2026-09-25)') < closed, '-154 stays open');
  assert.ok(text.includes('## Staro pravilo kao H2 stavka'), 'an old-style H2 item between them is not swallowed');
});

test('closing what is absent, already closed, or without a resolution is refused', async () => {
  const f = await list();
  assert.ok('error' in (await closeTodo(f, 999, 'x')));
  assert.ok('error' in (await closeTodo(f, 12, 'x')));
  assert.ok('error' in (await closeTodo(f, 154, '  ')));
  assert.equal(await readFile(f, 'utf8'), LIST);
});

test('a number used twice is refused unless part of the title picks one -- the real file has ten such numbers', async () => {
  const dup = LIST.replace('### -153. Stvorio: drugo', '### -154. Senka: treće');
  const f = await list(dup);
  const amb = await closeTodo(f, 154, 'x');
  assert.ok('error' in amb && /used by 2 open entries/.test(amb.error) && /Senka: treće/.test(amb.error), 'names both');
  assert.equal(await readFile(f, 'utf8'), dup, 'nothing moved');
  const r = await closeTodo(f, 154, 'rešeno', new Date(2026, 8, 26), 'senka');
  assert.deepEqual(r, { ok: true, title: 'Senka: treće (2026-09-25)' }, 'the reply names what was closed');
  const text = await readFile(f, 'utf8');
  assert.ok(text.includes('### -154. Stvorio: nešto (2026-09-25)\n'), 'the other -154 is still open');
});

test('renumber picks just one duplicate and leaves both entries closable by number', async () => {
  const dup = LIST.replace('### -153. Stvorio: drugo', '### -154. Senka: treće');
  const f = await list(dup);
  assert.ok('error' in await renumberTodo(f, 154, '2026-09-25'));
  assert.equal(await readFile(f, 'utf8'), dup);
  const number = nextNumber(dup);
  assert.deepEqual(await renumberTodo(f, 154, 'Senka'), { number });
  assert.equal(await readFile(f, 'utf8'), dup.replace('### -154. Senka:', `### -${number}. Senka:`));
  assert.ok('ok' in await closeTodo(f, 154, 'rešeno'));
  assert.ok('ok' in await closeTodo(f, number, 'rešeno'));
});

test('a heading or separator inside a code fence stays in its entry; a --- after it stays where it is', async () => {
  const text = [
    '## Otvoreno',
    '',
    '### -7. Sa kodom (2026-09-01)',
    '- **ŠTA:** primer:',
    '```',
    '## ovo je kod, ne naslov',
    '---',
    '```',
    '- **status:** OTVORENO',
    '',
    '---',
    '',
    '### -6. Sledeća (2026-09-01)',
    '- **status:** OTVORENO',
    '',
    '## Zatvoreno',
    '',
  ].join('\n');
  const f = await list(text);
  assert.ok('ok' in (await closeTodo(f, 7, 'gotovo', new Date(2026, 8, 2))));
  const out = await readFile(f, 'utf8');
  const closed = out.indexOf('## Zatvoreno');
  assert.ok(out.indexOf('## ovo je kod, ne naslov') > closed, 'the fenced lines moved with their entry');
  assert.ok(out.indexOf('\n---\n') < closed, 'the separator stayed in Otvoreno');
  assert.ok(out.indexOf('### -6. Sledeća') < closed);
});

test('four adds at once get four different numbers', async () => {
  const f = await list();
  const got = await Promise.all([1, 2, 3, 4].map((i) => addTodo(f, { ...FIELDS, title: `Senka: paralelno ${i}` })));
  const numbers = got.map((g) => ('number' in g ? g.number : -1)).sort();
  assert.deepEqual(numbers, [155, 156, 157, 158]);
});

test('a BOM, when the file has one, is kept', async () => {
  const f = await list(`﻿${LIST}`);
  await addTodo(f, FIELDS);
  assert.equal((await readFile(f))[0], 0xef);
});
