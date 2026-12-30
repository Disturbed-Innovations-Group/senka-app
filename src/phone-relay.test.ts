/**
 * Senka on the phone: the team server's half (phone-relay.ts) and the computer's (phone-door.ts)
 * together, over real sockets, in front of real daemons.
 *
 * The daemons here have NO token and NO people on purpose: such a Senka takes every caller as
 * its owner, so one address let through without its checks would answer 200 and show here.
 */

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { after, test } from 'node:test';

import { Daemon } from './daemon.ts';
import type { HubPolicy } from './hub-access.ts';
import { handleUpgrade, issueTicket, type Upstream } from './live-relay.ts';
import { PhoneDoor } from './phone-door.ts';
import { PhoneRelay } from './phone-relay.ts';
import type { Provider } from './providers.ts';
import { Store } from './state.ts';
import { everyEntry, Phone, until } from './test-fixtures/phone.ts';

const ORIGIN = 'https://senka.phone.test';
const provider: Provider = { id: 'fixture', capabilities: [], send: async () => ({ text: 'ok', toolCalls: [], stop: 'end' }) };

const ends: (() => Promise<unknown> | void)[] = [];
after(async () => {
  for (const end of ends.reverse()) await end();
});

/** The team server, with a cloud this test can edit. */
async function teamServer(own?: 'its own address') {
  const members = new Set(['ana', 'boris']);
  const cloud = { down: false, closed: 0 };
  const logs: string[] = [];
  let relay: PhoneRelay;
  let origin = ORIGIN;
  const make = (): PhoneRelay => new PhoneRelay({
    origin, app: 'Fixture', key: 'k'.repeat(43), checkMs: 40, memberMaxMs: 2_000, log: (l) => logs.push(l),
    auth: {
      identify: async (t) => (cloud.down ? { ok: false, status: 503, error: 'down' } : t.startsWith('tok-') ? { ok: true, userId: t.slice(4) } : { ok: false, status: 401, error: 'no' }),
      policy: async (u) => (cloud.down ? { ok: false, status: 503, error: 'down', definitive: false } : members.has(u) ? { ok: true, policy: {} as HubPolicy } : { ok: false, status: 403, error: 'not on the team', definitive: true }),
    },
    signIn: {
      send: async (email) => {
        const no = /^nobody(\d+)@/.exec(email)?.[1];
        if (no !== undefined) throw Object.assign(new Error('no such account'), { status: Number(no) });
      },
      verify: async (email, code) => {
        if (code !== '123456') throw new Error('wrong');
        const user = email.split('@')[0]!;
        return { userId: user, token: `tok-${user}`, close: async () => void cloud.closed++ };
      },
    },
  });
  const server: Server = createServer((req, res) => {
    if (relay.owns(req)) void relay.handle(req, res);
    else res.writeHead(404).end('the hub');
  });
  server.on('upgrade', (req: IncomingMessage, s: Duplex, head: Buffer) => (relay.owns(req) ? relay.upgrade(req, s, head) : void relay.join(req, s, head)));
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as { port: number }).port;
  // For a client that will not send a made-up host. The computers then join by another name of the same server.
  if (own !== undefined) origin = `http://127.0.0.1:${port}`;
  relay = make();
  ends.push(() => {
    relay.close();
    server.closeAllConnections();
    return new Promise((ok) => server.close(ok));
  });
  return { port, origin, members, cloud, logs, restart: () => (relay.close(), (relay = make())) };
}

