/**
 * A team member who is not the owner, on a computer with no Claude or Codex
 * of its own, reaching the team's hub through Senka Cloud (owner, 2026-12-01:
 * "on bi morao da vidi kao što ja vidim"). Server access 'seats' with no seat
 * listed is no seat restriction; with no budget of their own the member's
 * Subscription rows show the subscription's percents -- percents only.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hashToken } from './auth.ts';
import { decideRun, type HubPolicy } from './hub-access.ts';
import { hubClaudeLimits, hubCodexLimits, hubGeminiLimits, hubKimiLimits } from './hub-client.ts';
import { Cloud, type SecretBox } from './cloud.ts';
import { currentHubTarget, useCloudHub, type HubTarget } from './hub-protocol.ts';
import { addPerson, agyUsageWhy, startHub } from './hub.ts';
import { PlanUsage } from './plan-usage.ts';
import { availability, KNOWN_PROVIDERS } from './providers.ts';
import { AvailabilityService } from './availability-service.ts';
import { codexRunsOnHub } from './cli-provider.ts';

const CLOUD = 'http://127.0.0.1:59997';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER = '00000000-0000-4000-8000-00000000000d';
const policyRow = { team_id: TEAM, user_id: MEMBER, role: 'member', server_access: 'seats', seats: [], models: null, version: 1, budget_week_pct: null, budget_5h_pct: null, reserve_pct: null };

function jwt(sub: string): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
}

test("a member with server access 'seats' and no seat listed may run Claude on the hub", () => {
  const p: HubPolicy = { teamId: TEAM, userId: MEMBER, role: 'member', serverAccess: 'seats', seats: [], models: null, version: 1, budgetWeekPct: null, budget5hPct: null, reservePct: null };
  const d = decideRun(p, 'claude', 'claude-sonnet-5-5');
  console.log(`decideRun(member, seats: []) -> ${JSON.stringify(d)}`);
  assert.deepEqual(d, { ok: true }, 'an empty seat list is no restriction, not a refusal');
});

test('a member without a budget and without any local Claude run sees Claude and Codex percents from the hub, and never a token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-member-limits-'));
  const config = join(dir, 'hub.json');
  writeFileSync(config, JSON.stringify({ cloud: { url: CLOUD, key: 'anon-key', team: TEAM } }));
  addPerson(config, 'owner', hashToken('tok-owner'), true);
  // What the hub's own runs last read of each subscription (hub.ts ledger.observe).
  const week = Math.floor(Date.now() / 1000) + 3 * 86_400;
  const five = Math.floor(Date.now() / 1000) + 3_600;
  writeFileSync(join(dir, 'hub-budget.json'), JSON.stringify({
    totals: {
      claude: { seven_day: { usedPercent: 61, resetsAt: week }, five_hour: { usedPercent: 57, resetsAt: five } },
      codex: { seven_day: { usedPercent: 54, resetsAt: week } },
      kimi: { five_hour: { usedPercent: 12, resetsAt: five }, seven_day: { usedPercent: 33, resetsAt: week } },
      gemini: { five_hour: { usedPercent: 8, resetsAt: five }, seven_day: { usedPercent: 27, resetsAt: week } },
    },
    people: {},
  }));
  const fetchFn = (async (url: string) => {
    if (url === `${CLOUD}/auth/v1/user`) return Response.json({ id: MEMBER });
    if (url === `${CLOUD}/rest/v1/rpc/my_hub_policy`) return Response.json([policyRow]);
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, env: { ...process.env }, log: () => undefined, cloudFetch: fetchFn });
  const target: HubTarget = { url: `http://127.0.0.1:${hub.port}`, token: jwt(MEMBER) };
  const savedUrl = process.env['SENKA_HUB_URL'];
  delete process.env['SENKA_HUB_URL'];
  try {
    // The computer: no hub typed by hand, the team's hub from Senka Cloud (daemon.ts useCloudHub).
    useCloudHub(() => target);
    assert.equal(currentHubTarget(() => null)?.url, target.url);
    const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;
    const avail = availability(claude);
    console.log(`availability(claude) with the team's hub -> ${JSON.stringify(avail)}`);
    assert.deepEqual(avail, { ok: true }, 'Claude is selectable: it runs on the hub');
    assert.equal(codexRunsOnHub(new AvailabilityService()), true, 'no Codex here: Codex runs on the hub');

    // Every body the hub sends the member, read raw: percents, no sign-in.
    const raw: string[] = [];
    for (const path of ['/hub/claude-limits', '/hub/codex-limits', '/hub/kimi-limits', '/hub/gemini-limits']) {
      const res = await fetch(`${target.url}${path}`, { headers: { authorization: `Bearer ${target.token}` } });
      assert.equal(res.status, 200, path);
      raw.push(await res.text());
    }
    console.log(`hub answers to the member: ${raw.join(' | ')}`);
    for (const body of raw) assert.doesNotMatch(body, /token|bearer|sk-|oauth|refresh|access_?key|secret/i, 'no token or credential in what a member gets');

    const usage = new PlanUsage(join(dir, 'no-codex-home'));
    const before = usage.snapshot().rows.find((r) => r.provider === 'claude')!;
    assert.equal(before.note, 'no Claude run seen yet', 'before: an empty Claude row, as the member saw it');
    await usage.refreshClaudeHub(() => hubClaudeLimits(target));
    await usage.refreshCodex(() => hubCodexLimits(target));
    // No Kimi key on the member's computer: daemon.ts asks the hub instead (refreshKimiHub).
    await usage.refreshKimiHub(() => hubKimiLimits(target));
    // No agy on the member's computer: Gemini runs on the hub, and daemon.ts asks it (refreshGeminiHub).
    await usage.refreshGeminiHub(() => hubGeminiLimits(target));
    const rows = usage.snapshot().rows;
    console.log(`/api/plan-usage rows for the member: ${JSON.stringify(rows.map((r) => ({ provider: r.provider, windows: r.windows.map((w) => `${w.key}=${w.usedPercent}`), note: r.note ?? null })))}`);
    const pct = (id: string) => Object.fromEntries(rows.find((r) => r.provider === id)!.windows.map((w) => [w.key, w.usedPercent]));
    assert.deepEqual(pct('claude'), { five_hour: 57, seven_day: 61 }, 'the same Claude percents the owner sees');
    assert.deepEqual(pct('codex'), { seven_day: 54 }, 'the same Codex percent the owner sees');
    assert.deepEqual(pct('kimi'), { five_hour: 12, seven_day: 33 }, 'the same Kimi percents the owner sees');
    assert.deepEqual(pct('gemini'), { five_hour: 8, seven_day: 27 }, 'the same Gemini percents the owner sees');
  } finally {
    useCloudHub(null);
    if (savedUrl !== undefined) process.env['SENKA_HUB_URL'] = savedUrl;
    await hub.close();
  }
});

test("Kimi with no reading on the hub yet says why, never 'not asked yet'", async () => {
  const usage = new PlanUsage(join(mkdtempSync(join(tmpdir(), 'senka-kimi-hub-')), 'no-codex-home'));
  await usage.refreshKimiHub(async () => null);
  const row = usage.snapshot().rows.find((r) => r.provider === 'kimi')!;
  console.log(`kimi row, hub without a reading -> ${JSON.stringify({ windows: row.windows, note: row.note })}`);
  assert.equal(row.windows.length, 0);
  assert.match(row.note ?? '', /team's server has not read Kimi yet/);
});

test('Gemini with no reading on the hub yet says why: an empty row, never 0% or 100%', async () => {
  const usage = new PlanUsage(join(mkdtempSync(join(tmpdir(), 'senka-gemini-hub-')), 'no-codex-home'));
  await usage.refreshGeminiHub(async () => null);
  let row = usage.snapshot().rows.find((r) => r.provider === 'gemini')!;
  console.log(`gemini row, hub without a reading -> ${JSON.stringify({ windows: row.windows, note: row.note })}`);
  assert.equal(row.windows.length, 0);
  assert.match(row.note ?? '', /team's server has not read Gemini yet/);
  await usage.refreshGeminiHub(async () => {
    throw new Error('hub down');
  });
  row = usage.snapshot().rows.find((r) => r.provider === 'gemini')!;
  assert.equal(row.windows.length, 0);
  assert.match(row.note ?? '', /did not answer for Gemini/);
});

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(n: string): string | null {
    return this.map.get(n) ?? null;
  }
  async set(n: string, v: string): Promise<void> {
    this.map.set(n, v);
  }
  async delete(n: string): Promise<boolean> {
    return this.map.delete(n);
  }
  reason(): string | null {
    return null;
  }
}

test('a member whose team list failed once at sign-in picks the team again and reaches the hub: Claude selectable', async () => {
  const HUB = 'https://hub.149-202-89-38.sslip.io';
  let teamsDown = true;
  const calls: string[] = [];
  // The cloud answers what PROD answered for member 8c788ec7 on 2026-12-01 (my_teams: one team, team_hub: its address).
  const stub = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/auth/v1/token') return ok({ access_token: jwt(MEMBER), refresh_token: 'rt', expires_in: 3600, user: { id: MEMBER, email: 'member@senka.test' } });
    if (path === '/rest/v1/rpc/my_email_invited_teams') return ok([]);
    if (path === '/rest/v1/rpc/my_teams') return teamsDown ? new Response('{"message":"upstream timeout"}', { status: 503 }) : ok([{ team_id: TEAM, name: 'DIG Production Team', role: 'member', members: 5 }]);
    if (path === '/rest/v1/rpc/team_hub') return ok(HUB);
    return ok([]);
  }) as typeof fetch;
  const root = mkdtempSync(join(tmpdir(), 'senka-member-repick-'));
  const cloud = new Cloud({ stateRoot: join(root, 'state'), secrets: new MemoryBox(), env: {}, fetch: stub, onNewMembers: () => {}, onNewShares: () => {} });
  await cloud.load();
  await cloud.setConfig('http://127.0.0.1:9', 'publishable');
  await cloud.signIn('member@senka.test', 'pw');
  const savedUrl = process.env['SENKA_HUB_URL'];
  delete process.env['SENKA_HUB_URL'];
  try {
    useCloudHub(() => cloud.hubTarget());
    const claude = KNOWN_PROVIDERS.find((p) => p.id === 'claude')!;
    const before = { teamId: cloud.status()['teamId'], hub: currentHubTarget(() => null), claude: availability(claude) };
    console.log(`before (team list failed at sign-in): ${JSON.stringify({ teamId: before.teamId, hub: before.hub?.url ?? null, claude: before.claude })}`);
    assert.equal(before.hub, null, 'what the member had: signed in, no team picked, no hub');

    teamsDown = false;
    for (let i = 0; i < 50 && currentHubTarget(() => null) === null; i++) await new Promise((r) => setTimeout(r, 20));
    const hub = currentHubTarget(() => null);
    const avail = availability(claude);
    console.log(`after: ${JSON.stringify({ teamId: cloud.status()['teamId'], hub: hub?.url ?? null, claude: avail, calls })}`);
    assert.equal(cloud.status()['teamId'], TEAM);
    assert.equal(hub?.url, HUB, "the team's hub, read through team_hub");
    assert.deepEqual(avail, { ok: true });
  } finally {
    useCloudHub(null);
    if (savedUrl !== undefined) process.env['SENKA_HUB_URL'] = savedUrl;
  }
});

test("Gemini the hub could not read says the hub's reason, not 'reads it every 15 minutes'", async () => {
  const why = agyUsageWhy({ timedOut: true, stdout: 'Your browser should open automatically. If not: https://accounts.google.com/o/oauth2/auth?x', stderr: '' });
  assert.match(why, /not signed in to Google on the team's server/);
  assert.match(agyUsageWhy({ timedOut: true, stdout: '', stderr: '' }), /did not answer on the team's server/);
  const usage = new PlanUsage(join(mkdtempSync(join(tmpdir(), 'senka-gemini-why-')), 'no-codex-home'));
  await usage.refreshGeminiHub(async () => ({ windows: {}, readAt: null, why }));
  const row = usage.snapshot().rows.find((r) => r.provider === 'gemini')!;
  assert.equal(row.windows.length, 0);
  assert.equal(row.note, why);
});
