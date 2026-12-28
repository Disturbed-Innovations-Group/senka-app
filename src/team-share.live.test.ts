/**
 * Team skills (F3) and session shares (F5), proven against a REAL Supabase:
 * real Auth, real PostgREST, cloud/supabase/migrations/20261004120000_*.
 *
 * Not mocked, for the reason cloud.test.ts gives: what has to be right here is
 * who may read and write what, and only the real RLS, grants and SECURITY
 * DEFINER bodies can say that. The calls go straight to PostgREST with each
 * person's own access token -- the Cloud class is used only to sign people up
 * and assemble the team, so a bug in it cannot make the database look safe.
 *
 *   cd cloud && supabase start
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621
 *   SENKA_CLOUD_TEST_KEY=<anon key printed by supabase start>
 *
 * Without them every test here SKIPS and says so.
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Cloud, CloudError, type SecretBox } from './cloud.ts';
import { Daemon } from './daemon.ts';
import { KeyStore } from './keys.ts';
import { buildSkillIndex } from './skills.ts';
import { Store, toMessages } from './state.ts';
import { teamKnowledgeRoute, type TeamRouteDeps } from './team-routes.ts';
import { TeamSkills } from './team-skills.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const skipLive = URL_ !== '' && KEY !== '' ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';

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
  const root = await mkdtemp(join(tmpdir(), 'senka-share-'));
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

/** One PostgREST call as `bearer` (the publishable key alone when omitted: anon). */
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
    // A non-JSON answer (a proxy's HTML 413, say) is kept as text so the
    // assertion that fails prints what actually came back.
  }
  return { status: r.status, body };
}

const rpc = (fn: string, body: unknown, bearer?: string) =>
  rest(`/rest/v1/rpc/${fn}`, { method: 'POST', body, ...(bearer !== undefined ? { bearer } : {}) });

function code(r: { body: unknown }): string | undefined {
  return (r.body as { code?: string } | null)?.code;
}
function message(r: { body: unknown }): string {
  return String((r.body as { message?: string } | null)?.message ?? JSON.stringify(r.body));
}

// A skipped describe reports "tests 0, skipped 0" -- the same totals as a file
// with no tests. This one counts in `skipped`, so a run without the stack
// cannot be read as a run that passed.
it('live cloud reachable', { skip: skipLive }, () => {});

