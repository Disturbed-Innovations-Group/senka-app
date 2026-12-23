import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlanUsage, parseAgyUsage, parseClaudeEvents, parseCodexRateLimits, parseCodexRollout, parseDeepSeekBalance, parseKimiUsages } from './plan-usage.ts';

const claudeLine = (five: number, week: number): string =>
  JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: five, resetsAt: 2_000_000_000 }, seven_day: { utilization: week, resetsAt: 2_100_000_000 } } } });

test('a Claude rate_limit_event becomes percentages', () => {
  const w = parseClaudeEvents(`{"type":"system"}\n${claudeLine(0.07, 0.45)}\n`);
  assert.equal(w?.['five_hour']?.usedPercent, 7);
  assert.equal(w?.['seven_day']?.usedPercent, 45);
  assert.equal(parseClaudeEvents('{"type":"result"}'), null);
});

test('the last Codex rate_limits wins and windows are named by length', () => {
  const ev = (p: number) =>
    JSON.stringify({ payload: { rate_limits: { primary: { used_percent: p, window_minutes: 300, resets_at: 2_000_000_000 }, secondary: { used_percent: 3, window_minutes: 10080, resets_at: 2_100_000_000 } } } });
  const w = parseCodexRollout(`${ev(1)}\n${ev(9)}\n{"cut`);
  assert.equal(w?.['five_hour']?.usedPercent, 9);
  assert.equal(w?.['seven_day']?.usedPercent, 3);
});

