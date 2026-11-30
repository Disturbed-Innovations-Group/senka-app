/** Action buttons (owner, 2026-10-30): actionButtons() is lifted out of web/app.js and RUN. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { answerShapeInstruction } from './agent-loop.ts';
import { deriveTurnSummary } from './turn-summary.ts';
import { sessionDocParts } from './plan-doc.ts';

type Fn = (t: unknown) => { text: string; buttons: { label: string; send: string }[] };

async function load(): Promise<Fn> {
  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  const head = src.indexOf('\nfunction actionButtons(');
  assert.notEqual(head, -1);
  let depth = 0;
  let end = head;
  for (let i = src.indexOf('{', head); i < src.length; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0) { end = i + 1; break; }
  }
  return new Function(`${src.slice(head, end)}\nreturn actionButtons;`)() as Fn;
}

const mark = (l: string, s: string) => `<!-- senka:action ${JSON.stringify({ label: l, send: s })} -->`;

test('good markers become buttons and leave no trace in the text', async () => {
  const f = await load();
  const r = f(`Option B is faster. ${mark('Primeni B', 'Primeni varijantu B')}\nOption A. ${mark('A', 'Primeni A')}`);
  assert.deepEqual(r.buttons, [{ label: 'Primeni B', send: 'Primeni varijantu B' }, { label: 'A', send: 'Primeni A' }]);
  assert.equal(r.text, 'Option B is faster.\nOption A.');
});

test('a broken marker gives no button and keeps the words; more than three are cut', async () => {
  const f = await load();
  assert.equal(f('Hi <!-- senka:action {nope} --> there').buttons.length, 0);
  assert.equal(f(Array.from({ length: 5 }, (_, i) => mark(`b${i}`, 'x')).join('\n')).buttons.length, 3);
  assert.deepEqual(f(undefined), { text: '', buttons: [] });
});

test('the turn summary never shows a marker, and workers are told how to write one', () => {
  const report = `1. **Šta se desilo:** Test.\n\n2. **Koji je problem:** Nema. ${mark('X', 'y')}\n\n3. **Zašto se desio:** a\n\n4. **Kako se rešava:** b\n\n5. **Šta predlažem dalje:** Uradi B. ${mark('B', 'Uradi B')}`;
  assert.ok(!JSON.stringify(deriveTurnSummary(report)).includes('senka:action'));
  assert.match(answerShapeInstruction('sr'), /senka:action/);
});

test('the Report and Plan pages never carry a marker', () => {
  const m = mark('B', 'Uradi B');
  const parts = sessionDocParts([
    { t: 'user', by: 'person', text: 'x' },
    { t: 'outcome', status: 'done', report: `Uradi B. ${m}`, plan: `1. Korak ${m}` },
  ] as never);
  assert.ok(parts.report !== null && parts.report.includes('Uradi B.'));
  assert.ok(!JSON.stringify(parts).includes('senka:action'));
});
