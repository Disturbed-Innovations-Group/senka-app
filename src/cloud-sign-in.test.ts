/**
 * Two doors, one account (owner's decision 2026-10-18: "moze preko stvorio
 * naloga ali moze i bez njega"). Signing in with an email code and signing in
 * with an app account (Stvorio) for the same email must land on the SAME
 * Senka Cloud user and the same team -- the risk being guarded is a person
 * who switches doors and finds their team and data gone.
 *
 * The server side here is a small in-memory Supabase, but the cloud's
 * app-sign-in function is the REAL one (handleSignIn + adminDeps +
 * fetchAppUser from cloud/supabase/functions/app-sign-in/core.ts), reached
 * through the same fetch the Cloud class uses. The live version against a
 * real local stack is in cloud-sign-in.live.test.ts.
 */

import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, CloudError, parseEmailProof, signInDecidesAppKey, type SecretBox, type SignInApp } from './cloud.ts';
import { loadSignInApps } from './sign-in-apps.ts';
import { Daemon } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch } from './test-fixtures/owner-http.ts';
import { adminDeps, fetchAppTeamOwners, fetchAppUser, handleSignIn, parseApps } from '../cloud/supabase/functions/app-sign-in/core.ts';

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

const CLOUD = 'https://cloud.test';
const APP_URL = 'https://app.test';
const SERVICE = 'service-role-test';
const APP: SignInApp = {
  id: 'stvorio',
  label: 'Stvorio',
  url: APP_URL,
  key: 'sb_publishable_app',
  sendCode: { path: '/functions/v1/send-magic-link', body: { createIfMissing: false } },
};

