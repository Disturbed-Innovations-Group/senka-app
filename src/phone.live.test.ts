/**
 * Senka on the phone with two REAL accounts: real Auth, real team and membership rules (RLS), the
 * real app-sign-in function, a real hub and two real daemons (docs/TELEFON.md). What a stand-in
 * cloud cannot show is here: that a member taken off the team by the database is out, and how fast.
 *
 * Setup as in cloud-sign-in.live.test.ts: SENKA_CLOUD_TEST_URL / _KEY / _SERVICE_KEY, with
 * app-sign-in served (its app is the same local project). Without them it SKIPS and says so.
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';

import { Cloud } from './cloud.ts';
import { Daemon } from './daemon.ts';
import { startHub } from './hub.ts';
import { KeyStore } from './keys.ts';
import type { Provider } from './providers.ts';
import { Store } from './state.ts';
import { OWNER_TEST_TOKEN, ownerFetch } from './test-fixtures/owner-http.ts';
import { everyEntry, Phone, until } from './test-fixtures/phone.ts';

const env = (n: string): string => process.env[n] ?? '';
const URL_ = env('SENKA_CLOUD_TEST_URL');
const KEY = env('SENKA_CLOUD_TEST_KEY');
const SERVICE = env('SENKA_CLOUD_TEST_SERVICE_KEY');
const skip = URL_ !== '' && KEY !== '' && SERVICE !== '' ? false : 'set SENKA_CLOUD_TEST_URL/KEY/SERVICE_KEY, with app-sign-in served';
const ORIGIN = 'https://senka.phone.test';
const provider: Provider = { id: 'fixture', capabilities: [], send: async () => ({ text: 'ok', toolCalls: [], stop: 'end' }) };

const ends: (() => Promise<unknown>)[] = [];
after(async () => {
  for (const end of ends.reverse()) await end();
});

async function temp(tag: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `senka-phone-live-${tag}-`));
  ends.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

/** The code the app would email, minted by the local project's admin API (no email sent). */
async function codeFor(email: string): Promise<string> {
  const r = await fetch(`${URL_}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'magiclink', email }),
  });
  const b = (await r.json()) as { email_otp?: string; properties?: { email_otp?: string } };
  const otp = b.properties?.email_otp ?? b.email_otp;
  assert.ok(typeof otp === 'string', `generate_link: ${r.status}`);
  return otp;
}

it('two real accounts: the owner’s unshared session stays closed, a shared one opens, and a removed member is out within a minute', { skip }, async (t) => {
  process.env['SENKA_CLOUD_URL'] = URL_;
  process.env['SENKA_CLOUD_KEY'] = KEY;
  const row = (what: string, got: string): void => t.diagnostic(`${what}: ${got}`);

  const account = async (tag: string) => {
    const stateRoot = await temp(tag);
    const cloud = new Cloud({ stateRoot, secrets: new KeyStore(stateRoot, 'keys-cloud.enc.json') });
    await cloud.load();
    const email = `${tag}-${randomUUID().slice(0, 8)}@senka.test`;
    await cloud.signUp(email, 'correct horse battery staple 9');
    ends.push(async () => cloud.stop());
    return { stateRoot, cloud, email, id: String(cloud.status()['userId']) };
  };
  const vlasnik = await account('vlasnik');
  const boris = await account('boris');
  const team = await vlasnik.cloud.createTeam('Telefon', 'Vlasnik');
  await boris.cloud.joinTeam(await vlasnik.cloud.invite('member'), 'Boris');

  // The hub as the server runs it: its own config, the public sign-in list beside it, and the phones' address named.
  const hubDir = await temp('hub');
  await writeFile(join(hubDir, 'hub.json'), JSON.stringify({ cloud: { url: URL_, key: KEY, team } }));
  await writeFile(join(hubDir, 'sign-in.json'), JSON.stringify({ apps: [{ id: 'stvorio', label: 'Stvorio', url: URL_, key: KEY }] }));
  const lines: string[] = [];
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: join(hubDir, 'hub.json'), env: { ...process.env, HUB_PHONE_ORIGIN: ORIGIN }, log: (l) => lines.push(l) });
  ends.push(() => hub.close());
  assert.ok(lines.includes(`hub: phones open ${ORIGIN}`), lines.join(' | '));
  await vlasnik.cloud.setTeamHub(`http://127.0.0.1:${hub.port}`);

  const pc = async (who: Awaited<ReturnType<typeof account>>) => {
    who.cloud.stop();
    const daemon = await new Daemon({ port: 0, stateRoot: who.stateRoot, providers: [provider], system: 't', token: OWNER_TEST_TOKEN }).start();
    ends.push(() => daemon.close());
    const api = async (path: string, body?: unknown) => {
      const r = await ownerFetch(`http://127.0.0.1:${daemon.port}${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return (await r.json()) as Record<string, unknown>;
    };
    assert.equal((await api('/api/phone'))['on'], false, 'off until the person turns it on');
    await api('/api/phone', { on: true });
    await until(`${who.email} connected`, () => api('/api/phone'), (s) => s['connected'] === true, 30_000);
    return { api, store: new Store(who.stateRoot) };
  };
  const his = await pc(vlasnik);
  const theirs = await pc(boris);
  const secret = `jorgovan${randomUUID().slice(0, 8)}`;
  const at = new Date().toISOString();
  const unshared = await his.store.create(`Nepodeljena ${secret}`, '', []);
  await his.store.append(unshared, { t: 'user', at, text: `samo za vlasnika ${secret}`, by: 'owner' });
  const shared = await his.store.create('Podeljena', '', []);
  await his.store.append(shared, { t: 'user', at, text: 'ovo je za Borisa', by: 'owner' });

  const phone = new Phone({ port: hub.port, origin: ORIGIN });
  const entries = await everyEntry();
  const allRefused = async (what: string): Promise<void> => {
    const got = new Map<number, number>();
    for (const path of entries) {
      const r = await phone.ask('GET', path);
      got.set(r.status, (got.get(r.status) ?? 0) + 1);
      assert.equal(r.status, 401, `${path}: ${r.status}`);
    }
    row(what, [...got].map(([s, n]) => `${n} × ${s}`).join(', '));
  };
  await allRefused('no sign-in, every address in turn');

  const signIn = await phone.ask('POST', '/phone/sign-in', { email: boris.email, code: await codeFor(boris.email) });
  assert.equal(signIn.status, 200, signIn.text);
  await allRefused('signed in, phone not approved, every address in turn');

  const code = (await theirs.api('/api/phone/code', {})) as { url: string };
  const [computer, digits] = new URL(code.url).hash.slice(1).split('.');
  assert.equal((await phone.ask('POST', '/phone/approve', { computer, code: digits, name: 'iPhone' })).status, 200);
  assert.equal((await phone.ask('GET', '/api/status')).status, 200);

  // The owner's unshared session, every way a member can ask for it.
  const list = await phone.ask('GET', '/api/status');
  assert.ok(!list.text.includes(unshared) && !list.text.includes(secret));
  row('list', `${list.status}, the owner's session is not in it`);
  const search = await phone.ask('GET', `/api/sessions/search?q=${secret}`);
  assert.deepEqual((JSON.parse(search.text) as { sessions: unknown[] }).sessions, []);
  row('search', `${search.status}, 0 found`);
  for (const path of [`/api/session/${unshared}`, `/api/session/${unshared}/send`]) {
    const r = await phone.ask(path.endsWith('send') ? 'POST' : 'GET', path, path.endsWith('send') ? { text: 'x' } : undefined);
    assert.ok(r.status >= 400 && r.text.includes('no such session'), r.text.slice(0, 300));
    row(`direct address ${path.replace(unshared, '<id>')}`, `${r.status}, no such session`);
  }
  assert.equal((await his.store.load(unshared))?.records.length, 2, 'nothing was written into it');

  // Shared with him: he sees it, on the same phone.
  const sent = await his.api('/api/cloud/shares', { sessionId: shared, toUser: boris.id, confirm: true });
  const shareId = String(sent['shareId']);
  const seen = await phone.ask('GET', `/api/cloud/shares/${shareId}`);
  assert.equal(seen.status, 200, seen.text.slice(0, 200));
  assert.ok(seen.text.includes('ovo je za Borisa'));
  const made = JSON.parse((await phone.ask('POST', `/api/cloud/shares/${shareId}/import`, {})).text) as { sessionId: string };
  const opened = await phone.ask('GET', `/api/session/${made.sessionId}`);
  assert.equal(opened.status, 200);
  row('a session shared with him', `${seen.status}, opened ${opened.status}`);

  // Taken off the team, with the timings the server really runs with.
  const removedAt = Date.now();
  await his.api('/api/cloud/members/remove', { userId: boris.id });
  await until('the removed member is out', async () => (await phone.ask('GET', '/api/version')).status, (s) => s !== 200, 75_000);
  const seconds = (Date.now() - removedAt) / 1000;
  row('removed member', `no access after ${seconds.toFixed(1)} s`);
  assert.ok(seconds <= 60, `${seconds} s`);
  const again = await phone.ask('POST', '/phone/sign-in', { email: boris.email, code: await codeFor(boris.email) });
  assert.equal(again.status, 403, again.text);
  row('removed member signs in again', String(again.status));

  const log = lines.join('\n');
  for (const word of [secret, boris.email, unshared, boris.id]) assert.ok(!log.includes(word), `the server's log holds ${word}`);
  row('the server’s log', `${lines.length} lines, no content, no email, no id`);
});
