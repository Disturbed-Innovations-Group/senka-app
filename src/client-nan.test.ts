/**
 * Money on screen, when a figure is missing.
 *
 * Measured 2026-09-20, live: the interface showed "NaN".
 *
 * The daemon-side cause is fixed in cost.ts and covered by cost.test.ts. This
 * file guards the LAST step -- the display. A number reaches `toFixed` and
 * `toLocaleString` at four places in the client, and neither method refuses a
 * NaN: both return the literal text "NaN", which then sits in the header as
 * though it were a price.
 *
 * There is no DOM here and adding one for this would cost more than it saves,
 * so the guards are exercised as the expressions they are. The test reads the
 * REAL file and asserts the guards are present and correctly shaped, then
 * runs the same logic against every bad value a provider has been seen to
 * send. Pinning the source text alone would pass on a guard that is written
 * but wrong.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

/** Everything a provider has actually been seen to send in place of a count. */
const BAD = [undefined, null, NaN, Infinity, -Infinity, '100', {}, [], true];

/**
 * A call of a guard helper counts only where the helper exists: its definition stands above and no line
 * between is indented less than it -- such a line means the defining block has closed. TODO -127: a stray
 * `fin(usd)` in another function read as guarded here, and emptied the rail on every poll (2026-09-24).
 */
function inScope(lines: readonly string[], i: number, name: string, window: string): boolean {
  if (!new RegExp(`\\b${name}\\(`).test(window)) return false;
  const indent = (l: string): number => l.length - l.trimStart().length;
  for (let j = i; j >= 0; j--) {
    const def = lines[j] ?? '';
    if (new RegExp(`^\\s*const ${name} = `).test(def)) return lines.slice(j, i + 1).every((l) => l.trim() === '' || indent(l) >= indent(def));
  }
  return false;
}