/** An in-memory pair of Supabase projects: this cloud, and one app. */
function world() {
  let n = 0;
  const cloudUsers = new Map<string, string>(); // email -> id
  const cloudCodes = new Map<string, string>(); // email -> code
  const cloudHashes = new Map<string, string>(); // token hash -> email
  const cloudTokens = new Map<string, string>(); // access token -> user id
  const teams = new Map<string, { team_id: string; name: string; role: string; members: number }[]>();
  const appUsers = new Map<string, { id: string; confirmed: boolean }>();
  const appCodes = new Map<string, string>();
  const appTokens = new Map<string, string>(); // access token -> email
  const messages = new Map<string, unknown>();
  const ownerRpc = { on: false, emails: new Map<string, string>() }; // the app's my_team_owner_emails
  const appMemberships = new Map<string, { owner_id: string; invited_by: string | null }[]>(); // app user id -> accepted rows
  const appAccounts = new Map<string, string>(); // app user id -> email, as app_sign_in_teams records it
  const appKeys = new Map<string, string>(); // key hash -> app user id (the app's table of MCP keys)
  const log: string[] = [];

  const res = (status: number, body: unknown) => new Response(body === null ? null : JSON.stringify(body), { status });
  const userOf = (email: string) => {
    const e = email.toLowerCase();
    let id = cloudUsers.get(e);
    if (id === undefined) {
      id = `u-${++n}`;
      cloudUsers.set(e, id);
    }
    return id;
  };
  const cloudSession = (email: string) => {
    const id = userOf(email);
    const at = `cloud-at-${id}-${++n}`;
    cloudTokens.set(at, id);
    return { access_token: at, refresh_token: `cloud-rt-${n}`, expires_in: 3600, user: { id, email: email.toLowerCase() } };
  };

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const body = init?.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
    const headers = new Headers(init?.headers);
    const bearer = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    const where = `${url.origin}${url.pathname}`;
    log.push(`${init?.method ?? 'GET'} ${where}${url.search}`);

    // ---- this cloud
    if (where === `${CLOUD}/auth/v1/otp`) {
      const email = String(body['email']).toLowerCase();
      cloudCodes.set(email, '123456');
      return res(200, {});
    }
    if (where === `${CLOUD}/auth/v1/verify`) {
      if (body['type'] === 'email') {
        const email = String(body['email']).toLowerCase();
        if (cloudCodes.get(email) !== body['token']) return res(403, { msg: 'Token has expired or is invalid' });
        cloudCodes.delete(email);
        return res(200, cloudSession(email));
      }
      const email = cloudHashes.get(String(body['token_hash']));
      if (email === undefined) return res(403, { msg: 'Token has expired or is invalid' });
      cloudHashes.delete(String(body['token_hash']));
      return res(200, cloudSession(email));
    }
    if (where === `${CLOUD}/auth/v1/admin/users`) {
      assert.equal(bearer, SERVICE, 'admin calls carry the service role');
      const e = String(body['email']).toLowerCase();
      if (cloudUsers.has(e)) return res(422, { msg: 'A user with this email address has already been registered', error_code: 'email_exists' });
      userOf(e);
      return res(200, { id: cloudUsers.get(e) });
    }
    if (where === `${CLOUD}/auth/v1/admin/generate_link`) {
      assert.equal(bearer, SERVICE);
      const hash = `hash${'0'.repeat(30)}${++n}`;
      cloudHashes.set(hash, String(body['email']).toLowerCase());
      return res(200, { hashed_token: hash, verification_type: 'magiclink' });
    }
    if (where === `${CLOUD}/functions/v1/app-sign-in`) {
      // The REAL function body, its real dependencies over this same fetch.
      const r = await handleSignIn(body, {
        apps: parseApps(JSON.stringify({ stvorio: { url: APP_URL, key: 'sb_publishable_app' } })),
        appUser: (a, t) => fetchAppUser(a, t, fetchFn),
        appTeamOwners: (a, t, u) => fetchAppTeamOwners(a, t, u, fetchFn),
        ...adminDeps(CLOUD, SERVICE, fetchFn),
      });
      return res(r.status, r.body);
    }
    if (where === `${CLOUD}/rest/v1/rpc/my_teams` || where === `${CLOUD}/rest/v1/rpc/my_email_invited_teams`) {
      const id = cloudTokens.get(bearer);
      if (id === undefined) return res(401, { message: 'JWT expired' });
      if (where === `${CLOUD}/rest/v1/rpc/my_teams`) return res(200, teams.get(id) ?? []);
      return res(200, []);
    }
    if (where === `${CLOUD}/rest/v1/rpc/app_sign_in_teams`) {
      // The SQL of migrations/20261023120000_app_team_link.sql, in memory.
      assert.equal(bearer, SERVICE, 'only the function, with the service role, links teams');
      const email = String(body['p_email']).trim().toLowerCase();
      appAccounts.set(String(body['p_app_user']), email);
      const oe = (body['p_owner_emails'] ?? []) as string[];
      (body['p_owners'] as string[]).forEach((o, i) => { if ((oe[i] ?? '').includes('@')) appAccounts.set(o, oe[i]!.trim().toLowerCase()); });
      const member = cloudUsers.get(email);
      if (member === undefined) return res(400, { message: `there is no Senka Cloud user for ${email}` });
      const joined: string[] = [];
      for (const o of body['p_owners'] as string[]) {
        const ownerEmail = appAccounts.get(o);
        const owner = ownerEmail === undefined ? undefined : cloudUsers.get(ownerEmail);
        for (const t of (owner === undefined ? [] : teams.get(owner) ?? []).filter((x) => x.role === 'owner')) {
          const mine = teams.get(member) ?? [];
          if (mine.some((x) => x.team_id === t.team_id)) continue;
          teams.set(member, [...mine, { team_id: t.team_id, name: t.name, role: 'member', members: t.members + 1 }]);
          joined.push(t.team_id);
        }
      }
      return res(200, joined);
    }
    if (where === `${CLOUD}/auth/v1/logout`) return res(204, null);

    // ---- the app
    if (where === `${APP_URL}/functions/v1/send-magic-link`) {
      const e = String(body['email']).toLowerCase();
      if (!appUsers.has(e)) return res(200, { success: false, userNotFound: true });
      appCodes.set(e, '654321');
      return res(200, { success: true });
    }
    if (where === `${APP_URL}/auth/v1/verify`) {
      const e = String(body['email']).toLowerCase();
      if (appCodes.get(e) !== body['token']) return res(403, { msg: 'Token has expired or is invalid' });
      const at = `app-at-${++n}`;
      appTokens.set(at, e);
      return res(200, { access_token: at, refresh_token: `app-rt-${n}`, expires_in: 3600, user: { id: appUsers.get(e)!.id, email: e } });
    }
    if (where === `${APP_URL}/auth/v1/user`) {
      const e = appTokens.get(bearer);
      if (e === undefined) return res(401, { msg: 'invalid JWT' });
      const u = appUsers.get(e)!;
      return res(200, { id: u.id, email: e, email_confirmed_at: u.confirmed ? '2026-10-01T00:00:00Z' : null });
    }
    if (where === `${APP_URL}/rest/v1/rpc/comm_inbox`) {
      const email = appTokens.get(bearer);
      if (!email) return res(401, {});
      return res(200, [{ last_message: messages.get(email) }]);
    }
    if (where === `${APP_URL}/rest/v1/rpc/comm_send`) {
      const email = appTokens.get(bearer);
      if (!email) return res(401, {});
      messages.set(email, body['p_body']);
      return res(200, {});
    }
    if (where === `${APP_URL}/rest/v1/rpc/my_team_owner_emails` && ownerRpc.on) {
      const e = appTokens.get(bearer);
      if (e === undefined) return res(401, { message: 'JWT expired' });
      const me = appUsers.get(e)!.id;
      return res(200, (appMemberships.get(me) ?? []).filter((m) => m.invited_by === m.owner_id && ownerRpc.emails.has(m.owner_id)).map((m) => ({ owner_id: m.owner_id, email: ownerRpc.emails.get(m.owner_id) })));
    }
    if (where === `${APP_URL}/rest/v1/team_members`) {
      const e = appTokens.get(bearer);
      if (e === undefined) return res(401, { message: 'JWT expired' });
      assert.equal(url.searchParams.get('status'), 'eq.accepted');
      const me = appUsers.get(e)!.id;
      // RLS: a member reads only their own rows, whatever user_id is asked for.
      if (url.searchParams.get('user_id') !== `eq.${me}`) return res(200, []);
      return res(200, (appMemberships.get(me) ?? []).map((m) => ({ invited_by: m.invited_by, teams: { owner_id: m.owner_id } })));
    }
    if (where === `${APP_URL}/rest/v1/mcp_api_keys`) {
      const e = appTokens.get(bearer);
      if (e === undefined) return res(401, { message: 'JWT expired' });
      // The app's row rule: a person registers a key for themselves only.
      if (body['user_id'] !== appUsers.get(e)!.id) return res(403, { message: 'new row violates row-level security policy' });
      appKeys.set(String(body['key_hash']), String(body['user_id']));
      return res(201, null);
    }
    if (where === `${APP_URL}/functions/v1/mcp-server`) {
      return appKeys.has(createHash('sha256').update(bearer).digest('hex')) ? res(200, { result: {} }) : res(401, { error: {} });
    }
    if (where === `${APP_URL}/functions/v1/copilot-agent-bridge`) {
      return appKeys.has(createHash('sha256').update(bearer).digest('hex')) ? res(200, { ok: true, turn: null }) : res(401, { error: 'Invalid or revoked API key' });
    }
    if (where === `${APP_URL}/auth/v1/logout`) {
      appTokens.delete(bearer);
      return res(204, null);
    }
    return res(404, { message: `no route ${where}` });
  }) as typeof fetch;

  return { fetchFn, cloudUsers, teams, appUsers, appTokens, appMemberships, appKeys, ownerRpc, log, userOf };
}

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function cloudIn(w: ReturnType<typeof world>, box = new MemoryBox()): Promise<{ c: Cloud; box: MemoryBox }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-signin-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: box, env: { SENKA_CLOUD_URL: CLOUD, SENKA_CLOUD_KEY: 'sb_publishable_cloud' }, fetch: w.fetchFn, apps: [APP] });
  await c.load();
  return { c, box };
}

