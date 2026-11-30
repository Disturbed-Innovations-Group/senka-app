/**
 * The routing facts live BEHIND a mark, not in front of the conversation.
 *
 * `routeStrip()` builds five to nine chips saying who classified the task,
 * what Laya and the judges answered, which model ran it and whether a
 * supervisor was due. They used to stand in the log at the top of every task:
 * worth keeping, read about once a week, and in the way the rest of the time.
 * The owner asked for that row to be reachable rather than resident.
 *
 * Source assertions, like composer-branch.test.ts: what a refactor breaks here
 * is a layout property, and a layout property that nothing reads back is one
 * that quietly returns. Each test below names the failure it prevents.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');

/** The markup of the branch bar: from the bar's own attribute to the composer. */
async function barMarkup(): Promise<string> {
  const app = await read('web', 'app.js');
  const bar = app.indexOf('data-branch>');
  const form = app.indexOf('<form class="fo-composer"');
  assert.notEqual(bar, -1, 'the branch bar exists');
  assert.ok(bar < form && form !== -1, 'and sits before the composer');
  return app.slice(bar, form);
}

test('the mark sits in the row of pills, and starts hidden', async () => {
  const row = await barMarkup();
  // In the SAME row as commit / merge / ship it -- a control explaining that
  // row, parked anywhere else, is a control nobody connects to it.
  assert.match(row, /data-act="route-info"/, 'the mark is in the bar');
  assert.match(row, /data-act="route-info" hidden/, 'hidden until a routing record arrives');
  assert.match(row, /aria-expanded="false"/, 'and says whether it is open');
  assert.match(row, /aria-label="How this task was routed"/, 'with a name to read aloud');
  assert.match(row, /data-route-hold hidden/, 'the panel it opens starts hidden too');
});

test('the strip stands in the conversation, visible, and is never put behind the mark', async () => {
  // Reversed 2026-09-26 at the owner's word: the routing facts (supervisor,
  // how hard the task is, which model) are what should be seen at a glance;
  // the WHERE/NEXT compass is what goes behind a mark. Hiding the strip was
  // the wrong half.
  const app = await read('web', 'app.js');
  const at = app.indexOf('function placeStrip(');
  assert.notEqual(at, -1, 'placeStrip still exists');
  const body = app.slice(at, app.indexOf('\n  }', at));

  assert.match(body, /log\.append\(el\)/, 'the strip goes into the log');
  assert.equal(/data-route-hold/.test(body), false, 'not into the hidden panel');
  assert.equal(/mark\.hidden = false/.test(body), false, 'and the route mark is never shown');

  const css = await read('web', 'app.css');
  assert.match(css, /\.fo-route \{[^}]*justify-content: center/, 'centred');
  assert.match(css, /\.fo-log > \.fo-route \{/, 'as a plain row in the conversation');

  assert.match(app, /function routeStrip\(/, 'routeStrip still builds the chips');
  assert.match(app, /el\.className = 'fo-route'/, 'and still builds this strip');
});

test('the Playbooks segment is real markup at the bottom of the rail, not inside a comment', async () => {
  // Measured 2026-09-26: the whole segment sat inside an HTML comment from the
  // commit that added it, so it was never drawn -- while a text search of the
  // file "found" it. Checked here by stripping comments first.
  const app = await read('web', 'app.js');
  const html = app.replace(/<!--[\s\S]*?-->/g, '');
  const seg = html.indexOf('data-playbooks-segment');
  assert.notEqual(seg, -1, 'the segment survives with comments removed');
  assert.ok(html.indexOf('data-act="new-playbook"', seg) !== -1, 'with its own + for a new playbook');
  assert.ok(html.indexOf('<div class="fo-rail-playbooks-list" data-playbooks>', seg) !== -1, 'and its list');
  const sessions = html.indexOf('<div data-sessions>');
  const foot = html.indexOf('<div class="fo-rail-foot">');
  assert.ok(sessions !== -1 && sessions < seg && seg < foot, 'below the session list, above the foot');
});

test('the mark is cleared with the session, since the log no longer does it', async () => {
  const app = await read('web', 'app.js');
  assert.match(app, /function clearRouteStrip\(\)/, 'there is a way to clear it');

  // Three call sites, one per way a session's log is emptied: opening one,
  // starting a new one, and an open that failed. Miss any of them and the
  // previous session's routing is read under this session's name.
  const calls = app.match(/clearRouteStrip\(\);/g) ?? [];
  assert.ok(calls.length >= 3, `cleared everywhere the log is (found ${calls.length})`);

  for (const anchor of ['log.replaceChildren(line);\r\n    clearRouteStrip();', 'log.replaceChildren();\r\n    clearRouteStrip();']) {
    assert.ok(app.includes(anchor) || app.includes(anchor.replace(/\r\n/g, '\n')), `cleared beside "${anchor.split('\n')[0]}"`);
  }
});

test('the panel opens on hover, on focus AND on a click', async () => {
  const css = await read('web', 'app.css');
  const app = await read('web', 'app.js');

  // Hover alone is a control a keyboard and a phone cannot reach, and "why did
  // THAT model get this" is exactly the question asked after a surprising answer.
  assert.match(css, /\.fo-branch:has\(\.fo-route-mark:hover\) \.fo-route-hold/, 'hover');
  assert.match(css, /\.fo-branch:has\(\.fo-route-mark:focus-visible\) \.fo-route-hold/, 'keyboard focus');
  assert.match(css, /\.fo-branch\[data-route="open"\] \.fo-route-hold/, 'and a latched click');
  assert.match(css, /\.fo-route-hold:hover/, 'the panel survives the pointer crossing into it');

  assert.match(app, /routeMark\.onclick = \(\) => showRoute\(/, 'the click latches it');
  assert.match(app, /ev\.key !== 'Escape'/, 'Escape closes it');
  assert.match(app, /aria-expanded', open \? 'true' : 'false'/, 'and the state is announced');
});

test('the panel is out of flow, anchored to the bar, and opens upward', async () => {
  const css = await read('web', 'app.css');
  const hold = css.slice(css.indexOf('.fo-route-hold {'));
  const block = hold.slice(0, hold.indexOf('}'));

  // Out of flow, or opening it would push the composer down the screen while
  // someone is typing in it.
  assert.match(block, /position: absolute/, 'out of flow');
  assert.match(block, /bottom: 100%/, 'opening upward, away from the card being typed in');

  // Anchored to the BAR: nine chips hung off a small button open off the side
  // of a phone.
  const bar = css.slice(css.indexOf('.fo-branch {'));
  assert.match(bar.slice(0, bar.indexOf('}')), /position: relative/, 'the bar is the anchor');
});

test('a muted routing chip stays readable on a phone', async () => {
  const css = await read('web', 'app.css');
  // "Laya: not asked" and "supervisor: not needed" are muted, and in the
  // routing panel they are the ANSWER. The header's own chips are what that
  // rule was written for, so it is scoped to them rather than to the class.
  assert.match(css, /\.fo-chips \.fo-chip\.muted \{ display: none; \}/, 'scoped to the header');
  assert.equal(
    /\n\s+\.fo-chip\.muted \{ display: none; \}/.test(css),
    false,
    'and not to every muted chip on the page',
  );
});
