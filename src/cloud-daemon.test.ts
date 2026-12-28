/**
 * The Team tab's path through a REAL daemon and a REAL Supabase: sign up,
 * create a team, run a turn that consumes tokens, and read those tokens back
 * from the cloud's own report -- the path a member takes, end to end.
 *
 * Plus the owner-only gate, measured from a NON-loopback address: on
 * 127.0.0.1 every caller is the owner (auth.ts), so a test there could not
 * tell the owner from a colleague and would pass either way.
 *
 * Needs a local stack (`cd cloud && supabase start`) and
 * SENKA_CLOUD_TEST_URL / SENKA_CLOUD_TEST_KEY; skips and says so otherwise.
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';

import { Cloud } from './cloud.ts';
import { Daemon } from './daemon.ts';
import { KeyStore } from './keys.ts';
import { OWNER_TEST_TOKEN, ownerFetch } from './test-fixtures/owner-http.ts';
import { Store } from './state.ts';
import { invite } from './people.ts';
import type { Provider, Turn } from './providers.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const skip = URL_ !== '' && KEY !== '' ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function lanAddress(): string | null {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

it('a priced turn reaches the team report', { skip }, async () => {
  process.env['SENKA_CLOUD_URL'] = URL_;
  process.env['SENKA_CLOUD_KEY'] = KEY;
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cloud-daemon-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-cloud-work-'));
  roots.push(stateRoot, work);

  const spender: Provider = {
    id: 'deepseek',
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: 'done', toolCalls: [], stop: 'end', model: 'deepseek-v4-pro', usage: { inputTokens: 1234, outputTokens: 56 } };
    },
  };
  // The account is signed up where the daemon reads it, before it starts: no route
  // signs anyone in by password since 2026-12-28 (the app account is the one way in).
  const account = new Cloud({ stateRoot, secrets: new KeyStore(stateRoot, 'keys-cloud.enc.json') });
  await account.load();
  await account.signUp(`d-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  account.stop();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [spender], system: 'test system', token: OWNER_TEST_TOKEN });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const api = async (path: string, init?: { method?: string; body?: unknown }) => {
    const r = await ownerFetch(`${base}${path}`, {
      method: init?.method ?? 'GET',
      headers: { 'content-type': 'application/json' },
      ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };

  try {
    const first = await api('/api/cloud');
    assert.equal((first.body['cloud'] as { configured: boolean }).configured, true);
    assert.equal((first.body['cloud'] as { signedIn: boolean }).signedIn, true);

    const team = await api('/api/cloud/team', { method: 'POST', body: { name: 'Daemon team', displayName: 'Tester' } });
    assert.equal(team.status, 200, JSON.stringify(team.body));
    assert.equal((team.body['cloud'] as { reporting: boolean }).reporting, true);

    // The sign-in never reaches the browser: the status carries no token.
    assert.doesNotMatch(JSON.stringify(team.body), /eyJ[\w-]+\.[\w-]+\./);

    const id = await new Store(stateRoot).create('cloud', work, []);
    const sent = await fetch(`${base}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'spend something' }),
    });
    assert.equal(sent.status, 200);

    // Read back from the CLOUD, not from the outbox: the question is whether the
    // turn arrived, not whether it was queued.
    const deadline = Date.now() + 15_000;
    let tokens = 0;
    while (Date.now() < deadline && tokens === 0) {
      await new Promise((r) => setTimeout(r, 300));
      const u = await api('/api/cloud/usage?days=1');
      for (const row of (u.body['rows'] as { input_tokens: number }[] | undefined) ?? []) tokens += Number(row.input_tokens);
    }
    assert.equal(tokens, 1234);
  } finally {
    await close();
    delete process.env['SENKA_CLOUD_URL'];
    delete process.env['SENKA_CLOUD_KEY'];
  }
});

it('a colleague with their own token cannot touch this Senka’s team account', { skip: skip || (lanAddress() === null ? 'no non-loopback IPv4 address on this machine' : false) }, async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cloud-gate-'));
  roots.push(stateRoot);
  const colleague = await invite(stateRoot, 'Colleague');
  const host = lanAddress()!;
  const daemon = new Daemon({ port: 0, bind: host, stateRoot, token: `shared-${randomUUID()}`, providers: [], system: 'test system' });
  const { port, close } = await daemon.start();
  try {
    for (const [method, path] of [['GET', '/api/cloud'], ['POST', '/api/cloud/sign-out'], ['GET', '/api/cloud/usage']] as const) {
      const r = await fetch(`http://${host}:${port}${path}`, { method, headers: { authorization: `Bearer ${colleague}` } });
      assert.equal(r.status, 403, `${method} ${path} answered a colleague with ${r.status}`);
    }
    // And with no token at all, not even from a known address.
    const anon = await fetch(`http://${host}:${port}/api/cloud`);
    assert.equal(anon.status, 401);
  } finally {
    await close();
  }
});

it('Settings -> Cloud "Where Senka runs": the hub is named by host, never with its token', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cloud-machines-'));
  roots.push(stateRoot);
  const token = `hub-secret-${randomUUID()}`;
  process.env['SENKA_HUB_URL'] = 'http://127.0.0.1:7799/';
  process.env['SENKA_HUB_TOKEN'] = token;
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test system' });
  const { port, close } = await daemon.start();
  try {
    const plain = (await (await fetch(`http://127.0.0.1:${port}/api/cloud`)).json()) as Record<string, unknown>;
    assert.equal(plain['machines'], undefined, 'only ?machines=1 pays for the board read');
    const r = await fetch(`http://127.0.0.1:${port}/api/cloud?machines=1`);
    const text = await r.text();
    assert.equal(r.status, 200, text);
    assert.equal(text.includes(token), false);
    const m = (JSON.parse(text) as { machines: { hub: unknown; workers: unknown } }).machines;
    assert.deepEqual(m.hub, { host: '127.0.0.1:7799' });
    // Signed out: no board read, and nothing invented in its place.
    assert.equal(m.workers, null);
  } finally {
    await close();
    delete process.env['SENKA_HUB_URL'];
    delete process.env['SENKA_HUB_TOKEN'];
  }
});
