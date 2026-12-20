import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flyIdleVerdict } from './fly-idle.ts';

const rec = (day: string, id: string, kind = 'final') => JSON.stringify({ day, id, kind, usd: 0.05 });

test('fly-idle: 7 empty days after both slots exist -> ready; today is not judged', () => {
  const v = flyIdleVerdict([rec('2026-10-23', 'a'), rec('2026-11-01', 'today')], { today: '2026-11-01', since: '2026-10-24' });
  assert.equal(v.ready, true, v.reason);
  assert.deepEqual(v.days.map((d) => d.day), ['2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31']);
});

test('fly-idle: one start (provisional + final = one run) blocks it and is named', () => {
  const v = flyIdleVerdict([rec('2026-10-29', 'x', 'provisional'), rec('2026-10-29', 'x'), rec('2026-10-29', 'y', 'provisional')], { today: '2026-11-01', since: '2026-10-24' });
  assert.equal(v.ready, false);
  assert.match(v.reason, /2026-10-29 \(2\)/);
});

test('fly-idle: a window that starts before the second slot, or an unreadable line, is never ready', () => {
  assert.equal(flyIdleVerdict([], { today: '2026-10-28', since: '2026-10-24' }).ready, false);
  const v = flyIdleVerdict(['{not json', 'null'], { today: '2026-11-01', since: '2026-10-24' });
  assert.equal(v.ready, false);
  assert.equal(v.unreadable, 2);
});
