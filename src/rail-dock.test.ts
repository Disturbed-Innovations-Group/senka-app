/**
 * The rail docks instead of covering, above a breakpoint.
 *
 * Source assertions, like client.test.ts: the page has no test harness, and
 * what these can prove is that the two halves of the rule agree. CSS decides
 * how the rail LOOKS at a width; app.js decides whether choosing a session
 * closes it. A page where those disagree either hides the list mid-use or
 * leaves a scrim over a conversation nobody is covering.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const app = () => readFile(join(WEB, 'app.js'), 'utf8');
const css = () => readFile(join(WEB, 'app.css'), 'utf8');

test('both halves of the rule name the same breakpoint', async () => {
  assert.match(await css(), /@media \(min-width: 720px\)/, 'the CSS docks at 720');
  assert.match(
    await app(),
    /RAIL_DOCK_QUERY = '\(min-width: 720px\)'/,
    'the script tests the same width',
  );
});

test('docked, the rail is a column and the scrim is gone', async () => {
  const src = await css();
  const dock = src.match(/@media \(min-width: 720px\) \{[\s\S]*?\n\}/);
  assert.ok(dock, 'the dock block must exist');

  assert.match(dock[0], /\.fo-body \{[^}]*grid-template-columns: auto 1fr/, 'two tracks');
  assert.match(dock[0], /position: static/, 'the rail leaves the overlay layer');
  assert.match(dock[0], /\.fo-main \{[^}]*grid-column: 2/, 'the conversation is placed by name');
  assert.match(dock[0], /\.fo-scrim \{[^}]*display: none/, 'nothing to dim beside a column');
  // Closed must collapse the track to nothing, or the conversation keeps a
  // 260px gap where a hidden rail used to be.
  assert.match(
    dock[0],
    /\[data-rail="closed"\] \.fo-rail \{[^}]*display: none/,
    'closed removes the rail from the grid',
  );
});

test('the overlay rules are untouched below the breakpoint', async () => {
  const src = await css();
  // Everything outside the media query still describes the narrow case.
  const before = src.slice(0, src.indexOf('@media (min-width: 720px)'));
  assert.match(before, /\.fo-rail \{[^}]*position: absolute/, 'narrow: still an overlay');
  assert.match(before, /transform: translateX\(-100%\)/, 'narrow: still slides in');
  assert.match(before, /\.fo-scrim \{[^}]*position: absolute/, 'narrow: still dims');
});

test('only the overlay case closes the rail on its own', async () => {
  const src = await app();
  // A bare setRail(false) added to a session handler later would undo the
  // owner's ask silently, so the allowed call sites are pinned here.
  const bare = [...src.matchAll(/setRail\(false\)/g)];
  assert.equal(bare.length, 3, `expected exactly 3 bare closes, found ${bare.length}`);

  // One inside the helper, one on the scrim, one on the phone's closing
  // swipe, and none anywhere else that is not a deliberate user action.
  assert.match(src, /matches\) setRail\(false\)/, 'the helper closes only when not docked');
  assert.match(src, /\[data-scrim\]'\)\.onclick = \(\) => setRail\(false\)/, 'the scrim closes it');
  assert.match(src, /\} else if \(railOpen\) setRail\(false\);/, 'a swipe back closes it on a phone');

  // Opening a session, starting one, opening one from a Playbook, and Escape
  // rather than closing outright -- those are the three the owner meant.
  assert.match(src, /const closeRailIfOverlay = \(\) =>/, 'the helper exists');
  const calls = [...src.matchAll(/closeRailIfOverlay\(\);?$/gm)];
  assert.equal(calls.length, 4, `expected 4 call sites, found ${calls.length}`);
});

test('the rail opens on load where it docks, and stays closed where it would cover', async () => {
  const src = await app();
  const call = src.indexOf('setRail(window.matchMedia(RAIL_DOCK_QUERY).matches);');
  assert.notEqual(call, -1, 'the initial state follows the dock query');
  // After the constant, or the call reads it in its temporal dead zone and
  // mount() throws before anything renders.
  assert.ok(call > src.indexOf("const RAIL_DOCK_QUERY = '"), 'set after the query is declared');
  assert.ok(call > src.indexOf('const setRail = '), 'set after setRail exists');
});

test('the toggle button still closes a docked rail', async () => {
  // Docking removes the AUTOMATIC closes, not the deliberate one: the owner
  // must still be able to put the list away and get the width back.
  const src = await app();
  assert.match(
    src,
    /\[data-act="rail"\]'\)\.onclick = \(\) => setRail\(shell\.dataset\['rail'\] !== 'open'\)/,
    'the toggle is unchanged and works in both modes',
  );
});

test('a dragged rail width applies only while docked, never on a phone', async () => {
  // An inline width beats the phone's full-width rule: measured 2026-11-03,
  // a saved width left the phone's rail at 220 of 390 px.
  const src = await app();
  assert.match(src, /const docked = window\.matchMedia\(RAIL_DOCK_QUERY\);/, 'the drag reads the dock query');
  assert.match(src, /if \(w === null \|\| !docked\.matches\) \{ rail\.style\.removeProperty\('width'\)/, 'no inline width below 720');
  assert.match(src, /docked\.addEventListener\('change', restore\)/, 'crossing 720 re-applies or drops it');
  assert.ok(src.indexOf('const docked = window.matchMedia(RAIL_DOCK_QUERY)') > src.indexOf("const RAIL_DOCK_QUERY = '"), 'after the query is declared');
});

test('the body and shell clip, so no script can scroll the rail off a phone screen', async () => {
  // overflow: hidden still scrolls from script: measured 2026-11-11, a plan
  // step's scrollIntoView in the off-screen phone sheet set .fo-body scrollLeft
  // to 376 of 390 -- a blank page, with the rail opening at -376px.
  const src = await css();
  assert.match(src, /\.fo-body \{[^}]*overflow: clip;/, 'the body clips');
  assert.match(src, /\n\.fo-shell \{[^}]*overflow: clip;/, 'the shell clips');
});

test('an open Playbooks segment scrolls inside its own height', async () => {
  // The scroll sat on the list inside an unbounded body, so rows past the segment were cut off (owner's phone, 2026-12-27).
  assert.match(await css(), /\[data-playbooks-body\] \{[^}]*overflow-y: auto;[^}]*min-height: 0/, 'the body is the bounded scroller');
});