describe('team skills and session shares, against a real Supabase', { skip: skipLive }, () => {
  let owner: Person;
  let admin: Person;
  let member: Person;
  let other: Person; // a second member: on the team, party to no share
  let outsider: Person; // on no team at all
  let team = '';

  before(async () => {
    owner = await person('owner');
    admin = await person('admin');
    member = await person('member');
    other = await person('other');
    outsider = await person('outsider');
    team = await owner.cloud.createTeam('Share Test', 'Owner');
    await admin.cloud.joinTeam(await owner.cloud.invite('admin'), 'Admin');
    await member.cloud.joinTeam(await owner.cloud.invite('member'), 'Member');
    await other.cloud.joinTeam(await owner.cloud.invite('member'), 'Other');
    for (const p of [owner, admin, member, other, outsider]) refresh(p);
  });

  after(() => {
    for (const p of [owner, admin, member, other, outsider]) p?.cloud.stop();
  });

  // ------------------------------------------------------------------ F3

  it('(a) a member cannot publish a team skill; an admin and the owner can', async () => {
    const m = await rpc('publish_team_skill', { p_team: team, p_name: 'ship-it', p_body: '# by member' }, member.token);
    assert.equal(code(m), '42501', `member publish answered ${m.status} ${message(m)}`);
    const o = await rpc('publish_team_skill', { p_team: team, p_name: 'ship-it', p_body: '# outsider' }, outsider.token);
    assert.equal(code(o), '42501', `outsider publish answered ${o.status} ${message(o)}`);

    const a = await rpc('publish_team_skill', { p_team: team, p_name: 'ship-it', p_body: '# by admin' }, admin.token);
    assert.deepEqual([a.status, a.body], [200, true]);
    // The owner republishes the same name: an upsert, and the author follows.
    const w = await rpc('publish_team_skill', { p_team: team, p_name: 'ship-it', p_body: '# by owner' }, owner.token);
    assert.deepEqual([w.status, w.body], [200, true]);

    const seen = await rest(`/rest/v1/team_skills?team=eq.${team}&select=name,body,published_by`, { method: 'GET', bearer: member.token });
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body, [{ name: 'ship-it', body: '# by owner', published_by: owner.id }]);
  });

  it('team skills: every member reads them, an outsider sees none, names and size are checked in SQL', async () => {
    const peek = await rest(`/rest/v1/team_skills?team=eq.${team}&select=name`, { method: 'GET', bearer: outsider.token });
    assert.deepEqual([peek.status, peek.body], [200, []]);

    for (const bad of ['Ship-It', 'ship_it', '-ship', 'ship--it', '', 'a'.repeat(65), '../etc']) {
      const r = await rpc('publish_team_skill', { p_team: team, p_name: bad, p_body: 'x' }, owner.token);
      assert.equal(code(r), '22023', `name ${JSON.stringify(bad)} answered ${r.status} ${message(r)}`);
    }
    const big = await rpc('publish_team_skill', { p_team: team, p_name: 'big', p_body: 'x'.repeat(65537) }, owner.token);
    assert.equal(code(big), '22023', `65537-byte body answered ${big.status}`);
    const edge = await rpc('publish_team_skill', { p_team: team, p_name: 'edge', p_body: 'x'.repeat(65536) }, owner.token);
    assert.deepEqual([edge.status, edge.body], [200, true]);

    // No direct writes, even for the owner.
    const ins = await rest('/rest/v1/team_skills', { method: 'POST', bearer: owner.token, body: { team, name: 'direct', body: 'x' } });
    assert.ok(ins.status === 401 || ins.status === 403, `direct insert answered ${ins.status}`);
  });

  it('unpublish: owner and admin only', async () => {
    const m = await rpc('unpublish_team_skill', { p_team: team, p_name: 'edge' }, member.token);
    assert.equal(code(m), '42501');
    const a = await rpc('unpublish_team_skill', { p_team: team, p_name: 'edge' }, admin.token);
    assert.deepEqual([a.status, a.body], [200, true]);
    const again = await rpc('unpublish_team_skill', { p_team: team, p_name: 'edge' }, admin.token);
    assert.deepEqual([again.status, again.body], [200, false]);
  });

  // ------------------------------------------------------------------ F5

  let shareId = '';

  it('(b) a share is visible to its sender and recipient only -- not a bystander, not the owner', async () => {
    const r = await rpc('create_session_share', { p_team: team, p_to_user: admin.id, p_note: 'look at step 3', p_payload: { records: [{ t: 'user', text: 'hi' }] } }, member.token);
    assert.equal(r.status, 200, message(r));
    shareId = r.body as string;

    const byId = (p: Person) => rest(`/rest/v1/session_shares?id=eq.${shareId}&select=id,note,from_user,to_user`, { method: 'GET', bearer: p.token });
    const recipient = await byId(admin);
    assert.deepEqual([recipient.status, recipient.body], [200, [{ id: shareId, note: 'look at step 3', from_user: member.id, to_user: admin.id }]]);
    assert.equal(((await byId(member)).body as unknown[]).length, 1, 'the sender sees what they sent');
    assert.deepEqual((await byId(other)).body, [], 'a teammate who is neither party sees nothing');
    assert.deepEqual((await byId(owner)).body, [], 'the owner is not a party and sees nothing');
    assert.deepEqual((await byId(outsider)).body, []);
  });

  it('a share goes to someone on the team only, from someone on the team only', async () => {
    const toOutsider = await rpc('create_session_share', { p_team: team, p_to_user: outsider.id, p_note: null, p_payload: {} }, member.token);
    assert.equal(code(toOutsider), 'P0002', `share to an outsider answered ${toOutsider.status}`);
    const fromOutsider = await rpc('create_session_share', { p_team: team, p_to_user: admin.id, p_note: null, p_payload: {} }, outsider.token);
    assert.equal(code(fromOutsider), '42501');
    const longNote = await rpc('create_session_share', { p_team: team, p_to_user: admin.id, p_note: 'n'.repeat(201), p_payload: {} }, member.token);
    assert.ok(longNote.status >= 400, `201-char note answered ${longNote.status}`);
  });

  it('(c) a payload over 8 MB is refused with share_too_large', async () => {
    // ~8.5 MB of JSON text once serialised.
    const payload = { records: [{ t: 'assistant', text: 'y'.repeat(8_500_000) }] };
    const r = await rpc('create_session_share', { p_team: team, p_to_user: admin.id, p_note: null, p_payload: payload }, member.token);
    assert.equal(r.status, 400, `answered ${r.status}: ${message(r).slice(0, 200)}`);
    assert.equal(message(r), 'share_too_large');
    // And just under the cap goes through: the limit is the cap, not lower.
    const ok = await rpc('create_session_share', { p_team: team, p_to_user: admin.id, p_note: null, p_payload: { records: [{ t: 'assistant', text: 'y'.repeat(8_000_000) }] } }, member.token);
    assert.equal(ok.status, 200, message(ok).slice(0, 200));
  });

  it('revoke: the sender only, and a revoked share disappears for the recipient', async () => {
    const notMine = await rpc('revoke_session_share', { p_id: shareId }, admin.token);
    assert.equal(code(notMine), '42501', 'the recipient cannot revoke');
    const stranger = await rpc('revoke_session_share', { p_id: shareId }, other.token);
    assert.equal(code(stranger), '42501');
    const yes = await rpc('revoke_session_share', { p_id: shareId }, member.token);
    assert.deepEqual([yes.status, yes.body], [200, true]);
    const twice = await rpc('revoke_session_share', { p_id: shareId }, member.token);
    assert.deepEqual([twice.status, twice.body], [200, false]);
    const gone = await rest(`/rest/v1/session_shares?id=eq.${shareId}&select=id`, { method: 'GET', bearer: admin.token });
    assert.deepEqual(gone.body, []);
    const unknown = await rpc('revoke_session_share', { p_id: randomUUID() }, member.token);
    assert.deepEqual([unknown.status, unknown.body], [200, false]);
  });

  it('(d) anon can execute none of the new functions and read neither table', async () => {
    const calls: [string, unknown][] = [
      ['publish_team_skill', { p_team: team, p_name: 'anon', p_body: 'x' }],
      ['unpublish_team_skill', { p_team: team, p_name: 'ship-it' }],
      ['create_session_share', { p_team: team, p_to_user: admin.id, p_note: null, p_payload: {} }],
      ['revoke_session_share', { p_id: randomUUID() }],
    ];
    for (const [fn, body] of calls) {
      const r = await rpc(fn, body);
      // 401 + 42501 is PostgREST saying "anon lacks EXECUTE". A 404 would only
      // mean the call missed the function, which proves nothing, so it fails.
      assert.equal(r.status, 401, `${fn} answered anon with ${r.status} ${message(r)}`);
      assert.equal(code(r), '42501', `${fn}: ${message(r)}`);
    }
    for (const table of ['team_skills', 'session_shares']) {
      const r = await rest(`/rest/v1/${table}?select=*`, { method: 'GET' });
      assert.ok(r.status === 401 || r.status === 403, `anon read ${table} with ${r.status}`);
    }
  });

  it('a share to yourself is refused (22023)', async () => {
    const r = await rpc('create_session_share', { p_team: team, p_to_user: member.id, p_note: null, p_payload: {} }, member.token);
    assert.equal(code(r), '22023', `self-share answered ${r.status} ${message(r)}`);
  });

  // Last on purpose: it removes `other` from the team.
  it('removed from the team: a share addressed to you is no longer readable, one you sent can no longer be revoked', async () => {
    const toOther = await rpc('create_session_share', { p_team: team, p_to_user: other.id, p_note: 'for other', p_payload: {} }, member.token);
    const fromOther = await rpc('create_session_share', { p_team: team, p_to_user: member.id, p_note: 'from other', p_payload: {} }, other.token);
    assert.deepEqual([toOther.status, fromOther.status], [200, 200]);
    const read = () => rest(`/rest/v1/session_shares?id=eq.${String(toOther.body)}&select=id`, { method: 'GET', bearer: other.token });
    assert.equal(((await read()).body as unknown[]).length, 1, 'readable while on the team');

    assert.equal(await owner.cloud.removeMember(other.id), true);
    assert.deepEqual((await read()).body, [], 'a removed member reads nothing addressed to them');
    const revoke = await rpc('revoke_session_share', { p_id: fromOther.body }, other.token);
    assert.equal(code(revoke), '42501', `removed sender revoke answered ${revoke.status} ${message(revoke)}`);
  });
});