describe('two doors, one Senka Cloud account', () => {
  it('a refused refresh keeps the original account warning until that account signs in again', async () => {
    const w = world();
    const delegate = w.fetchFn;
    w.fetchFn = async (input, init) => String(input).includes('grant_type=refresh_token')
      ? new Response('{}', { status: 401 }) : delegate(input, init);
    const { c } = await cloudIn(w);
    const login = async (email: string) => { await c.sendSignInCode(email); await c.signInWithCode(email, '123456'); };
    try {
      await login('owner@example.com');
      const original = c.status()['userId'];
      await assert.rejects(c.hubToken(await c.hubToken()), /expired/);
      assert.equal(c.needsSignIn, true);
      assert.equal(c.status()['recoveryUserId'], original);
      await login('other@example.com');
      assert.equal(c.needsSignIn, true);
      await login('owner@example.com');
      assert.equal(c.needsSignIn, false);
      assert.equal(c.status()['userId'], original);
    } finally { c.stop(); }
  });

  it('an email code and a Stvorio sign-in for the same address land on the same user and the same team', async () => {
    const w = world();
    const owner = w.userOf('owner@example.com');
    w.teams.set(owner, [{ team_id: 'team-1', name: 'Owner team', role: 'owner', members: 3 }]);
    w.appUsers.set('owner@example.com', { id: 'stvorio-user-9', confirmed: true });

    const { c, box } = await cloudIn(w);
    // Door 1: email code, no password.
    await c.sendSignInCode('owner@example.com');
    await c.signInWithCode('owner@example.com', '123456');
    const first = c.status();
    assert.equal(first['userId'], owner);
    assert.equal(first['teamId'], 'team-1', 'the team is picked from the account, not from the door');

    await c.signOut();
    assert.equal(c.status()['signedIn'], false);
    // This computer only: the default scope (global) would have signed the
    // person out of every other computer on the same account.
    assert.ok(w.log.includes(`POST ${CLOUD}/auth/v1/logout?scope=local`), w.log.join('\n'));

    // Door 2: the Stvorio account, typed in another case.
    await c.sendAppCode(APP, 'Owner@Example.com');
    await c.signInWithApp(APP, 'Owner@Example.com', '654321');
    const second = c.status();
    assert.equal(second['userId'], owner, 'same Senka Cloud user whichever door');
    assert.equal(second['teamId'], 'team-1');
    assert.equal(second['email'], 'owner@example.com');

    // The app's session was closed on this device only, and never stored.
    assert.ok(w.log.includes(`POST ${APP_URL}/auth/v1/logout?scope=local`), w.log.join('\n'));
    assert.equal(w.appTokens.size, 0, 'no app session is left open');
    assert.deepEqual([...box.map.keys()], ['SENKA_CLOUD_SESSION']);
    assert.doesNotMatch(box.map.get('SENKA_CLOUD_SESSION') ?? '', /app-at-|app-rt-/);
    c.stop();
  });

  it('a first sign-in with an app account creates the Senka Cloud user, and a later email code finds it', async () => {
    const w = world();
    w.appUsers.set('new@example.com', { id: 'stvorio-new', confirmed: true });
    const { c } = await cloudIn(w);
    await c.sendAppCode(APP, 'new@example.com');
    await c.signInWithApp(APP, 'new@example.com', '654321');
    const id = c.status()['userId'];
    assert.equal(id, w.cloudUsers.get('new@example.com'));
    await c.signOut();
    await c.sendSignInCode('new@example.com');
    await c.signInWithCode('new@example.com', '123456');
    assert.equal(c.status()['userId'], id);
    c.stop();
  });

  it('a pasted sign-in link works like the code', async () => {
    const w = world();
    const id = w.userOf('owner@example.com');
    const { c } = await cloudIn(w);
    // A link as the cloud's email carries it: /auth/v1/verify?token=<hash>&type=magiclink.
    // The fake mints its hash through its own admin route, like the real email would.
    const minted = (await (await w.fetchFn(`${CLOUD}/auth/v1/admin/generate_link`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SERVICE}` },
      body: JSON.stringify({ type: 'magiclink', email: 'owner@example.com' }),
    })).json()) as { hashed_token: string };
    await c.signInWithCode('owner@example.com', `${CLOUD}/auth/v1/verify?token=${minted.hashed_token}&type=magiclink&redirect_to=http://x`);
    assert.equal(c.status()['userId'], id);
    c.stop();
  });

  it('an address the app does not know is refused with its name, and nothing signs in', async () => {
    const w = world();
    const { c } = await cloudIn(w);
    await assert.rejects(c.sendAppCode(APP, 'nobody@example.com'), (e: unknown) => e instanceof CloudError && /Stvorio has no account with nobody@example.com/.test(e.message));
    assert.equal(c.status()['signedIn'], false);
    c.stop();
  });

  it('an app sender that answers 200 but "success: false" is a failure, not "sent"', async () => {
    const w = world();
    const failing = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).endsWith('/functions/v1/send-magic-link')) return new Response(JSON.stringify({ success: false, error: 'mail provider down' }), { status: 200 });
      return w.fetchFn(input, init);
    }) as typeof fetch;
    const root = await mkdtemp(join(tmpdir(), 'senka-signin-'));
    roots.push(root);
    const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: { SENKA_CLOUD_URL: CLOUD, SENKA_CLOUD_KEY: 'k' }, fetch: failing, apps: [APP] });
    await c.load();
    await assert.rejects(c.sendAppCode(APP, 'owner@example.com'), /did not send the sign-in email: mail provider down/);
    c.stop();
  });

  it('a wrong code at the app signs nobody in and leaves no Senka session', async () => {
    const w = world();
    w.appUsers.set('owner@example.com', { id: 's1', confirmed: true });
    const { c, box } = await cloudIn(w);
    await c.sendAppCode(APP, 'owner@example.com');
    await assert.rejects(c.signInWithApp(APP, 'owner@example.com', '000000'), /Stvorio: Token has expired or is invalid/);
    assert.equal(c.status()['signedIn'], false);
    assert.equal(box.map.size, 0);
    c.stop();
  });

  it('an app account whose email is not confirmed cannot open a Senka account', async () => {
    const w = world();
    w.appUsers.set('unproven@example.com', { id: 's2', confirmed: false });
    const { c } = await cloudIn(w);
    await c.sendAppCode(APP, 'unproven@example.com');
    await assert.rejects(c.signInWithApp(APP, 'unproven@example.com', '654321'), /has not confirmed this account's email/);
    assert.equal(w.cloudUsers.has('unproven@example.com'), false, 'no Senka Cloud user was made for it');
    assert.equal(w.appTokens.size, 0, 'the app session is closed even when the sign-in fails');
    c.stop();
  });

  it('a different person through the app does not inherit the last person\'s team', async () => {
    const w = world();
    const owner = w.userOf('owner@example.com');
    w.teams.set(owner, [{ team_id: 'team-1', name: 'Owner team', role: 'owner', members: 1 }]);
    w.appUsers.set('other@example.com', { id: 's3', confirmed: true });
    const { c } = await cloudIn(w);
    await c.sendSignInCode('owner@example.com');
    await c.signInWithCode('owner@example.com', '123456');
    assert.equal(c.status()['teamId'], 'team-1');
    await c.sendAppCode(APP, 'other@example.com');
    await c.signInWithApp(APP, 'other@example.com', '654321');
    assert.notEqual(c.status()['userId'], owner);
    assert.equal(c.status()['teamId'], null);
    c.stop();
  });

  it('status lists the sign-in apps (ids and labels only) and an unknown app id is refused', async () => {
    const w = world();
    const { c } = await cloudIn(w);
    assert.deepEqual(c.status()['signInApps'], [{ id: 'stvorio', label: 'Stvorio' }]);
    assert.throws(() => c.signInApp('acme'), /not set up here \(offered: stvorio\)/);
    c.stop();
  });
});

