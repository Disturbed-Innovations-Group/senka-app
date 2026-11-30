/**
 * Written by an independent verifier (Gemini) against the plan-usage bars,
 * 2026-10-11: Fable's own weekly limit is named as Fable's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlanUsage } from './plan-usage.ts';

test('seven_day_overage_included window is labelled Fable weekly', () => {
  const p = new PlanUsage('/no-such-home');
  p.noteClaudeStream(
    JSON.stringify({
      type: 'rate_limit_event',
      rate_limit_info: {
        unifiedWindows: {
          five_hour: { utilization: 0.1, resetsAt: 2_000_000_000 },
          seven_day: { utilization: 0.2, resetsAt: 2_100_000_000 },
          seven_day_overage_included: { utilization: 0.14, resetsAt: 2_100_000_000 },
        },
      },
    }),
    1,
  );
  const row = p.snapshot(1).rows[0]!;
  const fableWindow = row.windows.find((w) => w.key === 'seven_day_overage_included');
  assert.ok(fableWindow, 'seven_day_overage_included window should be present in snapshot');
  assert.match(fableWindow.label, /fable\s*weekly/i, 'seven_day_overage_included should be labelled "Fable weekly"');
});
