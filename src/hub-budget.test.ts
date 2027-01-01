/**
 * A member's share of the hub's subscriptions (hub-budget.ts, hub.ts): the
 * ledger, the decision, and -- through a real hub with the live stand-in CLI
 * and a fake Senka Cloud -- that a run started under the limit finishes, the
 * next one is refused, the owner keeps going, and the member never sees the
 * subscription's own figure.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashToken } from './auth.ts';
import type { HubPolicy } from './hub-access.ts';
import { BudgetLedger, budgetPool, claudeShareEvent, codexShareText, decideBudget, shareWindows } from './hub-budget.ts';
import { addPerson, startHub } from './hub.ts';
import type { HubEvent } from './hub-protocol.ts';
import { parseClaudeEvents, parseCodexRateLimits } from './plan-usage.ts';

const NOW = 1_800_000_000;
const WEEK = NOW + 3 * 86_400;
const FIVE = NOW + 3_600;

test('the last reading of a draining hub cannot overwrite the new worker’s charges', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'hub-drain-')), 'ledger.json');
  const old = new BudgetLedger(file, undefined, true);
  const next = new BudgetLedger(file, undefined, true);
  old.observe('claude', null, { seven_day: { usedPercent: 25, resetsAt: WEEK } });
  next.observe('claude', 'a', { seven_day: { usedPercent: 32, resetsAt: WEEK } });
  old.observe('claude', 'b', { seven_day: { usedPercent: 35, resetsAt: WEEK } });
  assert.equal(old.used('claude', 'a', 'seven_day', NOW)?.usedPercent, 7);
  assert.equal(next.used('claude', 'b', 'seven_day', NOW)?.usedPercent, 3);
});
const member: HubPolicy = { teamId: 't', userId: 'm', role: 'member', serverAccess: 'seats', seats: [], models: null, version: 1, budgetWeekPct: 20, budget5hPct: 10, reservePct: null };

test('ledger: growth goes to whoever brought the reading; the first reading is a baseline; a new window starts at 0', () => {
  const l = new BudgetLedger(null);
  l.observe('claude', 'm', { seven_day: { usedPercent: 30, resetsAt: WEEK } });
  assert.equal(l.used('claude', 'm', 'seven_day', NOW)?.usedPercent, 0, 'nobody is charged for what was used before the hub looked');
  l.observe('claude', 'm', { seven_day: { usedPercent: 36, resetsAt: WEEK } });
  l.observe('claude', 'owner', { seven_day: { usedPercent: 40, resetsAt: WEEK + 5 } });
  assert.equal(l.used('claude', 'm', 'seven_day', NOW)?.usedPercent, 6);
  assert.equal(l.used('claude', 'owner', 'seven_day', NOW)?.usedPercent, 4, 'a reset time a few seconds off is the same window');
  l.observe('claude', 'm', { seven_day: { usedPercent: 2, resetsAt: WEEK + 7 * 86_400 } });
  assert.equal(l.used('claude', 'm', 'seven_day', NOW)?.usedPercent, 2, 'the new week: 0 plus what this reading shows');
  assert.equal(l.used('claude', 'm', 'seven_day', WEEK + 8 * 86_400), null, 'past its reset a window counts nothing');
  assert.equal(l.used('codex', 'm', 'seven_day', NOW), null, 'pools are separate');
});

test('decideBudget: under -> ok, from 80% -> a warning, at the share -> refused with the renewal; the 5-hour window by the same rule', () => {
  const l = new BudgetLedger(null);
  l.observe('kimi', 'm', { seven_day: { usedPercent: 10, resetsAt: WEEK }, five_hour: { usedPercent: 0, resetsAt: FIVE } });
  l.observe('kimi', 'm', { seven_day: { usedPercent: 15, resetsAt: WEEK }, five_hour: { usedPercent: 5, resetsAt: FIVE } });
  assert.deepEqual(decideBudget(member, l, 'kimi', NOW), { ok: true });
  l.observe('kimi', 'm', { seven_day: { usedPercent: 27, resetsAt: WEEK }, five_hour: { usedPercent: 8, resetsAt: FIVE } });
  const warned = decideBudget(member, l, 'kimi', NOW);
  assert.equal(warned.ok, true);
  assert.match((warned as { warning?: string }).warning ?? '', /85% of your weekly Kimi share/);
  assert.match((warned as { warning?: string }).warning ?? '', /80% of your 5-hour Kimi share/);
  l.observe('kimi', 'm', { seven_day: { usedPercent: 28, resetsAt: WEEK }, five_hour: { usedPercent: 10, resetsAt: FIVE } });
  const no = decideBudget(member, l, 'kimi', NOW);
  assert.equal(no.ok, false);
  assert.match((no as { error: string }).error, /5-hour share of Kimi .*10%.*renews/);
  assert.deepEqual(decideBudget({ ...member, budgetWeekPct: null, budget5hPct: null }, l, 'kimi', NOW), { ok: true }, 'no budget = no limit');
  assert.deepEqual(decideBudget(member, l, budgetPool('deepseek'), NOW), { ok: true }, 'DeepSeek is a tick only');
});

test('decideBudget: the owner\'s reserve stops everyone else, never the owner', () => {
  const l = new BudgetLedger(null);
  l.observe('claude', 'owner', { seven_day: { usedPercent: 50, resetsAt: WEEK } });
  l.observe('claude', 'owner', { seven_day: { usedPercent: 70, resetsAt: WEEK } });
  const free = { ...member, budgetWeekPct: null, budget5hPct: null, reservePct: 30 };
  const no = decideBudget(free, l, 'claude', NOW);
  assert.equal(no.ok, false, 'members are refused once the limit is 100 - 30 = 70% full');
  assert.match((no as { error: string }).error, /kept for the team owner/);
  assert.deepEqual(decideBudget({ ...free, role: 'owner' }, l, 'claude', NOW), { ok: true });
  l.observe('claude', 'owner', { seven_day: { usedPercent: 3, resetsAt: WEEK + 7 * 86_400 } });
  assert.deepEqual(decideBudget(free, l, 'claude', NOW), { ok: true }, 'a new week opens it again');
});

test('a member\'s own share reads as their Subscription block reads Claude and Codex', () => {
  const l = new BudgetLedger(null);
  l.observe('codex', 'm', { seven_day: { usedPercent: 10, resetsAt: WEEK } });
  l.observe('codex', 'm', { seven_day: { usedPercent: 15, resetsAt: WEEK } });
  const w = shareWindows(member, l, 'codex', NOW);
  assert.deepEqual(w, { seven_day: { usedPercent: 25, resetsAt: WEEK } }, '5 of 20 points = 25% of the share; no 5-hour reading yet, no bar');
  assert.equal(parseCodexRateLimits(codexShareText(w)!)?.['seven_day']?.usedPercent, 25);
  assert.equal(parseClaudeEvents(claudeShareEvent(w))?.['seven_day']?.usedPercent, 25);
  assert.equal(codexShareText({}), null);
});

// ---- Through a real hub ----

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
const CLOUD = 'http://127.0.0.1:59998';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER = '00000000-0000-4000-8000-00000000000c';

function jwt(sub: string): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
}

async function call(base: string, path: string, token: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

/** Start, feed and read a run to its end: its stdout and exit code. */
async function wholeRun(base: string, token: string): Promise<{ status: number; error?: string; stdout?: string; code?: number | null }> {
  const started = await call(base, '/hub/run', token, { mode: 'live', model: 'claude-sonnet-5-6', system: 's', tools: [{ name: 'read', description: 'r', inputSchema: { type: 'object' } }] });
  if (started.status !== 200) return { status: started.status, error: String(started.json['error']) };
  const id = String(started.json['id']);
  await call(base, `/hub/run/${id}/stdin`, token, { data: '{"type":"user"}\n', end: true });
  let after = 0;
  let stdout = '';
  for (let i = 0; i < 100; i++) {
    const r = await call(base, `/hub/run/${id}/events?after=${after}&wait=5000`, token);
    for (const e of r.json['events'] as HubEvent[]) {
      after = e.seq;
      if (e.type === 'stdout') stdout += e.data;
      if (e.type === 'exit') return { status: 200, stdout, code: e.code };
    }
  }
  throw new Error('the run never exited');
}