/** The formatted numbers of `src` with no finite check above them, as "app.js:<line>: <text>". */
function unguardedIn(src: string): string[] {
  const lines = src.split('\n');
  const unguarded: string[] = [];

  lines.forEach((line, i) => {
    if (!/\.toFixed\(|\.toLocaleString\(/.test(line)) return;
    // `new Date(...).toLocaleString()` is a date, not a number, and cannot
    // produce NaN from a finite timestamp.
    if (/new Date\(/.test(line)) return;

    // A guarded site either checks the value on the same line, or reads a
    // local that was checked above it. Both forms are searched for within a
    // small window, which is where a guard would have to be to be doing
    // anything.
    const window = lines.slice(Math.max(0, i - 8), i + 1).join('\n');
    const guarded =
      /Number\.isFinite/.test(window) ||
      inScope(lines, i, 'fin', window) ||
      inScope(lines, i, 'num', window) ||
      // A division by a constant of something already range-checked, e.g.
      // `st.bytes > 5_000_000` above the format.
      /> \d[\d_]*\)? *&&|> \d[\d_]*\b/.test(window);

    if (!guarded) unguarded.push(`app.js:${i + 1}: ${line.trim()}`);
  });
  return unguarded;
}

test('every money figure in the client is guarded before it is formatted', async () => {
  // The failure this catches is a FIFTH site being added later: someone adds
  // a new cost display, calls toFixed on it, and the NaN is back with no test
  // failing anywhere.
  const unguarded = unguardedIn(await readFile(join(WEB, 'app.js'), 'utf8'));

  assert.deepEqual(
    unguarded,
    [],
    `every formatted number needs a finite check above it:\n${unguarded.join('\n')}`,
  );
});

test('the guard expression itself rejects every bad value', async () => {
  // The shape used throughout the client. Written out here rather than
  // imported, because app.js is a browser module with a single `mount`
  // export -- and a guard that is asserted by name but never RUN is a guard
  // nobody has checked.
  const fin = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  for (const bad of BAD) {
    assert.equal(fin(bad), null, `rejected ${String(bad)}`);
  }

  // And it keeps the values that are real, including zero and negatives --
  // the display guard is about formattability, not about range.
  for (const good of [0, 0.0001, 5, -2, 1e9]) {
    assert.equal(fin(good), good, `kept ${good}`);
  }
});

test('a guarded figure never formats to the text "NaN"', async () => {
  // The whole point, stated as the thing a person would see.
  const fin = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;

  for (const bad of BAD) {
    const usd = fin(bad);
    const shown = usd === null ? 'unpriced model' : `$${usd.toFixed(4)}`;
    assert.ok(!shown.includes('NaN'), `${String(bad)} rendered as "${shown}"`);
    assert.ok(!shown.includes('undefined'), `${String(bad)} rendered as "${shown}"`);
  }
});

test('the shell template still contains every element mount looks up', async () => {
  // Measured twice in one day, and the second time it took the whole page.
  //
  // A backtick inside the shell's template literal ENDS the string. Everything
  // after it is parsed as code: `innerHTML` receives a truncated shell, every
  // element below the backtick is missing, and `mount` dies on the first one
  // it tries to attach a listener to.
  //
  // What makes it worth a test is how it presents. The page goes white, the
  // console blames a line SIXTEEN HUNDRED lines further down ("Cannot read
  // properties of null"), and nothing points at the comment that caused it.
  // The first time the browser said "Unexpected identifier 'currentColor'";
  // the second, the only thing on screen was a stray "NaN" left over from an
  // earlier render -- which sent me looking at the cost code for an hour.
  //
  // Asserted on the RESULT rather than on backticks. A first version counted
  // ticks per line and flagged `${a}: ${cond ? `$${b}` : 'x'}` -- a perfectly
  // legal nested template -- so it would have had to be suppressed, and a
  // suppressed test guards nothing. What actually matters is whether the
  // elements survive, and that is checkable without parsing JavaScript.
  const src = await readFile(join(WEB, 'app.js'), 'utf8');

  const start = src.indexOf('root.innerHTML = `');
  assert.notEqual(start, -1, 'the shell template is still assigned here');

  // Cut at the FIRST backtick, the way a JavaScript parser does.
  //
  // Searching for the closing "\n  `;" instead reads past a stray tick and
  // recovers the whole template, so the test passes on exactly the broken
  // file it exists to reject. Measured: with the backtick put back, that
  // version stayed green.
  const body = src.slice(start + 'root.innerHTML = `'.length);
  const end = body.indexOf('`');
  assert.notEqual(end, -1, 'and it closes somewhere');

  const tpl = body.slice(0, end);

  // Every attribute the code below queries with $(). A shell cut short loses
  // the ones near the bottom first, which is exactly what happened.
  for (const sel of [
    'data-log',
    'data-input',
    'data-sys-list',
    'data-where',
    'data-cmds',
    'data-composer',
    'data-attach',
    'data-sessions',
    'data-model',
    'data-act="send"',
    'data-act="stop"',
    'data-act="mic"',
    'data-act="plan-mode"',
    'data-side',
    'data-side-phase',
    'data-side-scroll',
  ]) {
    assert.ok(tpl.includes(sel), `the shell still contains ${sel}`);
  }
});

test('the unguarded form really would have shown NaN', async () => {
  // The control. Without it, the assertions above pass on any code at all --
  // they would be measuring that a correct guard is correct, which proves
  // nothing about the bug that was reported.
  assert.equal((NaN).toFixed(3), 'NaN');
  assert.equal((NaN).toLocaleString(), 'NaN');
  assert.ok(!(NaN > 0), 'and NaN > 0 is false, which is why no guard fired');
});

test('TODO -127: a guard helper called where it does not exist is no guard', async () => {
  const sample = [
    'function total(s) {',
    '  const fin = (v) => (typeof v === "number" ? v : null);',
    '  return fin(s.usd).toFixed(2);',
    '}',
    'function renderSessions(s) {',
    '  const usd = fin(s.usd);',
    '  return usd.toFixed(2);',
    '}',
  ].join('\n');
  assert.deepEqual(unguardedIn(sample), ['app.js:7: return usd.toFixed(2);']);
  // The mutation the entry names, on the real client: `fin(usd)` back in the row drawer, where no `fin` exists.
  const app = (await readFile(join(WEB, 'app.js'), 'utf8')).split('\n');
  const at = app.findIndex((l) => l.includes('function drawRow(box, limited'));
  assert.notEqual(at, -1, 'the row drawer is still there');
  app.splice(at + 1, 0, '      const usd = fin(s.usd);', '      box.title = usd.toFixed(2);');
  assert.deepEqual(unguardedIn(app.join('\n')), [`app.js:${at + 3}: box.title = usd.toFixed(2);`]);
});
