/**
 * The team's server reads its subscriptions on its own (hub.ts pollUsage), so
 * a member sees fresh percents -- Claude with its Fable weekly, Codex, Kimi,
 * Gemini -- without anyone's run (owner, 2026-12-01). One subscription that
 * fails to read keeps its last figure, shown as old, and holds up no other.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hashToken } from './auth.ts';
import type { HubPolicy } from './hub-access.ts';
import { BudgetLedger, shareWindows } from './hub-budget.ts';
import { hubClaudeLimits, hubCodexLimits, hubGeminiLimits } from './hub-client.ts';
import type { HubTarget } from './hub-protocol.ts';
import { addPerson, startHub } from './hub.ts';
import { HUB_STALE_MS, PlanUsage } from './plan-usage.ts';

const NOW = 1_800_000_000;
const WEEK = NOW + 3 * 86_400;
const member: HubPolicy = { teamId: 't', userId: 'm', role: 'member', serverAccess: 'seats', seats: [], models: null, version: 1, budgetWeekPct: 20, budget5hPct: null, reservePct: null };

test("the hub's own reading charges nobody and keeps Claude's Fable weekly, which every member sees as the subscription's figure", () => {
  const l = new BudgetLedger(null);
  l.observe('claude', 'm', { seven_day: { usedPercent: 50, resetsAt: WEEK } }, 1000);
  l.observe('claude', null, { seven_day: { usedPercent: 58, resetsAt: WEEK }, seven_day_overage_included: { usedPercent: 31, resetsAt: WEEK } }, 2000);
  assert.equal(l.used('claude', 'm', 'seven_day', NOW)?.usedPercent, 0, 'growth the poll found is nobody\'s');
  assert.equal(l.total('claude', 'seven_day', NOW)?.usedPercent, 58);
  assert.equal(l.readAt('claude'), 2000);
  assert.equal(l.readAt('codex'), null);
  const share = shareWindows(member, l, 'claude', NOW);
  assert.deepEqual(share['seven_day_overage_included'], { usedPercent: 31, resetsAt: WEEK }, 'Fable weekly: the subscription\'s own figure, never a share');
  assert.equal(share['seven_day']?.usedPercent, 0, 'the budget window is still the member\'s share');
});

const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER = '00000000-0000-4000-8000-00000000000e';
const CLOUD = 'http://127.0.0.1:59996';

function jwt(sub: string): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
}

// One stand-in for the three CLIs: Codex fails, agy prints its /usage, Claude streams a rate_limit_event with Fable.
const FIXTURE = `
const a = process.argv.slice(2);
if (a.includes('app-server')) { process.stderr.write('codex is down'); process.exit(3); }
const s = Math.floor(Date.now() / 1000);
const iso = (d) => new Date((s + d) * 1000).toISOString();
if (a.includes('/usage')) {
  process.stdout.write('Gemini Models\\tWeekly Limit Remaining\\t73%\\t' + iso(86400) + '\\r\\nGemini Models\\tFive Hour Limit Remaining\\t58%\\t' + iso(3600) + '\\r\\n');
  process.exit(0);
}
const w = (u, d) => ({ utilization: u, resetsAt: s + d });
console.log(JSON.stringify({ type: 'system' }));
console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: w(0.14, 3600), seven_day: w(0.6, 86400), seven_day_overage_included: w(0.31, 86400) } } }));
`;

test('the hub reads on its own, round after round; Codex failing keeps its old figure, shown as old, and the others still read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-poll-'));
  const fake = join(dir, 'fake-cli.mjs');
  writeFileSync(fake, FIXTURE);
  const config = join(dir, 'hub.json');
  writeFileSync(config, JSON.stringify({ cloud: { url: CLOUD, key: 'anon-key', team: TEAM } }));
  addPerson(config, 'owner', hashToken('tok-owner'), true);
  const twoHoursAgo = Date.now() - 2 * 3_600_000;
  const week = Math.floor(Date.now() / 1000) + 3 * 86_400;
  writeFileSync(join(dir, 'hub-budget.json'), JSON.stringify({ totals: { codex: { seven_day: { usedPercent: 54, resetsAt: week } } }, people: {}, readAt: { codex: twoHoursAgo } }));
  const policyRow = { team_id: TEAM, user_id: MEMBER, role: 'member', server_access: 'seats', seats: [], models: null, version: 1, budget_week_pct: null, budget_5h_pct: null, reserve_pct: null };
  const cloudFetch = (async (url: string) => {
    if (url === `${CLOUD}/auth/v1/user`) return Response.json({ id: MEMBER });
    if (url === `${CLOUD}/rest/v1/rpc/my_hub_policy`) return Response.json([policyRow]);
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const env: NodeJS.ProcessEnv = { PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'], HOME: dir, USERPROFILE: dir, SENKA_FAKE_CLI_JS: fake };
  const logs: string[] = [];
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, env, log: (l) => logs.push(`${new Date().toISOString()} ${l}`), cloudFetch, usagePollMs: 250 });
  try {
    const claudeReads = () => logs.filter((l) => l.includes('usage poll claude read'));
    for (let i = 0; i < 200 && claudeReads().length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    console.log(logs.filter((l) => l.includes('usage poll')).join('\n'));
    assert.ok(claudeReads().length >= 2, 'two rounds of Claude reading, on its own');
    assert.match(claudeReads()[0]!, /seven_day_overage_included=31%/, 'the Fable weekly is read and kept');
    assert.ok(logs.filter((l) => l.includes('usage poll gemini read')).length >= 2, 'Gemini read every round');
    assert.ok(logs.some((l) => l.includes('usage poll codex NOT read, last figure kept: seven_day=54%')), 'Codex failing keeps its figure');
    assert.ok(!logs.some((l) => l.includes('usage poll kimi')), 'no Kimi key on this hub: not asked');

    const target: HubTarget = { url: `http://127.0.0.1:${hub.port}`, token: jwt(MEMBER) };
    const raw: string[] = [];
    for (const path of ['/hub/claude-limits', '/hub/codex-limits', '/hub/gemini-limits']) {
      const res = await fetch(`${target.url}${path}`, { headers: { authorization: `Bearer ${target.token}` } });
      assert.equal(res.status, 200, path);
      raw.push(await res.text());
    }
    console.log(`hub answers to the member: ${raw.join(' | ')}`);
    for (const body of raw) assert.doesNotMatch(body, /token|bearer|sk-|oauth|refresh|access_?key|secret/i);

    const usage = new PlanUsage(join(dir, 'no-codex-home'));
    await usage.refreshClaudeHub(() => hubClaudeLimits(target));
    await usage.refreshCodex(() => hubCodexLimits(target));
    await usage.refreshGeminiHub(() => hubGeminiLimits(target));
    const rows = usage.snapshot().rows;
    console.log(`member rows: ${JSON.stringify(rows.map((r) => ({ provider: r.provider, windows: r.windows.map((w) => `${w.label}=${w.usedPercent}`), seenAt: r.seenAt ? new Date(r.seenAt).toISOString() : null, stale: r.stale ?? false })))}`);
    const row = (id: string) => rows.find((r) => r.provider === id)!;
    const pct = (id: string) => Object.fromEntries(row(id).windows.map((w) => [w.label, w.usedPercent]));
    assert.deepEqual(pct('claude'), { '5 hours': 14, Weekly: 60, 'Fable weekly': 31 }, 'Claude with its Fable weekly, as the owner sees it');
    assert.deepEqual(pct('gemini'), { '5 hours': 42, Weekly: 27 });
    assert.equal(row('claude').stale, undefined, 'a fresh reading is not old');
    assert.equal(row('codex').seenAt, twoHoursAgo, "the card's age is the hub's reading, not this request");
    assert.equal(row('codex').stale, true, `older than ${HUB_STALE_MS / 60_000} min: shown as old, not as fresh`);
    assert.deepEqual(pct('codex'), { Weekly: 54 }, 'the last figure is kept');
  } finally {
    await hub.close();
  }
});
