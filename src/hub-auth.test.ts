/**
 * The hub's Cloud sign-in and per-member policy (hub-auth.ts, hub.ts), with a
 * FAKE Senka Cloud: a fetch that answers /auth/v1/user and rpc/my_hub_policy
 * from a table this test edits -- the way the admin's ticks in Settings ->
 * Team edit hub_policies. The real database is proven in
 * hub-access.live.test.ts; what is proven here is the hub: every refusal
 * path, the caches, the revocation, and that nothing fails OPEN.
 *
 * The CLI is the live stand-in (fake-claude-live.mjs) told to hang after its
 * prompt, so a run stays alive until the hub ends it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashToken } from './auth.ts';
import { HUB_OFF_MESSAGE } from './hub-access.ts';
import { HubAuth, looksLikeJwt } from './hub-auth.ts';
import { addPerson, startHub, type Hub } from './hub.ts';
import type { HubEvent } from './hub-protocol.ts';
import { HubError } from './hub-client.ts';
import { hubFailure } from './cli-provider.ts';
import { modelRefused } from './providers.ts';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
const TOOLS = [{ name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }];
const CLOUD = 'http://127.0.0.1:59999';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = '00000000-0000-4000-8000-00000000000a';
const ADMIN = '00000000-0000-4000-8000-00000000000b';
const MEMBER = '00000000-0000-4000-8000-00000000000c';
const OUTSIDER = '00000000-0000-4000-8000-00000000000d';

/** A token shaped like a Supabase one; the fake cloud knows who holds it. */
function jwt(sub: string, expSecondsFromNow = 3600): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b({ sub, exp: Math.floor(Date.now() / 1000) + expSecondsFromNow, n: Math.random() })}.c2lnbmF0dXJl`;
}

interface Row { role: string; server_access: 'none' | 'seats'; models: string[] | null; version: number }

/** The fake Senka Cloud. `down` makes every call fail like a network error. */
function fakeCloud() {
  const holders = new Map<string, string>(); // token -> user id
  const rows = new Map<string, Row>();
  const calls = { user: 0, policy: 0 };
  const state = { down: false };
  const fetchFn = (async (url: string, init: RequestInit) => {
    if (state.down) throw new Error('connect ECONNREFUSED');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('apikey'), 'anon-key', 'the hub uses the PUBLIC anon key only');
    const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const who = holders.get(token);
    if (url === `${CLOUD}/auth/v1/user`) {
      calls.user++;
      return who === undefined ? new Response('{"msg":"invalid JWT"}', { status: 401 }) : Response.json({ id: who, email: `${who}@x` });
    }
    if (url === `${CLOUD}/rest/v1/rpc/my_hub_policy`) {
      calls.policy++;
      if (who === undefined) return new Response('{"code":"PGRST301"}', { status: 401 });
      const team = (JSON.parse(String(init.body)) as { p_team: string }).p_team;
      const r = rows.get(who);
      if (team !== TEAM || r === undefined) return Response.json({ code: '42501', message: 'not a member of that team' }, { status: 403 });
      return Response.json([{ team_id: TEAM, user_id: who, role: r.role, server_access: r.server_access, seats: [], models: r.models, version: r.version }]);
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const signIn = (user: string): string => {
    const t = jwt(user);
    holders.set(t, user);
    return t;
  };
  /** What set_hub_policy does to the row. */
  const set = (user: string, server_access: Row['server_access'], models: string[] | null): void => {
    const cur = rows.get(user);
    rows.set(user, { role: cur?.role ?? 'member', server_access, models, version: (cur?.version ?? 0) + 1 });
  };
  return { fetchFn, holders, rows, calls, state, signIn, set };
}

interface Setup { hub: Hub; base: string; cloud: ReturnType<typeof fakeCloud>; config: string }

async function setup(opts: { policyTtlMs?: number; cloudInConfig?: boolean } = {}): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-auth-'));
  const plansFile = join(dir, 'plans.json');
  writeFileSync(plansFile, JSON.stringify([{ messages: [], text: 'x', hangAfterFeed: true }]));
  writeFileSync(join(dir, 'log.jsonl'), '');
  const config = join(dir, 'hub.json');
  writeFileSync(config, JSON.stringify(opts.cloudInConfig === false ? {} : { cloud: { url: CLOUD, key: 'anon-key', team: TEAM } }));
  addPerson(config, 'korisnik', hashToken('tok-owner'), true);
  const cloud = fakeCloud();
  cloud.rows.set(OWNER, { role: 'owner', server_access: 'seats', models: null, version: 1 });
  cloud.rows.set(ADMIN, { role: 'admin', server_access: 'none', models: null, version: 0 });
  // The member as the owner left them: Sonnet and Opus ticked.
  cloud.rows.set(MEMBER, { role: 'member', server_access: 'seats', models: ['claude-sonnet-5-6', 'claude-opus-5-6'], version: 1 });
  const hub = await startHub({
    port: 0,
    host: '127.0.0.1',
    configFile: config,
    env: { ...process.env, SENKA_FAKE_CLI_JS: FAKE, FAKE_LIVE_LOG: join(dir, 'log.jsonl'), FAKE_LIVE_PLANS: plansFile },
    log: () => undefined,
    cloudFetch: cloud.fetchFn,
    ...(opts.policyTtlMs !== undefined ? { policyTtlMs: opts.policyTtlMs } : {}),
  });
  return { hub, base: `http://127.0.0.1:${hub.port}`, cloud, config };
}