test('through the hub: a run started under the share finishes, the next is refused, the owner goes on and alone sees the subscription', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-budget-'));
  const reset = Math.floor(Date.now() / 1000) + 3 * 86_400;
  const plans = join(dir, 'plans.json');
  writeFileSync(plans, JSON.stringify([
    // The member's run: the subscription goes 30% -> 42%, past their 10% share mid-run.
    { messages: [], text: 'member', rateLimits: [{ seven_day: { utilization: 0.3, resetsAt: reset } }, { seven_day: { utilization: 0.42, resetsAt: reset } }] },
    { messages: [], text: 'owner', rateLimits: [{ seven_day: { utilization: 0.45, resetsAt: reset } }] },
  ]));
  writeFileSync(join(dir, 'log.jsonl'), '');
  const config = join(dir, 'hub.json');
  writeFileSync(config, JSON.stringify({ cloud: { url: CLOUD, key: 'anon-key', team: TEAM } }));
  addPerson(config, 'korisnik', hashToken('tok-owner'), true);
  const token = jwt(MEMBER);
  const fetchFn = (async (url: string) => {
    if (url === `${CLOUD}/auth/v1/user`) return Response.json({ id: MEMBER });
    if (url === `${CLOUD}/rest/v1/rpc/my_hub_policy`) {
      return Response.json([{ team_id: TEAM, user_id: MEMBER, role: 'member', server_access: 'seats', seats: [], models: null, version: 1, budget_week_pct: '10.00', budget_5h_pct: null, reserve_pct: null }]);
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const hub = await startHub({
    port: 0,
    host: '127.0.0.1',
    configFile: config,
    env: { ...process.env, SENKA_FAKE_CLI_JS: FAKE, FAKE_LIVE_LOG: join(dir, 'log.jsonl'), FAKE_LIVE_PLANS: plans },
    log: () => undefined,
    cloudFetch: fetchFn,
  });
  const base = `http://127.0.0.1:${hub.port}`;
  try {
    const first = await wholeRun(base, token);
    assert.equal(first.status, 200, first.error);
    assert.equal(first.code, 0, 'started under the share: it finished, though it went past it');
    assert.match(first.stdout ?? '', /"type":"result"/);
    assert.doesNotMatch(first.stdout ?? '', /0\.42|0\.3\b/, 'the subscription\'s own figure never reaches a member');
    assert.equal(parseClaudeEvents(first.stdout ?? '')?.['seven_day']?.usedPercent, 100, 'they see their own share: 12 of 10 points, full');

    const second = await wholeRun(base, token);
    assert.equal(second.status, 403, 'the next run is refused before it starts');
    assert.match(second.error ?? '', /weekly share of Claude .*10%.*renews/);
    const codex = await call(base, '/hub/codex-limits', token);
    assert.equal(codex.json['limits'], codexShareText({}) ?? null, 'Codex: no reading of their share yet, and never the hub\'s');

    const owner = await wholeRun(base, 'tok-owner');
    assert.equal(owner.code, 0);
    assert.match(owner.stdout ?? '', /"utilization":0\.45/, 'the owner sees the subscription itself');

    const overview = await call(base, '/hub/budgets', 'tok-owner');
    const people = (overview.json['pools'] as Record<string, { people: Record<string, Record<string, { usedPercent: number }>> }>)['claude']!.people;
    assert.equal(people[MEMBER]?.['seven_day']?.usedPercent, 12);
    assert.equal(people['korisnik']?.['seven_day']?.usedPercent, 3);
    assert.equal((await call(base, '/hub/budgets', token)).status, 403, 'a member does not see everyone\'s');
  } finally {
    await hub.close();
  }
});
