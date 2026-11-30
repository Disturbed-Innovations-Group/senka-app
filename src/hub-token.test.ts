/**
 * A Senka Cloud token expires every hour; a run on the hub, and the daemon
 * itself, must outlive that without anyone signing in again.
 *
 * Measured 2026-10-26: a parked Claude run kept the token it started with, an
 * hour later every poll was refused ("your Senka Cloud sign-in has expired"),
 * and the router benched Claude for an hour while the person was signed in.
 */

import { strict as assert } from 'node:assert';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { HubError, startHubRun } from './hub-client.ts';
import type { HubTarget } from './hub-protocol.ts';

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(n: string): string | null {
    return this.map.get(n) ?? null;
  }
  async set(n: string, v: string): Promise<void> {
    this.map.set(n, v);
  }
  async delete(n: string): Promise<boolean> {
    return this.map.delete(n);
  }
  reason(): string | null {
    return null;
  }
}

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function until(cond: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const RUN_ID = '0b5d6a3e-1c2f-4a7b-9d8e-123456789abc';

/** A hub that accepts only `good()` and answers 401 "expired" to anything else. */
async function fakeHub(good: () => string, opts: { exitAfterPolls?: number; afterFirstPoll?: () => void } = {}) {
  const seen: { path: string; token: string }[] = [];
  let polls = 0;
  const server: Server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const token = (req.headers['authorization'] ?? '').replace(/^Bearer /, '');
      const path = (req.url ?? '').split('?')[0]!;
      seen.push({ path, token });
      const reply = (status: number, json: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (token !== good()) return reply(401, { error: 'your Senka Cloud sign-in has expired; sign in again' });
      if (path === '/hub/run') return reply(200, { id: RUN_ID });
      if (path.endsWith('/events')) {
        polls++;
        if (polls === 1) opts.afterFirstPoll?.();
        const exit = polls >= (opts.exitAfterPolls ?? 1);
        return reply(200, { events: exit ? [{ seq: 1, type: 'exit', code: 0 }] : [] });
      }
      return reply(200, {});
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, seen, close: () => new Promise<void>((ok) => server.close(() => ok())) };
}

const SPEC = { mode: 'plain', model: 'claude-opus-5-5', system: 's' } as const;

function exitOf(child: Awaited<ReturnType<typeof startHubRun>>): Promise<number | null> {
  child.stdout.resume();
  child.stderr.resume();
  return new Promise((ok) => child.once('close', (code: number | null) => ok(code)));
}

describe('a hub request with a Cloud token', () => {
  it('is sent with the token the sign-in holds NOW, renewed once after a 401', async () => {
    let current = 'A';
    const hub = await fakeHub(() => current);
    const refusedSeen: (string | undefined)[] = [];
    // A expired on the hub before this run started; the renewal hands out B.
    current = 'B';
    let held = 'A';
    const target: HubTarget = {
      url: hub.url,
      token: 'A',
      fresh: async (refused) => {
        refusedSeen.push(refused);
        if (refused === held) held = 'B';
        return held;
      },
    };
    try {
      const child = await startHubRun(target, SPEC as never);
      assert.equal(await exitOf(child), 0);
      const starts = hub.seen.filter((s) => s.path === '/hub/run');
      assert.deepEqual(starts.map((s) => s.token), ['A', 'B'], 'refused once, then sent once more with the renewed token');
      assert.deepEqual(refusedSeen.slice(0, 2), [undefined, 'A'], 'the refused token is named, so it is renewed rather than re-sent');
    } finally {
      await hub.close();
    }
  });

  it('keeps a long run alive when the token expires mid-run (a parked process)', async () => {
    let current = 'A';
    // The hour passes while the run waits: after the first poll the hub refuses A.
    const hub = await fakeHub(() => current, { exitAfterPolls: 2, afterFirstPoll: () => (current = 'B') });
    let held = 'A';
    const target: HubTarget = { url: hub.url, token: 'A', fresh: async (refused) => (refused === held ? (held = 'B') : held) };
    try {
      const child = await startHubRun(target, SPEC as never);
      let err = '';
      child.stderr.on('data', (d: Buffer) => (err += String(d)));
      assert.equal(await exitOf(child), 0, err);
      assert.doesNotMatch(err, /could not be reached|expired/, 'the run went on; nothing was lost');
      assert.ok(hub.seen.some((s) => s.path.endsWith('/events') && s.token === 'B'), 'polling carried on with the renewed token');
    } finally {
      await hub.close();
    }
  });

  it('ends a run at once, as a sign-in problem, when the sign-in is gone mid-run -- not 90 s later as a lost connection', async () => {
    let current = 'A';
    const hub = await fakeHub(() => current, { exitAfterPolls: 99, afterFirstPoll: () => (current = 'nobody') });
    let signedIn = true;
    const target: HubTarget = { url: hub.url, token: 'A', fresh: async (refused) => (refused !== undefined ? ((signedIn = false), null) : signedIn ? 'A' : null) };
    try {
      const child = await startHubRun(target, SPEC as never);
      let err = '';
      child.stderr.on('data', (d: Buffer) => (err += String(d)));
      const started = Date.now();
      await exitOf(child);
      assert.ok(Date.now() - started < 10_000, `ended in ${Date.now() - started} ms`);
      assert.match(err, /sign-in expired and could not be renewed/);
      assert.doesNotMatch(err, /could not be reached for/);
    } finally {
      await hub.close();
    }
  });

  it('fails as a sign-in problem when the renewed token is refused too', async () => {
    const hub = await fakeHub(() => 'never');
    let n = 0;
    const target: HubTarget = { url: hub.url, token: 'A', fresh: async () => `T${n++}` };
    try {
      await assert.rejects(startHubRun(target, SPEC as never), (e: unknown) => e instanceof HubError && e.status === 401 && e.cloudSignIn, 'tagged: it was the Cloud sign-in that was refused');
      assert.equal(hub.seen.length, 2, 'one renewal, one retry -- never a loop');
    } finally {
      await hub.close();
    }
  });

  it('sends nothing once the sign-in is gone', async () => {
    const hub = await fakeHub(() => 'A');
    try {
      await assert.rejects(startHubRun({ url: hub.url, token: 'A', fresh: async () => null }, SPEC as never), (e: unknown) => e instanceof HubError && e.status === 401);
      assert.equal(hub.seen.length, 0);
    } finally {
      await hub.close();
    }
  });

  it('a token typed by hand (no renewal) is sent as typed, and a 401 is not retried', async () => {
    const hub = await fakeHub(() => 'other');
    try {
      await assert.rejects(startHubRun({ url: hub.url, token: 'typed' }, SPEC as never), (e: unknown) => e instanceof HubError && e.status === 401 && !e.cloudSignIn);
      assert.deepEqual(hub.seen.map((s) => s.token), ['typed']);
    } finally {
      await hub.close();
    }
  });
});

describe('the Cloud sign-in with nobody calling', () => {
  it('is renewed by the minute loop before it expires, with nothing queued to send', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'senka-hub-token-'));
    roots.push(root);
    let clock = Date.parse('2026-10-26T12:00:00Z');
    let issued = 0;
    const refreshes: string[] = [];
    const stub = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (u.pathname === '/auth/v1/token') {
        if (u.search.includes('refresh_token')) refreshes.push(String(init?.body));
        issued++;
        return json(200, { access_token: `at${issued}`, refresh_token: `rt${issued}`, expires_in: 3600, user: { id: 'u1', email: 'me@senka.test' } });
      }
      if (u.pathname === '/rest/v1/rpc/my_teams') return json(200, [{ team_id: '11111111-2222-3333-4444-555555555555', name: 'T', role: 'owner', members: 1 }]);
      if (u.pathname === '/rest/v1/rpc/team_hub') return json(200, 'http://127.0.0.1:9');
      return json(200, []);
    }) as typeof fetch;
    const cloud = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {}, fetch: stub, now: () => clock });
    await cloud.load();
    await cloud.setConfig('http://127.0.0.1:9', 'publishable');
    await cloud.signIn('me@senka.test', 'pw');
    t.mock.timers.enable({ apis: ['setInterval'] });
    try {
      cloud.startFlushing();
      // Settled before the clock moves: a tick landing on an in-flight load would share it, not renew.
      await cloud.loadTeamHub();
      assert.equal(refreshes.length, 0, 'a fresh sign-in is not renewed');
      assert.equal(cloud.hubTarget()?.token, 'at1');

      // 59 minutes and change later, no turn, no hub request, nothing in the outbox.
      clock += (3600 - 30) * 1000;
      t.mock.timers.tick(60_000);
      await until(() => refreshes.length === 1, 2_000, 'the keep-alive renewal');
      await until(() => cloud.hubTarget()?.token === 'at2', 2_000, 'the renewed token');
      assert.equal(refreshes.length, 1, 'renewed once, not once per caller');

      // The hub refuses that freshly renewed token anyway (another project, its
      // clock): renewing again cannot help, and per poll it would rotate the
      // refresh token every 2 s.
      await assert.rejects(cloud.hubToken('at2'), /even freshly renewed/);
      assert.equal(await cloud.hubTarget()?.fresh?.('at2'), null, 'the run is told: signed out for this hub');
      assert.equal(refreshes.length, 1, 'no second rotation');
      clock += 61_000;
      assert.equal(await cloud.hubToken('at2'), 'at3', 'a minute later a refusal is worth one renewal again');
      assert.equal(refreshes.length, 2);
    } finally {
      t.mock.timers.reset();
      cloud.stop();
    }
  });
});
