/**
 * Work cards and worker lanes start folded and open on click; a lane also
 * peeks on hover, a work card does not (owner's rule, 2026-09-28).
 *
 * The owner's rule, 2026-09-24: the log is for finding your way through, not
 * for watching every step -- "baš me briga šta on radi, meni je bitno da imam
 * pregledno". Measured on the build before this: every work card of a long
 * session was 2 px tall, squeezed flat by the log's flex column, so there was
 * no usable folded state at all -- only a broken one.
 *
 * The behaviour is CSS over one class (`fo-open`) and one attribute
 * (`data-open`), so these assert the rules that carry it. The live proof --
 * folded 36 px, hover peek 83 px with nothing below moving, click open, click
 * closed -- was taken in a browser against the running daemon.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
// Line endings normalised: a checkout on Windows has CRLF, and a selector list
// split over two lines is matched with a bare newline.
const read = async (f: string) => (await readFile(join(WEB, f), 'utf8')).replace(/\r\n/g, '\n');

/** The declarations of the first rule whose selector list is exactly `selector`. */
function rule(css: string, selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|\\n|\\})\\s*${esc}\\s*\\{([^}]*)\\}`));
  assert.ok(m, `app.css still has a rule for ${selector}`);
  return m[1]!;
}

test('a work card shows four lines folded and all of it on a click', async () => {
  // Owner's rule, 2026-09-25: folded is the last four lines -- what is running
  // now -- not a bare header; a click opens the whole card.
  const css = await read('app.css');
  const line = '--fo-work-line';
  assert.match(rule(css, '.fo-work-card[data-long]:not(.fo-open) .fo-work-body'), new RegExp(`\\bheight:\\s*calc\\(var\\(${line}\\) \\* 4 `), 'four lines folded');
  assert.match(rule(css, '.fo-work-card:not(.fo-open) .fo-work-body'), /max-height:/, 'a short card is only as tall as its lines');
  assert.doesNotMatch(rule(css, '.fo-work-card:not(.fo-open) .fo-work-body'), /mask-image/, 'and is not faded');
  assert.match(rule(css, '.fo-work-card.fo-open .fo-work-body'), /overflow-y:\s*auto/, 'open scrolls through all of it');

  const app = await read('app.js');
  assert.match(app, /header\.setAttribute\('aria-expanded', 'false'\)/, 'the header says it starts folded');
  assert.match(app, /card\.classList\.toggle\('fo-open'\)/, 'a click flips the one class the CSS reads');
  assert.doesNotMatch(app, /classList\.add\('fo-open'\)/, 'nothing opens a card by itself');
});

test('a work card has no hover size -- only a click changes it', async () => {
  // Owner's rule, 2026-09-28: the ten-line hover peek, which grew upward over
  // the lines above, opened by accident on the way to the composer and covered
  // what was being read. Two sizes, and the click moves between them.
  const css = await read('app.css');
  assert.doesNotMatch(css, /\.fo-work-card[^{},]*:hover/, 'no rule sizes a work card on hover');
  const app = await read('app.js');
  assert.doesNotMatch(app, /card\.matches\(':hover'\)/, 'the tail follow no longer waits on a hover');
});

test('an open card cannot be squeezed flat by the log', async () => {
  const css = await read('app.css');
  assert.match(rule(css, '.fo-work-card'), /flex:\s*none/);
});

test('worker lanes start folded too', async () => {
  const app = await read('app.js');
  const open = app.slice(app.indexOf('function openRun('), app.indexOf('function laneFor('));
  assert.match(open, /lane\.dataset\['open'\] = 'no';/, 'folded when the run opens');
  assert.match(open, /head\.setAttribute\('aria-expanded', 'false'\)/, 'and the header says so');
});

/** A top-level function of app.js, from its signature to the next one. */
function fn(app: string, signature: string): string {
  const start = app.indexOf(signature);
  assert.notEqual(start, -1, `${signature} is still in app.js`);
  const rest = app.slice(start + signature.length);
  const next = rest.search(/\n {2}(async )?function \w+/);
  return next === -1 ? rest : rest.slice(0, next);
}

test('opening a session says it is loading, and a newer click wins', async () => {
  const app = await read('app.js');
  const show = fn(app, 'async function showSession(');
  const drawn = show.indexOf("'Loading session…'");
  const fetched = show.indexOf('host.api(`/api/session/${id}?slim=1`)');
  assert.ok(drawn !== -1 && fetched !== -1 && drawn < fetched, 'the loading line is on screen before the fetch starts');
  // Unless a kept view was put back instead: then there is nothing to wait for.
  assert.match(show, /if \(kept === undefined\) log\.append\(loading\);/, 'the loading line is drawn whenever no kept view is');

  const after = show.slice(fetched);
  assert.match(after, /if \(seq !== openSeq\) return;/, 'a stale open draws nothing');
  assert.match(show, /Promise\.race\(\[[\s\S]*OPEN_TIMEOUT_MS/, 'a daemon that never answers cannot leave "Loading" up forever');
  assert.match(after, /typeof snap !== 'object'\) throw/, 'an empty snapshot is a failure, not a TypeError halfway through');

  // "New session" takes the view over too; an open landing after it must lose.
  assert.match(fn(app, 'function newSession('), /openSeq\+\+/);
});

test('every failure of an open reaches the screen and leaves no stale session behind', async () => {
  // Measured by review 2026-09-24: a failed open left the previous session's
  // header, plan-mode button and folder on screen, and the composer sending to
  // a session with no event stream attached.
  const app = await read('app.js');
  const open = fn(app, 'async function openSession(');
  assert.match(open, /await showSession\(id, seq, opts\)/, 'the whole open -- fetch AND replay -- runs inside the catch');
  assert.match(open, /catch \(e\) \{[\s\S]*replaying = false;[\s\S]*failOpen\(e\)/, 'the flag is cleared and the failure shown');
  assert.match(open, /console\.warn\(/, 'a superseded failure is still logged, not dropped');

  const fail = fn(app, 'function failOpen(');
  for (const reset of ['state.sessionId = null', 'renderPlanMode()', 'renderDesktop()', 'renderWhere()', 'renderRepoFace()', 'renderSessions()']) {
    assert.ok(fail.includes(reset), `failOpen resets: ${reset}`);
  }
  assert.match(fail, /e\?\.message \|\| \(e instanceof Error \? 'the daemon returned an error without a message'/, 'an empty message cannot print as a bare "Error"');
  assert.match(fail, /Click it again to retry/, 'and says what to do');
});
