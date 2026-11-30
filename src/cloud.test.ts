/**
 * Senka Cloud, proven against a REAL Supabase: real Auth, real PostgREST, the
 * real migration in cloud/supabase/migrations.
 *
 * Not mocked, on purpose. What this module has to get right is who may read
 * and write what -- RLS, grants, SECURITY DEFINER checks -- and a fake server
 * proves only that the fake agrees with the test. Run a local stack with
 * `cd cloud && supabase start` and point the tests at it:
 *
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621
 *   SENKA_CLOUD_TEST_KEY=<anon key printed by supabase start>
 *
 * Without them the live tests SKIP and say so; "the cloud works" and "the
 * cloud was never exercised" must never look the same.
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Cloud, CloudError, validCloudUrl, type SecretBox } from './cloud.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const live = URL_ !== '' && KEY !== '';
const skipLive = live ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';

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

const roots: string[] = [];
async function makeCloud(box = new MemoryBox(), now?: () => number): Promise<{ cloud: Cloud; root: string; box: MemoryBox }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-cloud-'));
  roots.push(root);
  const cloud = new Cloud({ stateRoot: root, secrets: box, env: {}, ...(now !== undefined ? { now } : {}) });
  await cloud.load();
  if (live) await cloud.setConfig(URL_, KEY);
  return { cloud, root, box };
}

after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function email(tag: string): string {
  return `${tag}-${randomUUID().slice(0, 8)}@senka.test`;
}

async function rejects(p: Promise<unknown>, re: RegExp): Promise<void> {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof CloudError, `expected CloudError, got ${String(e)}`);
    assert.match((e as Error).message, re);
    return true;
  });
}

/** A direct PostgREST call, bypassing the Cloud class, to test the database on its own terms. */
async function raw(path: string, init: { method: string; body?: unknown; bearer?: string }): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { apikey: KEY, 'content-type': 'application/json' };
  headers['authorization'] = `Bearer ${init.bearer ?? KEY}`;
  const r = await fetch(`${URL_}${path}`, {
    method: init.method,
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const t = await r.text();
  return { status: r.status, body: t === '' ? null : JSON.parse(t) };
}

function accessOf(box: MemoryBox): string {
  return (JSON.parse(box.get('SENKA_CLOUD_SESSION') ?? '{}') as { accessToken: string }).accessToken;
}

describe('validCloudUrl', () => {
  it('accepts https and local http only', () => {
    assert.equal(validCloudUrl('https://abc.supabase.co/'), 'https://abc.supabase.co');
    assert.equal(validCloudUrl('http://127.0.0.1:55621'), 'http://127.0.0.1:55621');
    assert.equal(validCloudUrl('http://abc.supabase.co'), null);
    assert.equal(validCloudUrl('not a url'), null);
  });
});

describe('record() when not on a team', () => {
  it('queues nothing: a standalone Senka reports nothing', async () => {
    const root = await mkdtemp(join(tmpdir(), 'senka-cloud-'));
    roots.push(root);
    const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
    await c.load();
    c.record({ provider: 'claude', model: 'claude-opus-5', inputTokens: 10, outputTokens: 5, usd: 0 });
    assert.equal((c.status()['outbox'] as { pending: number }).pending, 0);
    c.stop();
  });
});

describe('a team, end to end, against a real Supabase', { skip: skipLive }, () => {
  let owner: Awaited<ReturnType<typeof makeCloud>>;
  let member: Awaited<ReturnType<typeof makeCloud>>;
  let admin: Awaited<ReturnType<typeof makeCloud>>;
  let outsider: Awaited<ReturnType<typeof makeCloud>>;
  let teamId = '';
  const pw = 'correct horse battery staple 9';

  before(async () => {
    owner = await makeCloud();
    member = await makeCloud();
    admin = await makeCloud();
    outsider = await makeCloud();
    for (const [c, tag] of [[owner, 'owner'], [member, 'member'], [admin, 'admin'], [outsider, 'outsider']] as const) {
      const e = email(tag);
      const r = await c.cloud.signUp(e, pw);
      // A local stack has confirmations off; a real project may not, and then
      // sign-in would fail -- asserted so a changed config is loud, not flaky.
      assert.equal(r.confirmEmail, false, 'local stack must not require email confirmation');
    }
  });

  after(() => {
    for (const c of [owner, member, admin, outsider]) c?.cloud.stop();
  });

  it('the owner creates a team and is its owner', async () => {
    teamId = await owner.cloud.createTeam('Disturbed Media', 'Korisnik');
    const teams = await owner.cloud.teams();
    assert.deepEqual(teams.map((t) => [t.id, t.role, t.members]), [[teamId, 'owner', 1]]);
  });

  it('invites: a member joins with a code, the code cannot be used twice', async () => {
    const code = await owner.cloud.invite('member');
    assert.ok(code.length >= 32);
    await member.cloud.joinTeam(code, 'Marko');
    await rejects(outsider.cloud.joinTeam(code, 'Nope'), /already used/);
    const adminCode = await owner.cloud.invite('admin');
    await admin.cloud.joinTeam(adminCode, 'Ana');
    const roster = (await owner.cloud.roster()) as { role: string; display_name: string }[];
    assert.deepEqual(roster.map((r) => [r.role, r.display_name]), [['owner', 'Korisnik'], ['admin', 'Ana'], ['member', 'Marko']]);
  });

  it('roles: a member cannot invite, an admin cannot invite an admin or remove the owner', async () => {
    await rejects(member.cloud.invite('member'), /only the owner or an admin/);
    await rejects(admin.cloud.invite('admin'), /only the owner can invite an admin/);
    const ownerId = owner.cloud.status()['userId'] as string;
    await rejects(admin.cloud.removeMember(ownerId), /owner cannot be removed/);
    const memberId = member.cloud.status()['userId'] as string;
    await rejects(member.cloud.setRole(memberId, 'admin'), /only the owner can change roles/);
  });

  it('usage: each Senka reports, the owner sees everyone, a member sees only themselves', async () => {
    member.cloud.record({ provider: 'claude', model: 'claude-opus-5', inputTokens: 1000, outputTokens: 200, usd: 0 });
    member.cloud.record({ provider: 'deepseek', model: 'deepseek-v4-pro', inputTokens: 500, outputTokens: 50, usd: 0.0004 });
    owner.cloud.record({ provider: 'gpt', model: 'gpt-5.2', inputTokens: 300, outputTokens: 30, usd: null });
    await member.cloud.flush();
    await owner.cloud.flush();
    assert.equal((member.cloud.status()['outbox'] as { pending: number }).pending, 0);

    const seen = (await owner.cloud.usage(30)).rows as { display_name: string; input_tokens: number; provider: string | null; unpriced: number }[];
    const byName = new Map<string, number>();
    for (const r of seen) byName.set(r.display_name, (byName.get(r.display_name) ?? 0) + Number(r.input_tokens));
    assert.equal(byName.get('Marko'), 1500);
    assert.equal(byName.get('Korisnik'), 300);
    // Ana spent nothing and is still listed, with zero, not hidden.
    assert.equal(byName.get('Ana'), 0);
    // A turn with no price is counted as unpriced, never folded into $0.
    assert.equal(Number(seen.find((r) => r.provider === 'gpt')?.unpriced), 1);

    const mine = (await member.cloud.usage(30)).rows as { display_name: string }[];
    assert.deepEqual([...new Set(mine.map((r) => r.display_name))], ['Marko']);
  });

  it('a resent batch is counted once', async () => {
    const token = accessOf(member.box);
    const ev = { event_id: randomUUID(), provider: 'claude', model: 'claude-opus-5', input_tokens: 7, output_tokens: 1, usd: 0, occurred_at: new Date().toISOString() };
    const a = await raw('/rest/v1/rpc/record_usage', { method: 'POST', bearer: token, body: { p_team: teamId, p_events: [ev] } });
    const b = await raw('/rest/v1/rpc/record_usage', { method: 'POST', bearer: token, body: { p_team: teamId, p_events: [ev] } });
    assert.deepEqual([a.status, a.body, b.status, b.body], [200, 1, 200, 0]);
  });

  it('the database refuses what the UI never offers', async () => {
    const memberToken = accessOf(member.box);
    const outsiderToken = accessOf(outsider.box);

    // Anonymous (publishable key only): no function, no row.
    for (const fn of ['record_usage', 'team_usage', 'create_invite', 'my_teams']) {
      const r = await raw(`/rest/v1/rpc/${fn}`, { method: 'POST', body: { p_team: teamId } });
      assert.ok(r.status === 401 || r.status === 404 || r.status === 403, `${fn} answered anon with ${r.status}`);
    }
    const anonRows = await raw('/rest/v1/usage_events?select=id', { method: 'GET' });
    assert.ok(anonRows.status >= 400 || (Array.isArray(anonRows.body) && anonRows.body.length === 0));

    // A member reading the table directly sees only their own rows.
    const direct = await raw('/rest/v1/usage_events?select=user_id', { method: 'GET', bearer: memberToken });
    const memberId = member.cloud.status()['userId'];
    assert.equal(direct.status, 200);
    assert.ok((direct.body as { user_id: string }[]).length > 0);
    assert.ok((direct.body as { user_id: string }[]).every((r) => r.user_id === memberId));

    // No direct writes, even to your own rows.
    const ins = await raw('/rest/v1/usage_events', {
      method: 'POST',
      bearer: memberToken,
      body: { team_id: teamId, user_id: memberId, event_id: randomUUID(), provider: 'x', model: 'y', input_tokens: 999999, output_tokens: 0, occurred_at: new Date().toISOString() },
    });
    assert.ok(ins.status === 401 || ins.status === 403, `direct insert answered ${ins.status}`);
    const up = await raw(`/rest/v1/team_members?user_id=eq.${String(memberId)}`, { method: 'PATCH', bearer: memberToken, body: { role: 'owner' } });
    assert.ok(up.status === 401 || up.status === 403, `self-promotion answered ${up.status}`);

    // Someone on no team sees nothing and can report nothing into this one.
    const peek = await raw('/rest/v1/rpc/team_usage', { method: 'POST', bearer: outsiderToken, body: { p_team: teamId, p_since: '2000-01-01T00:00:00Z' } });
    assert.ok(peek.status >= 400, `outsider read usage with ${peek.status}`);
    const plant = await raw('/rest/v1/rpc/record_usage', { method: 'POST', bearer: outsiderToken, body: { p_team: teamId, p_events: [] } });
    assert.ok(plant.status >= 400, `outsider reported usage with ${plant.status}`);
  });

  it('an expired access token is refreshed, and the new refresh token is kept', async () => {
    const before_ = JSON.parse(member.box.get('SENKA_CLOUD_SESSION')!) as { refreshToken: string; expiresAt: number };
    member.box.map.set('SENKA_CLOUD_SESSION', JSON.stringify({ ...before_, expiresAt: 0 }));
    const again = await makeCloud(member.box);
    const teams = await again.cloud.teams();
    assert.equal(teams[0]?.id, teamId);
    const after_ = JSON.parse(member.box.get('SENKA_CLOUD_SESSION')!) as { refreshToken: string; expiresAt: number };
    assert.notEqual(after_.refreshToken, before_.refreshToken);
    assert.ok(after_.expiresAt > Date.now() / 1000);
    again.cloud.stop();
  });

  it('removed from the team: queued events are dropped instead of blocking the queue forever', async () => {
    const memberId = member.cloud.status()['userId'] as string;
    member.cloud.record({ provider: 'claude', model: 'claude-opus-5', inputTokens: 5, outputTokens: 5, usd: 0 });
    // Removed before its flush timer fires.
    assert.equal(await owner.cloud.removeMember(memberId), true);
    await member.cloud.flush();
    const st = member.cloud.status()['outbox'] as { pending: number; dropped: number };
    assert.equal(st.pending, 0);
    assert.equal(st.dropped, 1);
  });

  it('a forgotten password is reset with the CODE from the email, inside Senka', { skip: process.env['SENKA_CLOUD_TEST_MAIL'] ? false : 'set SENKA_CLOUD_TEST_MAIL to the local mailpit URL' }, async () => {
    const mail = process.env['SENKA_CLOUD_TEST_MAIL']!;
    const c = await makeCloud();
    const who = email('reset');
    await c.cloud.signUp(who, pw);
    await c.cloud.signOut();
    await c.cloud.resetPassword(who);

    // Read the real email the project sent, the way the person would.
    let code = '';
    const deadline = Date.now() + 10_000;
    while (code === '' && Date.now() < deadline) {
      const list = (await (await fetch(`${mail}/api/v1/search?query=${encodeURIComponent(`to:${who}`)}`)).json()) as { messages: { ID: string }[] };
      const id = list.messages?.[0]?.ID;
      if (id !== undefined) {
        const msg = (await (await fetch(`${mail}/api/v1/message/${id}`)).json()) as { Text: string };
        code = /\b(\d{6})\b/.exec(msg.Text)?.[1] ?? '';
        assert.notEqual(code, '', `the recovery email carries no code; its text was: ${msg.Text.slice(0, 300)}`);
      } else {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    assert.notEqual(code, '', 'no recovery email arrived');

    await rejects(c.cloud.completeReset(who, '000000', 'a brand new password 1'), /.+/);
    await c.cloud.completeReset(who, code, 'a brand new password 1');
    assert.equal(c.cloud.status()['signedIn'], true);
    await c.cloud.signOut();
    await rejects(c.cloud.signIn(who, pw), /invalid/i);
    await c.cloud.signIn(who, 'a brand new password 1');
    c.cloud.stop();
  });

  it('turns recorded by one person are never sent as another’s on the same machine', async () => {
    const box = new MemoryBox();
    const c = await makeCloud(box);
    const a = email('a');
    const b = email('b');
    await c.cloud.signUp(a, pw);
    const team = await c.cloud.createTeam('Shared machine', 'A');
    const code = await c.cloud.invite('member');
    c.cloud.stop();
    c.cloud.record({ provider: 'claude', model: 'claude-opus-5', inputTokens: 777, outputTokens: 7, usd: 0 });
    await c.cloud.signOut();

    await c.cloud.signUp(b, pw);
    await c.cloud.joinTeam(code, 'B');
    await c.cloud.flush();
    const st = c.cloud.status()['outbox'] as { pending: number; heldForOthers: number };
    assert.deepEqual([st.pending, st.heldForOthers], [0, 1]);

    const rows = (await c.cloud.usage(1)).rows as { display_name: string; input_tokens: number }[];
    assert.equal(rows.filter((r) => r.display_name === 'B').reduce((s, r) => s + Number(r.input_tokens), 0), 0);

    // A signs back in: their own turn goes, under their own name.
    await c.cloud.signOut();
    await c.cloud.signIn(a, pw);
    await c.cloud.selectTeam(team);
    await c.cloud.flush();
    const after_ = (await c.cloud.usage(1)).rows as { display_name: string; input_tokens: number }[];
    assert.equal(after_.filter((r) => r.display_name === 'A').reduce((s, r) => s + Number(r.input_tokens), 0), 777);
    c.cloud.stop();
  });

  it('one event the server refuses is set aside; the rest still go', async () => {
    const box = new MemoryBox();
    const c = await makeCloud(box);
    await c.cloud.signUp(email('bad'), pw);
    const team = await c.cloud.createTeam('Bad row', 'Solo');
    const me = c.cloud.status()['userId'] as string;
    c.cloud.stop();
    const ev = (provider: string, n: number) => ({ event_id: randomUUID(), team_id: team, user_id: me, provider, model: 'm', input_tokens: n, output_tokens: 0, usd: null, occurred_at: new Date().toISOString() });
    // An empty provider passes the local shape check but breaks the server's CHECK.
    await writeFile(join(c.root, 'cloud-outbox.json'), JSON.stringify({ events: [ev('x', 11), ev('', 22), ev('y', 33)], dropped: 0 }), 'utf8');
    const reborn = new Cloud({ stateRoot: c.root, secrets: box, env: {} });
    await reborn.load();
    await reborn.flush();
    const st = reborn.status()['outbox'] as { pending: number; dropped: number };
    assert.deepEqual([st.pending, st.dropped], [0, 1]);
    assert.match(String(reborn.status()['lastError']), /set aside/);
    const rows = (await reborn.usage(1)).rows as { input_tokens: number }[];
    assert.equal(rows.reduce((s, r) => s + Number(r.input_tokens), 0), 44);
    reborn.stop();
  });

  it('a corrupt outbox is moved aside and reported, never read as empty', async () => {
    const c = await makeCloud();
    c.cloud.stop();
    await writeFile(join(c.root, 'cloud-outbox.json'), '{"events": [ {"broken', 'utf8');
    const reborn = new Cloud({ stateRoot: c.root, secrets: c.box, env: {} });
    await reborn.load();
    assert.match(String(reborn.status()['storeError']), /not valid JSON and was moved to .*corrupt-/);
    const aside = (await readdir(c.root)).filter((f) => f.startsWith('cloud-outbox.json.corrupt-'));
    assert.equal(aside.length, 1);
    reborn.stop();
  });

  it('sign-up picks the team and writes the machine’s state file, like a sign-in', async () => {
    const c = await makeCloud();
    await c.cloud.signUp(email('fresh'), pw);
    const saved = JSON.parse(await readFile(join(c.root, 'cloud.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(typeof saved, 'object');
    c.cloud.stop();
  });

  it('the outbox survives a restart', async () => {
    const c = await makeCloud();
    await c.cloud.signUp(email('restart'), pw);
    await c.cloud.createTeam('Solo', 'Solo');
    c.cloud.stop();
    c.cloud.record({ provider: 'kimi', model: 'k3', inputTokens: 42, outputTokens: 4, usd: 0 });
    // Give the serialised write a moment, then read the file as a new process would.
    await new Promise((r) => setTimeout(r, 200));
    const saved = JSON.parse(await readFile(join(c.root, 'cloud-outbox.json'), 'utf8')) as { events: unknown[] };
    assert.equal(saved.events.length, 1);
    const reborn = new Cloud({ stateRoot: c.root, secrets: c.box, env: {} });
    await reborn.load();
    assert.equal((reborn.status()['outbox'] as { pending: number }).pending, 1);
    await reborn.flush();
    assert.equal((reborn.status()['outbox'] as { pending: number }).pending, 0);
    reborn.stop();
  });
});

describe('the gaps closed on 2026-09-30, against a real Supabase', { skip: skipLive }, () => {
  let owner: Awaited<ReturnType<typeof makeCloud>>;
  let admin: Awaited<ReturnType<typeof makeCloud>>;
  let member: Awaited<ReturnType<typeof makeCloud>>;
  let teamId = '';
  const pw = 'correct horse battery staple 9';

  before(async () => {
    owner = await makeCloud();
    admin = await makeCloud();
    member = await makeCloud();
    for (const [c, tag] of [[owner, 'owner2'], [admin, 'admin2'], [member, 'member2']] as const) await c.cloud.signUp(email(tag), pw);
    teamId = await owner.cloud.createTeam('Gaps', 'Owner');
    await admin.cloud.joinTeam(await owner.cloud.invite('admin'), 'Admin');
    await member.cloud.joinTeam(await owner.cloud.invite('member'), 'Member');
  });

  after(() => {
    for (const c of [owner, admin, member]) c?.cloud.stop();
  });

  it('an admin never sees, copies or revokes the owner’s admin invite codes', async () => {
    const adminCode = await owner.cloud.invite('admin');
    const memberCode = await owner.cloud.invite('member');

    const listed = (await admin.cloud.invites()) as { code: string; role: string }[];
    assert.ok(listed.every((i) => i.role === 'member'), 'an admin was shown an admin invite');
    assert.ok(listed.some((i) => i.code === memberCode));

    // Not through the table either.
    const direct = await raw(`/rest/v1/team_invites?select=code,role&team_id=eq.${teamId}`, { method: 'GET', bearer: accessOf(admin.box) });
    assert.equal(direct.status, 200);
    assert.ok((direct.body as { role: string }[]).every((r) => r.role === 'member'), 'an admin read an admin code from the table');

    await rejects(admin.cloud.revokeInvite(adminCode), /only the owner can revoke an admin invite/);
    // The owner still sees both, and an admin still manages member invites.
    const ownerView = (await owner.cloud.invites()) as { code: string }[];
    assert.ok(ownerView.some((i) => i.code === adminCode));
    assert.equal(await admin.cloud.revokeInvite(memberCode), true);
    assert.equal(await owner.cloud.revokeInvite(adminCode), true);
  });

  it('a member sees only their own email in the roster; the owner sees all, with confirmation state', async () => {
    const asMember = (await member.cloud.roster()) as { user_id: string; email: string | null }[];
    const me = member.cloud.status()['userId'];
    for (const r of asMember) {
      if (r.user_id === me) assert.match(String(r.email), /@senka\.test$/);
      else assert.equal(r.email, null, 'a member was shown someone else’s email');
    }
    const asOwner = (await owner.cloud.roster()) as { email: string | null; email_confirmed: boolean }[];
    assert.ok(asOwner.every((r) => typeof r.email === 'string' && typeof r.email_confirmed === 'boolean'));
  });

  it('a member leaves on their own; the owner cannot', async () => {
    const extra = await makeCloud();
    await extra.cloud.signUp(email('leaver'), pw);
    await extra.cloud.joinTeam(await owner.cloud.invite('member'), 'Leaver');
    assert.equal(await extra.cloud.leaveTeam(), true);
    assert.equal(extra.cloud.status()['teamId'], null);
    assert.deepEqual(await extra.cloud.teams(), []);
    await rejects(owner.cloud.leaveTeam(), /owner cannot be removed/);
    extra.cloud.stop();
  });

  it('leaving waits while this person’s turns cannot be sent, instead of losing them', async () => {
    let refuse = true;
    const flaky: typeof fetch = (input, init) =>
      refuse && String(input).includes('/rpc/record_usage') ? Promise.reject(new Error('offline')) : fetch(input, init);
    const root = await mkdtemp(join(tmpdir(), 'senka-cloud-'));
    roots.push(root);
    const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {}, fetch: flaky });
    await c.load();
    await c.setConfig(URL_, KEY);
    await c.signUp(email('offline'), pw);
    await c.joinTeam(await owner.cloud.invite('member'), 'Offline');
    c.stop();
    c.record({ provider: 'claude', model: 'claude-opus-5', inputTokens: 9, outputTokens: 1, usd: 0 });

    await rejects(c.leaveTeam(), /not sent yet/);
    assert.notEqual(c.status()['teamId'], null, 'left the team with its turns unsent');
    assert.equal((c.status()['outbox'] as { pending: number }).pending, 1);

    refuse = false;
    assert.equal(await c.leaveTeam(), true);
    assert.equal((c.status()['outbox'] as { pending: number; dropped: number }).pending, 0);
    c.stop();
  });

  it('ownership changes hands: only the owner can, only to someone on the team', async () => {
    const adminId = admin.cloud.status()['userId'] as string;
    const ownerId = owner.cloud.status()['userId'] as string;
    await rejects(admin.cloud.transferOwnership(adminId), /only the owner can hand the team over/);
    await rejects(owner.cloud.transferOwnership(randomUUID()), /not on this team/);
    // A refused hand-over leaves the owner in place.
    assert.equal((await owner.cloud.teams()).find((t) => t.id === teamId)?.role, 'owner');

    assert.equal(await owner.cloud.transferOwnership(adminId), true);
    const roles = new Map(((await owner.cloud.roster()) as { user_id: string; role: string }[]).map((r) => [r.user_id, r.role]));
    assert.deepEqual([roles.get(adminId), roles.get(ownerId)], ['owner', 'admin']);
    // And back, so the next test finds the original owner.
    assert.equal(await admin.cloud.transferOwnership(ownerId), true);
  });

  it('a team is deleted only by its owner, only with its name typed back', async () => {
    await rejects(admin.cloud.deleteTeam('Gaps'), /only the owner can delete/);
    await rejects(owner.cloud.deleteTeam('gaps'), /type the team name exactly/);
    assert.equal(await owner.cloud.deleteTeam('Gaps'), true);
    assert.equal(owner.cloud.status()['teamId'], null);
    assert.deepEqual(await member.cloud.teams(), []);
  });
});

/** Sign in the way that proves the address: a code minted for it (admin API, no mail). */
const SERVICE = process.env['SENKA_CLOUD_TEST_SERVICE_KEY'] ?? '';
const skipCode = SERVICE === '' ? 'set SENKA_CLOUD_TEST_SERVICE_KEY (local service role key) to mint sign-in codes' : false;
async function signInByCode(c: Cloud, address: string): Promise<void> {
  const call = (path: string, body: unknown) =>
    fetch(`${URL_}/auth/v1/admin/${path}`, {
      method: 'POST',
      headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  await call('users', { email: address, email_confirm: true });
  const b = (await (await call('generate_link', { type: 'magiclink', email: address })).json()) as Record<string, unknown>;
  await c.signInWithCode(address, ((b['properties'] ?? b) as Record<string, string>)['email_otp']!);
}

describe('email-bound invites, against a real Supabase', { skip: skipLive }, () => {
  let owner: Awaited<ReturnType<typeof makeCloud>>;
  let member: Awaited<ReturnType<typeof makeCloud>>;
  let admin: Awaited<ReturnType<typeof makeCloud>>;
  let pending: Awaited<ReturnType<typeof makeCloud>>;
  let teamId = '';
  const pw = 'correct horse battery staple 9';

  before(async () => {
    owner = await makeCloud();
    member = await makeCloud();
    admin = await makeCloud();
    pending = await makeCloud();
    for (const [c, tag] of [[owner, 'eowner'], [member, 'emember'], [admin, 'eadmin'], [pending, 'epending']] as const) {
      await c.cloud.signUp(email(tag), pw);
    }
    teamId = await owner.cloud.createTeam('EmailInvites', 'Owner');
    await admin.cloud.joinTeam(await owner.cloud.invite('admin'), 'Admin');
  });

  after(() => {
    for (const c of [owner, member, admin, pending]) c?.cloud.stop();
  });

  it('owner can invite by email; admin cannot invite an admin by email', async () => {
    const target = email('target');
    const id = await owner.cloud.emailInvite(target, 'member');
    assert.ok(typeof id === 'string' && id.length > 0);

    await rejects(admin.cloud.emailInvite(email('other'), 'admin'), /only the owner can invite an admin/);
    const memberId = await admin.cloud.emailInvite(email('other'), 'member');
    assert.ok(typeof memberId === 'string' && memberId.length > 0);
  });

  it('a password sign-up of an invited address does not take the invite', async () => {
    // "Confirm email" is off, so a password proves nothing about the address
    // (migration 20261022200000_email_invite_proof).
    const targetEmail = email('pwtaker');
    await owner.cloud.emailInvite(targetEmail, 'member');
    const fresh = await makeCloud();
    await fresh.cloud.signUp(targetEmail, pw);
    assert.equal(fresh.cloud.status()['teamId'], null);
    assert.deepEqual(await fresh.cloud.emailInvitedTeams(), []);
    await rejects(fresh.cloud.acceptEmailInvite(''), /sign in with a code sent to that email/);
    fresh.cloud.stop();
  });

  it('signed-in person sees their email-bound invites and auto-joins on sign-in', { skip: skipCode }, async () => {
    const targetEmail = email('autojoin');
    await owner.cloud.emailInvite(targetEmail, 'member');

    const fresh = await makeCloud();
    await signInByCode(fresh.cloud, targetEmail);
    // The new account should have been auto-picked/accepted the email invite.
    assert.equal(fresh.cloud.status()['teamId'], teamId);

    const roster = (await owner.cloud.roster()) as { user_id: string | null; email: string; role: string; pending: boolean }[];
    const found = roster.find((r) => r.email === targetEmail);
    assert.ok(found);
    // Measured 2026-10-22: accept_email_invite makes a full member at once and
    // marks the invite used -- there is no "waiting for approval" step.
    assert.equal(found!.pending, false);
    assert.equal(found!.role, 'member');
    fresh.cloud.stop();
  });

  it('rejecting an unused email invite: the person signing in later is not added', { skip: skipCode }, async () => {
    const targetEmail = email('rejectme');
    await owner.cloud.emailInvite(targetEmail, 'member');

    const pendingList = (await owner.cloud.pendingEmailInvites()) as { id: string; email: string }[];
    const invite = pendingList.find((i) => i.email === targetEmail);
    assert.ok(invite);
    assert.equal(await owner.cloud.resolveEmailInvite(invite!.id, 'rejected'), true);

    const fresh = await makeCloud();
    await signInByCode(fresh.cloud, targetEmail);
    assert.equal(fresh.cloud.status()['teamId'], null);
    const roster = (await owner.cloud.roster()) as { user_id: string | null; email: string; role: string; pending: boolean }[];
    assert.ok(!roster.some((r) => r.email === targetEmail));
    fresh.cloud.stop();
  });

  it('cancelling an unused email invite removes it', async () => {
    const targetEmail = email('cancelme');
    const id = await owner.cloud.emailInvite(targetEmail, 'member');
    assert.equal(await owner.cloud.cancelEmailInvite(id), true);
    const pendingList = (await owner.cloud.pendingEmailInvites()) as { id: string }[];
    assert.ok(!pendingList.some((i) => i.id === id));
  });
});