test('a newest Codex run with null limits does not hide the plan: the walk goes back to a real reading', () => {
  const home = mkdtempSync(join(tmpdir(), 'senka-codex-'));
  try {
    const metered = JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 61, window_minutes: 300, resets_at: 2_000_000_000 }, secondary: { used_percent: 40, window_minutes: 10080, resets_at: 2_100_000_000 } } } });
    // What a run on a model without a personal limit writes (measured 2026-10-16).
    const unmetered = '{"payload":{"rate_limits":{"limit_id":"premium","limit_name":null,"primary":null,"secondary":null}}}';
    mkdirSync(join(home, 'sessions', '2026', '10', '14'), { recursive: true });
    mkdirSync(join(home, 'sessions', '2026', '10', '15'), { recursive: true });
    writeFileSync(join(home, 'sessions', '2026', '10', '14', 'rollout-a.jsonl'), metered + '\n');
    writeFileSync(join(home, 'sessions', '2026', '10', '15', 'rollout-b.jsonl'), unmetered + '\n');
    writeFileSync(join(home, 'sessions', 'stray.txt'), 'not a year');
    const row = new PlanUsage(home).snapshot(1_000_000).rows.find((r) => r.provider === 'codex');
    assert.equal(row?.label, 'OpenAI Codex');
    assert.deepEqual(row?.windows.map((w) => [w.label, w.usedPercent]), [['5 hours', 61], ['Weekly', 40]]);
    // Nothing metered anywhere: the card stays, with no windows -- never dropped.
    writeFileSync(join(home, 'sessions', '2026', '10', '14', 'rollout-a.jsonl'), unmetered + '\n');
    const empty = new PlanUsage(home).snapshot(1_000_000).rows.find((r) => r.provider === 'codex');
    assert.equal(empty?.label, 'OpenAI Codex');
    assert.equal(empty?.windows.length, 0);
    // The same instance remembers the walk, and a newer write to the newest file is still seen.
    const same = new PlanUsage(home);
    assert.equal(same.snapshot(1).rows.find((r) => r.provider === 'codex')?.windows.length, 0);
    writeFileSync(join(home, 'sessions', '2026', '10', '15', 'rollout-b.jsonl'), unmetered + '\n' + metered + '\n');
    assert.equal(same.snapshot(1).rows.find((r) => r.provider === 'codex')?.windows.length, 2);
    // No Codex on the machine at all: no card.
    const absent = new PlanUsage(join(home, 'nope')).snapshot(1).rows.find((r) => r.provider === 'codex');
    assert.equal(absent?.windows.length, 0);
    assert.equal(absent?.note, 'Codex has not run on this machine');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a live Codex rateLimits read beats an older rollout, and a bad answer keeps the last good one', async () => {
  // What `account/rateLimits/read` answered on 2026-10-21 (trimmed).
  const live = JSON.stringify({ rateLimits: { limitId: 'codex', primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 2_000_000_000 }, secondary: { usedPercent: 71, windowDurationMins: 10080, resetsAt: 2_100_000_000 } } });
  assert.deepEqual(parseCodexRateLimits(live), { five_hour: { usedPercent: 28, resetsAt: 2_000_000_000 }, seven_day: { usedPercent: 71, resetsAt: 2_100_000_000 } });
  assert.equal(parseCodexRateLimits('{"rateLimits":{"primary":null,"secondary":null}}'), null);
  assert.equal(parseCodexRateLimits('not json'), null);
  const home = mkdtempSync(join(tmpdir(), 'senka-codex-'));
  try {
    const old = JSON.stringify({ payload: { rate_limits: { primary: { used_percent: 94, window_minutes: 300, resets_at: 1_000 }, secondary: { used_percent: 32, window_minutes: 10080, resets_at: 2_100_000_000 } } } });
    mkdirSync(join(home, 'sessions', '2026', '10', '18'), { recursive: true });
    writeFileSync(join(home, 'sessions', '2026', '10', '18', 'rollout-a.jsonl'), old + '\n');
    const p = new PlanUsage(home);
    // The rollout's mtime carries a fraction of a millisecond (measured 2026-10-22:
    // 1792672530041.716 vs Date.now() 1792672530041), so a read in the same ms lost to it.
    const now = Date.now() + 1_000;
    let out: string | null = live;
    let calls = 0;
    const run = async (): Promise<string | null> => { calls++; return out; };
    await p.refreshCodex(run, now);
    await p.refreshCodex(run, now + 1_000);
    assert.equal(calls, 1);
    const pick = () => p.snapshot(now).rows.find((r) => r.provider === 'codex')?.windows.map((w) => [w.label, w.usedPercent]);
    assert.deepEqual(pick(), [['5 hours', 28], ['Weekly', 71]]);
    out = 'garbled';
    await p.refreshCodex(run, now + 10 * 60_000);
    assert.equal(calls, 2);
    assert.deepEqual(pick(), [['5 hours', 28], ['Weekly', 71]]);
    // No live read at all: the rollout is still the fallback.
    assert.deepEqual(new PlanUsage(home).snapshot(now).rows.find((r) => r.provider === 'codex')?.windows.map((w) => w.usedPercent), [94, 32]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a window past its reset is reported expired', () => {
  const p = new PlanUsage('/no-such-home');
  p.noteClaudeStream(claudeLine(0.9, 0.5), 1);
  const rows = p.snapshot(2_050_000_000_000).rows;
  assert.equal(rows[0]?.windows.find((x) => x.key === 'five_hour')?.expired, true);
  assert.equal(rows[0]?.windows.find((x) => x.key === 'seven_day')?.expired, false);
});

test('Kimi usages become 5h and week windows, and a live read is throttled', async () => {
  const body = { usages: { limit_5h: { used_ratio: 0.0073, reset_time: '2026-10-11T16:38:31Z' }, limit_7d: { used_ratio: 0.098, reset_time: '2026-10-12T11:38:31Z' } } };
  assert.equal(parseKimiUsages(body)?.['seven_day']?.usedPercent, 9.8);
  assert.equal(parseKimiUsages({ nope: 1 }), null);
  let calls = 0;
  const f = (async () => { calls++; return { ok: true, status: 200, json: async () => body }; }) as unknown as typeof fetch;
  const p = new PlanUsage('/no-such-home');
  await p.refreshKimi('k', f, 1_000_000);
  await p.refreshKimi('k', f, 1_000_100);
  assert.equal(calls, 1);
  assert.equal(p.snapshot(1_000_000).rows.find((r) => r.provider === 'kimi')?.windows.length, 2);
  await p.refreshKimi(null, f, 9_000_000);
  assert.equal(calls, 1);
});