// ---------------------------------------------------------------------------
// CP3: the client, the sync and the routes, against the same real stack
// ---------------------------------------------------------------------------

describe('client + sync + routes, against a real Supabase', { skip: skipLive }, () => {
  let owner: Person;
  let member: Person;
  let root = '';

  before(async () => {
    owner = await person('cp3-owner');
    member = await person('cp3-member');
    await owner.cloud.createTeam('CP3 Test', 'Owner');
    await member.cloud.joinTeam(await owner.cloud.invite('member'), 'Member');
    for (const p of [owner, member]) refresh(p);
    root = await mkdtemp(join(tmpdir(), 'senka-cp3-'));
    roots.push(root);
  });

  after(() => {
    for (const p of [owner, member]) p?.cloud.stop();
  });

  function deps(p: Person, tag: string): TeamRouteDeps & { skillsDir: string; teamDir: string } {
    const base = join(root, tag);
    const skillsDir = join(base, 'skills');
    const teamDir = join(base, 'team-skills');
    return {
      cloud: p.cloud,
      store: new Store(join(base, 'state')),
      teamSkills: new TeamSkills({ root: teamDir, cloud: p.cloud, log: () => {} }),
      localSkills: () => buildSkillIndex({ userSkillsDir: skillsDir, claudeSettingsPath: join(base, 's.json'), installedPluginsPath: join(base, 'i.json') }),
      shareWorkDir: join(base, 'shared-work'),
      skillsDir,
      teamDir,
    };
  }
  const indexOf = (d: { skillsDir: string; teamDir: string }) =>
    buildSkillIndex({ userSkillsDir: d.skillsDir, claudeSettingsPath: join(root, 'x.json'), installedPluginsPath: join(root, 'y.json'), teamSkillsDir: d.teamDir });
  const call = (d: TeamRouteDeps, method: string, path: string, body: Record<string, unknown> = {}) => teamKnowledgeRoute(d, method, path, async () => body);

  it('a missing function answers 404 PGRST202 and reads as isUnavailable(); so does a missing table', async () => {
    await assert.rejects(owner.cloud.rpc('no_such_function_cp3', { p_team: randomUUID() }), (e: unknown) => {
      assert.ok(e instanceof CloudError);
      assert.deepEqual([e.status, e.code, e.isUnavailable()], [404, 'PGRST202', true]);
      return true;
    });
    await assert.rejects(owner.cloud.select('no_such_table_cp3', 'select=*'), (e: unknown) => {
      assert.ok(e instanceof CloudError);
      assert.equal(e.isUnavailable(), true, `missing table answered ${e.status} ${String(e.code)}`);
      return true;
    });
  });

  it('publish -> sync -> the skill is in the member index as a team skill; unpublish -> gone', async () => {
    const o = deps(owner, 'owner');
    await mkdir(join(o.skillsDir, 'cp3-skill'), { recursive: true });
    await writeFile(join(o.skillsDir, 'cp3-skill', 'SKILL.md'), '---\nname: cp3-skill\ndescription: published in CP3\n---\n\nDo the thing.\n');
    const pub = await call(o, 'POST', '/api/cloud/skills/publish', { name: 'cp3-skill' });
    assert.equal(pub?.status, 200, JSON.stringify(pub?.body));

    const m = deps(member, 'member');
    const listed = await call(m, 'GET', '/api/cloud/skills');
    assert.equal(listed?.body['available'], true, JSON.stringify(listed?.body));
    assert.deepEqual((listed?.body['skills'] as { name: string }[]).map((s) => s.name), ['cp3-skill']);
    const entry = (await indexOf(m)).entries.find((e) => e.name === 'cp3-skill');
    assert.equal(entry?.source, 'team');
    assert.equal(entry?.description, 'published in CP3');

    // A member cannot publish: the database's refusal keeps its mapping (thrown to cloudRoute).
    await mkdir(join(m.skillsDir, 'mine'), { recursive: true });
    await writeFile(join(m.skillsDir, 'mine', 'SKILL.md'), '---\nname: mine\ndescription: d\n---\n\nx\n');
    await assert.rejects(call(m, 'POST', '/api/cloud/skills/publish', { name: 'mine' }), /only the owner or an admin/);

    await call(o, 'POST', '/api/cloud/skills/unpublish', { name: 'cp3-skill' });
    await call(m, 'POST', '/api/cloud/skills/sync');
    assert.equal((await indexOf(m)).entries.find((e) => e.name === 'cp3-skill'), undefined);
  });

  it('share -> list -> view -> import -> revoke: a round trip the recipient can replay', async () => {
    const o = deps(owner, 'owner-share');
    const id = await o.store.create('Secret client name', 'C:\\Users\\Owner\\client', []);
    const at = new Date().toISOString();
    await o.store.append(id, { t: 'user', at, text: 'please look at C:\\Users\\Owner\\client\\main.ts' });
    await o.store.append(id, { t: 'assistant', at, provider: 'claude', text: `found key ${['sk', 'live', 'abcdefghijklmnopqrstuv'].join('-')}` });

    const preview = await call(o, 'POST', '/api/cloud/shares', { sessionId: id, toUser: member.id, note: 'cp3' });
    assert.equal(preview?.body['preview'], true);
    assert.equal((await member.cloud.listShares()).inbox.length, 0, 'the preview uploaded nothing');

    const sent = await call(o, 'POST', '/api/cloud/shares', { sessionId: id, toUser: member.id, note: 'cp3', confirm: true });
    const shareId = sent?.body['shareId'] as string;
    assert.match(shareId, /^[0-9a-f-]{36}$/, JSON.stringify(sent?.body));

    const m = deps(member, 'member-share');
    const lists = await call(m, 'GET', '/api/cloud/shares');
    const inbox = lists?.body['inbox'] as { id: string; payload?: unknown }[];
    assert.deepEqual(inbox.map((s) => s.id), [shareId]);
    assert.equal(inbox[0]?.payload, undefined, 'lists carry no payload');

    const one = await call(m, 'GET', `/api/cloud/shares/${shareId}`);
    const text = JSON.stringify(one?.body['share']);
    assert.ok(!text.includes('Secret client') && !text.includes('Owner') && !text.includes('abcdefghijklmnop'), text.slice(0, 300));

    const imp = await call(m, 'POST', `/api/cloud/shares/${shareId}/import`);
    assert.equal(imp?.status, 200, JSON.stringify(imp?.body));
    const snap = await m.store.load(imp?.body['sessionId'] as string);
    assert.ok(snap !== null);
    assert.match(JSON.stringify(toMessages(snap)), /please look at main\.ts/);

    const revoked = await call(o, 'DELETE', `/api/cloud/shares/${shareId}`);
    assert.equal(revoked?.body['revoked'], true);
    assert.equal((await call(m, 'GET', `/api/cloud/shares/${shareId}`))?.status, 404);
  });

  it('through a real daemon: /api/cloud/skills and /api/cloud/shares, no-team then available', async () => {
    process.env['SENKA_CLOUD_URL'] = URL_;
    process.env['SENKA_CLOUD_KEY'] = KEY;
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cp3-daemon-'));
    roots.push(stateRoot);
    // Signed up where the daemon reads it, before it starts: no route signs anyone in by password since 2026-12-28.
    const account = new Cloud({ stateRoot, secrets: new KeyStore(stateRoot, 'keys-cloud.enc.json') });
    await account.load();
    await account.signUp(`cp3d-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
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
      const noTeam = await api('/api/cloud/shares');
      assert.deepEqual([noTeam.status, noTeam.body['available'], noTeam.body['reason']], [200, false, 'no-team'], JSON.stringify(noTeam.body));
      await api('/api/cloud/team', { method: 'POST', body: { name: 'CP3 daemon', displayName: 'D' } });
      const skills = await api('/api/cloud/skills');
      assert.deepEqual([skills.status, skills.body['available']], [200, true], JSON.stringify(skills.body));
      const shares = await api('/api/cloud/shares');
      assert.deepEqual([shares.status, shares.body['available'], shares.body['inbox']], [200, true, []]);
    } finally {
      await close();
      delete process.env['SENKA_CLOUD_URL'];
      delete process.env['SENKA_CLOUD_KEY'];
    }
  });
});
