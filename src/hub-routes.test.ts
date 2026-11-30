/**
 * /api/cloud/hub/policies with a stubbed cloud (hub-routes.ts).
 *
 * The stub plays the DATABASE's part the way set_hub_policy does (42501 for
 * anyone but the owner, decision D2); what is tested here is the route: that the refusal is a 403 and not
 * a 200 or a 400, that nothing tells the hub after a refused write, that a
 * write the hub did not hear about says so, and that a cloud without the
 * migration hides the screen instead of failing it. The real database rules
 * are proven in hub-access.live.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CloudError, type Team } from './cloud.ts';
import { HUB_MODEL_IDS } from './hub-access.ts';
import { hubPolicyRoute, type HubRouteCloud, type HubRouteDeps } from './hub-routes.ts';

const TEAM = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

function stub(role: Team['role'], over: Partial<HubRouteCloud> = {}): { cloud: HubRouteCloud; writes: unknown[][] } {
  const writes: unknown[][] = [];
  const cloud: HubRouteCloud = {
    teams: async () => [{ id: TEAM, name: 'T', role, members: 3 }],
    currentTeam: () => TEAM,
    myHubPolicy: async () => ({ team_id: TEAM, user_id: ME, role, server_access: 'none', seats: [], models: null, version: 0 }),
    hubPolicies: async () => {
      if (role === 'member') throw new CloudError('only a team admin can see everyone\'s server access', 400, '42501');
      return [{ user_id: OTHER, role: 'member', server_access: 'none', seats: [], models: null, version: 0 }];
    },
    hubSeats: async () => [],
    setHubPolicy: async (...args) => {
      if (role !== 'owner') throw new CloudError('only the team owner can change server access', 400, '42501');
      writes.push(args);
      return 2;
    },
    hubToken: async () => 'jwt-of-the-owner',
    loadTeamHub: async () => null,
    setTeamHub: async (url) => url || null,
    setHubReserve: async (pct) => {
      if (role !== 'owner') throw new CloudError('only the team owner can keep a share for themselves', 400, '42501');
      writes.push(['reserve', pct]);
      return pct;
    },
    ...over,
  };
  return { cloud, writes };
}

function deps(cloud: HubRouteCloud, hub: { url: string } | null, fetchFn?: typeof fetch): HubRouteDeps {
  return {
    cloud,
    hubTarget: () => (hub === null ? null : { url: hub.url, token: 'unused' }),
    ...(fetchFn !== undefined ? { fetch: fetchFn } : {}),
    log: () => undefined,
  };
}

const post = (d: HubRouteDeps, body: Record<string, unknown>) => hubPolicyRoute(d, 'POST', '/api/cloud/hub/policies', async () => body);

test('a member POST -> 403 with the database\'s words, and the hub is not told anything', async () => {
  let hubCalls = 0;
  const { cloud, writes } = stub('member');
  const r = await post(deps(cloud, { url: 'http://hub' }, (async () => { hubCalls++; return new Response('{}'); }) as typeof fetch), { userId: ME, access: 'seats', models: ['claude-opus-5-5'] });
  assert.equal(r?.status, 403);
  assert.match(String(r?.body['error']), /only the team owner/);
  assert.deepEqual([writes.length, hubCalls], [0, 0]);
});

test('D2: an admin POST -> 403, nothing written, the hub is not told; the same POST as owner -> 200', async () => {
  let hubCalls = 0;
  const fetchFn = (async () => { hubCalls++; return new Response('{"ok":true}'); }) as unknown as typeof fetch;
  const body = { userId: OTHER, access: 'seats', seats: [], models: ['claude-sonnet-5-5'] };
  const admin = stub('admin');
  const r = await post(deps(admin.cloud, { url: 'http://hub' }, fetchFn), body);
  assert.equal(r?.status, 403);
  assert.match(String(r?.body['error']), /only the team owner/);
  assert.deepEqual([admin.writes.length, hubCalls], [0, 0]);
  const owner = stub('owner');
  const ok = await post(deps(owner.cloud, { url: 'http://hub' }, fetchFn), body);
  assert.deepEqual([ok?.status, owner.writes.length, hubCalls], [200, 1, 1]);
});

test('an owner POST -> 200 with the new version; the hub is told with the owner\'s own token', async () => {
  const seen: { url: string; auth: string | null; body: string }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: new Headers(init.headers).get('authorization'), body: String(init.body) });
    return new Response('{"ok":true}', { status: 200 });
  }) as unknown as typeof fetch;
  const { cloud, writes } = stub('owner');
  const r = await post(deps(cloud, { url: 'http://hub' }, fetchFn), { userId: OTHER, access: 'seats', seats: [], models: ['claude-sonnet-5-5'] });
  assert.deepEqual([r?.status, r?.body['version'], r?.body['notified']], [200, 2, true]);
  assert.deepEqual(writes, [[OTHER, 'seats', [], ['claude-sonnet-5-5'], { week: null, fiveHour: null }]]);
  assert.deepEqual(seen, [{ url: 'http://hub/hub/policy-changed', auth: 'Bearer jwt-of-the-owner', body: JSON.stringify({ team: TEAM, userId: OTHER }) }]);
});

test('saved but the hub did not hear: still 200, and it says so (never silent)', async () => {
  const { cloud } = stub('owner');
  const down = (async () => { throw new Error('connect ECONNREFUSED'); }) as typeof fetch;
  const r = await post(deps(cloud, { url: 'http://hub' }, down), { userId: OTHER, access: 'none' });
  assert.deepEqual([r?.status, r?.body['notified']], [200, false]);
  assert.match(String(r?.body['hubError']), /ECONNREFUSED/);
  const refused = (async () => new Response('{"error":"not an admin of this hub\'s team"}', { status: 403 })) as typeof fetch;
  const r2 = await post(deps(cloud, { url: 'http://hub' }, refused), { userId: OTHER, access: 'none' });
  assert.match(String(r2?.body['hubError']), /403: not an admin/);
  const r3 = await post(deps(cloud, null), { userId: OTHER, access: 'none' });
  assert.match(String(r3?.body['hubError']), /no hub is configured/);
});

test('bad input is refused before the cloud: unknown model, empty pick, no user', async () => {
  const { cloud, writes } = stub('owner');
  const d = deps(cloud, null);
  assert.equal((await post(d, { userId: OTHER, access: 'seats', models: ['claude-opus-9'] }))?.status, 400);
  assert.equal((await post(d, { userId: OTHER, access: 'seats', models: [] }))?.status, 400);
  assert.equal((await post(d, { userId: 'x', access: 'none' }))?.status, 400);
  assert.equal(writes.length, 0);
});

test('GET as owner: canEdit; as admin: everyone\'s policies read-only (canEdit false, D2); as member: only my own', async () => {
  const owner = await hubPolicyRoute(deps(stub('owner').cloud, null), 'GET', '/api/cloud/hub/policies', async () => ({}));
  assert.deepEqual([owner?.status, owner?.body['canEdit'], (owner?.body['policies'] as unknown[]).length], [200, true, 1]);

  const admin = await hubPolicyRoute(deps(stub('admin').cloud, null), 'GET', '/api/cloud/hub/policies', async () => ({}));
  assert.equal(admin?.status, 200);
  assert.equal(admin?.body['canEdit'], false);
  assert.deepEqual((admin?.body['models'] as { id: string }[]).map((m) => m.id), [...HUB_MODEL_IDS]);
  assert.equal((admin?.body['policies'] as unknown[]).length, 1);

  const member = await hubPolicyRoute(deps(stub('member').cloud, null), 'GET', '/api/cloud/hub/policies', async () => ({}));
  assert.deepEqual([member?.status, member?.body['canEdit'], member?.body['policies']], [200, false, null]);
  assert.equal((member?.body['mine'] as { serverAccess: string }).serverAccess, 'none');
});

test('GET on a cloud without the migration: available false, not an error; a POST there is not hidden', async () => {
  const missing = new CloudError('Could not find the function', 404, 'PGRST202');
  const { cloud } = stub('owner', { myHubPolicy: async () => { throw missing; }, setHubPolicy: async () => { throw missing; } });
  const g = await hubPolicyRoute(deps(cloud, null), 'GET', '/api/cloud/hub/policies', async () => ({}));
  assert.deepEqual([g?.status, g?.body['available']], [200, false]);
  await assert.rejects(post(deps(cloud, null), { userId: OTHER, access: 'none' }), /Could not find the function/);
});

test('other paths are not this route', async () => {
  assert.equal(await hubPolicyRoute(deps(stub('owner').cloud, null), 'GET', '/api/cloud/members', async () => ({})), null);
});

test('budgets: the owner\'s POST carries the shares; the reserve is owner-only; GET hands the owner the hub\'s ledger, a member none', async () => {
  const owner = stub('owner');
  const r = await post(deps(owner.cloud, null), { userId: OTHER, access: 'seats', seats: [], models: ['k3'], budgetWeekPct: 20, budget5hPct: '' });
  assert.equal(r?.status, 200);
  assert.deepEqual(owner.writes[0]?.[4], { week: 20, fiveHour: null });
  assert.equal((await post(deps(owner.cloud, null), { userId: OTHER, access: 'seats', models: ['k3'], budgetWeekPct: 101 }))?.status, 400);

  const reserve = (role: Team['role'], pct: unknown) => hubPolicyRoute(deps(stub(role).cloud, null), 'POST', '/api/cloud/hub/reserve', async () => ({ pct }));
  assert.deepEqual((await reserve('owner', '30'))?.body, { ok: true, reservePct: 30 });
  assert.equal((await reserve('admin', 30))?.status, 403);
  assert.equal((await reserve('owner', 100))?.status, 400);

  const pools = { claude: { total: {}, people: { [OTHER]: { seven_day: { usedPercent: 6, resetsAt: 1 } } } } };
  const seen: string[] = [];
  const hubFetch = (async (url: string) => {
    seen.push(url);
    return Response.json({ pools });
  }) as unknown as typeof fetch;
  const got = await hubPolicyRoute(deps(stub('owner').cloud, { url: 'http://hub' }, hubFetch), 'GET', '/api/cloud/hub/policies', async () => ({}));
  assert.deepEqual(got?.body['budgets'], pools);
  const asMember = await hubPolicyRoute(deps(stub('member').cloud, { url: 'http://hub' }, hubFetch), 'GET', '/api/cloud/hub/policies', async () => ({}));
  assert.equal(asMember?.body['budgets'], undefined);
  assert.deepEqual(seen, ['http://hub/hub/budgets'], 'asked once, for the owner only');
  const down = await hubPolicyRoute(deps(stub('owner').cloud, null), 'GET', '/api/cloud/hub/policies', async () => ({}));
  assert.match(String(down?.body['budgetsError']), /no hub/, 'a hub that cannot say is said, not drawn as 0%');
});
