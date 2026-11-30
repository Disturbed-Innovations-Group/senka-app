/**
 * The reader's own message: outlined, not filled, and echoed while scrolled past.
 *
 * Owner's rule, 2026-10-05: the user's message keeps only a blue outline
 * (no fill), and while a message is scrolled out above the top of the log,
 * a two-line copy of it stands at the top of the log. Scrolling back up to
 * the message shows it on its own spot; scrolling down past the next one,
 * that one takes the copy's place.
 *
 * The rule itself is RUN here (pickPinnedUser, walked through scrolls and a
 * growing answer); the styling and the wiring are read from the source, like
 * the other panel tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Git may check the sources out with CRLF (core.autocrlf=true here, and so in the
// merge queue's temporary worktree); the patterns below are written for LF.
const read = async (name: string) => (await readFile(join(ROOT, name), 'utf8')).replace(/\r\n/g, '\n');

// web/app.js is plain JS served to the browser as-is; the specifier is widened
// so tsc does not look for a declaration file (see compass-pills.test.ts).
const { mount } = (await import('../web/app.js' as string)) as {
  mount: { pickPinnedUser: (bottoms: readonly number[], top: number) => number };
};
const { pickPinnedUser } = mount;

type Box = { readonly top: number; readonly h: number };

/** Where the log's top edge is on the page, and how tall its visible part is. */
const LOG_TOP = 120;
const VIEW = 640;

/**
 * Four questions placed the way the log places them (offsets in the scrolled
 * content, rounded from the probe session measured 2026-10-05): a short one, a
 * long dictated one, a medium one and a short one, each followed by an answer.
 */
const QUESTIONS: readonly Box[] = [
  { top: 18, h: 48 },
  { top: 520, h: 166 },
  { top: 1150, h: 72 },
  { top: 1700, h: 48 },
];
/** Where the last answer ends: the bottom of the content. */
const CONTENT = 2250;
const MAX = CONTENT - VIEW;

/** Which question is pinned, with the log scrolled to `y`. */
const pinnedAt = (qs: readonly Box[], y: number) => pickPinnedUser(qs.map((q) => LOG_TOP + q.top + q.h - y), LOG_TOP);
/** Is the question wholly inside the visible part, with the log scrolled to `y`? */
const whole = (q: Box, y: number) => q.top - y >= 0 && q.top + q.h - y <= VIEW;
/** The distinct values of a walk, in the order they came. */
const changes = (xs: readonly number[]) => xs.filter((x, i) => i === 0 || x !== xs[i - 1]);

test('at the top of the conversation nothing is pinned, nor in an empty log', () => {
  assert.equal(pickPinnedUser([], LOG_TOP), -1);
  for (let y = 0; y < QUESTIONS[0]!.top + QUESTIONS[0]!.h; y++) {
    assert.equal(pinnedAt(QUESTIONS, y), -1, `scrolled to ${y}, the first question still shows`);
  }
});

test('from the bottom to the top: each question shows on its own spot, and the one before it is pinned', () => {
  const seen: number[] = [];
  for (let y = MAX; y >= 0; y--) {
    const p = pinnedAt(QUESTIONS, y);
    seen.push(p);
    QUESTIONS.forEach((q, k) => {
      const gone = q.top + q.h - y <= 0.5;
      // The pinned one has left, every one after it has not: it is the LAST one gone.
      if (k <= p) assert.ok(gone, `at ${y}: question ${k + 1} is at or before the pinned ${p + 1}, so it has left`);
      else assert.ok(!gone, `at ${y}: question ${k + 1} is still (partly) on screen, so ${p + 1} is pinned, not it`);
      // A question you can see whole is never the one standing in at the top.
      if (whole(q, y)) assert.ok(k > p, `at ${y}: question ${k + 1} is whole on screen and must not be pinned`);
    });
  }
  // At the bottom the fourth question is on screen, so the third is pinned;
  // walking up, the place goes to the second, the first, then to nobody.
  assert.deepEqual(changes(seen), [2, 1, 0, -1]);

  // Each question brought to the top of the log (where the up/down buttons put
  // it): whole on screen, and the copy above it is the one before it.
  QUESTIONS.forEach((q, k) => {
    const y = Math.min(MAX, Math.max(0, q.top - 30));
    assert.ok(whole(q, y), `question ${k + 1} shows whole at ${y}`);
    assert.equal(pinnedAt(QUESTIONS, y), k - 1, `and question ${k} is the one pinned above it`);
  });
});

