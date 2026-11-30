/**
 * The app's follow-the-tail must be an INSTANT jump, never a smooth scroll.
 *
 * The log scrolls smoothly for the reader (`scroll-behavior: smooth` in
 * app.css), so a plain `log.scrollTop = ...` at a call site becomes a SMOOTH
 * scroll. Composed over turns laid out at their estimated height
 * (`content-visibility: auto`), a smooth scroll never lands -- measured live
 * 2026-09-27 through CDP: after `log.scrollTop = 4000` with smooth behavior
 * active, scrollTop read back 0 immediately and forever; the same write with
 * `scrollBehavior = 'auto'` read back 4000 at once. The tail-follow was
 * silently doing nothing: new work drew below the viewport, the reader
 * wheeled up and down and never saw the view snap anywhere -- reported as
 * "the header is gone and scrolling behaves strangely".
 *
 * Read from the source because the property is WHERE the scroll happens, and
 * the live proof (a smooth scroll over content-visibility turns) needs a
 * browser.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

test('every tail-follow goes through pinLog, which scrolls instantly', async () => {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');

  // The helper exists, and it scrolls with smooth behavior suspended.
  const pin = app.match(/const pinLog = \(\) => \{[\s\S]*?\};/);
  assert.ok(pin, 'pinLog is defined');
  assert.match(pin[0], /scrollBehavior = 'auto';[\s\S]*log\.scrollTop = log\.scrollHeight/, 'the jump is not animated');

  // No bare write to the LOG's scrollTop survives anywhere else: catchUpScroll
  // already suspends smooth scrolling around its own writes, so it sets the
  // style beside each one. A bare write anywhere else is the bug coming back.
  const lines = app.split('\n');
  const bare: string[] = [];
  lines.forEach((line, i) => {
    if (!/\blog\.scrollTop = [a-z]/.test(line)) return;
    const window = lines.slice(Math.max(0, i - 2), i + 2).join('\n');
    if (!/scrollBehavior = 'auto'/.test(window)) bare.push(`${i + 1}: ${line.trim()}`);
  });
  assert.deepEqual(bare, [], `log scrollTop writes outside an instant-scroll guard:\n${bare.join('\n')}`);
});

test('the edge controls jump the log itself instantly and briefly mark the edge row', async () => {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  const start = app.indexOf('function jumpConversation(');
  assert.notEqual(start, -1, 'the edge-jump helper exists');
  const jump = app.slice(start, app.indexOf('\n  root.addEventListener', start));
  assert.match(jump, /log\.scrollTo\(\{[\s\S]*top: toBottom \? log\.scrollHeight : 0/, 'the inner log moves to its absolute top or bottom');
  assert.doesNotMatch(jump, /window\.scroll|scrollIntoView/, 'the page and an individual bubble are not scrolled');
  assert.match(jump, /behavior: 'instant'/, 'the jump is not animated over estimated turn heights');
  assert.match(jump, /classList\.add\('fo-found'\)/, 'the first or last row is marked');
  assert.match(jump, /setTimeout\(\(\) => target\.classList\.remove\('fo-found'\), 900\)/, 'the mark clears itself');
});

test('a message you send takes the view to the tail, with no room kept blank under it', async () => {
  // Owner, 2026-10-15: "stalno je prazna sredina ... ceo ekran je prazan". From
  // 2026-10-13 a sent message went to the TOP of the log with the room under
  // it left blank for the answer (--fo-pin-room), and on a tall screen that
  // blank was most of the screen. Sending now follows the tail: the screen
  // stays full of what came before and the new work grows at the bottom.
  const js = (await readFile(join(WEB, 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  assert.doesNotMatch(js, /pinSentToTop|pinRoomUpdate|--fo-pin-room/, 'no pin-to-top, no blank room');
  assert.doesNotMatch(css, /--fo-pin-room/, 'the log keeps no room for it');
  // The three places that send from this tab move the view to the tail
  // themselves, wherever the reader was: sending is their act.
  const own = js.match(/turn\('user', 'you', [^\n]*\n\s*pinLog\(\);/g) ?? [];
  assert.equal(own.length, 3, 'send, the multi send and the commit pill follow the message they drew');
});

test('a question that arrives over the stream moves the view only for a reader at the tail', async () => {
  // Owner, 2026-10-14: "kada skrolujem poruke, u nekom trenutku samo snepuje i
  // poleti gore i preskoči deo teksta". turn() pinned EVERY live user turn to
  // the top of the log (a6013d0), so the daemon's own "Popravi ga" brief, or a
  // colleague's message, yanked the log to itself while the reader was up the
  // log reading. A user turn now follows the rule every turn follows -- the
  // view moves only for a reader already at the tail (`stick`) -- and the
  // reader's OWN message is followed to the tail by the places that send it
  // from this tab, because sending is their act. one-work-card.test.ts RUNS
  // the branch.
  // CRLF on disk (a Windows checkout), normalised so a line-anchored match holds.
  const app = (await readFile(join(WEB, 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const start = app.indexOf('function turn(');
  assert.notEqual(start, -1, 'turn() is still in web/app.js');
  const turn = app.slice(start, app.indexOf('\n  }\n', start));
  assert.match(turn, /if \(stick\) \{\n\s*if \(target === log\) \{\n\s*pinLog\(\);/, 'turn() follows the tail only for a reader at the tail -- a user turn like any other');
  assert.doesNotMatch(turn, /kind === 'user' && target === log/, 'never a special move for a live user turn');
  assert.doesNotMatch(turn, /pinSentToTop/, 'and nothing pins it to the top');
});

test('the plan card at the end of a plan-mode turn follows the same rule', async () => {
  // It was an unconditional scrollIntoView: a reader up the log was pulled
  // down to the card the moment the plan arrived.
  const app = (await readFile(join(WEB, 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const start = app.indexOf('function drawPlanCard(');
  assert.notEqual(start, -1, 'drawPlanCard() is still in web/app.js');
  const card = app.slice(start, app.indexOf('\n  }\n', start));
  assert.doesNotMatch(card, /\.scrollIntoView/, 'no unconditional scroll to the card');
  assert.match(card, /const stick = !replaying && atBottom\(\);/, 'where the reader is, read before anything moves');
  assert.match(card, /if \(stick\) pinLog\(\);/, 'the log follows only from the tail');
});