async function call(base: string, path: string, token: string | null, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token !== null ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

const run = (base: string, token: string, model: string, cli?: 'codex') =>
  call(base, '/hub/run', token, { mode: 'live', model, system: 's', tools: TOOLS, ...(cli !== undefined ? { cli } : {}) });

async function exitOf(base: string, id: string, token: string): Promise<Extract<HubEvent, { type: 'exit' }> | undefined> {
  for (let i = 0; i < 100; i++) {
    const r = await call(base, `/hub/run/${id}/events?wait=200`, token);
    const exit = (r.json['events'] as HubEvent[] | undefined)?.find((e) => e.type === 'exit') as Extract<HubEvent, { type: 'exit' }> | undefined;
    if (exit !== undefined) return exit;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// The behaviour the owner asked for
// ---------------------------------------------------------------------------

test('owner unticks Claude: the hub refuses that member\'s Opus and Sonnet runs with 403 naming the model, and a live Opus run is ended', async () => {
  const s = await setup();
  try {
    const member = s.cloud.signIn(MEMBER);
    const owner = s.cloud.signIn(OWNER);
    const before = await run(s.base, member, 'claude-opus-5-6');
    assert.equal(before.status, 200, `Opus while ticked: ${JSON.stringify(before.json)}`);
    const liveOpus = String(before.json['id']);
    await call(s.base, `/hub/run/${liveOpus}/stdin`, member, { data: '{"type":"user"}\n', end: true });

    // Settings -> Team -> Edit access: Claude unticked, GPT kept, Save (set_hub_policy) ...
    s.cloud.set(MEMBER, 'seats', ['gpt-6.2-sol', 'gpt-6.3-astra']);
    // ... and the owner's Senka tells the hub (hub-routes.ts tellHub).
    const told = await call(s.base, '/hub/policy-changed', owner, { team: TEAM, userId: MEMBER });
    assert.deepEqual([told.status, told.json['checked'], told.json['ended']], [200, 1, 1], JSON.stringify(told.json));
    const exit = await exitOf(s.base, liveOpus, member);
    assert.equal(exit?.why, 'revoked');
    assert.match(String(exit?.detail), /server access was revoked by the team owner.*claude-opus-5-6/);

    const opus = await run(s.base, member, 'claude-opus-5-6');
    assert.deepEqual([opus.status, opus.json['why']], [403, 'revoked']);
    assert.match(String(opus.json['error']), /claude-opus-5-6 is not allowed/);
    const sonnet = await run(s.base, member, 'claude-sonnet-5-6');
    assert.equal(sonnet.status, 403, 'every Claude model goes with the provider');
  } finally {
    await s.hub.close();
  }
});

test('D2: an admin cannot say a policy changed (403, live run untouched); the owner can (200)', async () => {
  const s = await setup();
  try {
    const member = s.cloud.signIn(MEMBER);
    const started = await run(s.base, member, 'claude-opus-5-6');
    assert.equal(started.status, 200);
    const id = String(started.json['id']);
    s.cloud.set(MEMBER, 'seats', ['gpt-6.2-sol']);

    const byAdmin = await call(s.base, '/hub/policy-changed', s.cloud.signIn(ADMIN), { team: TEAM, userId: MEMBER });
    assert.equal(byAdmin.status, 403, JSON.stringify(byAdmin.json));
    assert.match(String(byAdmin.json['error']), /only the owner/);
    const poll = await call(s.base, `/hub/run/${id}/events?wait=0`, member);
    assert.equal(poll.json['exited'], false, 'the admin\'s call ended nothing');

    const byOwner = await call(s.base, '/hub/policy-changed', s.cloud.signIn(OWNER), { team: TEAM, userId: MEMBER });
    assert.deepEqual([byOwner.status, byOwner.json['ended']], [200, 1], JSON.stringify(byOwner.json));
  } finally {
    await s.hub.close();
  }
});

test('server models off (none) -> 403 with the plan\'s words; an admin whose row says none is not exempt', async () => {
  const s = await setup();
  try {
    s.cloud.set(MEMBER, 'none', null);
    const r = await run(s.base, s.cloud.signIn(MEMBER), 'claude-sonnet-5-6');
    assert.deepEqual([r.status, r.json['error']], [403, HUB_OFF_MESSAGE]);
    const admin = await run(s.base, s.cloud.signIn(ADMIN), 'claude-sonnet-5-6');
    assert.deepEqual([admin.status, admin.json['error']], [403, HUB_OFF_MESSAGE], 'an admin is not exempt: the admin row says none');
  } finally {
    await s.hub.close();
  }
});

test('the owner\'s backfilled row (models null) runs every listed model, and nothing that is not listed', async () => {
  const s = await setup();
  try {
    const owner = s.cloud.signIn(OWNER);
    assert.equal((await run(s.base, owner, 'claude-fable-5-2')).status, 200);
    const odd = await run(s.base, owner, 'claude-opus-4-1');
    assert.equal(odd.status, 403);
    assert.match(String(odd.json['error']), /not one the hub runs/);
    // What the computer makes of it (TODO -772): a refused model, never "revoked by the team owner".
    const refused = hubFailure(new HubError(403, `the hub refused (403): ${String(odd.json['error'])}`, String(odd.json['why'])));
    assert.equal(refused.detail.kind, 'fatal', 'another model may take the turn');
    assert.match(refused.message, /not one the hub runs/);
    assert.doesNotMatch(refused.message, /revoked by the team owner/i);
    assert.equal(modelRefused(refused.message), true, 'so a manual pick goes back to Auto (router.ts)');
    // A policy's refusal with the same why still stops the turn.
    assert.equal(hubFailure(new HubError(403, `the hub refused (403): ${HUB_OFF_MESSAGE}`, String(odd.json['why']))).detail.kind, 'revoked');
  } finally {
    await s.hub.close();
  }
});

test('refusals: no token, a bad token, someone on another team, a Cloud token on a hub with no team -- and hub.json tokens still work', async () => {
  const s = await setup();
  try {
    assert.equal((await run(s.base, '', 'claude-sonnet-5-6')).status, 401);
    const forged = jwt(MEMBER);
    const bad = await run(s.base, forged, 'claude-sonnet-5-6');
    assert.equal(bad.status, 401, 'a token the cloud does not know');
    const outsider = await run(s.base, s.cloud.signIn(OUTSIDER), 'claude-sonnet-5-6');
    assert.deepEqual([outsider.status, outsider.json['error']], [403, 'you are not on the team this hub belongs to']);
    const expired = jwt(MEMBER, -10);
    s.cloud.holders.set(expired, MEMBER);
    assert.equal((await run(s.base, expired, 'claude-sonnet-5-6')).status, 401, 'an expired token is refused before asking');
    const owner = await run(s.base, 'tok-owner', 'claude-opus-5-6');
    assert.equal(owner.status, 200, 'the owner\'s hub.json token: no policy applies');
  } finally {
    await s.hub.close();
  }

  const noTeam = await setup({ cloudInConfig: false });
  try {
    const r = await run(noTeam.base, noTeam.cloud.signIn(OWNER), 'claude-sonnet-5-6');
    assert.equal(r.status, 403, 'without "cloud" in hub.json a Cloud token is not accepted at all');
    assert.equal(noTeam.cloud.calls.user, 0, 'and the cloud is not even asked');
  } finally {
    await noTeam.hub.close();
  }
});

test('policy-changed: only an admin of the hub\'s team (or the hub.json owner); a member asking is refused', async () => {
  const s = await setup();
  try {
    const member = s.cloud.signIn(MEMBER);
    const asMember = await call(s.base, '/hub/policy-changed', member, { team: TEAM, userId: MEMBER });
    assert.equal(asMember.status, 403);
    const asOutsider = await call(s.base, '/hub/policy-changed', s.cloud.signIn(OUTSIDER), { team: TEAM, userId: MEMBER });
    assert.equal(asOutsider.status, 403);
    const asOwnerToken = await call(s.base, '/hub/policy-changed', 'tok-owner', { userId: MEMBER });
    assert.equal(asOwnerToken.status, 200);
    const noUser = await call(s.base, '/hub/policy-changed', 'tok-owner', { userId: 'x' });
    assert.equal(noUser.status, 400);
  } finally {
    await s.hub.close();
  }
});

test('without the signal, the next poll after the 20 s cache ends a run that is no longer allowed', async () => {
  const s = await setup({ policyTtlMs: 50 });
  try {
    const member = s.cloud.signIn(MEMBER);
    const started = await run(s.base, member, 'claude-opus-5-6');
    assert.equal(started.status, 200);
    const id = String(started.json['id']);
    s.cloud.set(MEMBER, 'none', null); // the owner's Senka was offline: nobody tells the hub
    await new Promise((r) => setTimeout(r, 80));
    const exit = await exitOf(s.base, id, member);
    assert.equal(exit?.why, 'revoked');
    assert.match(String(exit?.detail), /revoked by the team owner: server models are off/);
  } finally {
    await s.hub.close();
  }
});

test('FAIL CLOSED: Senka Cloud down -> new runs refused (503) once the cache is gone, but a live run is not killed for it', async () => {
  const s = await setup({ policyTtlMs: 50 });
  try {
    const member = s.cloud.signIn(MEMBER);
    const started = await run(s.base, member, 'claude-sonnet-5-6');
    assert.equal(started.status, 200);
    const id = String(started.json['id']);
    s.cloud.state.down = true;
    await new Promise((r) => setTimeout(r, 80));
    // The identity is still cached (60 s): it is the POLICY that cannot be read.
    const fresh = await run(s.base, member, 'claude-sonnet-5-6');
    assert.equal(fresh.status, 503, JSON.stringify(fresh.json));
    assert.match(String(fresh.json['error']), /could not read your server access/);
    const poll = await call(s.base, `/hub/run/${id}/events?wait=0`, member);
    assert.equal(poll.status, 200);
    assert.equal(poll.json['exited'], false, 'live work is not ended because the cloud did not answer');
    // A brand-new sign-in while the cloud is down cannot even be identified.
    const unknown = await run(s.base, s.cloud.signIn(OWNER), 'claude-sonnet-5-6');
    assert.equal(unknown.status, 503);
  } finally {
    await s.hub.close();
  }
});

// ---------------------------------------------------------------------------
// HubAuth on its own: caches and shapes
// ---------------------------------------------------------------------------

test('HubAuth caches a yes (identity 60 s, policy 20 s), never a no, and forget() asks again', async () => {
  const cloud = fakeCloud();
  cloud.rows.set(MEMBER, { role: 'member', server_access: 'seats', models: null, version: 1 });
  let now = 1_000_000;
  const auth = new HubAuth({ cloud: { url: CLOUD, key: 'anon-key', team: TEAM }, fetch: cloud.fetchFn, now: () => now, log: () => undefined });
  const t = cloud.signIn(MEMBER);
  assert.deepEqual(await auth.identify(t), { ok: true, userId: MEMBER });
  await auth.identify(t);
  assert.equal(cloud.calls.user, 1);
  now += 61_000;
  await auth.identify(t);
  assert.equal(cloud.calls.user, 2, 'asked again after 60 s');

  assert.equal((await auth.policy(MEMBER, t)).ok, true);
  await auth.policy(MEMBER, t);
  assert.equal(cloud.calls.policy, 1);
  auth.forget(MEMBER);
  await auth.policy(MEMBER, t);
  assert.equal(cloud.calls.policy, 2, 'forget() drops the cache');
  now += 21_000;
  await auth.policy(MEMBER, t);
  assert.equal(cloud.calls.policy, 3, 'asked again after 20 s');

  const other = cloud.signIn(OUTSIDER);
  const no = await auth.policy(OUTSIDER, other);
  assert.deepEqual([no.ok, (no as { definitive: boolean }).definitive], [false, true]);
  await auth.policy(OUTSIDER, other);
  assert.equal(cloud.calls.policy, 5, 'a no is not cached');
});

test('HubAuth refuses every odd answer: wrong shape, another person\'s row, a 500, a 200 without a user', async () => {
  const answers: Response[] = [];
  const fetchFn = (async () => answers.shift() ?? new Response('', { status: 500 })) as unknown as typeof fetch;
  const auth = new HubAuth({ cloud: { url: CLOUD, key: 'k', team: TEAM }, fetch: fetchFn, log: () => undefined });
  const t = jwt(MEMBER);
  const cases: [Response, string][] = [
    [Response.json({ server_access: 'seats' }), 'not an array'],
    [Response.json([{ team_id: TEAM, user_id: ADMIN, role: 'admin', server_access: 'seats', seats: [], models: null, version: 1 }]), 'another person'],
    [Response.json([{ team_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', user_id: MEMBER, role: 'member', server_access: 'seats', seats: [], models: null, version: 1 }]), 'another team'],
    [Response.json([{ team_id: TEAM, user_id: MEMBER, role: 'member', server_access: 'everything', seats: [], models: null, version: 1 }]), 'unknown access'],
    [new Response('<html>bad gateway</html>', { status: 200 }), 'not JSON'],
    [new Response('{}', { status: 500 }), 'a 500'],
    [Response.json([]), 'no row'],
  ];
  for (const [answer, what] of cases) {
    answers.push(answer);
    const r = await auth.policy(MEMBER, t);
    assert.equal(r.ok, false, what);
    assert.equal((r as { status: number }).status, 503, what);
  }
  answers.push(Response.json({ email: 'x' }));
  assert.deepEqual(await auth.identify(t), { ok: false, status: 503, error: 'the hub could not check your sign-in with Senka Cloud (it answered 200)' });
  const throwing = new HubAuth({ cloud: { url: CLOUD, key: 'k', team: TEAM }, fetch: (() => { throw new TypeError('boom'); }) as unknown as typeof fetch, log: () => undefined });
  assert.equal((await throwing.identify(t)).ok, false, 'a fetch that throws synchronously is a refusal, not a crash');
  assert.equal((await throwing.policy(MEMBER, t)).ok, false);
});

test('looksLikeJwt: a Supabase token yes, a hub.json token no', () => {
  assert.equal(looksLikeJwt(jwt(MEMBER)), true);
  assert.equal(looksLikeJwt('0123456789abcdef0123456789abcdef'), false);
  assert.equal(looksLikeJwt('a.b'), false);
});
