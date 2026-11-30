/**
 * Two doors, one account -- against a REAL Supabase: real Auth (codes, links,
 * the admin API), and the app-sign-in function served by the real Edge
 * runtime. The "app" is the same local project, so its accounts and the
 * cloud's are the same users: that is enough to prove the whole path (the
 * app's session checked at the app, a user ensured, a link minted, the link
 * exchanged for this cloud's session) without a second stack.
 *
 * Setup:
 *   cd cloud && supabase start
 *   an env file with  SIGN_IN_APPS={"stvorio":{"url":"http://127.0.0.1:55621","key":"<anon key>"}}
 *     (the function runs in a container: the URL in it must be one the
 *      container reaches -- http://host.docker.internal:55621 on Docker Desktop
 *      -- and it is the URL the Senka side uses too)
 *   supabase functions serve app-sign-in --env-file <file> --no-verify-jwt
 *
 *   SENKA_CLOUD_TEST_URL, SENKA_CLOUD_TEST_KEY   the local stack
 *   SENKA_CLOUD_TEST_SERVICE_KEY                 its service role key (local,
 *     for minting codes without an email -- the local stack sends 2 per hour)
 *   SENKA_SIGNIN_TEST_APP_URL                    the URL SIGN_IN_APPS names
 *   SENKA_CLOUD_TEST_INBUCKET                    optional: the mail catcher
 *     (http://127.0.0.1:55624); when set, ONE real "email me a code" is sent
 *     and its link, read from the caught mail, signs in
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, type SecretBox, type SignInApp } from './cloud.ts';

const env = (n: string): string => process.env[n] ?? '';
const URL_ = env('SENKA_CLOUD_TEST_URL');
const KEY = env('SENKA_CLOUD_TEST_KEY');
const SERVICE = env('SENKA_CLOUD_TEST_SERVICE_KEY');
const APP_URL = env('SENKA_SIGNIN_TEST_APP_URL');
const INBUCKET = env('SENKA_CLOUD_TEST_INBUCKET');
const ready = URL_ !== '' && KEY !== '' && SERVICE !== '' && APP_URL !== '';
const skip = ready ? false : 'set SENKA_CLOUD_TEST_URL/KEY/SERVICE_KEY and SENKA_SIGNIN_TEST_APP_URL, with app-sign-in served';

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
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A 6-digit email code for this address, minted by the admin API (no email sent). */
async function codeFor(base: string, email: string): Promise<string> {
  const r = await fetch(`${base}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'magiclink', email }),
  });
  const b = (await r.json()) as Record<string, unknown>;
  const props = (b['properties'] ?? b) as Record<string, unknown>;
  assert.equal(r.status, 200, JSON.stringify(b).slice(0, 200));
  assert.equal(typeof props['email_otp'], 'string');
  return props['email_otp'] as string;
}

async function makeUser(email: string): Promise<void> {
  const r = await fetch(`${URL_}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email, email_confirm: true }),
  });
  assert.ok(r.status === 200 || r.status === 201, `admin create user: ${r.status}`);
}

describe('two doors, one account, against a real Supabase', { skip }, () => {
  const app: SignInApp = { id: 'stvorio', label: 'Stvorio', url: APP_URL || 'http://127.0.0.1:1', key: KEY || 'x' };

  async function cloud(): Promise<{ c: Cloud; box: MemoryBox }> {
    const root = await mkdtemp(join(tmpdir(), 'senka-signin-live-'));
    roots.push(root);
    const box = new MemoryBox();
    const c = new Cloud({ stateRoot: root, secrets: box, env: { SENKA_CLOUD_URL: URL_, SENKA_CLOUD_KEY: KEY }, apps: [app] });
    await c.load();
    return { c, box };
  }

  it('email code, then the app door: the same user and the same team', async () => {
    const email = `owner-${randomUUID().slice(0, 8)}@senka.test`;
    await makeUser(email);
    const { c } = await cloud();

    await c.signInWithCode(email, await codeFor(URL_, email));
    const me = c.status()['userId'];
    assert.equal(typeof me, 'string');
    const teamId = await c.createTeam(`T ${randomUUID().slice(0, 6)}`, 'Owner');
    assert.equal(c.status()['teamId'], teamId);
    await c.signOut();
    assert.equal(c.status()['teamId'], null);

    // The app door: the code is checked AT THE APP, the served function vouches.
    await c.signInWithApp(app, email.toUpperCase(), await codeFor(APP_URL, email));
    assert.equal(c.status()['userId'], me, 'the app door opened the same Senka Cloud user');
    assert.equal(c.status()['teamId'], teamId, 'and its team came back with it');
    const teams = await c.teams();
    assert.deepEqual(teams.map((t) => [t.id, t.role]), [[teamId, 'owner']]);
    c.stop();
  });

  it('the function refuses a token the app does not accept', async () => {
    const r = await fetch(`${URL_}/functions/v1/app-sign-in`, {
      method: 'POST',
      headers: { apikey: KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'stvorio', access_token: 'not-a-token' }),
    });
    assert.equal(r.status, 401, await r.text());
  });

  it('the function refuses an app it does not list', async () => {
    const r = await fetch(`${URL_}/functions/v1/app-sign-in`, {
      method: 'POST',
      headers: { apikey: KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ app: 'acme', access_token: 'x' }),
    });
    assert.equal(r.status, 400);
  });

  it('a real "email me a code": the link from the caught mail signs in', { skip: INBUCKET === '' ? 'SENKA_CLOUD_TEST_INBUCKET not set' : false }, async () => {
    const email = `mail-${randomUUID().slice(0, 8)}@senka.test`;
    const { c } = await cloud();
    await c.sendSignInCode(email);
    let link = '';
    for (let i = 0; i < 40 && link === ''; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const list = (await (await fetch(`${INBUCKET}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`)).json()) as { messages?: { ID: string }[] };
      const id = list.messages?.[0]?.ID;
      if (id === undefined) continue;
      const msg = (await (await fetch(`${INBUCKET}/api/v1/message/${id}`)).json()) as { Text?: string; HTML?: string };
      const m = /https?:\/\/[^\s"'<>]+\/auth\/v1\/verify\?[^\s"'<>]+/.exec(`${msg.Text ?? ''} ${msg.HTML ?? ''}`);
      if (m !== null) link = m[0].replace(/&amp;/g, '&');
    }
    assert.notEqual(link, '', 'the sign-in email arrived with a link');
    await c.signInWithCode(email, link);
    assert.equal(c.status()['email'], email);
    c.stop();
  });
});