describe("a member of the owner's Stvorio team joins the Senka team by the owner's email", () => {
  /** The owner owns team-1 in Senka and has signed in once with the Stvorio account of `stvorioOwnerEmail`. */
  async function ownerReady(w: ReturnType<typeof world>, stvorioOwnerEmail = 'Owner@Example.com') {
    w.teams.set(w.userOf('owner@example.com'), [{ team_id: 'team-1', name: 'Owner team', role: 'owner', members: 1 }]);
    w.appUsers.set(stvorioOwnerEmail.toLowerCase(), { id: 'st-owner', confirmed: true });
    const { c } = await cloudIn(w);
    await c.sendAppCode(APP, stvorioOwnerEmail);
    await c.signInWithApp(APP, stvorioOwnerEmail, '654321');
    await c.signOut();
    return c;
  }

  it('same owner email: the colleague signs in with Stvorio and is on the team as a member, no code', async () => {
    const w = world();
    const c = await ownerReady(w);
    w.appUsers.set('colleague@example.com', { id: 'st-colleague', confirmed: true });
    w.appMemberships.set('st-colleague', [{ owner_id: 'st-owner', invited_by: 'st-owner' }]);
    await c.sendAppCode(APP, 'colleague@example.com');
    await c.signInWithApp(APP, 'colleague@example.com', '654321');
    assert.equal(c.status()['teamId'], 'team-1', 'picked without an invite code');
    assert.equal(c.status()['lastError'], null);
    assert.deepEqual(w.teams.get(w.cloudUsers.get('colleague@example.com')!), [{ team_id: 'team-1', name: 'Owner team', role: 'member', members: 2 }]);
    // Again: already on it, nothing doubles.
    await c.signOut();
    await c.sendAppCode(APP, 'colleague@example.com');
    await c.signInWithApp(APP, 'colleague@example.com', '654321');
    assert.equal(w.teams.get(w.cloudUsers.get('colleague@example.com')!)!.length, 1);
    c.stop();
  });

  it('the owner never signed in with Stvorio: the app names the owner with its auth email, the colleague still joins as a member', async () => {
    const w = world();
    w.teams.set(w.userOf('owner@example.com'), [{ team_id: 'team-1', name: 'Owner team', role: 'owner', members: 1 }]);
    w.ownerRpc.on = true;
    w.ownerRpc.emails.set('st-owner', 'Owner@Example.com');
    w.appUsers.set('colleague@example.com', { id: 'st-colleague', confirmed: true });
    w.appMemberships.set('st-colleague', [{ owner_id: 'st-owner', invited_by: 'st-owner' }]);
    const { c } = await cloudIn(w);
    await c.sendAppCode(APP, 'colleague@example.com');
    await c.signInWithApp(APP, 'colleague@example.com', '654321');
    assert.deepEqual(w.teams.get(w.cloudUsers.get('colleague@example.com')!), [{ team_id: 'team-1', name: 'Owner team', role: 'member', members: 2 }]);
    c.stop();
  });

  it('a different email -- the Stvorio owner is another address, or the colleague signs in with another one: no team, the code stays', async () => {
    const w = world();
    const c = await ownerReady(w, 'other-owner@example.com');
    w.appUsers.set('colleague@example.com', { id: 'st-colleague', confirmed: true });
    w.appMemberships.set('st-colleague', [{ owner_id: 'st-owner', invited_by: 'st-owner' }]);
    await c.sendAppCode(APP, 'colleague@example.com');
    await c.signInWithApp(APP, 'colleague@example.com', '654321');
    assert.equal(c.status()['teamId'], null);
    await c.signOut();
    // A code at another address: Stvorio is never asked.
    await c.sendSignInCode('colleague.home@example.com');
    await c.signInWithCode('colleague.home@example.com', '123456');
    assert.equal(c.status()['teamId'], null);
    assert.equal(w.teams.get(w.cloudUsers.get('colleague.home@example.com')!), undefined);
    c.stop();
  });

  it('no Stvorio team, a row the owner did not invite, or an owner never seen through Stvorio: no team, as before', async () => {
    const w = world();
    const c = await ownerReady(w);
    const tryIn = async (email: string, id: string, rows: { owner_id: string; invited_by: string | null }[]) => {
      w.appUsers.set(email, { id, confirmed: true });
      w.appMemberships.set(id, rows);
      await c.sendAppCode(APP, email);
      await c.signInWithApp(APP, email, '654321');
      assert.equal(c.status()['teamId'], null, email);
      assert.equal(c.status()['lastError'], null, email);
      await c.signOut();
    };
    await tryIn('solo@example.com', 'st-solo', []);
    // A row the person wrote or moved themselves: invited_by is them, not the owner.
    await tryIn('sneaky@example.com', 'st-sneaky', [{ owner_id: 'st-owner', invited_by: 'st-sneaky' }]);
    await tryIn('late@example.com', 'st-late', [{ owner_id: 'st-never-seen', invited_by: 'st-never-seen' }]);
    c.stop();
  });

  it('a team link that fails still signs in, and says why', async () => {
    const r = await handleSignIn({ app: 'stvorio', access_token: 't' }, {
      apps: { stvorio: { url: APP_URL, key: 'k' } },
      appUser: async () => ({ id: 'a', email: 'x@y.z', confirmed: true }),
      ensureUser: async () => undefined,
      mintLink: async () => 'h'.repeat(56),
      appTeamOwners: async () => {
        throw new Error("the app's team list answered 500");
      },
      joinTeams: async () => [],
    });
    assert.equal(r.status, 200);
    assert.match(String(r.body['team_error']), /answered 500/);
  });
});

