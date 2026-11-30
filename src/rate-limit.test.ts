import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateLimiter } from './rate-limit.ts';

test('allows calls up to the max within one window', () => {
  const rl = new RateLimiter({ windowMs: 1000, max: 3 });
  const t = 1_000_000;
  assert.equal(rl.allow('alice', t).ok, true);
  assert.equal(rl.allow('alice', t).ok, true);
  assert.equal(rl.allow('alice', t).ok, true);
  const fourth = rl.allow('alice', t);
  assert.equal(fourth.ok, false);
  if (!fourth.ok) assert.ok(fourth.retryAfterMs > 0);
});

test('a new window resets the count', () => {
  const rl = new RateLimiter({ windowMs: 1000, max: 1 });
  const t = 1_000_000;
  assert.equal(rl.allow('alice', t).ok, true);
  assert.equal(rl.allow('alice', t).ok, false);
  assert.equal(rl.allow('alice', t + 1000).ok, true, 'a fresh window a full period later is allowed again');
});

test('actors are independent: one actor exhausting the limit does not affect another', () => {
  const rl = new RateLimiter({ windowMs: 1000, max: 1 });
  const t = 1_000_000;
  assert.equal(rl.allow('alice', t).ok, true);
  assert.equal(rl.allow('alice', t).ok, false);
  assert.equal(rl.allow('bob', t).ok, true, 'bob has his own window');
});

test('reset() clears every actor', () => {
  const rl = new RateLimiter({ windowMs: 1000, max: 1 });
  const t = 1_000_000;
  assert.equal(rl.allow('alice', t).ok, true);
  assert.equal(rl.allow('alice', t).ok, false);
  rl.reset();
  assert.equal(rl.allow('alice', t).ok, true);
});
