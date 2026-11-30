import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { OpenRequests, isLongLived } from './open-requests.ts';

function harness() {
  let t = 0;
  const lines: string[] = [];
  const timers: { fn: () => void; at: number; cancelled: boolean }[] = [];
  const reqs = new OpenRequests({
    warnMs: 30_000,
    now: () => t,
    log: (l) => lines.push(l),
    setTimer: (fn, ms) => {
      const timer = { fn, at: t + ms, cancelled: false };
      timers.push(timer);
      return { cancel: () => { timer.cancelled = true; } };
    },
  });
  const advance = (ms: number) => {
    t += ms;
    for (const tm of timers) if (!tm.cancelled && tm.at <= t) { tm.cancelled = true; tm.fn(); }
  };
  return { reqs, lines, advance };
}

test('a request answered quickly leaves no trace', () => {
  const { reqs, lines, advance } = harness();
  const res = new EventEmitter();
  reqs.track('GET', '/api/status', res);
  advance(2_000);
  res.emit('close');
  advance(60_000);
  assert.deepEqual(lines, []);
  assert.deepEqual(reqs.slow(), []);
});

test('a request still open past the limit is logged once, listed, and logged again when it ends', () => {
  const { reqs, lines, advance } = harness();
  const res = new EventEmitter();
  reqs.track('GET', '/api/session/abc/branch', res);
  advance(45_000);
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /GET \/api\/session\/abc\/branch still unanswered after 30 s/);
  assert.deepEqual(reqs.slow(), [{ method: 'GET', path: '/api/session/abc/branch', ageMs: 45_000 }]);
  advance(30_000);
  assert.equal(lines.length, 1, 'warned once, not once per interval');
  res.emit('close');
  assert.match(lines[1] ?? '', /closed unanswered .* after 75 s/);
  assert.deepEqual(reqs.slow(), []);
});

test('an answer that finally went out is told apart from a client that gave up', () => {
  const { reqs, lines, advance } = harness();
  const res = Object.assign(new EventEmitter(), { writableFinished: false });
  reqs.track('GET', '/api/session/abc/repair', res);
  advance(40_000);
  res.writableFinished = true;
  res.emit('close');
  assert.match(lines[1] ?? '', /GET \/api\/session\/abc\/repair answered after 40 s/);
});

test('event streams, /mcp and box doors are never warned about or listed as slow -- staying open is their job', () => {
  const { reqs, lines, advance } = harness();
  for (const p of ['/api/session/abc/events', '/mcp', '/box-door/x']) reqs.track('GET', p, new EventEmitter());
  advance(3_600_000);
  assert.deepEqual(lines, []);
  assert.deepEqual(reqs.slow(), []);
  assert.equal(isLongLived('/api/status'), false);
});

test('long-lived requests are still COUNTED while open, and dropped when they close', () => {
  const { reqs } = harness();
  const a = new EventEmitter();
  const b = new EventEmitter();
  reqs.track('GET', '/api/session/abc/events', a);
  reqs.track('GET', '/api/session/abc/events', b);
  reqs.track('POST', '/mcp', new EventEmitter());
  assert.deepEqual(reqs.byPath(), { 'GET /api/session/abc/events': 2, 'POST /mcp': 1 });
  a.emit('close');
  assert.deepEqual(reqs.byPath(), { 'GET /api/session/abc/events': 1, 'POST /mcp': 1 });
});

test('slow() lists the oldest first', () => {
  const { reqs, advance } = harness();
  reqs.track('GET', '/a', new EventEmitter());
  advance(10_000);
  reqs.track('GET', '/b', new EventEmitter());
  advance(40_000);
  assert.deepEqual(reqs.slow().map((r) => r.path), ['/a', '/b']);
});
