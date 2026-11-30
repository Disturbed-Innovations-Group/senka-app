/**
 * Independent verifier (deepseek) against plan-usage-look.test.ts.
 *
 * The UI does not show the raw figure: both the folded line (usageSummary)
 * and the unfolded bar round it, so 99.9 prints "100%". The owner's symptom
 * on OpenAI and Google Gemini was exactly that gap: the card READ 100% but no
 * red overlay or reset countdown appeared. The lock now uses the same rounding.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { mount } = (await import('../web/app.js' as string)) as {
  mount: {
    usageLock: (r: unknown) => { resetsAt: number | null } | null;
    usageSummary: (r: unknown) => { parts: { text: string }[] };
  };
};

test('a reading that DISPLAYS 100% locks the card and shows the reset countdown (OpenAI, Gemini)', () => {
  const future = 2_100_000_000; // a live deadline, well in the future
  for (const [provider, label] of [['codex', 'OpenAI Codex'], ['gemini', 'Google Gemini']] as const) {
    const row = {
      provider,
      label,
      windows: [
        { key: 'five_hour', label: '5 hours', usedPercent: 99.9, resetsAt: future, expired: false },
      ],
    };
    // The owner SEES "100%" on the bar and on the folded line, not "99.9%".
    assert.equal(mount.usageSummary(row).parts[0]!.text, '100%', `${provider} rounds the reading up to 100% on screen`);
    // Because it reads 100%, the card must lock and say when it reactivates.
    const lock = mount.usageLock(row);
    assert.ok(lock !== null, `${provider} showing 100% must lock instead of staying silent`);
    assert.equal(lock!.resetsAt, future, `${provider} keeps the live reset time`);
  }
});
