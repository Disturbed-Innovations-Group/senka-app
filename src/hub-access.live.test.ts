/**
 * Server access per member (migration 20261021120000_hub_access.sql), proven
 * against a REAL Supabase: real Auth, real PostgREST, real RLS and SECURITY
 * DEFINER bodies -- and then through a real daemon route and a real hub that
 * asks that same cloud.
 *
 * Not mocked, for the reason cloud.test.ts gives: who may read and change
 * what is decided by the database, and only the database can say it. The
 * calls go straight to PostgREST with each person's own access token; the
 * Cloud class only signs people up and assembles the team.
 *
 *   cd cloud && supabase start
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621
 *   SENKA_CLOUD_TEST_KEY=<anon key printed by supabase start>
 *
 * Without them every test here SKIPS and says so.
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { Daemon } from './daemon.ts';
import { HUB_MODEL_IDS } from './hub-access.ts';
import { KeyStore } from './keys.ts';
import { startHub } from './hub.ts';
import type { HubEvent } from './hub-protocol.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const skipLive = URL_ !== '' && KEY !== '' ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';
const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
const TOOLS = [{ name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }];

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(name: string): string | null {
    return this.map.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    this.map.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.map.delete(name);
  }
  reason(): string | null {
    return null;
  }
}

interface Person {
  readonly cloud: Cloud;
  readonly box: MemoryBox;
  token: string;
  id: string;
}

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function person(tag: string): Promise<Person> {
  const root = await mkdtemp(join(tmpdir(), 'senka-hubacc-'));
  roots.push(root);
  const box = new MemoryBox();
  const cloud = new Cloud({ stateRoot: root, secrets: box, env: {} });
  await cloud.load();
  await cloud.setConfig(URL_, KEY);
  const r = await cloud.signUp(`${tag}-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  assert.equal(r.confirmEmail, false, 'local stack must not require email confirmation');
  const p: Person = { cloud, box, token: '', id: '' };
  refresh(p);
  return p;
}

function refresh(p: Person): void {
  p.token = (JSON.parse(p.box.get('SENKA_CLOUD_SESSION') ?? '{}') as { accessToken: string }).accessToken;
  p.id = p.cloud.status()['userId'] as string;
}

async function rest(path: string, init: { method: string; body?: unknown; bearer?: string }): Promise<{ status: number; body: unknown }> {
  const r = await fetch(`${URL_}${path}`, {
    method: init.method,
    headers: { apikey: KEY, authorization: `Bearer ${init.bearer ?? KEY}`, 'content-type': 'application/json' },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const t = await r.text();
  let body: unknown = t;
  try {
    body = t === '' ? null : JSON.parse(t);
  } catch {
    // Kept as text so a failing assertion prints what came back.
  }
  return { status: r.status, body };
}

const rpc = (fn: string, body: unknown, bearer?: string) =>
  rest(`/rest/v1/rpc/${fn}`, { method: 'POST', body, ...(bearer !== undefined ? { bearer } : {}) });
const code = (r: { body: unknown }): string | undefined => (r.body as { code?: string } | null)?.code;
const message = (r: { body: unknown }): string => String((r.body as { message?: string } | null)?.message ?? JSON.stringify(r.body));

interface PolicyRow { user_id: string; role: string; server_access: string; models: string[] | null; version: number; updated_at: string | null }

it('live cloud reachable (hub access)', { skip: skipLive }, () => {});

describe('server access per member, against a real Supabase', { skip: skipLive }, () => {
  let owner: Person;
  let admin: Person;
  let admin2: Person;
  let memberA: Person;
  let memberB: Person;
  let outsider: Person;
  let team = '';

  before(async () => {
    owner = await person('hub-owner');
    admin = await person('hub-admin');
    admin2 = await person('hub-admin2');
    memberA = await person('hub-member-a');
    memberB = await person('hub-member-b');
    outsider = await person('hub-outsider');
    team = await owner.cloud.createTeam('Hub Access Test', 'Owner');
    await admin.cloud.joinTeam(await owner.cloud.invite('admin'), 'Admin');
    await admin2.cloud.joinTeam(await owner.cloud.invite('admin'), 'Admin 2');
    await memberA.cloud.joinTeam(await owner.cloud.invite('member'), 'Member A');
    await memberB.cloud.joinTeam(await owner.cloud.invite('member'), 'Member B');
    for (const p of [owner, admin, admin2, memberA, memberB, outsider]) refresh(p);
  });

  after(() => {
    for (const p of [owner, admin, admin2, memberA, memberB, outsider]) p?.cloud.stop();
  });

  const all = async (as: Person): Promise<PolicyRow[]> => {
    const r = await rpc('team_hub_policies', { p_team: team }, as.token);
    assert.equal(r.status, 200, message(r));
    return r.body as PolicyRow[];
  };
  const rowOf = async (userId: string): Promise<PolicyRow> => {
    const row = (await all(owner)).find((x) => x.user_id === userId);
    assert.ok(row !== undefined, `no roster row for ${userId}`);
    return row;
  };
  const set = (as: Person, user: string, access: string, models: string[] | null, seats: string[] = []) =>
    rpc('set_hub_policy', { p_team: team, p_user: user, p_access: access, p_seats: seats, p_models: models }, as.token);

  it('the owner has server access (all models); members and admins start with none -- nobody was removed', async () => {
    const rows = await all(owner);
    assert.equal(rows.length, 5, 'every member is still on the team');
    const byRole = rows.map((r) => [r.role, r.server_access, r.models, Number(r.version)]);
    assert.deepEqual(byRole, [
      ['owner', 'seats', null, 1],
      ['admin', 'none', null, 0],
      ['admin', 'none', null, 0],
      ['member', 'none', null, 0],
      ['member', 'none', null, 0],
    ]);
    const mine = await rpc('my_hub_policy', { p_team: team }, memberA.token);
    assert.equal(mine.status, 200, message(mine));
    assert.deepEqual((mine.body as Record<string, unknown>[]).map((r) => [r['user_id'], r['server_access'], Number(r['version'])]), [[memberA.id, 'none', 0]]);
  });

  it('anon can execute none of the functions and read neither table', async () => {
    const calls: [string, unknown][] = [
      ['set_hub_policy', { p_team: team, p_user: memberA.id, p_access: 'seats', p_seats: [], p_models: null }],
      ['team_hub_policies', { p_team: team }],
      ['my_hub_policy', { p_team: team }],
      ['team_hub_seats', { p_team: team }],
      ['hub_known_models', {}],
    ];
    for (const [fn, body] of calls) {
      const r = await rpc(fn, body);
      assert.equal(r.status, 401, `${fn} answered anon with ${r.status} ${message(r)}`);
      assert.equal(code(r), '42501', `${fn}: ${message(r)}`);
    }
    for (const table of ['hub_policies', 'hub_seats']) {
      const r = await rest(`/rest/v1/${table}?select=*`, { method: 'GET' });
      assert.ok(r.status === 401 || r.status === 403, `anon read ${table} with ${r.status}`);
    }
    const trigger = await rpc('hub_policy_for_owner', {}, owner.token);
    assert.ok(trigger.status >= 400, `the trigger function is not callable: ${trigger.status}`);
  });

  it('a member calling set_hub_policy directly -- for themselves or anyone -- gets 42501, and the row is unchanged', async () => {
    const before = await rowOf(memberA.id);
    const self = await set(memberA, memberA.id, 'seats', null);
    assert.equal(code(self), '42501', `member self-grant answered ${self.status} ${message(self)}`);
    const other = await set(memberA, memberB.id, 'seats', ['claude-sonnet-5-6']);
    assert.equal(code(other), '42501');
    const ownerChange = await set(memberA, owner.id, 'none', null);
    assert.equal(code(ownerChange), '42501');
    assert.deepEqual(await rowOf(memberA.id), before, 'memberA unchanged');
    assert.equal((await rowOf(memberB.id)).server_access, 'none');
    assert.equal((await rowOf(owner.id)).server_access, 'seats');
    // And no direct write, even for the owner.
    const ins = await rest('/rest/v1/hub_policies', { method: 'POST', bearer: owner.token, body: { team_id: team, user_id: memberA.id, server_access: 'seats' } });
    assert.ok(ins.status === 401 || ins.status === 403, `direct insert answered ${ins.status}`);
    const upd = await rest(`/rest/v1/hub_policies?user_id=eq.${owner.id}`, { method: 'PATCH', bearer: owner.token, body: { server_access: 'none' } });
    assert.ok(upd.status === 401 || upd.status === 403, `direct update answered ${upd.status}`);
  });

  it('D2 (20261021130000_hub_owner_only.sql): an admin changes nobody -- a member, themselves, another admin, the owner -- 42501; an outsider neither', async () => {
    const before = await all(owner);
    for (const target of [memberA.id, admin.id, admin2.id, owner.id]) {
      const r = await set(admin, target, 'seats', null);
      assert.equal(code(r), '42501', `admin -> ${target} answered ${r.status} ${message(r)}`);
      assert.match(message(r), /only the team owner/);
    }
    const x = await set(outsider, memberA.id, 'seats', null);
    assert.equal(code(x), '42501');
    assert.deepEqual(await all(owner), before, 'no row moved');
    // Nor by invite: a starting policy other than none is the owner's too.
    const invite = (as: Person) => rpc('create_invite', { p_team: team, p_role: 'member', p_access: 'seats', p_seats: [], p_models: ['claude-sonnet-5-6'] }, as.token);
    const byAdmin = await invite(admin);
    assert.equal(code(byAdmin), '42501', `admin invite with access answered ${byAdmin.status} ${message(byAdmin)}`);
    const byOwner = await invite(owner);
    assert.equal(byOwner.status, 200, message(byOwner));
  });

  it('the owner changes a member: ok, and every change raises the version by one', async () => {
    const first = await set(owner, memberA.id, 'seats', ['claude-sonnet-5-6', 'claude-opus-5-6']);
    assert.deepEqual([first.status, first.body], [200, 1], message(first));
    const r1 = await rowOf(memberA.id);
    assert.deepEqual([r1.server_access, r1.models, Number(r1.version)], ['seats', ['claude-opus-5-6', 'claude-sonnet-5-6'], 1]);
    const second = await set(owner, memberA.id, 'seats', ['claude-sonnet-5-6']);
    assert.deepEqual([second.status, second.body], [200, 2]);
    const r2 = await rowOf(memberA.id);
    assert.deepEqual([r2.models, Number(r2.version)], [['claude-sonnet-5-6'], 2]);
    // The owner may change anyone's row, an admin's too.
    assert.equal((await set(owner, admin.id, 'seats', ['gpt-6.2-sol'])).status, 200);
    assert.equal((await set(owner, admin2.id, 'seats', null)).status, 200);
  });

  it('unknown model ids, an empty pick, a bad access word and a seat of no team are refused (22023)', async () => {
    const unknown = await set(owner, memberB.id, 'seats', ['claude-sonnet-5-6', 'claude-opus-9']);
    assert.equal(code(unknown), '22023');
    assert.match(message(unknown), /unknown model id: claude-opus-9/);
    assert.equal(code(await set(owner, memberB.id, 'seats', [])), '22023');
    assert.equal(code(await set(owner, memberB.id, 'everything', null)), '22023');
    assert.equal(code(await set(owner, memberB.id, 'seats', null, [randomUUID()])), '22023');
    const gone = await set(owner, outsider.id, 'seats', null);
    assert.equal(code(gone), 'P0002', 'someone not on the team');
    assert.equal((await rowOf(memberB.id)).server_access, 'none');
    // The SQL list is the TypeScript list (the static test compares the source; this compares the live function).
    const known = await rpc('hub_known_models', {}, owner.token);
    assert.deepEqual([...(known.body as string[])].sort(), [...HUB_MODEL_IDS].sort());
  });

  it('member A cannot see member B\'s policy: not by table, not by my_hub_policy, not by team_hub_policies', async () => {
    await set(owner, memberB.id, 'seats', ['gpt-6.3-astra']);
    const table = await rest(`/rest/v1/hub_policies?team_id=eq.${team}&select=user_id,models`, { method: 'GET', bearer: memberA.token });
    assert.deepEqual(table.body, [{ user_id: memberA.id, models: ['claude-sonnet-5-6'] }], 'A reads only A');
    const listAll = await rpc('team_hub_policies', { p_team: team }, memberA.token);
    assert.equal(code(listAll), '42501');
    const seats = await rpc('team_hub_seats', { p_team: team }, memberA.token);
    assert.equal(code(seats), '42501');
    const mine = await rpc('my_hub_policy', { p_team: team }, memberA.token);
    assert.deepEqual((mine.body as Record<string, unknown>[]).map((r) => r['user_id']), [memberA.id]);
    const outsiderPeek = await rpc('my_hub_policy', { p_team: team }, outsider.token);
    assert.equal(code(outsiderPeek), '42501');
    const outsiderTable = await rest(`/rest/v1/hub_policies?team_id=eq.${team}&select=user_id`, { method: 'GET', bearer: outsider.token });
    assert.deepEqual(outsiderTable.body, []);
  });

  it('through a real daemon: a member POST /api/cloud/hub/policies -> 403, row unchanged; GET shows only their own', async () => {
    process.env['SENKA_CLOUD_URL'] = URL_;
    process.env['SENKA_CLOUD_KEY'] = KEY;
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-hubacc-daemon-'));
    roots.push(stateRoot);
    // Signed up where the daemon reads it, before it starts: no route signs anyone in by password since 2026-12-28.
    const account = new Cloud({ stateRoot, secrets: new KeyStore(stateRoot, 'keys-cloud.enc.json') });
    await account.load();
    await account.signUp(`hubd-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
    account.stop();
    const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system' });
    const { port, close } = await daemon.start();
    const api = async (path: string, init?: { method?: string; body?: unknown }) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: init?.method ?? 'GET',
        headers: { 'content-type': 'application/json' },
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };
    try {
      const joined = await api('/api/cloud/join', { method: 'POST', body: { code: await owner.cloud.invite('member'), displayName: 'Daemon member' } });
      assert.equal(joined.status, 200, JSON.stringify(joined.body));
      const me = (joined.body['cloud'] as { userId: string }).userId;
      const before = await rowOf(me);

      const self = await api('/api/cloud/hub/policies', { method: 'POST', body: { userId: me, access: 'seats', models: ['claude-opus-5-6'] } });
      assert.equal(self.status, 403, JSON.stringify(self.body));
      assert.match(String(self.body['error']), /only the team owner/);
      const other = await api('/api/cloud/hub/policies', { method: 'POST', body: { userId: memberA.id, access: 'none' } });
      assert.equal(other.status, 403);
      assert.deepEqual(await rowOf(me), before, 'the row did not move');
      assert.equal((await rowOf(memberA.id)).server_access, 'seats');

      const seen = await api('/api/cloud/hub/policies');
      assert.equal(seen.status, 200, JSON.stringify(seen.body));
      assert.deepEqual([seen.body['canEdit'], seen.body['policies'], (seen.body['mine'] as { serverAccess: string }).serverAccess], [false, null, 'none']);
    } finally {
      await close();
      delete process.env['SENKA_CLOUD_URL'];
      delete process.env['SENKA_CLOUD_KEY'];
    }
  });

  it('a real hub asking this cloud: Opus unticked by the owner -> the member\'s Opus run 403 and the live one ended; Sonnet still runs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-hubacc-hub-'));
    roots.push(dir);
    const config = join(dir, 'hub.json');
    await writeFile(config, JSON.stringify({ people: [], cloud: { url: URL_, key: KEY, team } }));
    await writeFile(join(dir, 'plans.json'), JSON.stringify([{ messages: [], text: 'x', hangAfterFeed: true }]));
    await writeFile(join(dir, 'log.jsonl'), '');
    const hub = await startHub({
      port: 0,
      host: '127.0.0.1',
      configFile: config,
      env: { ...process.env, SENKA_FAKE_CLI_JS: FAKE, FAKE_LIVE_LOG: join(dir, 'log.jsonl'), FAKE_LIVE_PLANS: join(dir, 'plans.json') },
      log: () => undefined,
    });
    const base = `http://127.0.0.1:${hub.port}`;
    const call = async (path: string, token: string, body?: unknown) => {
      const r = await fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
    const run = (token: string, model: string) => call('/hub/run', token, { mode: 'live', model, system: 's', tools: TOOLS });
    try {
      assert.equal((await set(owner, memberA.id, 'seats', ['claude-sonnet-5-6', 'claude-opus-5-6'])).status, 200);
      const live = await run(memberA.token, 'claude-opus-5-6');
      assert.equal(live.status, 200, `Opus while ticked: ${JSON.stringify(live.json)}`);
      const id = String(live.json['id']);
      assert.equal((await run(memberB.token, 'claude-sonnet-5-6')).status, 403, 'member B has only Astra');
      assert.equal((await run(outsider.token, 'claude-sonnet-5-6')).status, 403, 'not on the team');

      // The owner unticks Opus, and their Senka tells the hub with the owner's own sign-in.
      assert.equal((await set(owner, memberA.id, 'seats', ['claude-sonnet-5-6'])).status, 200);
      const asMember = await call('/hub/policy-changed', memberA.token, { team, userId: memberA.id });
      assert.equal(asMember.status, 403, 'a member cannot send the signal');
      const asAdmin = await call('/hub/policy-changed', admin.token, { team, userId: memberA.id });
      assert.equal(asAdmin.status, 403, 'nor an admin (D2)');
      const told = await call('/hub/policy-changed', owner.token, { team, userId: memberA.id });
      assert.deepEqual([told.status, told.json['ended']], [200, 1], JSON.stringify(told.json));
      let exit: Extract<HubEvent, { type: 'exit' }> | undefined;
      for (let i = 0; i < 50 && exit === undefined; i++) {
        const ev = await call(`/hub/run/${id}/events?wait=200`, memberA.token);
        exit = (ev.json['events'] as HubEvent[]).find((e) => e.type === 'exit') as typeof exit;
      }
      assert.equal(exit?.why, 'revoked');
      assert.match(String(exit?.detail), /revoked by the team owner.*claude-opus-5-6/);

      const opus = await run(memberA.token, 'claude-opus-5-6');
      assert.equal(opus.status, 403);
      assert.match(String(opus.json['error']), /claude-opus-5-6/);
      const sonnet = await run(memberA.token, 'claude-sonnet-5-6');
      assert.equal(sonnet.status, 200, `Sonnet: ${JSON.stringify(sonnet.json)}`);
      const ownerRun = await run(owner.token, 'claude-fable-5-2');
      assert.equal(ownerRun.status, 200, 'the owner keeps every model');
    } finally {
      await hub.close();
    }
  });

  // Last on purpose: they change the team.
  it('the policy follows the member: removed -> gone (cascade); a new owner after a hand-over gets access', async () => {
    assert.equal(await owner.cloud.removeMember(memberB.id), true);
    const peek = await rest(`/rest/v1/hub_policies?team_id=eq.${team}&user_id=eq.${memberB.id}&select=user_id`, { method: 'GET', bearer: owner.token });
    assert.deepEqual(peek.body, [], 'the removed member\'s row went with them');

    assert.equal(await owner.cloud.transferOwnership(memberA.id), true);
    const rows = await all(memberA);
    const newOwner = rows.find((r) => r.user_id === memberA.id);
    // memberA already had a row (Sonnet only): theirs to keep, not overwritten.
    assert.deepEqual([newOwner?.role, newOwner?.server_access, newOwner?.models], ['owner', 'seats', ['claude-sonnet-5-6']]);
    const oldOwner = rows.find((r) => r.user_id === owner.id);
    assert.deepEqual([oldOwner?.role, oldOwner?.server_access], ['admin', 'seats'], 'the old owner keeps their row as an admin');
  });
});
