/**
 * The composer's tool row, after the fold.
 *
 * Read from the real web/ files rather than a fixture, like client.test.ts:
 * the thing that breaks is someone moving a button out of a menu, or the
 * `.fo-send` mask losing the file it points at, six months from now.
 *
 * These are source assertions, not a rendered page. What they can prove is
 * that the wiring's selectors still have something to find and that nothing
 * references an asset that is not there; how it LOOKS is proven by opening it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const app = () => readFile(join(WEB, 'app.js'), 'utf8');
const css = () => readFile(join(WEB, 'app.css'), 'utf8');

test('the six folded controls kept the data-act the wiring queries', async () => {
  const src = await app();
  // Every one of these is looked up by `$('[data-act="..."]')` AFTER the
  // template is set, so depth does not matter -- but the attribute does.
  for (const act of ['auto', 'proof', 'plan-mode', 'consensus', 'fan-out', 'subtasks', 'plan-once']) {
    assert.match(
      src,
      new RegExp(`data-act="${act}"`),
      `[data-act="${act}"] must survive the move into a menu`,
    );
  }
});

test('the three switches live inside the mode menu, not loose in the row', async () => {
  const src = await app();
  const menu = src.match(/<details[^>]*data-menu="mode"[\s\S]*?<\/details>/);
  assert.ok(menu, 'the mode menu must exist');
  for (const act of ['auto', 'proof', 'plan-mode']) {
    assert.match(menu[0], new RegExp(`data-act="${act}"`), `${act} belongs in the mode menu`);
  }
});

test('the several-model modes and Plan live inside the multi menu', async () => {
  const src = await app();
  const menu = src.match(/<details[^>]*data-menu="multi"[\s\S]*?<\/details>/);
  assert.ok(menu, 'the multi menu must exist');
  for (const act of ['consensus', 'fan-out', 'subtasks', 'plan-once']) {
    assert.match(menu[0], new RegExp(`data-act="${act}"`), `${act} belongs in the multi menu`);
  }
});

test('each switch has a face span, and the face is kept in step', async () => {
  const src = await app();
  // Folding the buttons away must not fold away the three answers: the
  // closed menu still says which are on.
  for (const act of ['auto', 'proof', 'plan-mode']) {
    assert.match(src, new RegExp(`data-face="${act}"`), `${act} needs a face on the closed menu`);
  }
  // One call per render function, or a face goes stale the first time its
  // switch is flipped.
  const calls = src.match(/syncMenuFace\(/g) ?? [];
  assert.ok(
    calls.length >= 4,
    `expected the helper plus one call per switch; found ${calls.length}`,
  );
});

test('every composer menu shares a name, so only one can be open', async () => {
  const src = await app();
  const all = src.match(/<details class="fo-menu[^>]*>/g) ?? [];
  assert.ok(all.length >= 2, `expected at least the mode and multi menus; found ${all.length}`);
  // EVERY menu, not a count. The count was pinned at 2 and failed the moment a
  // third menu was added -- which is the wrong failure: a new menu is fine, a
  // new menu WITHOUT the shared name is the bug, because it would sit open
  // over the conversation while another one opened beside it.
  for (const tag of all) {
    assert.match(tag, /name="fo-menu"/, `this menu is outside the exclusive group: ${tag}`);
  }
  // The attribute only works from Chromium 120; the page is also served to
  // an ordinary browser, so the script must not rely on it alone.
  assert.match(src, /closeMenus\(/, 'a script fallback closes the other menu');
  // And the fallback must find them by CLASS rather than by a list someone has
  // to remember to extend -- the same reason this test stopped counting.
  assert.match(src, /querySelectorAll\('\.fo-menu'\)/, 'the fallback collects every menu');
});

test('send is an arrow with an accessible name, not the word Send', async () => {
  const src = await app();
  const btn = src.match(/<button[^>]*data-act="send"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(btn, 'the send button must exist');
  assert.equal(btn[1]?.trim(), '', 'the button carries no text -- the glyph is a mask');
  assert.match(btn[0], /aria-label="Send"/, 'with no text, the name must come from aria-label');
  assert.match(btn[0], /type="submit"/, 'it still submits the form');
  assert.match(btn[0], /class="[^"]*\bfo-send\b/, 'it carries the class that paints the arrow');
});

test('send and stop share one slot: same box; while busy the arrow REPLACES the square once something is typed', async () => {
  // Owner, 2026-09-25: Stop beside a dead Send read as two controls. It is
  // the arrow while idle and the square while a turn runs, in the same place.
  // Owner, 2026-10-11: a message must be addable while the model works, so
  // while busy the arrow comes back -- live, not dead -- as soon as there is
  // text to send; the message joins the running turn (daemon inbox).
  const src = await app();
  const stop = src.match(/<button[^>]*data-act="stop"[^>]*>([\s\S]*?)<\/button>/);
  assert.ok(stop, 'the stop button must exist');
  assert.equal(stop[1]?.trim(), '', 'stop carries no text -- the square is a mask');
  assert.match(stop[0], /aria-label="Stop"/);
  assert.match(stop[0], /class="[^"]*\bfo-send\b[^"]*\bfo-stop\b/, 'same box as send, square glyph');
  assert.match(stop[0], /\shidden[\s>]/, 'hidden until a turn runs');
  assert.match(src, /sendBtn\.hidden = state\.busy && !typed;/, 'while busy, send is shown only when something is typed');
  assert.doesNotMatch(src, /sendBtn\.disabled = (on|state\.busy);/, 'and is never a dead button while busy');
  assert.match(src, /stopBtn\.hidden = !on;/, 'stop takes the slot while busy');

  // Owner, 2026-10-14: ONE button, never the arrow beside the square. Typed
  // while busy -> Send alone; box emptied (sent or cleared) -> Stop again.
  // Stop steps aside through data-yield, never `hidden`: voice.js reads
  // stopBtn.hidden as "a turn is running".
  const sendLine = src.match(/sendBtn\.hidden = ([^;]+);/);
  const yieldLine = src.match(/stopBtn\.toggleAttribute\('data-yield', ([^)]+)\);/);
  assert.ok(sendLine && yieldLine, 'updateResume must paint both buttons');
  assert.match(await css(), /\.fo-stop\[data-yield\]\s*\{\s*display:\s*none;/, 'data-yield really hides the square');
  const shownFor = new Function('state', 'typed',
    `return { send: !(${sendLine[1]}), stop: state.busy && !(${yieldLine[1]}) };`);
  for (const busy of [false, true]) {
    for (const typed of [false, true]) {
      const shown = shownFor({ busy }, typed);
      assert.equal(Number(shown.send) + Number(shown.stop), 1, `exactly one button when busy=${busy} typed=${typed}`);
      assert.equal(shown.stop, busy && !typed, `the square only while busy with an empty box (busy=${busy} typed=${typed})`);
    }
  }

  // The square must appear on the click, before the first network round trip.
  const send = src.match(/async function send\([^)]*\) \{[\s\S]*?\r?\n {2}\}\r?\n/);
  assert.ok(send, 'send() must exist');
  assert.ok(
    send[0].indexOf('working(true)') < send[0].indexOf('await ensureSession()'),
    'working(true) runs before ensureSession is awaited',
  );
  // A status poll landing before the daemon lists the turn must not undo it.
  // (Since 2026-09-25 it also frees a view with no session yet -- see
  // composer-session.test.ts -- but still never while this tab is sending.)
  assert.match(src, /state\.busy && !sendingHere && \(state\.sessionId === null \|\| !state\.running\.has/);
  // Every failure between the click and the POST releases the slot: one
  // finally covers ensureSession, the DOM work and the request alike.
  assert.ok(
    send[0].indexOf('try {') < send[0].indexOf('await ensureSession()'),
    'ensureSession sits inside the try whose finally frees the slot',
  );
  assert.match(send[0], /if \(!joining && state\.sending === mine\)/, 'only the latest send releases -- and a message joining a running turn never does');

  const sheet = await css();
  // display:grid on .fo-send outranks the UA [hidden]; without this both show.
  assert.match(sheet, /\.fo-send\[hidden\]\s*\{\s*display:\s*none/);
  assert.match(sheet, /--fo-glyph-stop:\s*url\("data:image\/svg\+xml,/);
});

test('both glyphs are inline data URIs, fetched from nowhere', async () => {
  // The VS Code webview inlines this stylesheet but refuses an asset fetched
  // from the daemon (img-src ${webview.cspSource} data:, extension.ts:287).
  // A mask pointing at /send.svg renders NOTHING there -- and since the send
  // button has no text left, the composer's primary control would be an empty
  // circle. `data:` is allowed by that CSP, so one rule serves both hosts.
  const src = await css();
  for (const glyph of ['send', 'mic']) {
    assert.match(
      src,
      new RegExp(`--fo-glyph-${glyph}:\\s*url\\("data:image/svg\\+xml,`),
      `${glyph} must be an inline data URI`,
    );
  }
  assert.match(src, /mask:\s*var\(--fo-glyph-send\)/, '.fo-send wears the token');
  assert.match(src, /mask:\s*var\(--fo-glyph-mic\)/, '.fo-mic wears the token');

  // No file reference may come back: it would be a second copy of the glyph,
  // free to drift from the one that actually renders.
  assert.equal(/url\('\/send\.svg'\)/.test(src), false, 'no file reference to send.svg');
  assert.equal(/url\('\/mic\.svg'\)/.test(src), false, 'no file reference to mic.svg');
  await assert.rejects(access(join(WEB, 'send.svg')), 'the dead file is gone');
});

test('a masked glyph carries no currentColor, which cannot work in a mask', async () => {
  // A mask reads only the alpha channel; the colour comes from `background`.
  // currentColor inside the SVG would look right in review and do nothing.
  const src = await css();
  const tokens = src.match(/--fo-glyph-[a-z]+:[^;]+;/g) ?? [];
  assert.ok(tokens.length >= 2, 'both glyph tokens must be present');
  for (const t of tokens) {
    assert.equal(t.includes('currentColor'), false, 'a mask cannot take currentColor');
  }
});

test('the menu panel opens upward, away from the bottom of the window', async () => {
  // The composer sits at the bottom of the panel; a downward menu would open
  // off the end of the window and be unreachable.
  const src = await css();
  const panel = src.match(/\.fo-menu-panel\s*\{[^}]*\}/);
  assert.ok(panel, '.fo-menu-panel must be styled');
  assert.match(panel[0], /bottom:\s*calc\(100% \+ 6px\)/, 'anchored above its button');
  assert.match(panel[0], /position:\s*absolute/, 'it overlays rather than reflowing the row');
});

test('the native disclosure marker is hidden in both engines', async () => {
  const src = await css();
  assert.match(src, /list-style:\s*none/, 'Firefox draws the marker through list-style');
  assert.match(src, /::-webkit-details-marker\s*\{\s*display:\s*none/, 'WebKit and Chromium');
});

test('the model menu only drives the three selects every send reads', async () => {
  const src = await app();
  const menu = src.match(/<details[^>]*data-menu="model"[\s\S]*?<\/details>/);
  assert.ok(menu, 'the model menu must exist');
  assert.match(menu[0], /name="fo-menu"/, 'one menu open at a time');
  for (const sel of ['data-model', 'data-model-id', 'data-effort']) {
    assert.match(src, new RegExp(`<select ${sel}[ >]`), `${sel} stays: it is the choice itself`);
  }
  // A row that only repainted the menu would send the old model.
  const click = src.match(/pickPanel\.onclick = [\s\S]*?\n {2}\};/);
  assert.ok(click, 'the rows are clickable');
  assert.match(click[0], /sel\.value = row\.dataset\['value'\];\s*sel\.dispatchEvent\(new Event\('change'\)\)/);
});
