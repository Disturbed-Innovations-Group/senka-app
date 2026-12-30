/**
 * A copy button in the corner of every message the owner reads.
 *
 * Asked for 2026-09-24: copying a message, a link or an answer out of Senka
 * meant selecting text by hand. Pinned in source -- the button lives in the
 * browser script, which these tests cannot run. Checked live the same day on
 * a daemon started from the branch: the button copied the exact text, and the
 * textarea fallback did too with the clipboard API refused.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const js = async () => (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
const css = async () => (await readFile(join(process.cwd(), 'web', 'app.css'), 'utf8')).replace(/\r\n/g, '\n');

test('your messages, the answers and the results get a copy button; the work trace does not', async () => {
  const src = await js();
  assert.match(src, /const COPYABLE = new Set\(\['user', 'assistant', 'outcome'\]\);/);
  assert.match(
    src,
    /if \(COPYABLE\.has\(kind\) && typeof text === 'string' && text\.trim\(\) !== ''\) b\.append\(copyButton\(text\)\);/,
    'the button copies the text as it arrived, not what is drawn',
  );
});

test('a refused clipboard falls back instead of failing, and a failure is shown', async () => {
  const src = await js();
  // Plain http from another machine is not a secure context.
  assert.match(src, /await navigator\.clipboard\.writeText\(text\);[\s\S]{0,1200}document\.execCommand\('copy'\)/);
  assert.match(src, /btn\.dataset\['state'\] = ok \? 'done' : 'failed';/);
  // An empty selection must not count as a copy.
  assert.match(src, /ok = ta\.selectionEnd - ta\.selectionStart === text\.length && document\.execCommand\('copy'\);/);
  // A folded bubble unfolds on click; copying must not.
  assert.match(src, /btn\.onclick = async \(ev\) => \{[\s\S]{0,200}ev\.stopPropagation\(\);/);
});

test('the bubble keeps room for the button, so it never covers the words', async () => {
  const s = await css();
  assert.match(s, /\.fo-bubble:has\(> \.fo-copy\) \{ position: relative; padding-right: 38px; \}/);
  assert.match(s, /\.fo-lane-body \.fo-assistant \.fo-bubble:has\(> \.fo-copy\) \{ padding-right: 32px; \}/);
  // An answer's frame sets padding: 0 later in the sheet; the phone's room must come after it (TODO -982).
  assert.match(s, /padding: 0; max-width: max\(75%[\s\S]*@media \(hover: none\), \(max-width: 719px\) \{\s*\.fo-log > :is\(\.fo-outcome, \.fo-assistant\) > \.fo-bubble:has\(> \.fo-copy\) \{ padding-right: 38px; \}/);
});
