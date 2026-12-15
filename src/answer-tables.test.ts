/** Sortable answer tables (list 2 item 1): answerTables() and sortRows() are lifted out of web/app.js and RUN. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { noActionMarks } from './plan-doc.ts';

type Table = { title: string; columns: string[]; rows: (string | number)[][] };
type Fns = {
  answerTables: (t: unknown) => { text: string; tables: Table[] };
  sortRows: (rows: (string | number)[][], col: number, desc: boolean) => (string | number)[][];
};

function lift(src: string, name: string): string {
  const head = src.indexOf(`\nfunction ${name}(`);
  assert.notEqual(head, -1, name);
  let depth = 0;
  for (let i = src.indexOf('{', head); i < src.length; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0) return src.slice(head, i + 1);
  }
  throw new Error(`unbalanced ${name}`);
}

async function load(): Promise<Fns> {
  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  return new Function(`${lift(src, 'answerTables')}\n${lift(src, 'sortRows')}\nreturn { answerTables, sortRows };`)() as Fns;
}

const mark = (o: unknown) => `<!-- senka:table ${JSON.stringify(o)} -->`;

test('answer table: marker becomes data, leaves no trace, cells never HTML, limits held', async () => {
  const { answerTables } = await load();
  const r = answerTables(`Evo poređenja.\n${mark({ title: 'Ponude', columns: ['Firma', 'Cena'], rows: [['A', 120], ['<b>B</b>', 95, 'extra']] })}`);
  assert.equal(r.text, 'Evo poređenja.\n');
  assert.deepEqual(r.tables, [{ title: 'Ponude', columns: ['Firma', 'Cena'], rows: [['A', 120], ['<b>B</b>', 95]] }]);
  assert.equal(answerTables('x <!-- senka:table {broken} --> y').tables.length, 0);
  assert.equal(answerTables(mark({ columns: [], rows: [['a']] })).tables.length, 0);
  const many = Array.from({ length: 3 }, () => mark({ columns: ['a'], rows: [[1]] })).join('\n');
  assert.equal(answerTables(many).tables.length, 2);
  const big = answerTables(mark({ columns: Array.from({ length: 20 }, (_, i) => `c${i}`), rows: Array.from({ length: 300 }, () => [1]) }));
  assert.equal(big.tables[0]?.columns.length, 12);
  assert.equal(big.tables[0]?.rows.length, 200);
  assert.deepEqual(answerTables(undefined), { text: '', tables: [] });
});

test('answer table: numbers sort as numbers, text in order, both directions', async () => {
  const { sortRows } = await load();
  const rows = [['b', '10'], ['a', 9], ['c', '1,5']];
  assert.deepEqual(sortRows(rows, 1, false).map((r) => r[0]), ['c', 'a', 'b']);
  assert.deepEqual(sortRows(rows, 1, true).map((r) => r[0]), ['b', 'a', 'c']);
  assert.deepEqual(sortRows(rows, 0, false).map((r) => r[0]), ['a', 'b', 'c']);
  assert.deepEqual(rows[0], ['b', '10']);
});

test('answer table marker stays out of published pages', () => {
  assert.equal(noActionMarks(`Tekst ${mark({ columns: ['a'], rows: [[1]] })}`), 'Tekst');
});