describe('the app-sign-in function', () => {
  const ok = {
    apps: { stvorio: { url: APP_URL, key: 'k' } },
    appUser: async () => ({ id: 'a', email: 'Owner@Example.com', confirmed: true }),
    ensureUser: async () => undefined,
    mintLink: async () => 'h'.repeat(56),
    appTeamOwners: async () => [],
    joinTeams: async () => [],
  };

  it('vouches for a confirmed email with a one-time sign-in for the lowercased address', async () => {
    const seen: string[] = [];
    const r = await handleSignIn({ app: 'stvorio', access_token: 't' }, { ...ok, ensureUser: async (e) => void seen.push(e) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, email: 'owner@example.com', token_hash: 'h'.repeat(56), type: 'magiclink', joined_teams: [] });
    assert.deepEqual(seen, ['owner@example.com']);
  });

  it('refuses an app it does not list, even one the caller names', async () => {
    const r = await handleSignIn({ app: 'evil', access_token: 't' }, ok);
    assert.equal(r.status, 400);
    const proto = await handleSignIn({ app: '__proto__', access_token: 't' }, ok);
    assert.equal(proto.status, 400);
  });

  it('refuses a token the app does not accept (401) and an unconfirmed email (403)', async () => {
    assert.equal((await handleSignIn({ app: 'stvorio', access_token: 't' }, { ...ok, appUser: async () => null })).status, 401);
    assert.equal((await handleSignIn({ app: 'stvorio', access_token: 't' }, { ...ok, appUser: async () => ({ id: 'a', email: 'x@y.z', confirmed: false }) })).status, 403);
    assert.equal((await handleSignIn({ app: 'stvorio', access_token: '' }, ok)).status, 400);
  });

  it('a broken dependency is a 502 with its reason, never a 200', async () => {
    const r = await handleSignIn({ app: 'stvorio', access_token: 't' }, { ...ok, mintLink: async () => { throw new Error('auth down'); } });
    assert.equal(r.status, 502);
    assert.match(String(r.body['error']), /auth down/);
  });

  it('"user exists" is read from the answer, never from a bare 422', async () => {
    const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
    await adminDeps('https://c.test', 's', answer(422, { error_code: 'email_exists', msg: 'A user with this email address has already been registered' })).ensureUser('a@b.c');
    await assert.rejects(adminDeps('https://c.test', 's', answer(422, { error_code: 'validation_failed', msg: 'Unable to validate email address: invalid format' })).ensureUser('a@b.c'), /invalid format/);
  });

  it('SIGN_IN_APPS is validated', () => {
    assert.deepEqual(parseApps(undefined), {});
    assert.throws(() => parseApps('{"x": {"url": "http://evil.example", "key": "k"}}'), /url must be https/);
    assert.throws(() => parseApps('{"x": {"url": "https://a.supabase.co"}}'), /key is required/);
    assert.throws(() => parseApps('[]'), /JSON object/);
  });
});

describe('what a person pastes from a sign-in email', () => {
  it('reads a code, with or without spaces', () => {
    assert.deepEqual(parseEmailProof(' 123 456 '), { kind: 'code', code: '123456' });
  });
  it('reads a verify link and keeps its type', () => {
    const h = 'a'.repeat(56);
    assert.deepEqual(parseEmailProof(`https://x.supabase.co/auth/v1/verify?token=${h}&type=signup&redirect_to=https://y`), { kind: 'link', tokenHash: h, type: 'signup' });
  });
  it('refuses a recovery link, a link with no token, and noise', () => {
    const h = 'a'.repeat(56);
    assert.equal(parseEmailProof(`https://x/auth/v1/verify?token=${h}&type=recovery`), null);
    assert.equal(parseEmailProof('https://x/auth/v1/verify?type=magiclink'), null);
    assert.equal(parseEmailProof('hello'), null);
  });
});

