/**
 * The strip of pasted images and the attach button must not share a class.
 *
 * Measured 2026-10-02: 206ce1d gave the new attach button the class the strip
 * already had, `fo-attach`. The button's rule made the strip a 28x28 absolute
 * box in the composer's corner, right over the paperclip, and its
 * `display: grid` outranked the UA `[hidden]` -- so a pasted image was
 * uploaded and its chip rendered, inside a box too small to see. The owner
 * pasted the same screenshot six times across three sessions in five minutes,
 * and two copies travelled into a message they were never meant for.
 *
 * Source assertions, like composer-menus.test.ts: they prove the two elements
 * are styled apart; how it LOOKS is proven by opening it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const app = () => readFile(join(WEB, 'app.js'), 'utf8');
const css = () => readFile(join(WEB, 'app.css'), 'utf8');

function classesOf(src: string, re: RegExp, what: string): string[] {
  const tag = src.match(re);
  assert.ok(tag, `${what} must exist`);
  const cls = tag[0].match(/class="([^"]*)"/);
  assert.ok(cls, `${what} must carry a class`);
  return (cls[1] ?? '').split(/\s+/).filter(Boolean);
}

test('the image strip and the attach button share no class', async () => {
  const src = await app();
  const strip = classesOf(src, /<div[^>]*\bdata-attach\b[^>]*>/, 'the strip [data-attach]');
  const button = classesOf(src, /<button[^>]*data-act="attach"[^>]*>/, 'the attach button');
  const shared = strip.filter((c) => button.includes(c));
  assert.deepEqual(shared, [], `shared class(es) ${shared.join(', ')}: one element's rules restyle the other`);
});

test('the strip is never positioned or sized as the button is', async () => {
  const src = await app();
  const sheet = await css();
  const strip = classesOf(src, /<div[^>]*\bdata-attach\b[^>]*>/, 'the strip [data-attach]');
  for (const c of strip) {
    // Every rule whose selector is exactly this class.
    const rules = [...sheet.matchAll(new RegExp(`(?:^|\\n)\\.${c}\\s*\\{([^}]*)\\}`, 'g'))];
    for (const r of rules) {
      assert.doesNotMatch(r[1] ?? '', /position:\s*absolute/, `.${c} must stay in the flow of the composer`);
      assert.doesNotMatch(r[1] ?? '', /(?:^|[;\s])width:\s*28px/, `.${c} must not be the button's 28px box`);
    }
  }
});

test('a hidden strip takes no room: [hidden] wins over its display', async () => {
  const src = await app();
  const sheet = await css();
  const strip = classesOf(src, /<div[^>]*\bdata-attach\b[^>]*>/, 'the strip [data-attach]');
  // The strip's class sets display:flex, which outranks the UA [hidden].
  assert.ok(
    strip.some((c) => new RegExp(`\\.${c}\\[hidden\\]\\s*\\{\\s*display:\\s*none`).test(sheet)),
    'the strip needs its own [hidden] { display: none }',
  );
});
