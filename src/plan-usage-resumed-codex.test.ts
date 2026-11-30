/** Independent verification by gpt: a resumed Codex session can hold the newest usage. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanUsage } from './plan-usage.ts';

test('OpenAI usage follows the latest reading when an older Codex session is resumed', () => {
  const home = mkdtempSync(join(tmpdir(), 'senka-codex-resumed-'));
  const event = (five: number, week: number): string => JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'token_count',
      rate_limits: {
        primary: { used_percent: five, window_minutes: 300, resets_at: 2_000_000_000 },
        secondary: { used_percent: week, window_minutes: 10080, resets_at: 2_100_000_000 },
      },
    },
  }) + '\n';

  try {
    const olderDir = join(home, 'sessions', '2026', '10', '14');
    const newerDir = join(home, 'sessions', '2026', '10', '15');
    mkdirSync(olderDir, { recursive: true });
    mkdirSync(newerDir, { recursive: true });
    const resumed = join(olderDir, 'rollout-2026-10-14T10-00-00-a.jsonl');
    const newer = join(newerDir, 'rollout-2026-10-15T10-00-00-b.jsonl');
    writeFileSync(resumed, event(12, 10));
    writeFileSync(newer, event(20, 15));
    const newerAt = new Date('2026-10-15T10:00:00Z');
    utimesSync(newer, newerAt, newerAt);

    // Codex appends to the original rollout when an old session resumes.
    // Both files have real limits: skipping only null-limit files is insufficient.
    appendFileSync(resumed, event(73, 42));
    const resumedAt = new Date('2026-10-16T10:00:00Z');
    utimesSync(resumed, resumedAt, resumedAt);

    // A fresh reader rules out the five-minute memo as the reason for stale data.
    const reader = new PlanUsage(home);
    const row = reader.snapshot(resumedAt.getTime()).rows.find((r) => r.provider === 'codex');
    assert.ok(row, 'OpenAI must remain in the subscription list');
    assert.deepEqual(
      row.windows.map((w) => [w.key, w.usedPercent]),
      [['five_hour', 73], ['seven_day', 42]],
      'OpenAI must show the resumed session reading, not the earlier 20% / 15% reading from a later-started session',
    );
    assert.equal(row.seenAt, resumedAt.getTime(), 'the reading age must belong to the resumed session');

    // The SAME reader (memo warm) follows the next write to the other file.
    appendFileSync(newer, event(88, 50));
    const laterAt = new Date('2026-10-16T11:00:00Z');
    utimesSync(newer, laterAt, laterAt);
    const again = reader.snapshot(laterAt.getTime()).rows.find((r) => r.provider === 'codex');
    assert.deepEqual(again?.windows.map((w) => w.usedPercent), [88, 50]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
