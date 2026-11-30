/**
 * How the plan-limit bars read (owner, 2026-10-11): full vendor names, the
 * window's name over the bar's left edge and its percentage over the right,
 * Fable's weekly limit named as such, and a fill that runs green -> red with
 * how much is USED.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlanUsage } from './plan-usage.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { mount } = (await import('../web/app.js' as string)) as { mount: { usageColor: (p: number) => string } };
const hue = (c: string): number => Number(/hsl\((\d+)/.exec(c)?.[1]);

test('the fill is green when little is used and red near the limit', () => {
  assert.ok(hue(mount.usageColor(10)) > 100, 'green at 10%');
  const mid = hue(mount.usageColor(60));
  assert.ok(mid > 25 && mid < 70, 'yellow-orange at 60%');
  assert.ok(hue(mount.usageColor(95)) < 15, 'red at 95%');
  assert.equal(mount.usageColor(150), mount.usageColor(100));
  assert.equal(mount.usageColor(Number.NaN), mount.usageColor(0));
});

test('rows carry full vendor names and Fable weekly is told apart from Weekly', () => {
  const p = new PlanUsage('/no-such-home');
  p.noteClaudeStream(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: {
    five_hour: { utilization: 0.5, resetsAt: 2_000_000_000 },
    seven_day: { utilization: 0.6, resetsAt: 2_100_000_000 },
    seven_day_overage_included: { utilization: 0.16, resetsAt: 2_100_000_000 },
  } } }), 1);
  const row = p.snapshot(1).rows[0]!;
  assert.equal(row.label, 'Anthropic Claude Code');
  assert.deepEqual(row.windows.map((w) => w.label).sort(), ['5 hours', 'Fable weekly', 'Weekly']);
  assert.equal(row.windows.find((w) => w.key === 'seven_day_overage_included')?.label, 'Fable weekly');
  // No two bars in one card may share a name: their numbers differ.
  const names = row.windows.map((w) => w.label);
  assert.equal(new Set(names).size, names.length, 'every bar in a card has its own name');
});

test('label and percentage sit on one row as wide as the bar, at its two edges', async () => {
  const css = (await readFile(join(ROOT, 'web/app.css'), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.fo-usage-txt\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /display:\s*flex/);
  assert.match(rule, /justify-content:\s*space-between/);
  const js = await readFile(join(ROOT, 'web/app.js'), 'utf8');
  assert.match(js, /txt\.append\(lab, val\)/);
  assert.match(js, /cell\.append\(txt, bar\)/);
  assert.match(js, /fill\.style\.background = usageColor\(used\)/);
});

test('folded, every subscription is ONE line: a short name and each window as tag + percentage', async () => {
  const { usageSummary } = mount as unknown as { usageSummary: (r: unknown) => { name: string; parts: { tag: string; text: string }[]; none: boolean } };
  const s = usageSummary({ provider: 'claude', label: 'Anthropic Claude Code', windows: [
    { key: 'five_hour', label: '5 hours', usedPercent: 61.4, expired: false },
    { key: 'seven_day', label: 'Weekly', usedPercent: 40, expired: false },
    { key: 'seven_day_overage_included', label: 'Fable weekly', usedPercent: 16, expired: true },
  ] });
  assert.equal(s.name, 'Claude');
  assert.deepEqual(s.parts.map((p) => p.tag + ' ' + p.text), ['5h 61%', 'Wk 40%', 'Fable -']);
  // A subscription with no reading keeps its line and says so.
  const none = usageSummary({ provider: 'codex', label: 'OpenAI Codex', windows: [] });
  assert.equal(none.name, 'OpenAI');
  assert.equal(none.none, true);
  const deepseek = usageSummary({ provider: 'deepseek', label: 'DeepSeek', windows: [], usage: { input: 1_200, output: 300 } });
  assert.equal(deepseek.name, 'DeepSeek');
  assert.deepEqual(deepseek.parts.map((p) => p.tag + ' ' + p.text), ['Tok 1,500']);
  assert.equal(deepseek.none, false);
  const appJs = await readFile(join(ROOT, 'web/app.js'), 'utf8');
  assert.match(appJs, /localStorage\.getItem\('senka\.usageFold'\) !== '0'/, 'the subscription panel starts folded until a person opens it');
});

test('folding draws a different list, not the same one in smaller type', async () => {
  const css = (await readFile(join(ROOT, 'web/app.css'), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(css, /\[data-fold="on"\][^{]*\.fo-usage-(row|win|bar|pct)\s*\{/, 'no fold rule restyles the detailed bars');
  const js = await readFile(join(ROOT, 'web/app.js'), 'utf8');
  assert.match(js, /line\.className = 'fo-usage-line'/);
});

test('a reached limit (>=100%) locks the card in BOTH views off one rule', async () => {
  const { usageLock } = mount as unknown as { usageLock: (r: unknown) => { resetsAt: number | null } | null };
  const hit = { windows: [
    { key: 'five_hour', label: '5 hours', usedPercent: 100, expired: false, resetsAt: 2_000_000_000 },
    { key: 'seven_day', label: 'Weekly', usedPercent: 40, expired: false, resetsAt: 2_100_000_000 },
  ] };
  assert.deepEqual(usageLock(hit), { resetsAt: 2_000_000_000 }, '100% triggers the lock');
  assert.deepEqual(usageLock({ windows: [{ ...hit.windows[0], usedPercent: 101.5 }] }), { resetsAt: 2_000_000_000 }, 'over 100% still locks');
  assert.deepEqual(usageLock({ windows: [{ ...hit.windows[0], usedPercent: 99.9 }] }), { resetsAt: 2_000_000_000 }, '99.9% reads "100%" on screen, so it locks');
  assert.equal(usageLock({ windows: [{ ...hit.windows[0], usedPercent: 99.4 }] }), null, 'what reads 99% is untouched');
  assert.equal(usageLock({ windows: [{ ...hit.windows[0], usedPercent: Number.NaN }] }), null, 'an unreadable percentage never locks');
  assert.equal(usageLock({ windows: [{ ...hit.windows[0], expired: true }] }), null, 'an expired window does not lock');
  assert.equal(usageLock({ windows: [] }), null);
  assert.equal(usageLock({}), null);
  assert.deepEqual(usageLock({ windows: [{ ...hit.windows[0], resetsAt: null }] }), { resetsAt: null }, 'a missing reset timestamp is said, not invented');
  const js = await readFile(join(ROOT, 'web/app.js'), 'utf8');
  assert.match(js, /row\.classList\.add\('fo-usage-locked'\)/, 'the unfolded card turns red');
  assert.match(js, /line\.classList\.add\('fo-usage-locked'\)/, 'the folded line turns red too');
  assert.match(js, /ov\.className = 'fo-usage-lock'/, 'an overlay element is drawn');
});

const ROWS = [
  { provider: 'codex', label: 'OpenAI Codex' },
  { provider: 'gemini', label: 'Google Gemini' },
] as const;

function rowLockText(usageLockText: (l: { resetsAt: number | null } | null) => string, usedPercent: number, resetsAt: number): string {
  if (usedPercent < 100) return '';
  return usageLockText({ resetsAt });
}

test('a real OpenAI/Gemini shape: locked at 100% shows overlay text with a valid reset, under 100% shows nothing', async () => {
  const { usageLock, usageLockText } = mount as unknown as {
    usageLock: (r: unknown) => { resetsAt: number | null } | null;
    usageLockText: (l: { resetsAt: number | null } | null) => string;
  };
  const future = 2_100_000_000; // 2036-08-21 — well in the future, a live deadline
  for (const { provider, label } of ROWS) {
    // The exact payload shape the server serves (daemon.ts /api/plan-usage → snapshot()):
    // windows sorted by resetsAt, expired computed by the server.
    const locked = { provider, label, seenAt: 1, windows: [
      { key: 'five_hour', label: '5 hours', usedPercent: 100, resetsAt: future, expired: false },
      { key: 'seven_day', label: 'Weekly', usedPercent: 100, resetsAt: future, expired: false },
    ] };
    const lock = usageLock(locked);
    assert.ok(lock !== null, `${provider} at 100% produces a lock`);
    assert.equal(lock!.resetsAt, future, `${provider} keeps the reset time`);
    assert.match(rowLockText(usageLockText, 100, future), /Active again in \d/, `${provider} overlay shows the countdown`);
    assert.match(rowLockText(usageLockText, 100, Number.NaN), /restarts soon/, `${provider} missing reset is said, not invented`);

    // Same row under the limit: no lock, no overlay text.
    const under = { ...locked, windows: locked.windows.map((w) => ({ ...w, usedPercent: 61.4 })) };
    assert.equal(usageLock(under), null, `${provider} under 100% produces no lock`);
    assert.equal(rowLockText(usageLockText, 61.4, future), '', `${provider} under 100% shows no overlay text`);
    // A window at 100% with the OTHER under: still locks (the overlay names the worst).
    const mixed = { ...locked, windows: [
      { ...locked.windows[0], usedPercent: 61.4 },
      { ...locked.windows[1] },
    ] };
    assert.deepEqual(usageLock(mixed), { resetsAt: future }, `${provider} locks on the 100% window alone`);
  }
  // The overlay text is wired to the DOM in both views (folded line and unfolded row).
  const appJs = await readFile(join(ROOT, 'web/app.js'), 'utf8');
  assert.match(appJs, /line\.append\(usageLockOverlay\(lock\)\)/, 'the folded line gets the overlay');
  assert.match(appJs, /row\.append\(usageLockOverlay\(lock\)\)/, 'the unfolded card gets the overlay');
  assert.match(appJs, /ov\.className = 'fo-usage-lock'/, 'an overlay element is drawn');
  const css = (await readFile(join(ROOT, 'web/app.css'), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.fo-usage-lock\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /rgba\(214,\s*48,\s*49/, 'the overlay reads red');
});

test('the lock overlay covers only that card and does not eat clicks', async () => {
  const css = (await readFile(join(ROOT, 'web/app.css'), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = /\.fo-usage-lock\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(rule, /position:\s*absolute/, 'the overlay sits over its own card');
  assert.match(rule, /inset:\s*0/, 'it covers the whole card');
  assert.match(rule, /pointer-events:\s*none/, 'it never swallows clicks meant for the fold button');
  assert.match(rule, /rgba\(214,\s*48,\s*49/, 'it reads red');
  const locked = /\.fo-usage-locked\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(locked, /position:\s*relative/, 'the card is the overlay\'s anchor');
});

test('the reactivation countdown formats and expires, never inventing a deadline', async () => {
  const { usageLeftText, usageLockText } = mount as unknown as {
    usageLeftText: (ms: number) => string;
    usageLockText: (l: { resetsAt: number | null } | null) => string;
  };
  assert.equal(usageLeftText(9 * 60_000), '9m', 'minutes only under an hour');
  assert.equal(usageLeftText(2 * 3_600_000 + 14 * 60_000), '2h 14m', 'hours and minutes');
  assert.equal(usageLeftText(3 * 86_400_000 + 4 * 3_600_000), '3d 4h', 'days and hours');
  assert.equal(usageLeftText(3 * 86_400_000 + 5 * 60_000), '3d 0h', 'a whole day plus minutes still names the days');
  assert.equal(usageLeftText(30_000), '1m', 'rounds UP: 30 s left is still a minute');
  assert.equal(usageLeftText(-5 * 60_000), '0m', 'a past deadline is zero, not negative');
  const soon = Date.now() / 1000 - 30; // half a minute AGO: already past
  assert.match(usageLockText({ resetsAt: soon }), /^Limit reached — restarts soon$/, 'a past reset says it restarts soon');
  assert.match(usageLockText({ resetsAt: null }), /^Limit reached — restarts soon$/, 'no timestamp: no invented deadline');
  assert.match(usageLockText(null), /^Limit reached — restarts soon$/);
  assert.match(usageLockText({ resetsAt: Date.now() / 1000 + 3_600 }), /^Active again in 1h 0m$/, 'a live countdown is worded for the owner');
  const appJs = await readFile(join(ROOT, 'web/app.js'), 'utf8');
  assert.match(appJs, /line\.append\(usageLockOverlay\(lock\)\)/, 'the folded line gets the overlay');
  assert.match(appJs, /row\.append\(usageLockOverlay\(lock\)\)/, 'the unfolded card gets the same overlay');
  // The ticker reads each overlay's own reset time, so it works in the folded
  // view too, where the line shows a short name and not the row's label.
  assert.match(appJs, /setInterval\([\s\S]*\.fo-usage-lock\[data-resets-at\][\s\S]*usageLockText\(/, 'the countdown re-renders on a timer');
});
