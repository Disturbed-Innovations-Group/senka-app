/**
 * The schedules panel (web/schedule-ui.js) shows next/last run times. A time
 * that is not a date must show as what it is, never as "Invalid Date"
 * (bug hunt 2026-11-14, finding 6: toLocaleString returns that, it does not throw).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { fmtWhen } = (await import('../web/schedule-ui.js' as string)) as { fmtWhen: (iso: unknown) => string };

test('a schedule time that is not a date is shown as written, not as "Invalid Date"', () => {
  assert.equal(fmtWhen('not-a-date'), 'not-a-date');
  assert.equal(fmtWhen(''), '-');
  assert.equal(fmtWhen(undefined), '-');
  const iso = '2026-11-14T10:00:00.000Z';
  assert.equal(fmtWhen(iso), new Date(iso).toLocaleString());
});
