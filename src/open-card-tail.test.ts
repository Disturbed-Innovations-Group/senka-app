/**
 * An open work card shows where the work is NOW, not how it began.
 *
 * Owner's report, 2026-10-01: opening a running session's work card landed on
 * the first line of the task, and the view kept jumping back to the start.
 * Two causes, both in app.js:
 *   - opening the card never scrolled it; only folding did;
 *   - whether to follow the tail was decided by reading the scroll position,
 *     and `content-visibility: auto` resets an off-screen body to its top --
 *     read back as "the reader scrolled up", which stopped the follow for good,
 *     while the visibility handler skipped open cards and left them there.
 *
 * The rule now: opening pins the tail; the card follows until the READER
 * scrolls up (a wheel, touch, scrollbar drag or key marks the scroll as
 * theirs); back at the tail it follows again. Read from the source because the
 * behaviour needs a real browser's content-visibility to reproduce.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

test('opening a work card pins its tail and resumes following', async () => {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  const flip = app.match(/const flip = \(\) => \{[\s\S]*?\n {8}\};/);
  assert.ok(flip, 'flip is defined');
  assert.doesNotMatch(flip[0], /if \(!open\) body\.scrollTop/, 'the tail is pinned on open too, not only on fold');
  assert.match(flip[0], /body\.dataset\['follow'\] = 'yes';\s*body\.scrollTop = body\.scrollHeight;/);
});

test('following is the reader\'s flag, never a scroll position read back', async () => {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  assert.doesNotMatch(app, /const atTail = !replaying && body\.scrollHeight/, 'no per-append position read');
  assert.match(app, /body\.dataset\['follow'\] !== 'no' \|\| !card\.classList\.contains\('fo-open'\)/);

  const reader = app.slice(app.indexOf('function followByReader('));
  assert.ok(reader.length > 0, 'followByReader is defined');
  for (const type of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
    assert.ok(reader.includes(`'${type}'`), `${type} marks a scroll as the reader's`);
  }
  assert.match(reader, /performance\.now\(\) - touched > 1000\) return;/, 'a scroll nobody made changes nothing');
  assert.match(reader, /dataset\['follow'\] = atTail \? 'yes' : 'no'/);
});

test('an open card coming back into view returns to the reader, not the top', async () => {
  const app = await readFile(join(WEB, 'app.js'), 'utf8');
  const handler = app.slice(app.indexOf("log.addEventListener('contentvisibilityautostatechange'"));
  assert.match(handler, /fo-open'\) && body\.dataset\['follow'\] === 'no'\) \{\s*body\.scrollTop = Number\(body\.dataset\['readTop'\]\)/);
  assert.doesNotMatch(handler.slice(0, 600), /if \(card\?\.classList\.contains\('fo-open'\)\) continue;/, 'a following open card is pinned too');
});
