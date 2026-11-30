/**
 * Your own message: an even outline, six lines and a click (owner, 2026-10-08).
 *
 * What the owner saw: the outline showed only along the top -- the bottom
 * appeared under the pointer alone -- because the bubble was faded at its foot
 * with a mask, and a mask fades the border together with the words. What was
 * asked for instead: a message longer than six lines holds at six, a click
 * opens it and a click closes it; a short one has no toggle; the fade belongs
 * to the BACKGROUND under the pinned copy at the top of the log, never to a
 * message; and the compass marks in colour, each row its own.
 *
 * The two rules -- is it long, is it open -- are RUN here (userMessageLong,
 * userMessageOpen); the styling and the wiring are read from the source, like
 * the other panel tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// CRLF checkouts (core.autocrlf=true here): the patterns below are written for LF.
const read = async (name: string) => (await readFile(join(ROOT, name), 'utf8')).replace(/\r\n/g, '\n');
/** The stylesheet without its comments, whose braces and words would read as rules. */
const sheet = async () => (await read('web/app.css')).replace(/\/\*[\s\S]*?\*\//g, '');

// web/app.js is plain JS served to the browser as-is; the specifier is widened
// so tsc does not look for a declaration file (see compass-pills.test.ts).
const { mount } = (await import('../web/app.js' as string)) as {
  mount: {
    userMessageLong: (scrollHeight: number, lineHeight: number) => boolean;
    userMessageOpen: (data: { open?: string; latest?: string }) => boolean;
  };
};
const { userMessageLong, userMessageOpen } = mount;

type Rule = { readonly sel: string; readonly body: string };

/** Every innermost rule whose selector matches `sel`. */
function rules(css: string, sel: RegExp): Rule[] {
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map((m) => ({ sel: m[1]!.trim(), body: m[2]! }))
    .filter((r) => sel.test(r.sel));
}

test('long is measured from the laid-out words: more than six lines, never six', () => {
  assert.equal(userMessageLong(0, 24), false, 'a message of pictures alone');
  assert.equal(userMessageLong(24, 24), false, 'one line');
  assert.equal(userMessageLong(144, 24), false, 'exactly six lines has nothing to open');
  assert.equal(userMessageLong(168, 24), true, 'seven lines fold');
  // A smaller text scale: 21.6 px a line, heights rounded by the browser.
  assert.equal(userMessageLong(130, 21.6), false, 'six lines, rounded up');
  assert.equal(userMessageLong(151, 21.6), true, 'seven lines, rounded down');
});

test("a click flips it: the latest starts open, older ones folded, and the reader's click wins", () => {
  assert.equal(userMessageOpen({}), false, 'an older message starts folded');
  assert.equal(userMessageOpen({ latest: 'yes' }), true, 'the latest starts whole (owner, 2026-10-05)');
  assert.equal(userMessageOpen({ open: 'yes' }), true, 'opened by a click');
  assert.equal(userMessageOpen({ open: 'no' }), false, 'folded again by a second click');
  assert.equal(userMessageOpen({ latest: 'yes', open: 'no' }), false, 'the latest, folded by the reader, stays folded');
  assert.equal(userMessageOpen({ latest: 'yes', open: 'yes' }), true);
});

test('the outline is whole and quiet: no mask, no hover size, no clip on the bubble', async () => {
  const css = await sheet();
  const mine = rules(css, /\.fo-user\b[^,]*\.fo-bubble/);
  assert.ok(mine.length > 0, 'your message is styled');
  for (const r of mine) {
    assert.doesNotMatch(r.body, /mask/, `no fade on your message: ${r.sel}`);
    assert.doesNotMatch(r.body, /max-height/, `the bubble never clips, so its padding and frame stay whole: ${r.sel}`);
    assert.doesNotMatch(r.sel, /:hover|:focus-within/, `no hover size: ${r.sel}`);
  }
  const user = rules(css, /^\.fo-user \.fo-bubble$/).map((r) => r.body).join('\n');
  // A chat bubble (owner, 2026-10-15): a fill, not an outline -- the 30%
  // accent line read as a heavy stroke.
  assert.match(user, /border-color: transparent/, 'no outline around your message');
  assert.match(user, /background: var\(--fo-msg-bg, color-mix\(in srgb, var\(--fo-accent\) \d+%, var\(--fo-panel\)\)\)/, 'a quiet tint of the accent instead');
  const echo = rules(css, /^\.fo-pinned-user \.fo-bubble$/).map((r) => r.body).join('\n');
  assert.doesNotMatch(echo, /58%/, 'the pinned copy wears the same quiet outline');
});

test('six lines and a click, on the words, only for a message measured long', async () => {
  const css = await sheet();
  const fold = rules(css, /\.fo-user-text/).find((r) => /line-clamp/.test(r.body));
  assert.ok(fold, 'there is a fold rule');
  assert.match(fold.body, /-webkit-line-clamp: 6; line-clamp: 6;/, 'six lines');
  assert.match(fold.body, /overflow: hidden/);
  // The selector folds exactly the states userMessageOpen calls closed.
  const sels = fold.sel.split(',').map((s) => s.trim());
  assert.deepEqual(sels, [
    '.fo-user:not([data-latest]):not([data-open="yes"]) .fo-user-text',
    '.fo-user[data-latest][data-open="no"] .fo-user-text',
  ]);
  for (const latest of [undefined, 'yes']) {
    for (const open of [undefined, 'yes', 'no']) {
      const folded = (latest === undefined && open !== 'yes') || (latest === 'yes' && open === 'no');
      const data = { ...(latest === undefined ? {} : { latest }), ...(open === undefined ? {} : { open }) };
      assert.equal(folded, !userMessageOpen(data), `latest=${latest} open=${open}: the CSS and the click agree`);
    }
  }
  const hand = rules(css, /^\.fo-user\[data-long\] > \.fo-bubble$/).map((r) => r.body).join('\n');
  assert.match(hand, /cursor: pointer/, 'a long message looks clickable');
  const others = rules(css, /\.fo-user(?!\[data-long\])[^,]*\.fo-bubble/);
  assert.ok(!others.some((r) => /cursor/.test(r.body)), 'a short one does not');
});

test('the words have their own box, and the click and the measure are wired to it', async () => {
  const app = await read('web/app.js');
  assert.match(app, /words\.className = 'fo-user-text';\n\s*b\.append\(words\);\n\s*renderText\(words, text\);/, 'your words render into the box the fold sits on');
  assert.match(app, /closest\?\.\('\.fo-user\[data-long\] > \.fo-bubble'\)/, 'only a message measured long answers a click');
  assert.match(app, /closest\('a, button, img, video'\)\) return;/, 'a link, the copy button or a picture keeps its own click');
  assert.match(app, /turnEl\.dataset\['open'\] = userMessageOpen\(turnEl\.dataset\) \? 'no' : 'yes'/, 'the click flips the tested state');
  assert.match(app, /new ResizeObserver\(\(entries\) => \{\n\s*for \(const en of entries\) measureUserLength\(en\.target\);/, 'measured when laid out or resized');
  assert.match(app, /userMessageLong\(words\.scrollHeight, line\)/, 'from the laid-out height, through the tested rule');
  assert.match(app, /userLengthObserver\?\.disconnect\(\)/, 'the old watch is dropped when the messages change');
});

test('the fade is the background under the pinned copy, never a message', async () => {
  const css = await sheet();
  const before = rules(css, /^\.fo-pinned-user::before$/)[0];
  assert.ok(before, 'the pinned copy has a fade under it');
  assert.match(before.body, /linear-gradient\(to bottom, var\(--fo-chat-bg, var\(--fo-bg\)\) \d+%, transparent\)/, 'the conversation colour when one is chosen, else the page');
  assert.match(before.body, /z-index: -1/, 'under the copy, over the log');
  assert.match(before.body, /bottom: -\d+px/, 'running out below it');
  for (const r of rules(css, /\.fo-pinned-user/)) assert.doesNotMatch(r.body, /mask/, `the copy itself is not faded: ${r.sel}`);
});

test('each compass row has its own colour, in the light and the dark themes', async () => {
  const app = await read('web/app.js');
  const css = await sheet();
  const table = /const COMPASS_ROWS = \{([\s\S]*?)\n\};/.exec(app)?.[1] ?? '';
  const keys = [...table.matchAll(/^\s+([A-Z]+): \[/gm)].map((m) => m[1]!);
  assert.ok(keys.length >= 9, `the compass table is read (${keys.join(', ')})`);
  const seen = new Set<string>();
  for (const k of keys) {
    const r = rules(css, new RegExp(`^\\.fo-compass-row\\[data-key="${k}"\\]$`))[0];
    assert.ok(r, `${k} has a colour`);
    const m = /--fo-mark: light-dark\((#[0-9a-f]{6}), (#[0-9a-f]{6})\);/.exec(r.body);
    assert.ok(m, `${k}: one value for the light themes, one for the dark`);
    for (const c of [m[1]!, m[2]!]) {
      assert.ok(!seen.has(c), `${k}: ${c} is no other row's`);
      seen.add(c);
    }
  }
  const icon = rules(css, /^\.fo-compass-icon$/)[0];
  assert.ok(icon);
  assert.match(icon.body, /color: var\(--fo-mark, var\(--fo-ink\)\)/, 'the mark wears its row colour');
  assert.match(icon.body, /background: color-mix\(in srgb, var\(--fo-mark, var\(--fo-ink\)\) \d+%, transparent\)/, 'on a soft tile of it');
  assert.match(icon.body, /margin: -3px 0/, 'the tile takes back its padding, so no row grows');
  assert.equal(rules(css, /\.fo-warn \.fo-compass-icon/).length, 0, 'a warn row keeps the mark its colour; the words carry the warning');
  assert.match(app, /row\.dataset\['key'\] = key;/, 'the row carries the key the colour is chosen by');
});