// The lines `agy -p /usage` printed on 2026-10-11 (Google AI Pro), verbatim.
const AGY_USAGE =
  'Gemini Models\tWeekly Limit Remaining\t73%\t2026-10-17T19:34:13Z\r\n' +
  'Gemini Models\tFive Hour Limit Remaining\t58%\t2026-10-11T21:44:16Z\r\n' +
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-10-18T21:31:27Z\r\n' +
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t2026-10-12T02:31:27Z\r\n';

test('agy /usage becomes Gemini 5h and week windows, as the share USED', () => {
  const w = parseAgyUsage(AGY_USAGE);
  assert.deepEqual(Object.keys(w ?? {}).sort(), ['five_hour', 'seven_day']);
  assert.equal(w?.['five_hour']?.usedPercent, 42);
  assert.equal(w?.['seven_day']?.usedPercent, 27);
  assert.equal(w?.['five_hour']?.resetsAt, Date.parse('2026-10-11T21:44:16Z') / 1000);
  // Only the Claude/GPT pool, or nothing recognisable: no Gemini reading.
  assert.equal(parseAgyUsage('Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-10-18T21:31:27Z'), null);
  assert.equal(parseAgyUsage('It looks like you referenced C:/Program Files/Git/usage'), null);
  // One window alone, or a figure out of range, is not a reading.
  assert.equal(parseAgyUsage(AGY_USAGE.split('\r\n')[0]!), null);
  assert.equal(parseAgyUsage(AGY_USAGE.replace('58%', '158%')), null);
});

test('Gemini shows as its own card next to the others, throttled, and keeps the last good read', async () => {
  let calls = 0;
  let out: string | null = AGY_USAGE;
  const run = async (): Promise<string | null> => { calls++; return out; };
  const p = new PlanUsage('/no-such-home');
  const t0 = Date.parse('2026-10-11T21:30:00Z');
  await p.refreshGemini(run, t0);
  await p.refreshGemini(run, t0 + 1_000);
  assert.equal(calls, 1);
  const row = p.snapshot(t0).rows.find((r) => r.provider === 'gemini');
  assert.equal(row?.label, 'Google Gemini');
  assert.deepEqual(row?.windows.map((x) => [x.label, x.usedPercent, x.expired]), [['5 hours', 42, false], ['Weekly', 27, false]]);
  // A garbled answer later does not blank the bars.
  out = 'nonsense';
  await p.refreshGemini(run, t0 + 10 * 60_000);
  assert.equal(calls, 2);
  assert.equal(p.snapshot(t0).rows.find((r) => r.provider === 'gemini')?.seenAt, t0);
  // agy not installed: the card stays, with no bars, and says why.
  const q = new PlanUsage('/no-such-home');
  await q.refreshGemini(async () => null, t0);
  const g = q.snapshot(t0).rows.find((r) => r.provider === 'gemini');
  assert.equal(g?.windows.length, 0);
  assert.equal(g?.note, 'agy not found or not checked yet (Senka just started?)');
});

test('always four rows, in order, each with a reading or a reason (owner, 2026-10-16)', async () => {
  const p = new PlanUsage('/no-such-home');
  await p.refreshKimi(null);
  const empty = p.snapshot(1).rows;
  assert.deepEqual(empty.map((r) => r.provider), ['claude', 'kimi', 'codex', 'gemini']);
  for (const r of empty) {
    assert.equal(r.windows.length, 0);
    assert.ok(r.note && r.note.length > 0, `${r.provider} says why it has no reading`);
  }
  assert.equal(empty.find((r) => r.provider === 'kimi')?.note, 'no Kimi key on this machine');
  // A failed Kimi read says so instead of dropping the card.
  const bad = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
  await p.refreshKimi('k', bad, 5_000_000);
  assert.equal(p.snapshot(1).rows.find((r) => r.provider === 'kimi')?.note, 'last read failed');
  // With readings, the same four rows: Claude's carries windows and no note.
  p.noteClaudeStream(claudeLine(0.25, 0.15), 1);
  await p.refreshGemini(async () => AGY_USAGE, 9_000_000);
  const full = p.snapshot(1).rows;
  assert.deepEqual(full.map((r) => r.provider), ['claude', 'kimi', 'codex', 'gemini']);
  assert.equal(full[0]?.windows.length, 2);
  assert.equal(full[0]?.note, undefined);
  assert.equal(full[3]?.windows.length, 2);
});

