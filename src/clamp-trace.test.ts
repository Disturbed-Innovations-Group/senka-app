/**
 * A long tool result is six lines in an open work card, and a click shows it
 * whole -- the way the Claude Code terminal folds one.
 *
 * Owner's report, 2026-10-01: dragging the scrollbar of a long open card
 * "skipped a part and sent the view to the top". Measured in Edge: a 174-step
 * card was 45,600 px tall in a 363 px view, single results up to 1,100 px, so a
 * few pixels of drag flew past hundreds of lines. With the clamp: 15,900 px,
 * no step over 132 px. renderTrace marks the tall ones from the text (no
 * layout read); app.css draws them short only inside an open card.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  let depth = 0;
  for (let i = head; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(head, i + 1);
  }
  throw new Error(`${name}() has unbalanced braces`);
}

async function render(text: string) {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  const lines = Number(app.match(/const CLAMP_LINES = (\d+);/)?.[1]);
  const chars = Number(app.match(/const CLAMP_CHARS = (\d+);/)?.[1]);
  const classes = new Set<string>();
  const node = {
    title: '',
    classList: { add: (c: string) => void classes.add(c) },
    append: () => {},
    replaceChildren: () => {},
  };
  const fn = new Function(
    'CLAMP_LINES', 'CLAMP_CHARS', 'TRACE_SHOWN', 'nextTraceMore', 'renderText', 'document',
    `${lift(app, 'clampIfTall')}\n${lift(app, 'renderTrace')}\nreturn renderTrace;`,
  )(lines, chars, 2000, null, () => {}, { createElement: () => ({}), createTextNode: () => ({}) });
  fn(node, text);
  return { clamped: classes.has('fo-clamp'), title: node.title, lines, chars };
}

test('a result of many lines or many characters is marked to clamp; a short one is not', async () => {
  const short = await render('ok\n2 files changed');
  assert.equal(short.clamped, false);
  assert.equal(short.title, '');

  const tall = await render(Array.from({ length: short.lines + 1 }, (_, i) => `line ${i}`).join('\n'));
  assert.equal(tall.clamped, true, 'more lines than the clamp');
  assert.match(tall.title, /show all of it/);

  const wide = await render('x'.repeat(short.chars + 1));
  assert.equal(wide.clamped, true, 'one long line wraps into many');

  const exact = await render(Array.from({ length: short.lines }, (_, i) => `line ${i}`).join('\n'));
  assert.equal(exact.clamped, false, 'exactly the clamp is drawn whole');
});

test('the clamp is drawn only inside an open card, and a click lifts it', async () => {
  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  assert.match(css, /\.fo-work-card\.fo-open \.fo-bubble\.fo-clamp:not\(\.fo-clamp-open\) \{[^}]*max-height:[^}]*overflow: hidden/);
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  assert.match(app, /closest\?\.\('\.fo-work-card\.fo-open \.fo-clamp'\)[\s\S]{0,300}classList\.toggle\('fo-clamp-open'\)/);
});
