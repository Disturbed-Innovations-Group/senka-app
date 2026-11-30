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
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, CloudError, parseEmailProof, type SecretBox, type SignInApp } from './cloud.ts';
import { loadSignInApps } from './sign-in-apps.ts';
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
  const ownerRpc = { on: false, emails: new Map<string, string>() }; // the app's my_team_owner_emails
  const appMemberships = new Map<string, { owner_id: string; invited_by: string | null }[]>(); // app user id -> accepted rows
  const appAccounts = new Map<string, string>(); // app user id -> email, as app_sign_in_teams records it
  const log: string[] = [];

  const res = (status: number, body: unknown) => new Response(body === null ? '' : JSON.stringify(body), { status });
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
    if (where === `${APP_URL}/auth/v1/logout`) {
      appTokens.delete(bearer);
      return res(204, null);
    }
    return res(404, { message: `no route ${where}` });
  }) as typeof fetch;

  return { fetchFn, cloudUsers, teams, appUsers, appTokens, appMemberships, ownerRpc, log, userOf };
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

describe('config/sign-in.json', () => {
  it('the shipped file loads, with Stvorio and its own code sender', () => {
    const r = loadSignInApps(join(import.meta.dirname, '..', 'config', 'sign-in.json'));
    assert.equal(r.problem, null);
    assert.deepEqual(r.apps.map((a) => [a.id, a.label]), [['stvorio', 'Stvorio']]);
    assert.equal(r.apps[0]!.sendCode?.path, '/functions/v1/send-magic-link');
    assert.equal(r.apps[0]!.sendCode?.body['createIfMissing'], false, 'signing in never creates an app account');
  });

  it('a missing file is no apps; a broken one is no apps AND a reason', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-signin-cfg-'));
    roots.push(dir);
    assert.deepEqual(loadSignInApps(join(dir, 'absent.json')), { apps: [], problem: null });
    await writeFile(join(dir, 'bad.json'), '{"apps": [{"id": "x", "url": "https://a.test", "key": "k", "sendCode": {"path": "https://evil.example/steal"}}]}');
    assert.match(loadSignInApps(join(dir, 'bad.json')).problem ?? '', /sendCode.path must be/);
    await writeFile(join(dir, 'http.json'), '{"apps": [{"id": "x", "url": "http://a.test", "key": "k"}]}');
    assert.match(loadSignInApps(join(dir, 'http.json')).problem ?? '', /url must be https/);
  });
});
