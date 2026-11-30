/**
 * A colleague in the owner's Stvorio team, end to end (owner, 2026-10-24: "on
 * se uloguje sa svojim stvorio mejlom ... ja ga automatski vidim u timu"):
 * through REAL daemons (the routes Settings -> Team calls), the REAL
 * app-sign-in function served by the Edge runtime, a REAL Senka Cloud
 * (local stack: Auth, PostgREST, RLS) and a REAL hub asking that cloud.
 *
 * Only Stvorio is stood in for, by a small server below that answers exactly
 * what Stvorio PROD answers (measured 2026-10-24): /auth/v1/verify and
 * /auth/v1/user for its accounts, 404 for rpc/my_team_owner_emails (not
 * deployed there), and team_members rows as its RLS shows them to the member
 * (user_id = the caller), filtered by status and embedded teams(owner_id).
 *
 * Setup:
 *   cd cloud && supabase start
 *   env file:  SIGN_IN_APPS={"stvorio":{"url":"http://host.docker.internal:55691","key":"stvorio-test"}}
 *   supabase functions serve app-sign-in --env-file <file> --no-verify-jwt
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621  SENKA_CLOUD_TEST_KEY=<anon key>
 *   SENKA_STVORIO_TEST_PORT=55691   (the port SIGN_IN_APPS names)
 * Without them every test here SKIPS and says so.
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';

import type { SignInApp } from './cloud.ts';
import { Daemon } from './daemon.ts';
import { startHub } from './hub.ts';
import { HubError, hubTarget, startHubRun } from './hub-client.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const PORT = Number(process.env['SENKA_STVORIO_TEST_PORT'] ?? '');
const skip = URL_ !== '' && KEY !== '' && PORT > 0 ? false : 'set SENKA_CLOUD_TEST_URL/KEY and SENKA_STVORIO_TEST_PORT, with app-sign-in served';
const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'fake-claude-live.mjs');
const TOOLS = [{ name: 'read', description: 'Read a file', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }];
const APP: SignInApp = { id: 'stvorio', label: 'Stvorio', url: `http://127.0.0.1:${PORT}`, key: 'stvorio-test' };

// --- the stand-in for Stvorio ----------------------------------------------
interface StvorioUser { id: string; email: string }
interface StvorioMembership { user_id: string; team_id: string; owner_id: string; invited_by: string; status: string }
const users = new Map<string, StvorioUser>(); // by email
const memberships: StvorioMembership[] = [];
const CODE = '424242';

function stvorioUser(email: string): StvorioUser {
  const u = { id: randomUUID(), email };
  users.set(email, u);
  return u;
}

function serveStvorio(): Server {
  return createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const u = new URL(req.url ?? '/', 'http://x');
      const bearer = (req.headers['authorization'] ?? '').replace(/^Bearer /, '');
      const caller = [...users.values()].find((x) => `tok-${x.id}` === bearer);
      if (u.pathname === '/auth/v1/verify') {
        const b = JSON.parse(raw || '{}') as { email?: string; token?: string };
        const who = users.get(String(b.email).toLowerCase());
        if (who === undefined || b.token !== CODE) return send(403, { msg: 'Token has expired or is invalid' });
        return send(200, { access_token: `tok-${who.id}`, refresh_token: 'r', user: { id: who.id } });
      }
      if (u.pathname === '/auth/v1/logout') return send(204, {});
      if (caller === undefined) return send(401, { msg: 'invalid JWT' });
      if (u.pathname === '/auth/v1/user') return send(200, { id: caller.id, email: caller.email, email_confirmed_at: '2026-10-01T00:00:00Z' });
      // Not deployed at Stvorio PROD (measured 2026-10-24): PostgREST's 404.
      if (u.pathname === '/rest/v1/rpc/my_team_owner_emails') return send(404, { code: 'PGRST202', message: 'Could not find the function' });
      if (u.pathname === '/rest/v1/team_members') {
        // Stvorio's RLS shows a member their own rows; the function filters by status.
        const status = (u.searchParams.get('status') ?? '').replace(/^eq\./, '');
        const rows = memberships
          .filter((m) => m.user_id === caller.id && (status === '' || m.status === status))
          .map((m) => ({ invited_by: m.invited_by, teams: { owner_id: m.owner_id } }));
        return send(200, rows);
      }
      return send(404, { message: `stand-in has no ${u.pathname}` });
    });
  });
}

// --- real daemons ----------------------------------------------------------
interface Senka { port: number; close: () => Promise<void>; token: () => Promise<string> }
const roots: string[] = [];
const senkas: Senka[] = [];

async function senka(): Promise<Senka> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-stvjoin-'));
  roots.push(stateRoot);
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system', signInApps: [APP] });
  const { port, close } = await daemon.start();
  // The member's own Cloud sign-in, as the hub sees it from their Senka.
  const cloud = (daemon as unknown as { cloud: { accessToken(): Promise<string> } }).cloud;
  const s = { port, close, token: () => cloud.accessToken() };
  senkas.push(s);
  return s;
}

async function api(s: Senka, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(`http://127.0.0.1:${s.port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

/** Sign in on this Senka with the Stvorio door, exactly as the Team tab does. */
async function stvorioSignIn(s: Senka, email: string): Promise<void> {
  const r = await api(s, '/api/cloud/app/verify', { app: 'stvorio', email, code: CODE });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

/** What web/settings-ui.js draw() decides: null -> drawNoTeam() (the invite-code prompt). */
async function teamTheUiDraws(s: Senka): Promise<{ id: string; role: string } | null> {
  const r = await api(s, '/api/cloud');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const teams = r.body['teams'] as { id: string; role: string }[] | null;
  assert.ok(Array.isArray(teams), `teams could not be read: ${String(r.body['teamsError'])}`);
  const cloud = r.body['cloud'] as { teamId: string | null; signedIn: boolean };
  assert.equal(cloud.signedIn, true);
  return teams.find((t) => t.id === cloud.teamId) ?? null;
}

describe("a colleague in the owner's Stvorio team joins the Senka team on Stvorio sign-in, end to end", { skip }, () => {
  let stvorio: Server;
  const tag = randomUUID().slice(0, 8);
  const ownerEmail = `owner-${tag}@senka.test`;
  const colleagueEmail = `colleague-${tag}@senka.test`;
  let owner: Senka;
  let team = '';

  before(async () => {
    process.env['SENKA_CLOUD_URL'] = URL_;
    process.env['SENKA_CLOUD_KEY'] = KEY;
    stvorio = serveStvorio();
    await new Promise<void>((ok) => stvorio.listen(PORT, '0.0.0.0', ok));
    // The owner has used Stvorio with Senka before (as on PROD since 2026-10-24) and owns a Senka team.
    const o = stvorioUser(ownerEmail);
    const c = stvorioUser(colleagueEmail);
    memberships.push({ user_id: c.id, team_id: 'stv-team-1', owner_id: o.id, invited_by: o.id, status: 'accepted' });
    owner = await senka();
    await stvorioSignIn(owner, ownerEmail);
    const t = await api(owner, '/api/cloud/team', { name: `DIG ${tag}`, displayName: 'Owner' });
    assert.equal(t.status, 200, JSON.stringify(t.body));
    team = String(t.body['teamId']);
  });

  after(async () => {
    for (const s of senkas) await s.close();
    await new Promise<void>((ok) => stvorio?.close(() => ok()));
    for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    delete process.env['SENKA_CLOUD_URL'];
    delete process.env['SENKA_CLOUD_KEY'];
  });

  let colleague: Senka;
  let colleagueId = '';

  it('the colleague signs in with Stvorio on a fresh Senka: on the team as a member, and the Team tab draws the team, not the code prompt', async () => {
    // The served function's own answer to the colleague's Stvorio token (what signInWithApp posts).
    const fn = await fetch(`${URL_}/functions/v1/app-sign-in`, {
      method: 'POST',
      headers: { apikey: KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'stvorio', access_token: `tok-${users.get(colleagueEmail)!.id}` }),
    });
    const fb = (await fn.json()) as Record<string, unknown>;
    assert.equal(fn.status, 200, JSON.stringify(fb));
    assert.deepEqual([fb['joined_teams'], fb['team_error']], [[team], undefined], JSON.stringify(fb));
    colleague = await senka();
    assert.equal(colleague !== undefined, true);
    await stvorioSignIn(colleague, colleagueEmail);
    const drawn = await teamTheUiDraws(colleague);
    assert.deepEqual(drawn && [drawn.id, drawn.role], [team, 'member'], 'the UI would have drawn drawNoTeam (invite code)');
    const st = await api(colleague, '/api/cloud');
    colleagueId = String((st.body['cloud'] as { userId: string }).userId);
    assert.equal(st.body['error'] ?? null, null);
  });

  it("the owner's Settings -> Team lists the colleague, a member with no server access", async () => {
    const roster = await api(owner, '/api/cloud/members');
    assert.equal(roster.status, 200, JSON.stringify(roster.body));
    const row = (roster.body['members'] as { userId?: string; email?: string; role: string }[]).find((m) => m.email === colleagueEmail);
    assert.equal(row?.role, 'member', JSON.stringify(roster.body['members']));
    const pol = await api(owner, '/api/cloud/hub/policies');
    assert.equal(pol.status, 200, JSON.stringify(pol.body));
    assert.equal(pol.body['canEdit'], true);
    const mine = (pol.body['policies'] as Record<string, unknown>[]).find((p) => p['userId'] === colleagueId || p['user_id'] === colleagueId);
    assert.equal(mine?.['serverAccess'] ?? mine?.['server_access'], 'none', JSON.stringify(pol.body['policies']));
  });

  it("the member's Senka finds the team's server through Senka Cloud: refused before the owner ticks a model, runs after; what was not ticked stays refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-stvjoin-hub-'));
    roots.push(dir);
    const config = join(dir, 'hub.json');
    await writeFile(config, JSON.stringify({ people: [], cloud: { url: URL_, key: KEY, team } }));
    await writeFile(join(dir, 'plans.json'), JSON.stringify([{ messages: [], text: 'x' }, { messages: [], text: 'x' }]));
    await writeFile(join(dir, 'log.jsonl'), '');
    const hub = await startHub({
      port: 0,
      host: '127.0.0.1',
      configFile: config,
      env: { ...process.env, SENKA_FAKE_CLI_JS: FAKE, FAKE_LIVE_LOG: join(dir, 'log.jsonl'), FAKE_LIVE_PLANS: join(dir, 'plans.json') },
      log: () => undefined,
    });
    // The member's side never names the hub: it is the provider code's own resolver (hub-client.ts hubTarget, as cli-provider.ts calls it).
    const run = async (model: string): Promise<number> => {
      const target = hubTarget(() => null);
      assert.ok(target !== null, "the member's Senka knows no team server");
      assert.equal(target.token, await colleague.token(), "the member's own Cloud sign-in, not a hub token");
      try {
        const child = await startHubRun(target, { mode: 'live', model, system: 's', tools: TOOLS });
        // Ended and waited for, so no poll outlives the hub.
        const closed = new Promise((ok) => child.once('close', ok));
        await child.stop();
        await closed;
        return 200;
      } catch (e) {
        if (e instanceof HubError) return e.status;
        throw e;
      }
    };
    try {
      assert.equal(hubTarget(() => null), null, 'no team server before the owner sets one: the member uses their own accounts');
      // A member cannot set the address; the owner types it once in Settings -> Team.
      const byMember = await api(colleague, '/api/cloud/hub/url', { url: `http://127.0.0.1:${hub.port}` });
      assert.equal(byMember.status, 403, JSON.stringify(byMember.body));
      const set = await api(owner, '/api/cloud/hub/url', { url: `http://127.0.0.1:${hub.port}/` });
      assert.equal(set.status, 200, JSON.stringify(set.body));
      // The member's Team tab (or the minute timer) reads it from the cloud.
      const seen = await api(colleague, '/api/cloud/hub/policies');
      assert.equal(seen.body['hubUrl'], `http://127.0.0.1:${hub.port}`, JSON.stringify(seen.body));
      assert.equal((seen.body['mine'] as { serverAccess: string }).serverAccess, 'none');

      assert.equal(await run('claude-sonnet-5-5'), 403, 'before approval');
      const self = await api(colleague, '/api/cloud/hub/policies', { userId: colleagueId, access: 'seats', models: ['claude-sonnet-5-5'] });
      assert.equal(self.status, 403, JSON.stringify(self.body));
      // The owner ticks Sonnet; their Senka tells the same hub (its address also came from the cloud).
      const ticked = await api(owner, '/api/cloud/hub/policies', { userId: colleagueId, access: 'seats', models: ['claude-sonnet-5-5'] });
      assert.deepEqual([ticked.status, ticked.body['notified']], [200, true], JSON.stringify(ticked.body));
      assert.equal(await run('claude-sonnet-5-5'), 200, 'after approval');
      assert.equal(await run('claude-opus-5-5'), 403, 'only what the owner ticked');
    } finally {
      await hub.close();
    }
  });

  it('not a member: a pending invite, a row the owner did not write, or another owner\'s team -- no team, the code prompt stays', async () => {
    const o = users.get(ownerEmail)!;
    const other = stvorioUser(`other-owner-${tag}@senka.test`);
    const cases: [string, (id: string) => StvorioMembership][] = [
      ['pending', (id) => ({ user_id: id, team_id: 'stv-team-1', owner_id: o.id, invited_by: o.id, status: 'pending' })],
      ['self-written', (id) => ({ user_id: id, team_id: 'stv-team-1', owner_id: o.id, invited_by: id, status: 'accepted' })],
      ['other-team', (id) => ({ user_id: id, team_id: 'stv-team-2', owner_id: other.id, invited_by: other.id, status: 'accepted' })],
    ];
    for (const [name, row] of cases) {
      const email = `${name}-${tag}@senka.test`;
      const who = stvorioUser(email);
      memberships.push(row(who.id));
      const fn = await fetch(`${URL_}/functions/v1/app-sign-in`, {
        method: 'POST',
        headers: { apikey: KEY, 'content-type': 'application/json' },
        body: JSON.stringify({ app: 'stvorio', access_token: `tok-${who.id}` }),
      });
      const fb = (await fn.json()) as Record<string, unknown>;
      assert.deepEqual([fn.status, fb['joined_teams'], fb['team_error']], [200, [], undefined], `${name}: ${JSON.stringify(fb)}`);
      const s = await senka();
      await stvorioSignIn(s, email);
      assert.equal(await teamTheUiDraws(s), null, `${name}: must get drawNoTeam (invite code)`);
    }
    const roster = await api(owner, '/api/cloud/members');
    assert.deepEqual(
      (roster.body['members'] as { email?: string }[]).map((m) => m.email).sort(),
      [colleagueEmail, ownerEmail].sort(),
      'nobody else joined the team',
    );
  });
});
