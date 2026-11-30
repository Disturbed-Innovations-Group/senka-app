/**
 * A key must never reach an error message, a log file or a screenshot.
 *
 * Measured 2026-09-18, live: Gemini returned 400 during a fan-out, and the
 * resulting error -- which carried the whole request URL -- was written to the
 * session log on disk and rendered in the UI. The key was in the query string,
 * in the clear. These tests exist so that cannot come back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeUrl, redact } from './providers.ts';

const LIVE_SHAPE = 'AIza' + 'SyFAKE0_not-a-real-key_for-tests-0X';

test('a key in the query string is redacted, and the rest of the URL survives', () => {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-pro-preview:generateContent?key=${LIVE_SHAPE}`;
  const out = safeUrl(url);

  assert.ok(!out.includes(LIVE_SHAPE), 'the key is gone');
  assert.match(out, /gemini-3\.1-pro-preview/, 'the model is still identifiable');
  assert.match(out, /key=REDACTED/);
});

test('every credential-shaped parameter is redacted, not just "key"', () => {
  // A fixed list goes stale the day a vendor renames a parameter.
  const out = safeUrl('https://x.example/v1?access_token=abc&api_key=def&sig=ghi&model=m&page=2');
  for (const secret of ['abc', 'def', 'ghi']) assert.ok(!out.includes(secret), secret);
  assert.match(out, /model=m/, 'ordinary parameters are untouched');
  assert.match(out, /page=2/);
});

test('a URL with no credentials is returned unchanged in substance', () => {
  const out = safeUrl('https://api.anthropic.com/v1/messages');
  assert.match(out, /api\.anthropic\.com\/v1\/messages/);
});

test('something that is not a URL is withheld rather than passed through', () => {
  // If it cannot be parsed it cannot be checked, and an unchecked string on its
  // way to a log is exactly the risk being closed here.
  assert.equal(safeUrl(`garbage ${LIVE_SHAPE} garbage`), '(url withheld)');
});

test('a key inside a longer message is redacted', () => {
  // This is the real shape of the failure: not a URL being formatted, but an
  // exception whose text happens to contain one.
  const msg = `fetch failed for https://generativelanguage.googleapis.com/v1beta/models/x:generateContent?key=${LIVE_SHAPE} after 3 tries`;
  const out = redact(msg);

  assert.ok(!out.includes(LIVE_SHAPE));
  assert.match(out, /key=REDACTED/);
  assert.match(out, /after 3 tries/, 'the useful part of the message is kept');
});

test('a bare vendor key with no URL around it is still caught', () => {
  assert.ok(!redact(`Authorization: Bearer ${'sk-'}abcdefghijklmnopqrstuvwxyz012345`).includes('sk-abcdef'));
  assert.ok(!redact(`the key is ${LIVE_SHAPE}`).includes(LIVE_SHAPE));
});

test('ordinary text is not mangled', () => {
  // A redactor that eats normal messages gets turned off, and then it protects
  // nothing.
  const plain = 'the model returned 400: contents.parts must not be empty';
  assert.equal(redact(plain), plain);
});