/** A computer with its own keyless Senka, joined to the server as `user`. */
async function computer(port: number, user: string, upgrade?: (req: IncomingMessage, s: Duplex, head: Buffer) => void) {
  const stateRoot = await mkdtemp(join(tmpdir(), `senka-phone-${user}-`));
  const inner = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'fixture' });
  const daemon = await inner.start();
  const signedIn = { user: user as string | null };
  const seen: string[] = [];
  const door = new PhoneDoor({
    stateRoot,
    target: () => ({ url: `http://localhost:${port}`, token: `tok-${user}` }),
    user: () => signedIn.user,
    handle: (req, res) => {
      seen.push(`${req.method} ${req.url}`);
      void inner['handle'](req, res);
    },
    upgrade: upgrade ?? ((_req, s) => void s.end('HTTP/1.1 403 Forbidden\r\n\r\n')),
    log: () => undefined,
    retryMs: 20,
  });
  await door.load();
  door.start();
  ends.push(async () => {
    door.stop();
    await daemon.close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const connected = (want = true) => until(`${user} ${want ? 'joined' : 'left'}`, () => door.status()['connected'], (v) => v === want);
  return { stateRoot, door, seen, signedIn, store: new Store(stateRoot), base: `http://127.0.0.1:${daemon.port}`, connected };
}

async function approve(phone: Phone, pc: Awaited<ReturnType<typeof computer>>): Promise<void> {
  const made = pc.door.newCode();
  assert.ok(made !== null);
  const [id, code] = new URL(made.url).hash.slice(1).split('.');
  const r = await phone.ask('POST', '/phone/approve', { computer: id, code, name: 'iPhone' });
  assert.equal(r.status, 200, r.text);
  assert.ok(!/token/i.test(r.text), 'the phone’s key is never in an answer a script can read');
}

test('two people, one address: each reaches only their own Senka, and only with a sign-in and an approved phone', async () => {
  const hub = await teamServer();
  const ana = await computer(hub.port, 'ana');
  const boris = await computer(hub.port, 'boris');
  const annas = await ana.store.create('Anina tajna', '', []);
  await ana.store.append(annas, { t: 'user', at: new Date().toISOString(), text: 'jorgovan', by: 'owner' });
  const theirs = await boris.store.create('Borisova', '', []);

  // Off until the person turns it on: no connection, and the page says so.
  assert.equal(ana.door.status()['connected'], false);
  assert.equal(ana.door.newCode(), null);
  await ana.door.setOn(true);
  await boris.door.setOn(true);
  await ana.connected();
  await boris.connected();

  const entries = await everyEntry();
  assert.ok(entries.length > 120, `only ${entries.length} addresses found in the source`);
  const refusedEverywhere = async (phone: Phone, status: number, need: string): Promise<void> => {
    for (const path of entries) for (const method of ['GET', 'POST', 'DELETE'] as const) {
      const r = await phone.ask(method, path, method === 'GET' ? undefined : {});
      assert.equal(r.status, status, `${method} ${path} answered ${r.status}: ${r.text.slice(0, 100)}`);
      assert.equal((JSON.parse(r.text) as { phone?: string }).phone, need, path);
    }
  };

  // 1. No sign-in: every address in turn, and nothing reached either computer.
  const phone = new Phone(hub);
  await refusedEverywhere(phone, 401, 'sign-in');
  const page = await phone.ask('GET', '/', undefined, { accept: 'text/html' });
  assert.equal(page.status, 401);
  assert.match(page.text, /<title>Senka<\/title>/);
  assert.match(String(page.headers['content-security-policy']), /default-src 'none'/);

  // Who has an account is not told to a stranger: 404 is the app's own sender, 422 is Auth's.
  const codes = await Promise.all(['ana@x.test', 'nobody404@x.test', 'nobody422@x.test'].map((email) => phone.ask('POST', '/phone/code', { email })));
  assert.deepEqual(codes.map((r) => [r.status, r.text]), Array(3).fill([200, codes[0]!.text]));
  assert.equal((await phone.ask('POST', '/phone/code', { email: 'nobody429@x.test' })).status, 429);

  // 2. Signed in, phone not approved: every address again.
  assert.equal((await phone.ask('POST', '/phone/sign-in', { email: 'ana@x.test', code: '000000' })).status, 401);
  await phone.signIn('ana@x.test');
  assert.equal(hub.cloud.closed, 1, 'the sign-in used to ask who this is was closed');
  await refusedEverywhere(phone, 401, 'approve');
  assert.deepEqual([ana.seen, boris.seen], [[], []], 'not one of those requests reached a computer');

  // 3. Approved by the code from her own computer: her Senka, as its owner.
  await approve(phone, ana);
  assert.equal((await phone.ask('GET', '/')).status, 200);
  const list = await phone.ask('GET', '/api/status');
  assert.equal(list.status, 200);
  assert.ok(list.text.includes(annas) && !list.text.includes(theirs));
  assert.equal((await phone.ask('GET', `/api/session/${annas}`)).status, 200);
  assert.equal((await phone.ask('GET', `/api/session/${theirs}`)).status, 404);
  for (const path of ['/mcp', '/box-door/x']) assert.equal((await phone.ask('POST', path, {})).status, 404, `${path} is for programs`);

  // 4. Boris, signed in and approved on HIS computer, and everything he can try about Ana's.
  const other = new Phone(hub);
  await other.signIn('boris@x.test');
  assert.deepEqual((await other.state()).computers.map((c) => c.approved), [false]);
  await approve(other, boris);
  const his = await other.ask('GET', '/api/status');
  assert.ok(his.text.includes(theirs) && !his.text.includes(annas));
  assert.equal((await other.ask('GET', `/api/session/${annas}`)).status, 404, 'her session by its address');
  assert.ok(!(await other.ask('GET', '/api/sessions/search?q=jorgovan')).text.includes(annas));
  const hers = (await phone.state()).computers[0]!.id;
  for (const path of ['/phone/computer', '/phone/approve']) assert.equal((await other.ask('POST', path, { computer: hers, code: 'AAAA-AAAA' })).status, 503, path);
  const forged = new Phone(hub, other);
  forged.jar.set('__Host-senka-pc', hers);
  assert.equal((await forged.ask('GET', '/api/status')).status, 503, 'her computer named in the cookie');
  // Her phone's own key, stolen, in his browser: still his account, so still not her computer.
  for (const [k, v] of phone.jar) if (k.startsWith('__Host-senka-d-')) forged.jar.set(k, v);
  assert.equal((await forged.ask('GET', '/api/status')).status, 503);

  // 5. What only the server may say is never taken from a phone.
  const key = [...phone.jar].find(([k]) => k.startsWith('__Host-senka-d-'))!;
  const half = new Phone(hub, phone);
  half.jar.delete(key[0]);
  for (const more of [{ 'x-senka-device': key[1] }, { authorization: `Bearer ${key[1]}` }, { 'x-senka-page': 'x', 'x-senka-ask': 'token' }]) {
    assert.equal((await half.ask('GET', '/api/status', undefined, more)).status, 401, JSON.stringify(Object.keys(more)));
  }
  assert.equal((await phone.ask('GET', '/api/status', undefined, { 'x-senka-ask': 'token' })).text.includes('tok-'), false, 'the computer’s token stays out of reach');
  half.jar.set(key[0], `${key[1].slice(0, -1)}${key[1].endsWith('A') ? 'B' : 'A'}`);
  assert.equal((await half.ask('GET', '/api/status')).status, 401);
  const cookie = phone.jar.get('__Host-senka-in')!;
  const [body = '', sig = ''] = cookie.split('.');
  const edited = Buffer.from(JSON.stringify({ ...(JSON.parse(Buffer.from(body, 'base64url').toString()) as object), u: 'boris' })).toString('base64url');
  half.jar.set('__Host-senka-in', `${edited}.${sig}`);
  assert.equal((await half.ask('GET', '/phone/state')).text.includes('"signedIn":false'), true, 'an edited sign-in is none');

  // 6. Another site's page cannot make the phone change anything.
  assert.equal((await phone.ask('POST', '/api/session', { title: 'x' }, { origin: 'https://evil.test' })).status, 403);

  // 7. Someone else signs in on her phone: her computer and her approval are gone from it.
  await phone.signIn('boris@x.test');
  assert.equal([...phone.jar.keys()].some((k) => k === key[0] || k === '__Host-senka-pc'), false);
  assert.equal((await phone.ask('GET', '/api/status')).status, 401);
  await phone.ask('POST', '/phone/sign-out', {});
  assert.equal(phone.jar.size, 0);

  // Nothing of anyone's in the server's log.
  assert.ok(hub.logs.length > 0);
  assert.ok(hub.logs.every((l) => /^phone relay: (?:a computer (?:joined|left)|a sign-in code could not be sent .429.)$/.test(l)), hub.logs.join('\n'));
});

test('off the team, a removed phone, a sign-out and an unreachable cloud each close the door; the connection comes back by itself', async () => {
  const hub = await teamServer();
  const pc = await computer(hub.port, 'ana');
  await pc.door.setOn(true);
  await pc.connected();
  const phone = new Phone(hub);
  await phone.signIn('ana@x.test');
  await approve(phone, pc);
  const status = async (): Promise<number> => (await phone.ask('GET', '/api/version')).status;
  assert.equal(await status(), 200);

  // The server restarted: joined again without anyone doing anything.
  hub.restart();
  await until('joined again', status, (s) => s === 200);

  // The cloud does not answer: served while the last yes is fresh, then nobody, then again.
  hub.cloud.down = true;
  await until('too old a yes serves nobody', status, (s) => s === 503);
  hub.cloud.down = false;
  await until('answered again', status, (s) => s === 200);

  // An open stream ends too when its person is taken off the team.
  const id = await pc.store.create('Uživo', '', []);
  const stream = await new Promise<IncomingMessage>((ok, no) => {
    const req = request({ port: hub.port, host: '127.0.0.1', path: `/api/session/${id}/events`, headers: phone.headers() }, ok);
    req.on('error', no);
    req.end();
  });
  assert.equal(stream.statusCode, 200);
  let cut = false;
  stream.on('error', () => (cut = true)).on('close', () => (cut = true)).resume();
  hub.members.delete('ana');
  await until('taken off the team', status, (s) => s === 503);
  await until('the open stream ended', () => cut, (c) => c);
  await pc.connected(false);
  await until('told why', () => pc.door.status()['why'], (w) => w === 'This account is not on the team.');
  hub.members.add('ana');
  await until('back on the team', status, (s) => s === 200);

  // Removed on the computer: this phone is asked for a new approval, and its old key is worth nothing.
  const [only] = pc.door.status()['phones'] as { id: string; name: string }[];
  assert.equal(only?.name, 'iPhone');
  assert.equal(await pc.door.remove('nema'), null);
  assert.equal((await pc.door.remove(only!.id))?.id, only!.id);
  await until('asked for approval', status, (s) => s === 401);
  assert.equal([...phone.jar.keys()].some((k) => k.startsWith('__Host-senka-d-')), false);

  // A code works once, and five wrong ones end it.
  await pc.connected();
  const made = pc.door.newCode()!;
  const [computerId, code] = new URL(made.url).hash.slice(1).split('.');
  for (let i = 0; i < 5; i++) assert.equal((await phone.ask('POST', '/phone/approve', { computer: computerId, code: 'AAAAAAAA' })).status, 403);
  assert.equal((await phone.ask('POST', '/phone/approve', { computer: computerId, code })).status, 403, 'the right one, too late');
  await approve(phone, pc);
  assert.equal(await status(), 200);

  // Signed out, or another account signed in, on the computer.
  pc.signedIn.user = 'someone else';
  assert.equal(await status(), 503);
  // The server may have asked in between and hung up: then the connection comes back by itself.
  pc.signedIn.user = 'ana';
  await until('signed in as before', status, (s) => s === 200);

  // Off: the connection is closed, and it stays closed.
  await pc.door.setOn(false);
  await pc.connected(false);
  const offAt = Date.now();
  await until('off', status, (s) => s === 503);
  assert.ok(Date.now() - offAt < 3_000, `the phone was told after ${Date.now() - offAt} ms`);
  assert.equal((JSON.parse(await readFile(join(pc.stateRoot, 'phones.json'), 'utf8')) as { on: boolean }).on, false);
});

test('a published page, a live stream, an upload and the voice socket all work over the connection', async () => {
  const hub = await teamServer('its own address');
  // The daemon's own voice socket; only the voice provider behind it is a stand-in.
  const heard: string[] = [];
  const up: Upstream = { onopen: null, onmessage: null, onclose: null, onerror: null, send: (d) => void heard.push(d), close: () => {} };
  const pc = await computer(hub.port, 'ana', (req, s, head) => handleUpgrade(req, s, head, () => {
    setImmediate(() => up.onopen!());
    return up;
  }));
  await pc.door.setOn(true);
  await pc.connected();
  const phone = new Phone(hub);
  await phone.signIn('ana@x.test');
  await approve(phone, pc);

  // Live: the first bytes come while the stream is still open.
  const id = await pc.store.create('Uživo', '', []);
  await pc.store.append(id, { t: 'user', at: new Date().toISOString(), text: 'zdravo sa telefona', by: 'owner' });
  await new Promise<void>((ok, no) => {
    const req = request({ port: hub.port, host: '127.0.0.1', path: `/api/session/${id}/events`, headers: phone.headers() }, (res) => {
      assert.equal(res.headers['content-type'], 'text/event-stream');
      res.on('data', () => (req.destroy(), ok()));
    });
    req.on('error', no);
    req.end();
  });

  // Whole and unchanged in both directions, larger than one HTTP/2 window.
  const big = 'š'.repeat(300_000);
  const sent = await phone.ask('POST', `/api/session/${id}/send`, { text: big });
  assert.equal(sent.status, 200, sent.text.slice(0, 200));
  assert.ok((await pc.store.load(id))?.records.some((r) => r.t === 'user' && r.text === big && r.by === 'owner'), 'written whole, as the owner');
  const app = await phone.ask('GET', '/app.js');
  assert.equal(app.text, await (await fetch(`${pc.base}/app.js`)).text());

  // A page runs in a sandbox without cookies: its own addresses carry a pass, which opens pages and nothing else.
  await fetch(`${pc.base}/api/pages/import`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Strana', id: 'strana', html: '<img src="/dl/a.png?s=x"><p>tekst</p>' }) });
  const page = await phone.ask('GET', '/p/strana', undefined, { accept: 'text/html' });
  assert.equal(page.status, 200, page.text.slice(0, 200));
  assert.equal(Number(page.headers['content-length']), Buffer.byteLength(page.text));
  const pass = /\/phone\/x\/([\w.-]+)\/dl\/a\.png/.exec(page.text)?.[1];
  assert.ok(pass !== undefined, page.text.slice(0, 400));
  const data = /\/phone\/x\/[\w.-]+\/p\/strana\/data\?t=[\w-]+/.exec(page.text)?.[0];
  assert.ok(data !== undefined, 'the page’s own script got its pass too');
  const nobody = new Phone(hub);
  assert.equal((await nobody.ask('GET', data, undefined, { origin: 'null' })).status, 200);
  assert.equal((await nobody.ask('GET', data.replace(/t=.*/, 't=wrong'), undefined, { origin: 'null' })).status, 404, 'the page’s own token is still asked for');
  for (const way of ['/api/status', '/p/../api/status', '/p/%2e%2e/api/status', '/p/..%2fapi/status', '/p/..%5Capi/status', '//api/status']) {
    assert.equal((await nobody.ask('GET', `/phone/x/${pass}${way}`)).status, 404, way);
  }
  assert.equal((await nobody.ask('GET', `/phone/x/${pass.slice(0, -2)}xx/p/strana`)).status, 401);

  // The voice socket: a real WebSocket client, long messages both ways, and the same locks.
  const socket = (who: Phone, origin = hub.origin): WebSocket => {
    const ticket = issueTicket({ upstreamUrl: 'x', setup: { model: 'mine' }, model: 'gemini-3.8-live', hands: 'phone' });
    return new (WebSocket as any)(`${hub.origin.replace('http', 'ws')}/api/voice/live/socket?access_token=${ticket}`, { headers: { ...who.headers(), origin } }) as WebSocket;
  };
  const refused = (ws: WebSocket): Promise<boolean> => new Promise((ok) => {
    ws.onerror = () => ok(true);
    ws.onopen = () => ok(false);
  });
  const ws = socket(phone);
  assert.equal(await refused(ws), false);
  const long = 'č'.repeat(40_000);
  ws.send(JSON.stringify({ clientContent: { turns: [{ parts: [{ text: long }] }] } }));
  await until('the voice was heard', () => heard.length, (n) => n >= 2);
  assert.ok(heard[1]!.includes(long));
  const back = new Promise<string>((ok) => (ws.onmessage = (e) => ok(String(e.data))));
  up.onmessage!({ data: JSON.stringify({ serverContent: { outputTranscription: { text: long } } }) });
  assert.ok((await back).includes(long));
  ws.close();
  assert.equal(await refused(socket(phone, 'https://evil.test')), true);
  assert.equal(await refused(socket(nobody)), true);

  // Notifications: this phone may turn its own on, although this Senka has no access token at all.
  const said = await phone.ask('POST', '/api/push/subscribe', {});
  assert.equal(said.status, 400, `only the made-up subscription is wrong: ${said.text}`);
});

test('a damaged list of phones stops the door instead of being written over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-phone-bad-'));
  ends.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'phones.json'), '{"phones": 3}');
  const door = new PhoneDoor({ stateRoot: dir, target: () => null, user: () => null, handle: () => undefined, upgrade: () => undefined });
  await assert.rejects(door.load(), /not a list of phones/);
  assert.equal(await readFile(join(dir, 'phones.json'), 'utf8'), '{"phones": 3}');
});