test('the place changes hands exactly when a message has wholly left, whichever way the scroll goes', () => {
  QUESTIONS.forEach((q, k) => {
    const edge = q.top + q.h; // scrolled this far, the bottom of question k touches the top edge
    assert.equal(pinnedAt(QUESTIONS, edge - 1), k - 1, `a 1px sliver of question ${k + 1} still shows: not pinned`);
    assert.equal(pinnedAt(QUESTIONS, edge), k, `question ${k + 1} has wholly left: pinned`);
  });
  // No memory of direction: down and back up give the same answer at every position.
  const down: number[] = [];
  for (let y = 0; y <= MAX; y++) down.push(pinnedAt(QUESTIONS, y));
  const up: number[] = [];
  for (let y = MAX; y >= 0; y--) up.push(pinnedAt(QUESTIONS, y));
  assert.deepEqual(up.reverse(), down);
  // Fractional layout: half a pixel of slack, no more.
  assert.equal(pickPinnedUser([LOG_TOP + 0.4], LOG_TOP), 0);
  assert.equal(pickPinnedUser([LOG_TOP + 0.6], LOG_TOP), -1);
});

test('while an answer arrives and the view follows the tail, a new question is pinned only once it has left', () => {
  const qs: Box[] = [...QUESTIONS];
  let content = CONTENT;
  let y = content - VIEW; // at the bottom, as the tail-follow keeps it
  const before = pinnedAt(qs, y);
  assert.equal(before, 2, 'at the bottom the third question is pinned');

  // The reader sends a fifth question; it lands at the end and the view follows.
  qs.push({ top: content + 16, h: 48 });
  content += 16 + 48;
  y = content - VIEW;
  const fifth = qs[4]!;
  const seen = [pinnedAt(qs, y)];
  assert.notEqual(seen[0], 4, 'just sent and on screen: not pinned');

  // The answer grows in 40 pieces of 60px. Nobody scrolls: the tail-follow does.
  for (let i = 0; i < 40; i++) {
    content += 60;
    y = content - VIEW;
    const p = pinnedAt(qs, y);
    const gone = fifth.top + fifth.h - y <= 0.5;
    assert.equal(p === 4, gone, `piece ${i + 1} (scrolled to ${y}): the fifth is pinned exactly when it has wholly left`);
    seen.push(p);
  }
  // Third, then the fourth as it goes past, then the new one -- the old copy replaced, never two.
  assert.deepEqual(changes(seen), [2, 3, 4]);
});

