/**
 * The compass lives behind ONE mark at the bottom, never in the conversation.
 *
 * Owner, 2026-10-13: the compass stood in two places -- under every answer in
 * the log, and behind a small flag in the branch bar. The flag becomes a
 * compass (bigger, easier to find); hover shows the panel, a click pins it,
 * the next click hides it; and the copy in the log goes, so the conversation
 * gets its room back.
 *
 * Source assertions, like route-mark.test.ts: the panel is DOM assembled by
 * app.js and there is no browser in the test run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';

// LF, whatever the checkout: the slices below end at '\n  }\n', and a Windows
// checkout (core.autocrlf) has CRLF -- the body then ran to the end of the file
// and every merge proof on the PC failed (2026-10-14).
const app = async () => (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
const css = async () => (await readFile(join(process.cwd(), 'web', 'app.css'), 'utf8')).replace(/\r\n/g, '\n');

// Owner, 2026-12-05 (session templates): the compass is back under the answer,
// folded to its route strip, and opens with a click.
test('the compass sits under the answer, folded to its route strip', async () => {
  const src = await app();
  assert.doesNotMatch(src, /fo-compass-inline/, 'the old inline copy is gone');
  const fn = src.slice(src.indexOf('function answerCompass('));
  const body = fn.slice(0, fn.indexOf('\n  }\n'));
  assert.match(body, /const box = turnCompass\(e\);/, 'it draws the compass');
  assert.match(body, /document\.createElement\('details'\)/, 'inside a fold the owner opens with a click');
  assert.match(body, /flow\.append\(sum, box\);\s*el\.append\(flow\);/, 'the rows go inside the fold, the fold under the answer');
  const turn = src.slice(src.indexOf('function turnCompass('), src.indexOf('async function reviewDiff('));
  assert.doesNotMatch(turn, /placeCompass\(box\);/, 'no second copy behind the bar mark');
});

test('the bar mark is a compass glyph, not the flag', async () => {
  const src = await app();
  const at = src.indexOf('data-act="compass-info"');
  const button = src.slice(at, src.indexOf('</button>', at));
  assert.doesNotMatch(button, /&#9873;|⚑/, 'the flag is gone');
  assert.match(button, /class="fo-compass-glyph" data-i="compass"/, 'a compass glyph is drawn');
  assert.match(src.slice(src.lastIndexOf('<button', at), at), /fo-compass-mark/, 'with its own class');
  const style = await css();
  assert.match(style, /\.fo-compass-glyph \{[^}]*width: 18px;/, 'bigger than the 16px glyphs beside it');
  assert.match(style, /\.fo-branch\[data-compass="open"\] > \.fo-branch-row > \.fo-compass-mark \{/, 'pinned has its own look');
});

test('hover shows the compass; a click pins it until the next click', async () => {
  const style = await css();
  assert.match(style, /\.fo-branch:has\(\[data-act="compass-info"\]:hover\) \.fo-compass-hold/, 'hover shows it');
  assert.match(style, /\.fo-branch\[data-compass="open"\] \.fo-compass-hold/, 'the latch shows it');

  const src = await app();
  assert.match(src, /compassMark\.onclick = \(\) => showCompass\(routeBar\.dataset\['compass'\] !== 'open'\);/, 'a click toggles');
  // Pinned means pinned: a click elsewhere must not shut it.
  assert.doesNotMatch(src, /routeBar\.dataset\['compass'\] === 'open' && !routeBar\.contains/, 'no outside-click close');
  // A session switch clears the content, not the owner's pin.
  const clear = src.slice(src.indexOf('function clearCompass('));
  const clearBody = clear.slice(0, clear.indexOf('\n  }\n'));
  assert.doesNotMatch(clearBody, /dataset\['compass'\] = 'shut'/, 'clearCompass leaves the pin');
  assert.match(src, /localStorage\.setItem\('fo-compass', open \? 'pinned' : 'shut'\)/, 'the pin survives a reload');
});

test('the compass hold is outside the scrolling log, anchored to the bottom bar', async () => {
  const src = await app();
  const bar = src.indexOf('<div class="fo-branch" data-branch>');
  const hold = src.indexOf('data-compass-hold hidden');
  const composer = src.indexOf('<form class="fo-composer"', bar);
  assert.ok(bar !== -1 && hold > bar && hold < composer, 'the hold is inside the branch bar, above the composer');
  const style = await css();
  assert.match(style, /\.fo-route-hold \{\s*position: absolute; left: 0; right: 0; bottom: 100%;/, 'absolute over the bar, so the log scrolls under it');
});

// Measured 2026-12-20, session e151bb41: an open draws only the tail, the cut
// fell between the answer and its auto-commit, and the whole session read
// "Could not open this session: Cannot read properties of null".
test('a commit whose answer is above the cut draws its compass in the log', async () => {
  const src = await app();
  const fn = (name: string): string => {
    const start = src.indexOf(`  function ${name}(`);
    assert.notEqual(start, -1, `${name} exists`);
    return src.slice(start, src.indexOf('\n  }\n', start) + 4);
  };
  const run = (answers: string, e = `{ status: 'done', report: 'committed', work: {} }`): { taken: boolean; log: string[]; answer: string[] } => vm.runInNewContext(`
    const el = () => ({ dataset: {}, kids: [], append(...k) { this.kids.push(...k); } });
    const document = { createElement: el };
    const ASK_MARK = '[question]', replaying = true, branchSeq = 0;
    const log = el(), answer = el();
    const tr = (en) => en, turnCompass = el, foldSystemOutcome = () => {}, questionAnswers = () => ${answers};
    ${fn('commitOutcome')}
    ${fn('answerCompass')}
    const taken = commitOutcome(${e});
    ({ taken, log: log.kids.map((k) => k.className), answer: answer.kids.map((k) => k.className) })`);
  assert.equal(run('[]').log.join(), 'fo-flow', 'no answer in view: the log takes it, nothing throws');
  assert.equal(run('[answer]').answer.join(), 'fo-flow', 'an answer in view keeps it');
  assert.equal(run('[answer]').log.length, 0);
  // "auto-commit did not finish (merge-landed) -- the work is not committed. Ship it succeeded": false in 73 sessions.
  const landed = run('[answer]', `{ provider: 'merge', status: 'merge-landed', report: 'Ship it succeeded' }`);
  assert.equal(landed.taken, false, 'a landed merge is drawn as itself');
  assert.equal(landed.answer.length, 0, 'and never as a commit that failed');
});
