/** The Claude request stays under the hub's body limit: oldest images are named, not sent (to-do 665). */
import assert from 'node:assert/strict';
import test from 'node:test';
import { CLAUDE_IMAGE_BUDGET, claudeStdin } from './cli-provider.ts';

test('images over the budget are left out oldest first and named, the newest stay', () => {
  const big = { mime: 'image/png', base64: 'A'.repeat(Math.floor(CLAUDE_IMAGE_BUDGET * 0.6)) };
  const small = { mime: 'image/png', base64: 'B'.repeat(10) };
  const line = claudeStdin('hi', [big, big, small] as never);
  const content = JSON.parse(line).message.content as { type: string; text?: string }[];
  assert.deepEqual(content.map((c) => c.type), ['text', 'image', 'image', 'text']);
  assert.match(content[0]!.text!, /image 1 left out/);
  assert.ok(line.length < 24 * 1024 * 1024);
});
test('a few small images are all sent', () => {
  const c = JSON.parse(claudeStdin('x', [{ mime: 'image/png', base64: 'AA' }] as never)).message.content;
  assert.equal(c[0].type, 'image');
});

// MAX_BODY in src/hub.ts is 24 MB and is not exported; the budget counts base64 characters, which are the bytes sent.
const HUB_MAX_BODY = 24 * 1024 * 1024;
test('a conversation of images over 24 MB stays under the hub body limit as a whole', () => {
  const img = { mime: 'image/png', base64: 'A'.repeat(5 * 1024 * 1024) };
  const line = claudeStdin('prompt', Array.from({ length: 6 }, () => img) as never); // 30 MB of images
  assert.ok(Buffer.byteLength(line) < HUB_MAX_BODY);
});
test('one image larger than the budget is left out and named, the request stays small', () => {
  const huge = { mime: 'image/png', base64: 'A'.repeat(CLAUDE_IMAGE_BUDGET + 1) };
  const line = claudeStdin('prompt', [huge] as never);
  const c = JSON.parse(line).message.content as { type: string; text?: string }[];
  assert.match(c[0]!.text!, /image 1 left out/);
  assert.ok(Buffer.byteLength(line) < HUB_MAX_BODY);
});