describe('one sign-in connects everything the email carries (owner, 2026-12-28)', () => {
  it('keeps the linked chat through a cloud refresh and a restart, then forgets it at sign-out', async () => {
    const w = world();
    const original = w.fetchFn;
    const email = 'owner@example.com';
    w.appUsers.set(email, { id: 'owner', confirmed: true });
    w.fetchFn = async (input, init) => String(input).includes('grant_type=refresh_token')
      ? new Response(JSON.stringify({ access_token: 'new', refresh_token: 'next', user: { id: w.userOf(email), email } }))
      : original(input, init);
    const { c, box } = await cloudIn(w);
    await c.sendAppCode(APP, email);
    await c.signInWithApp(APP, email, '654321', async (s) => {
      await c.keepChat({ id: 'login', userId: s.userId, appUrl: APP.url, page: 'https://example.test/chat', value: JSON.stringify(s.session) });
      return true;
    });
    const saved = c.chatLogin;
    assert.ok(saved);
    assert.equal(await c.hubToken(await c.hubToken()), 'new');
    c.stop();
    const { c: restarted } = await cloudIn(w, box);
    assert.deepEqual(restarted.chatLogin, saved);
    assert.doesNotMatch(JSON.stringify(restarted.status()), /app-at-|app-rt-/);
    await restarted.signOut();
    assert.equal(restarted.chatLogin, undefined);
    assert.equal(box.map.has('SENKA_CLOUD_SESSION'), false);
    restarted.stop();
  });

  it('the app session is open while `also` runs, closed after it, and left open only when taken over', async () => {
    const w = world();
    w.appUsers.set('owner@example.com', { id: 'st-owner', confirmed: true });
    const { c } = await cloudIn(w);
    const run = async (take: boolean) => {
      await c.sendAppCode(APP, 'owner@example.com');
      let seen = '';
      await c.signInWithApp(APP, 'owner@example.com', '654321', async (s) => {
        assert.equal(s.userId, 'st-owner');
        assert.equal(c.status()['signedIn'], true, 'the Senka sign-in landed first');
        seen = String(s.session['access_token']);
        assert.equal(w.appTokens.has(seen), true, 'still open');
        assert.equal((await s.post('/rest/v1/mcp_api_keys', { user_id: 'someone-else', key_hash: 'x' })).status, 403, "as that person, under the app's own rules");
        return take;
      });
      return seen;
    };
    assert.equal(w.appTokens.has(await run(false)), false, 'not taken: closed, as before');
    assert.equal(w.appTokens.has(await run(true)), true, 'taken over: whoever took it closes it');
    c.stop();
  });

  it('LIVE daemon: not connected -> email -> code -> account, team, key and chat at once; the key follows the email, and a sign-out takes it away', async (t) => {
    const w = world();
    // The owner's Senka team; the app itself answers whose team a member is on (its my_team_owner_emails).
    w.teams.set(w.userOf('owner@example.com'), [{ team_id: 'team-1', name: 'Owner team', role: 'owner', members: 1 }]);
    w.appUsers.set('owner@example.com', { id: 'st-owner', confirmed: true });
    w.ownerRpc.on = true;
    w.ownerRpc.emails.set('st-owner', 'owner@example.com');
    w.appUsers.set('colleague@example.com', { id: 'st-colleague', confirmed: true });
    w.appMemberships.set('st-colleague', [{ owner_id: 'st-owner', invited_by: 'st-owner' }]);
    w.appUsers.set('solo@example.com', { id: 'st-solo', confirmed: true });

    /** The in-memory cloud and app, each behind a real port: the daemon reaches them as it reaches the real ones. */
    const front = async (origin: string) => {
      const srv = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (d: Buffer) => chunks.push(d));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const headers: Record<string, string> = {};
          for (const h of ['authorization', 'apikey']) {
            const v = req.headers[h];
            if (typeof v === 'string') headers[h] = v;
          }
          void w.fetchFn(`${origin}${req.url ?? ''}`, { method: req.method ?? 'GET', headers, ...(body === '' ? {} : { body }) }).then(async (r) => {
            res.writeHead(r.status, { 'content-type': 'application/json' });
            res.end(await r.text());
          });
        });
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      return {
        base: `http://127.0.0.1:${(srv.address() as { port: number }).port}`,
        close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }),
      };
    };
    const cloud = await front(CLOUD);
    const app = await front(APP_URL);
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-connect-all-'));
    const keyDir = await mkdtemp(join(tmpdir(), 'senka-connect-all-key-'));
    roots.push(stateRoot, keyDir);
    // Linux has a key store only when a key file is named (keys.ts); Windows and macOS have their own.
    if (process.platform === 'linux') process.env['SENKA_KEY_FILE'] ??= join(keyDir, 'wrap.key');
    const KEY = 'CONNECT_ALL_FIXTURE_MCP_KEY';
    /** What the launcher put in: empty, until the test plays a computer connected the old way. */
    const launcher: Record<string, string> = {};
    /** Whose key each started bridge runs on, as the app itself has it registered. */
    const bridgeOf: (string | undefined)[] = [];
    const daemon = new Daemon({
      port: 0, stateRoot, providers: [], system: 't', token: OWNER_TEST_TOKEN, mcpEnv: launcher,
      signInApps: [{ id: 'stvorio', label: 'Stvorio', url: app.base, key: 'sb_publishable_app', sendCode: APP.sendCode!, registerKey: { path: '/rest/v1/mcp_api_keys', body: { name: 'Senka desktop', team_id: null } } }],
      copilotSetup: { product: 'Stvorio', mcpServer: '', keyName: 'CONNECT_ALL_FIXTURE_MCP_KEY', connect: { page: 'https://example.test/senka/connect', mcpUrl: `${app.base}/functions/v1/mcp-server` } },
      copilotBridgeWith: async (key) => (bridgeOf.push(w.appKeys.get(createHash('sha256').update(key).digest('hex'))), { url: `${app.base}/functions/v1/copilot-agent-bridge`, headers: { Authorization: `Bearer ${key}` }, label: 'test', names: { product: 'Stvorio', mcpServer: '' } }),
      chat: { label: 'Stvorio', url: 'https://chat.example.test/chat', readRequests: [], signInApp: 'stvorio' },
    });
    const { port, close } = await daemon.start();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const api = async (path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<{ status: number; body: Record<string, any> }> => {
      const r = await ownerFetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: r.status, body: (await r.json()) as Record<string, any> };
    };
    const connect = async (email: string) => {
      const sent = await api('/api/cloud/app/code', { app: 'stvorio', email });
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      const done = await api('/api/cloud/app/verify', { app: 'stvorio', email, code: '654321' });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      return done.body;
    };
    try {
      assert.equal((await api('/api/cloud/config', { url: cloud.base, key: 'sb_publishable_cloud' }, 'PUT')).status, 200);
      // Not connected: no key, and the panel is told which sign-in connects it.
      const status = (await api('/api/status')).body;
      const before = status['copilotSetup'];
      assert.equal(before.keySource, null);
      assert.equal(status['copilotLink'], undefined, 'no bridge without a key');
      assert.deepEqual(before.signInApp, { id: 'stvorio', label: 'Stvorio' });

      // The closed doors (owner, 2026-12-28): what used to sign in -- a password, Senka's own
      // code, a reset, a passkey -- is refused by name, and this Senka stays signed out.
      const owner = 'owner@example.com';
      const pw = 'correct horse battery staple 9';
      for (const [p, sent] of [
        ['/api/cloud/sign-up', { email: owner, password: pw }],
        ['/api/cloud/sign-in', { email: owner, password: pw }],
        ['/api/cloud/code', { email: owner }],
        ['/api/cloud/code/verify', { email: owner, code: '123456' }],
        ['/api/cloud/reset-password', { email: owner }],
        ['/api/cloud/reset-password/complete', { email: owner, code: '123456', password: pw }],
        ['/api/cloud/passkey/login-options', { origin: 'http://localhost:7777' }],
        ['/api/cloud/passkey/login', { origin: 'http://localhost:7777', credential: {} }],
        ['/api/cloud/passkey/register-options', { origin: 'http://localhost:7777' }],
        ['/api/cloud/passkey/register', { origin: 'http://localhost:7777', credential: {}, label: '' }],
        ['/api/cloud/passkey/delete', { id: 'pk-1' }],
        ['/api/cloud/passkeys', undefined],
      ] as const) {
        const r = await api(p, sent);
        assert.equal(r.status, 410, `${p}: ${JSON.stringify(r.body)}`);
        assert.match(r.body['error'], /this way of signing in is closed/, p);
        assert.equal(r.body['cloud'].signedIn, false, p);
      }

      // 1. An email that is on the owner's team at the app.
      const first = await connect('colleague@example.com');
      assert.equal(first['cloud'].email, 'colleague@example.com');
      assert.equal(first['cloud'].teamId, 'team-1', 'the team the cloud answered for this email');
      assert.equal(first['cloud'].member, true);
      assert.deepEqual(first['connected'], { key: 'saved', chat: true });
      assert.deepEqual([...w.appKeys.values()], ['st-colleague'], 'the app holds the hash of one key, registered as that person');
      // The same state wherever it is read: the panel's status and the Team tab's own question.
      const now = (await api('/api/status')).body;
      assert.equal(now['copilotSetup'].keySource, 'store');
      // The app answered this key. The chat still has to open as this person.
      assert.equal(now['copilotSetup'].chat, 'checking');
      assert.deepEqual(now['copilotLink'], { state: 'up', why: '' });
      assert.equal(now['copilotSetup'].bridge, true, 'nothing left that asks for a restart');
      assert.equal(now['copilotProduct'], 'Stvorio');
      assert.equal(now['copilotSetup'].mine, true, 'the other half of the green tick: the key is this person\'s');
      const team = (await api('/api/cloud')).body['cloud'];
      assert.equal(team.email, 'colleague@example.com');
      assert.equal(team.teamId, 'team-1');
      const desktop = async () => (await api('/api/desktop')).body;
      const chatState = async () => (await api('/api/status')).body['copilotSetup'].chat;
      const sync = async (body: unknown) => (await api('/api/desktop', body)).body;
      const id = (await desktop()).chatId;
      assert.equal(typeof id, 'string');
      assert.doesNotMatch(JSON.stringify([await desktop(), now, (await api('/api/desktop?chat=1')).body]), /app-at-|app-rt-/);
      const restore = { id, restore: true };
      const browser = await ownerFetch(`http://127.0.0.1:${port}/api/desktop`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://chat.example.test' }, body: JSON.stringify(restore),
      });
      assert.equal(browser.status, 403, 'the site cannot collect the sign-in itself');
      let later = Date.now() + 31_000;
      const clock = t.mock.method(Date, 'now', () => later);
      assert.equal(await chatState(), 'reopen', 'the previous desktop only polls GET and never sends proof');
      const handed = (await sync(restore)).login;
      assert.equal(await chatState(), 'checking', 'the new window does not inherit the old timeout');
      assert.equal(handed.name, 'sb-127-auth-token');
      assert.equal(handed.inbox, `${app.base}/rest/v1/rpc/comm_inbox`);
      const session = JSON.parse(handed.value) as Record<string, unknown>;
      const token = String(session['access_token']);
      assert.equal(w.appTokens.get(token), 'colleague@example.com');
      assert.equal(typeof session['expires_at'], 'number');
      assert.equal((await sync({ id, mounted: false })).state, 'checking');
      later += 31_000;
      assert.equal((await sync({ id, mounted: false })).state, 'checking');
      assert.equal(await chatState(), 'timeout', 'pending pings do not extend the deadline');
      assert.equal((await sync({ id, reconnect: true })).state, 'checking', 'a stalled window cannot invalidate a valid sign-in');
      assert.equal(await chatState(), 'timeout');
      assert.equal((await sync({ id, mounted: true })).state, 'ready', 'the window recovered without an email code');
      assert.equal(await chatState(), 'ready');
      clock.mock.restore();
      assert.equal((await sync(restore)).login.value, handed.value, 'a failed write is recoverable');
      assert.equal(await chatState(), 'checking');
      assert.equal((await sync({ id, mounted: true })).state, 'ready');
      assert.equal(await chatState(), 'ready');
      const headers = { Authorization: `Bearer ${token}`, apikey: APP.key, 'content-type': 'application/json' };
      const rpc = (name: string, body = {}) => fetch(`${app.base}/rest/v1/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal((await rpc('comm_send', { p_body: 'hello' })).status, 200);
      assert.deepEqual(await (await rpc('comm_inbox')).json(), [{ last_message: 'hello' }]);
      assert.equal((await sync({ id, mounted: false })).state, 'checking', 'a redirect clears the tick');
      w.appTokens.set('rotated', 'colleague@example.com');
      const rotated = JSON.stringify({ ...session, access_token: 'rotated', refresh_token: 'next' });
      assert.equal((await sync({ id, mounted: true, value: rotated })).state, 'ready');
      assert.equal((await sync(restore)).login.value, rotated);
      w.appTokens.set('wrong', 'solo@example.com');
      const wrong = JSON.stringify({ ...session, access_token: 'wrong' });
      assert.equal((await sync({ id, mounted: true, value: wrong })).state, 'reconnect');
      assert.equal(await chatState(), 'reconnect');
      assert.equal((await sync(restore)).login.value, rotated, 'wrong account never replaces this login');
      w.appTokens.delete('rotated');
      assert.equal((await sync({ id, reconnect: true })).state, 'reconnect', 'the app rejected the saved login');

      // The same person again: the key stays, and the chat is signed in anew.
      assert.deepEqual((await connect('colleague@example.com'))['connected'], { key: 'kept', chat: true });
      assert.equal(w.appKeys.size, 1);

      // 2. Another email, on no team: its own account, no team, and its own key (owner, 2026-12-29).
      const second = await connect('solo@example.com');
      assert.equal(second['cloud'].email, 'solo@example.com');
      assert.equal(second['cloud'].teamId, null, "the last person's team does not stay");
      assert.equal(second['cloud'].member, false);
      assert.deepEqual(second['connected'], { key: 'saved', chat: true });
      assert.deepEqual(bridgeOf, ['st-colleague', 'st-solo'], 'what runs now runs as the second person');
      const link = async () => {
        const s = (await api('/api/status')).body;
        return { key: s['copilotSetup'].keySource as string | null, mine: s['copilotSetup'].mine as boolean, link: s['copilotLink']?.state as string | undefined };
      };
      assert.deepEqual(await link(), { key: 'store', mine: true, link: 'up' }, 'connected, on no team');

      assert.equal((await sync({ id, mounted: true })).state, 'off', 'a late answer for another account is ignored');
      assert.equal(await chatState(), 'checking');
      const solo = (await sync({ id: (await desktop()).chatId, restore: true })).login;
      const soloToken = (JSON.parse(solo.value) as { access_token: string }).access_token;
      assert.equal((await sync({ id: solo.id, mounted: true })).state, 'ready');
      assert.equal(await chatState(), 'ready');

      // 3. Signed out: no key, nothing running on it, no tick.
      const out = await api('/api/cloud/sign-out', {});
      assert.equal(out.body['cloud'].signedIn, false);
      assert.deepEqual(await link(), { key: null, mine: false, link: undefined });
      assert.equal((await desktop()).chatId, undefined);
      assert.equal((await sync(restore)).state, 'off', 'a late window cannot take a signed-out session');
      assert.equal((await sync({ id: solo.id, mounted: true })).state, 'off');
      assert.equal((await fetch(`${app.base}/rest/v1/rpc/comm_send`, { method: 'POST', headers: { ...headers, Authorization: `Bearer ${soloToken}` } })).status, 401);

      // 4. A key from the launcher that no sign-in here left: it is nobody's, so no tick; the sign-in replaces it.
      launcher[KEY] = 'stv_mcp_launcher';
      assert.deepEqual(await link(), { key: 'env', mine: false, link: undefined });
      assert.deepEqual((await connect('colleague@example.com'))['connected'], { key: 'saved', chat: true });
      assert.deepEqual(launcher, {});
      assert.equal(bridgeOf.at(-1), 'st-colleague');
      assert.deepEqual(await link(), { key: 'store', mine: true, link: 'up' });
      assert.equal(await signInDecidesAppKey(stateRoot), true, 'the next start leaves the launcher\'s copy out');
      assert.doesNotMatch(await readFile(join(stateRoot, 'cloud.json'), 'utf8'), /stv_mcp_/, 'whose key it is, never the key');

      // 5. A sign-in and a sign-out at the same moment: whichever ends last, the key and the person agree.
      await api('/api/cloud/app/code', { app: 'stvorio', email: 'solo@example.com' });
      await Promise.all([api('/api/cloud/app/verify', { app: 'stvorio', email: 'solo@example.com', code: '654321' }), api('/api/cloud/sign-out', {})]);
      const signedIn = (await api('/api/cloud')).body['cloud'].signedIn as boolean;
      assert.deepEqual(await link(), signedIn ? { key: 'store', mine: true, link: 'up' } : { key: null, mine: false, link: undefined });

      // Nothing secret in the answers: no key, no token of the app.
      assert.doesNotMatch(JSON.stringify([first, second]), /stv_mcp_|app-at-|app-rt-/);
    } finally {
      await close();
      await cloud.close();
      await app.close();
    }
  });
});

describe('config/sign-in.json', () => {
  it('the shipped file loads, with Stvorio and its own code sender', () => {
    const r = loadSignInApps(join(import.meta.dirname, '..', 'config', 'sign-in.json'));
    assert.equal(r.problem, null);
    assert.deepEqual(r.apps.map((a) => [a.id, a.label]), [['stvorio', 'Stvorio']]);
    assert.equal(r.apps[0]!.sendCode?.path, '/functions/v1/send-magic-link');
    assert.equal(r.apps[0]!.sendCode?.body['createIfMissing'], false, 'signing in never creates an app account');
    assert.equal(r.apps[0]!.registerKey?.path, '/rest/v1/mcp_api_keys', 'the same sign-in leaves the key for this computer');
  });

  it('a missing file is no apps; a broken one is no apps AND a reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-signin-cfg-'));
    roots.push(dir);
    assert.deepEqual(loadSignInApps(join(dir, 'absent.json')), { apps: [], problem: null });
    await writeFile(join(dir, 'bad.json'), '{"apps": [{"id": "x", "url": "https://a.test", "key": "k", "sendCode": {"path": "https://evil.example/steal"}}]}');
    assert.match(loadSignInApps(join(dir, 'bad.json')).problem ?? '', /sendCode.path must be/);
    await writeFile(join(dir, 'http.json'), '{"apps": [{"id": "x", "url": "http://a.test", "key": "k"}]}');
    assert.match(loadSignInApps(join(dir, 'http.json')).problem ?? '', /url must be https/);
    await writeFile(join(dir, 'key.json'), '{"apps": [{"id": "x", "url": "https://a.test", "key": "k", "registerKey": {"path": "/functions/v1/anything"}}]}');
    assert.match(loadSignInApps(join(dir, 'key.json')).problem ?? '', /registerKey.path must be \/rest\/v1\/<table>/);
  });
});