test('every user turn is outlined, and the copy is a two-line card in the same column as your messages', async () => {
  const app = await read('web/app.js');
  const css = await read('web/app.css');
  const user = /\.fo-user \.fo-bubble \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
  const fold = /\.fo-user\[data-latest\]\[data-open="no"\] \.fo-user-text \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
  const echo = /\.fo-pinned-user \.fo-bubble \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
  const box = /\.fo-pinned-user \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
  const turn = /\.fo-turn \{[^}]*\}/.exec(css)?.[0] ?? '';
  // The block that opens on its own line (a one-line `.fo-main { grid-row: 2; }` comes first).
  const main = /\n\.fo-main \{\n[\s\S]*?\n\}/.exec(css)?.[0] ?? '';

  assert.match(app, /data-pinned-user hidden aria-hidden="true"/, 'the copy starts hidden and is invisible to a screen reader');
  // A chat (owner, 2026-10-15): a quiet tint of the accent instead of an
  // outline -- the 30% accent line read as a heavy stroke. Settings > Message
  // background still wins over the tint.
  assert.match(user, /background:\s*var\(--fo-msg-bg,\s*color-mix\(in srgb, var\(--fo-accent\) \d+%, var\(--fo-panel\)\)\)/, 'a tint of the accent, the chosen colour first');
  assert.match(user, /border-color:\s*transparent/, 'and no outline');
  // Older messages fold to six lines; the latest opens whole, as asked on
  // 2026-10-05, until a click folds it (user-message-fold.test.ts).
  assert.match(fold, /-webkit-line-clamp:\s*6/, 'the latest folds only when the reader folds it');

  // Width: the copy's box is the log's content box, and inside it the copy
  // sits as your message sits in the log -- on the right, under the same
  // share of the width (owner, 2026-10-15: a chat, you on the right) -- so
  // the two share their right edge. No pixels.
  assert.match(turn, /width:\s*100%/, 'the turn row fills the log');
  assert.doesNotMatch(turn, /max-width/, 'with no cap on the row');
  const share = /max-width:\s*(\d+%)/.exec(user)?.[1];
  assert.ok(share !== undefined, 'your message takes a share of the column, as in a chat');
  assert.match(echo, new RegExp(`max-width:\\s*${share}`), 'and the copy the same share');
  assert.match(echo, /justify-self:\s*end/, 'on the same, right, side');
  assert.ok(main.includes('max(22px, env(safe-area-inset-left))') && main.includes('max(22px, env(safe-area-inset-right))'), 'the main column padding the log sits in');
  assert.match(box, /left:\s*max\(22px, env\(safe-area-inset-left\)\)/, 'the copy starts where the log does');
  assert.match(box, /right:\s*calc\(max\(22px, env\(safe-area-inset-right\)\) \+ var\(--fo-log-gutter, 0px\)\)/, 'and ends where its scrollbar starts');
  assert.match(app, /log\.offsetWidth - log\.clientWidth/, 'the scrollbar is measured, not guessed');
  assert.doesNotMatch(echo + box, /width:\s*\d+(\.\d+)?px/, 'no width in pixels');

  const clamp = /\.fo-pinned-text \{[\s\S]*?\n\}/.exec(css)?.[0] ?? '';
  assert.match(clamp, /-webkit-line-clamp:\s*2/, 'the copy is two lines at most');
  assert.doesNotMatch(echo, /line-clamp/, 'clamped inside the padding, so no third line peeks through it');
  // Opaque: the chosen message/conversation colour, always ending on the page's own.
  assert.match(echo, /background:\s*(var\(--fo-msg-bg,\s*var\(--fo-chat-bg,\s*)?var\(--fo-bg\)/, 'the log does not show through the copy');
  assert.match(box, /position:\s*absolute/, 'the copy takes no row, so it moves no layout');
  assert.match(box, /pointer-events:\s*none/, 'a click goes through to the log');
  assert.match(css, /\.fo-pinned-user\[hidden\] \{ display: none; \}/, 'display: grid does not outrank [hidden]');
  assert.match(app, /words\.textContent = text/, 'the copy is plain text, never re-parsed HTML');
});

test('the rule is read off the painted boxes, at most once a frame, on scroll and on every change', async () => {
  const app = await read('web/app.js');
  assert.match(app, /pickPinnedUser\(users\.map\(\(el\) => el\.getBoundingClientRect\(\)\.bottom\), top\)/, 'positions straight off the DOM, into the tested rule');
  assert.match(app, /log\.addEventListener\('scroll', pinnedSoon, \{ passive: true \}\)/, 'every scroll -- the reader, or the tail-follow while an answer arrives');
  assert.match(app, /new MutationObserver\(syncPinnedUser\)\.observe\(log, \{ childList: true \}\)/, 'a new question, a new answer, a replay or another session');
  assert.match(app, /new IntersectionObserver\(\(\) => pinnedApply\(\), \{ root: log, threshold: 0 \}\)/, 'an edge crossed for any other reason; the observer says when, never what');
  assert.match(app, /pinnedFrame = requestAnimationFrame\(/, 'many scroll events, one reading per frame');
  assert.match(app, /pinnedUserObserver\?\.disconnect\(\)/, 'the old watch is dropped when the questions change');
  assert.match(app, /if \(k === users\.length - 1\) u\.dataset\['latest'\] = 'yes'/, 'the unclamped message is chosen by order');
  assert.doesNotMatch(app, /dataset\['pinned'\]/, 'nothing in the log changes height with the pinned copy');
  assert.match(app, /querySelectorAll\('\.fo-copy, \.fo-shots'\)\) extra\.remove\(\)/, 'the copy carries no copy button and no images');
});

test('the composer floats over the log in its own dock, with its own width setting', async () => {
  const app = await read('web/app.js');
  const css = await read('web/app.css');
  const settings = await read('web/settings.js');
  assert.match(app, /class="fo-dock" data-dock/, 'the composer lives in a dock');
  assert.match(css, /\.fo-dock \{[^}]*position: absolute/, 'the dock floats over the log');
  assert.match(css, /\.fo-dock \{[^}]*left: max\(22px, env\(safe-area-inset-left\)\);[^}]*right: calc\(max\(22px, env\(safe-area-inset-right\)\) \+ var\(--fo-log-gutter, 0px\)\)/, 'the dock shares the log edges');
  assert.match(css, /\.fo-composer \{[^}]*--fo-measure-composer/, 'the composer reads its own width');
  assert.match(settings, /key: 'widthComposer'/, 'and it has a slider');
  assert.match(css, /\.fo-pinned-user::before \{[^}]*linear-gradient/, 'the pinned copy fades what scrolls behind it');
});