test("Gemini, Kimi and Codex readings survive a restart like Claude's", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pu-'));
  const f = join(dir, 'plan-usage.json');
  const a = new PlanUsage('/no-such-home');
  a.load(f);
  await a.refreshGemini(async () => AGY_USAGE, 9_000_000);
  await new Promise((r) => setTimeout(r, 300));
  const b = new PlanUsage('/no-such-home');
  b.load(f);
  assert.equal(b.snapshot(9_000_000).rows.find((r) => r.provider === 'gemini')?.windows.length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test('an expired Claude window absent from a new reading is dropped (Ultra has no 5-hour window)', () => {
  const p = new PlanUsage('/no-such-home');
  const ev = (w: Record<string, { utilization: number; resetsAt: number }>) => JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: w } });
  p.noteClaudeStream(ev({ five_hour: { utilization: 0.5, resetsAt: 1000 }, seven_day: { utilization: 0.2, resetsAt: 2_100_000_000 } }), 1);
  p.noteClaudeStream(ev({ seven_day: { utilization: 0.3, resetsAt: 2_100_000_000 } }), 2_000_000);
  assert.deepEqual(p.snapshot(2_000_000).rows[0]!.windows.map((w) => w.key), ['seven_day']);
  // A window that still runs is kept when a later event names only another one.
  p.noteClaudeStream(ev({ five_hour: { utilization: 0.1, resetsAt: 2_000_000_000 } }), 2_000_001);
  p.noteClaudeStream(ev({ seven_day: { utilization: 0.4, resetsAt: 2_100_000_000 } }), 2_000_002);
  assert.deepEqual(p.snapshot(2_000_002).rows[0]!.windows.map((w) => w.key).sort(), ['five_hour', 'seven_day']);
});

test('DeepSeek balance: its own word on whether a call can be paid, and a failed read keeps the last good one', async () => {
  // api-docs.deepseek.com/api/get-user-balance, 2026-12-22.
  assert.deepEqual(parseDeepSeekBalance({ is_available: false, balance_infos: [{ currency: 'USD', total_balance: '0.00', granted_balance: '0.00', topped_up_balance: '0.00' }] }, 5), { available: false, currency: 'USD', total: 0, seenAt: 5 });
  assert.equal(parseDeepSeekBalance({ error: 'nope' }, 5), null);
  const u = new PlanUsage();
  const answer = (body: unknown, ok = true) => (async () => ({ ok, status: ok ? 200 : 500, json: async () => body })) as unknown as typeof fetch;
  await u.refreshDeepSeek(null, answer({}), 1_000_000);
  assert.equal(u.deepseekBalance === null, true, 'no key, no read');
  await u.refreshDeepSeek('k', answer({ is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.50' }] }), 1_000_000);
  assert.deepEqual(u.deepseekBalance, { available: true, currency: 'USD', total: 12.5, seenAt: 1_000_000 });
  await u.refreshDeepSeek('k', answer({}, false), 2_000_000);
  assert.deepEqual(u.deepseekBalance, { available: true, currency: 'USD', total: 12.5, seenAt: 1_000_000, stale: true });
  await u.refreshDeepSeek('k', answer({ is_available: false, balance_infos: [{ currency: 'USD', total_balance: '0' }] }), 3_000_000);
  assert.deepEqual(u.deepseekBalance, { available: false, currency: 'USD', total: 0, seenAt: 3_000_000 });
});
