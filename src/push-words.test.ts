import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PUSH_PREFS, parsePrefs, pushSummary, sessionTag, sessionUrl } from './push-words.ts';

test('pushSummary drops code, diffs, paths and hashes and cuts at 160', () => {
  const t = 'Gotovo: popravljen skok loga.\n```ts\nconst x = 1;\n```\n+added line\ndiff --git a/x b/x\nVidi C:\\Users\\a\\b\\c.ts i commit 2dd7ad1f za detalje `npm test`.';
  const s = pushSummary(t);
  assert.ok(s.startsWith('Gotovo: popravljen skok loga.'));
  assert.ok(!/const x|diff --git|added line|2dd7ad1f|c\.ts|npm test/.test(s), s);
  assert.ok(pushSummary('a '.repeat(300)).length <= 160);
});

test('pushSummary drops relative file paths but keeps plain words', () => {
  const s = pushSummary('Popravila src/push-words.ts i web/app.js, pa proverila src/push-words.test.ts, da/ne.');
  assert.ok(!/src\/|web\/|\.ts|app\.js/.test(s), s);
  assert.ok(s.startsWith('Popravila') && s.includes('da/ne'), s);
});

test('pushSummary drops the leading numbered report label', () => {
  assert.equal(pushSummary('1. **Šta se desilo:** Klikneš na Ship it.'), 'Klikneš na Ship it.');
});

test('one card per session and a deep link into it', () => {
  assert.equal(sessionTag('abcdef123456'), 's-abcdef12');
  assert.equal(sessionUrl('a b'), '/?session=a%20b');
});

test('prefs default to on and ignore foreign values', () => {
  assert.deepEqual(parsePrefs(undefined), DEFAULT_PUSH_PREFS);
  assert.deepEqual(parsePrefs({ done: false, landed: 'no', x: 1 }), { done: false, landed: true, shipped: true, morning: true });
});

test('morning kind defaults to on and can be turned off', () => {
  assert.equal(parsePrefs({ morning: false }).morning, false);
  assert.equal(parsePrefs({ morning: undefined }).morning, true);
  assert.equal(parsePrefs({}).morning, true);
});
