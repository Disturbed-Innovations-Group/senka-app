/**
 * Web Push (push.ts): the message the phone receives must decrypt, the
 * signature must verify, and a dead or foreign subscription must never be
 * posted to quietly.
 *
 * The receiving side here is written independently of push.ts from RFC 8291
 * section 3 -- ECDH from the PHONE's key, not the sender's -- so a symmetric
 * mistake in both directions cannot pass.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHmac, createDecipheriv, createPublicKey, randomBytes, verify } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { Push, encrypt, isPushEndpoint, vapidHeader, type PushSubscriptionJSON } from './push.ts';
import { Daemon } from './daemon.ts';
import { decide } from './policy.ts';
import { pageUrl } from './push-words.ts';

/** A phone: its key pair and auth secret, and what it would send as a subscription. */
function phone(endpoint = 'https://web.push.apple.com/QX1'): { sub: PushSubscriptionJSON; ecdh: ReturnType<typeof createECDH>; auth: Buffer } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, sub: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
}

const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();

/** RFC 8291 decryption, as the browser does it. */
function receive(body: Buffer, p: ReturnType<typeof phone>): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const uaPublic = p.ecdh.getPublicKey();
  const shared = p.ecdh.computeSecret(asPublic);
  const ikm = hmac(hmac(p.auth, shared), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2, 'single record ends with the 0x02 delimiter');
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

test('the phone decrypts what the daemon sends', () => {
  const p = phone();
  const body = encrypt(Buffer.from('{"title":"Senka"}'), p.sub);
  assert.equal(body.readUInt32BE(16), 4096, 'record size');
  assert.equal(receive(body, p), '{"title":"Senka"}');
});

test('control: another phone cannot decrypt it', () => {
  const p = phone();
  const other = phone();
  const body = encrypt(Buffer.from('secret'), p.sub);
  assert.throws(() => receive(body, other));
});

test('the VAPID JWT verifies against the published key and names the push origin', () => {
  const dirPush = new Push({ dir: join(tmpdir(), `senka-push-${randomBytes(4).toString('hex')}`) });
  return dirPush.vapid().then(({ key, publicKey }) => {
    const h = vapidHeader('https://web.push.apple.com/abc', key, publicKey, 'https://example.com/senka', 1_000_000_000_000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
    assert.ok(m !== null, h);
    const [, head, claims, sig, k] = m;
    const pub = Buffer.from(k!, 'base64url');
    const jwk = { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') };
    const ok = verify('sha256', Buffer.from(`${head}.${claims}`), { key: createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(sig!, 'base64url'));
    assert.equal(ok, true);
    const c = JSON.parse(Buffer.from(claims!, 'base64url').toString()) as Record<string, unknown>;
    assert.equal(c['aud'], 'https://web.push.apple.com');
    assert.equal(c['sub'], 'https://example.com/senka');
    assert.equal(c['exp'], 1_000_000_000 + 12 * 3600);
  });
});

test('the key pair is made once and kept: a second daemon signs with the same key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-keep-'));
  try {
    const a = (await new Push({ dir }).vapid()).publicKey;
    const b = (await new Push({ dir }).vapid()).publicKey;
    assert.equal(a, b);
    assert.equal(Buffer.from(a, 'base64url').length, 65);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('only real push services are accepted as endpoints', () => {
  assert.equal(isPushEndpoint('https://web.push.apple.com/QX1'), true);
  assert.equal(isPushEndpoint('https://fcm.googleapis.com/fcm/send/x'), true);
  assert.equal(isPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/x'), true);
  // Controls: plain http, a look-alike host, an arbitrary address.
  assert.equal(isPushEndpoint('http://web.push.apple.com/QX1'), false);
  assert.equal(isPushEndpoint('https://web.push.apple.com.attacker.example/x'), false);
  assert.equal(isPushEndpoint('https://attacker.example/push.apple.com'), false);
  assert.equal(isPushEndpoint('not a url'), false);
});

test('subscribe refuses a foreign endpoint and malformed keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-sub-'));
  try {
    const push = new Push({ dir });
    assert.deepEqual(await push.subscribe({ ...phone().sub, endpoint: 'https://attacker.example/x' }), { ok: false, error: 'not a push service endpoint' });
    assert.equal((await push.subscribe({ endpoint: 'https://web.push.apple.com/x', keys: { p256dh: 'AAAA', auth: 'AAAA' } })).ok, false);
    assert.equal((await push.subscribe(phone().sub)).ok, true);
    assert.equal((await push.subscriptions()).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('send: the push service gets a decryptable, signed message; 410 removes the subscription; other failures are reported', async () => {
  const seen: { path: string; headers: IncomingMessage['headers']; body: Buffer }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
      res.statusCode = req.url === '/gone' ? 410 : req.url === '/broken' ? 500 : 201;
      res.end(req.url === '/broken' ? 'boom' : '');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-send-'));
  try {
    const push = new Push({ dir, subject: 'https://example.com/senka', isAllowedEndpoint: (e) => e.startsWith(`http://127.0.0.1:${port}/`) });
    const ok = phone(`http://127.0.0.1:${port}/ok`);
    const gone = phone(`http://127.0.0.1:${port}/gone`);
    const broken = phone(`http://127.0.0.1:${port}/broken`);
    for (const p of [ok, gone, broken]) assert.equal((await push.subscribe(p.sub)).ok, true);

    const r = await push.send({ title: 'Senka needs your approval', body: 'Playbook preset', url: '/', tag: 's-1cf465ac' });
    assert.equal(r.sent, 1);
    assert.equal(r.removed, 1);
    assert.equal(r.failed.length, 1);
    assert.match(r.failed[0]!, /HTTP 500 boom/);

    const got = seen.find((s) => s.path === '/ok')!;
    assert.equal(got.headers['content-encoding'], 'aes128gcm');
    assert.match(String(got.headers['authorization']), /^vapid t=.+, k=.+$/);
    assert.equal(got.headers['urgency'], 'high');
    assert.equal(got.headers['ttl'], String(24 * 3600), 'every push service answers 400 without TTL');
    assert.equal(got.headers['content-type'], 'application/octet-stream');
    assert.equal(got.headers['topic'], 's-1cf465ac');
    assert.deepEqual(JSON.parse(receive(got.body, ok)), { title: 'Senka needs your approval', body: 'Playbook preset', url: '/', tag: 's-1cf465ac' });

    const left = (await push.subscriptions()).map((s) => s.endpoint);
    assert.deepEqual(left.sort(), [ok.sub.endpoint, broken.sub.endpoint].sort(), 'the 410 one is gone, the 500 one kept');
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('concurrency: five phones subscribing at once are all kept, and two first uses make ONE key', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-race-'));
  try {
    const push = new Push({ dir });
    const [a, b] = await Promise.all([push.vapid(), push.vapid()]);
    assert.equal(a.publicKey, b.publicKey);
    assert.equal((await new Push({ dir }).vapid()).publicKey, a.publicKey, 'and it is the one on disk');

    const phones = Array.from({ length: 5 }, (_, i) => phone(`https://web.push.apple.com/p${i}`));
    const results = await Promise.all(phones.map((p) => push.subscribe(p.sub)));
    assert.ok(results.every((r) => r.ok));
    assert.equal((await push.subscriptions()).length, 5);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a phone that subscribes while a send removes a dead one survives', async () => {
  let release: () => void = () => {};
  const hold = new Promise<void>((r) => (release = r));
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-keep-new-'));
  try {
    // A fake push service: the dead phone answers 410, but only after the test says so.
    const fakeFetch = (async (url: string | URL) => {
      if (String(url).endsWith('/dead')) {
        await hold;
        return new Response('', { status: 410 });
      }
      return new Response('', { status: 201 });
    }) as typeof fetch;
    const push = new Push({ dir, fetch: fakeFetch, isAllowedEndpoint: (e) => e.startsWith('https://push.test/') });
    await push.subscribe(phone('https://push.test/dead').sub);
    const sending = push.send({ title: 't', body: 'b', url: '/' });
    await new Promise((r) => setTimeout(r, 20));
    await push.subscribe(phone('https://push.test/new').sub);
    release();
    const r = await sending;
    assert.equal(r.removed, 1);
    assert.deepEqual((await push.subscriptions()).map((s) => s.endpoint), ['https://push.test/new']);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the last send is recorded for the phone to show, and long text is clipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-status-'));
  let body = Buffer.alloc(0);
  try {
    const p = phone('https://push.test/x');
    const fakeFetch = (async (_u: string | URL, init?: RequestInit) => {
      body = Buffer.from(init?.body as Uint8Array);
      return new Response('nope', { status: 403 });
    }) as typeof fetch;
    const push = new Push({ dir, fetch: fakeFetch, isAllowedEndpoint: () => true });
    await push.subscribe(p.sub);
    await push.send({ title: 'x'.repeat(500), body: 'y'.repeat(5000), url: '/' });
    const s = await push.status();
    assert.equal(s?.sent, 0);
    assert.match(s?.failed[0] ?? '', /HTTP 403 nope/);
    const got = JSON.parse(receive(body, p)) as { title: string; body: string };
    assert.ok(got.title.length <= 80 && got.body.length <= 160, 'clipped under the 4 KB push limit');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('an empty or schemeless VAPID subject is refused at start, not by Apple on every push', () => {
  assert.throws(() => new Push({ dir: '.', subject: 'senka' }), /mailto: or https/);
  assert.doesNotThrow(() => new Push({ dir: '.', subject: 'mailto:x@example.com' }));
});

test('a corrupt key file never echoes its contents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-corrupt-'));
  try {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(dir, 'vapid.json'), '{"privateJwk":{"d":"SECRETVALUE"');
    await assert.rejects(new Push({ dir }).vapid(), (e: Error) => !e.message.includes('SECRETVALUE') && /not valid JSON/.test(e.message));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('no subscribers: nothing is sent and nothing is made', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-none-'));
  try {
    assert.deepEqual(await new Push({ dir }).send({ title: 't', body: 'b', url: '/' }), { sent: 0, removed: 0, failed: [] });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('what was sent is kept for the window, with no phone subscribed too: once each, in order, the newest fifty', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-push-sent-'));
  try {
    const push = new Push({ dir });
    assert.deepEqual(push.sentSince(0), []);
    await push.send({ title: 'Senka needs your approval', body: 'a session', url: '/?session=s1', tag: 's-s1' });
    await push.send({ title: 'x'.repeat(200), body: 'second', url: '/' });
    const both = push.sentSince(0);
    assert.deepEqual(both.map((m) => m.body), ['a session', 'second']);
    assert.equal(both[0]!.url, '/?session=s1');
    assert.equal(both[1]!.title.length, 80, 'the window gets the same clipped text the phone does');
    assert.ok(both[1]!.at > both[0]!.at, 'two sends in one millisecond still get different marks');
    // The mark of the last one read is the cursor: nothing is handed out twice.
    assert.deepEqual(push.sentSince(both[0]!.at).map((m) => m.body), ['second']);
    assert.deepEqual(push.sentSince(both[1]!.at), []);
    for (let i = 0; i < 60; i++) await push.send({ title: 't', body: `n${i}`, url: '/' });
    const kept = push.sentSince(0);
    assert.equal(kept.length, 50);
    assert.equal(kept.at(-1)!.body, 'n59');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a worker cannot read the signing key', () => {
  const ctx = { workDir: process.cwd(), scope: [] };
  assert.equal(decide({ tool: 'read', input: { path: 'state/push/vapid.json' } }, ctx).kind, 'deny');
  assert.equal(decide({ tool: 'bash', input: { command: 'cat state/push/vapid.json' } }, ctx).kind, 'deny');
});

test("the owner's PERSONAL token turns notifications on; a colleague's does not (people roster, no shared token)", async () => {
  // The owner's real setup on 2026-09-26: people.json with their own name,
  // the phone on that personal token. It was refused as "not the owner".
  const { invite, markOwner } = await import('./people.ts');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-push-people-'));
  const mine = await invite(stateRoot, 'Korisnik');
  const colleague = await invite(stateRoot, 'Ana');
  let up = await new Daemon({ port: 0, stateRoot, system: 't', providers: [] }).start();
  try {
    const sub = JSON.stringify(phone().sub);
    const post = (tok: string) =>
      fetch(`http://127.0.0.1:${up.port}/api/push/subscribe`, { method: 'POST', body: sub, headers: { authorization: `Bearer ${tok}` } });

    const before = await post(mine);
    assert.equal(before.status, 403, 'not yet marked');
    assert.match(((await before.json()) as { error: string }).error, /daemon\.ts owner "Korisnik"/, 'and told the exact command');

    assert.equal(await markOwner(stateRoot, 'korisnik'), true);
    await up.close();
    up = await new Daemon({ port: 0, stateRoot, system: 't', providers: [] }).start();

    assert.equal((await post(mine)).status, 200, 'the owner on a personal token');
    assert.equal((await post(colleague)).status, 403, 'a colleague still cannot');
    const none = await fetch(`http://127.0.0.1:${up.port}/api/push/subscribe`, { method: 'POST', body: sub });
    assert.equal(none.status === 401 || none.status === 403, true, 'and nobody without a token, even on loopback');
  } finally {
    await up.close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the desktop owner checks accept the owner-marked personal token and refuse the others', async (t) => {
  // Same class as the push refusal: /api/desktop/off and the session desktop
  // switch were "shared token only". Switched OFF here -- the check runs
  // before the effect, and off changes nothing on this machine.
  //
  // Over a NON-loopback address of this machine: on loopback every caller is
  // the owner (auth.ts), so a test there cannot tell the tokens apart -- the
  // phone arrives from elsewhere, and that is the path proven here.
  const { networkInterfaces } = await import('node:os');
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i !== undefined && i.family === 'IPv4' && !i.internal)?.address;
  if (lan === undefined) {
    t.skip('no non-loopback IPv4 address on this machine');
    return;
  }
  const { invite, markOwner } = await import('./people.ts');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-desktop-owner-'));
  const mine = await invite(stateRoot, 'Korisnik');
  const colleague = await invite(stateRoot, 'Ana');
  const unmarked = await invite(stateRoot, 'Marko');
  await markOwner(stateRoot, 'Korisnik');
  const up = await new Daemon({ port: 0, bind: lan, token: 'shared-tok', stateRoot, system: 't', providers: [] }).start();
  const base = `http://${lan}:${up.port}`;
  const post = (path: string, tok: string, body: unknown) =>
    fetch(`${base}${path}`, { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' } });
  try {
    const { id } = (await (await post('/api/session', mine, { title: 't', workDir: stateRoot, scope: [] })).json()) as { id: string };
    assert.ok(typeof id === 'string' && id !== '', 'a session to switch');

    for (const [path, body] of [['/api/desktop/off', {}], [`/api/session/${id}/desktop`, { on: false }]] as const) {
      assert.notEqual((await post(path, mine, body)).status, 403, `${path}: the owner on a personal token`);
      assert.equal((await post(path, colleague, body)).status, 403, `${path}: a colleague`);
      assert.equal((await post(path, unmarked, body)).status, 403, `${path}: an unmarked personal token`);
    }
  } finally {
    await up.close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('people.json: "owner" counts only as the literal true', async () => {
  const { loadPeople } = await import('./people.ts');
  const { writeFile } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'senka-people-owner-'));
  try {
    const h = 'a'.repeat(64);
    await writeFile(join(dir, 'people.json'), JSON.stringify([
      { name: 'A', hash: h, owner: true },
      { name: 'B', hash: h, owner: 'yes' },
      { name: 'C', hash: h, owner: 1 },
    ]));
    const p = await loadPeople(dir);
    assert.deepEqual(p.map((x) => [x.name, x.owner === true]), [['A', true], ['B', false], ['C', false]]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('daemon: key and static files are served; subscribing needs the token even from this machine', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-push-http-'));
  const daemon = new Daemon({ port: 0, stateRoot, system: 't', providers: [], token: 'tok' });
  const { close, port } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const key = (await (await fetch(`${base}/api/push/key`)).json()) as { key: string };
    assert.equal(Buffer.from(key.key, 'base64url').length, 65, 'loopback reads the public key');

    const sw = await fetch(`${base}/sw.js`);
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get('content-type') ?? '', /javascript/);
    assert.match(await sw.text(), /showNotification/);
    const mf = await fetch(`${base}/manifest.webmanifest`);
    assert.equal(mf.status, 200);
    assert.equal(((await mf.json()) as { display: string }).display, 'standalone');
    assert.equal((await fetch(`${base}/push.js`)).status, 200);

    const body = JSON.stringify(phone().sub);
    const noTok = await fetch(`${base}/api/push/subscribe`, { method: 'POST', body });
    assert.equal(noTok.status === 401 || noTok.status === 403, true, `a worker on this machine cannot add a subscription (got ${noTok.status})`);
    const wrongTok = await fetch(`${base}/api/push/test`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer nope' } });
    assert.equal(wrongTok.status === 401 || wrongTok.status === 403, true, 'nor can a wrong token buzz the phone');
    const withTok = await fetch(`${base}/api/push/subscribe`, { method: 'POST', body, headers: { authorization: 'Bearer tok' } });
    assert.equal(withTok.status, 200);
    const foreign = await fetch(`${base}/api/push/subscribe`, {
      method: 'POST',
      body: JSON.stringify({ ...phone().sub, endpoint: 'https://attacker.example/x' }),
      headers: { authorization: 'Bearer tok' },
    });
    assert.equal(foreign.status, 400);
  } finally {
    await close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

for (const exitCode of [0, 7]) {
  test(`desktop and phone wait for final writes and the background job (exit ${exitCode})`, async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-push-completion-'));
    const workDir = await mkdtemp(join(tmpdir(), 'senka-push-completion-work-'));
    const daemon = new Daemon({
      port: 0, stateRoot, system: 't', providers: [{
        id: 'alpha',
        capabilities: ['shell', 'write'],
        send: async () => ({ text: '', toolCalls: [{ id: 'done', name: 'done', input: { report: 'The answer is ready.' } }], stop: 'tools' }),
      }],
    });
    const device = phone();
    const received: { title: string }[] = [];
    const push = new Push({
      dir: join(stateRoot, 'push'),
      fetch: async (_url, init) => {
        received.push(JSON.parse(receive(Buffer.from(init?.body as Uint8Array), device)));
        return new Response(null, { status: 201 });
      },
    });
    assert.equal((await push.subscribe(device.sub)).ok, true);

    const internals = daemon as unknown as {
      push: Push;
      bg: import('./background.ts').BackgroundProcs;
      busy: Set<string>;
      turnCompletions: Map<string, unknown>;
      writeSessionDoc: (sessionId: string) => Promise<void>;
    };
    internals.push = push;
    let startedWriting!: () => void;
    const writing = new Promise<void>((resolve) => { startedWriting = resolve; });
    let releaseWrite!: () => void;
    const writeReleased = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const write = internals.writeSessionDoc.bind(daemon);
    internals.writeSessionDoc = async (sessionId) => {
      startedWriting();
      await writeReleased;
      await write(sessionId);
    };

    const { port, close } = await daemon.start();
    const base = `http://127.0.0.1:${port}`;
    const notices = async (since = 0) => (await fetch(`${base}/api/desktop?since=${since}`).then((r) => r.json())) as { mark: number; notices: { title: string }[] };
    let turn: Promise<void> | undefined;
    try {
      const { id } = await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Completion', workDir, scope: [] }),
      }).then((r) => r.json()) as { id: string };
      const job = internals.bg.start({
        sessionId: id, cwd: workDir,
        command: `node -e 'setInterval(() => { if (require("node:fs").existsSync("release")) process.exit(${exitCode}) }, 20)'`,
      });
      assert.ok(job.ok);
      turn = daemon.send(id, 'Finish this work.', undefined, 'owner');
      await Promise.race([writing, turn]);
      await turn;
      assert.ok(!internals.busy.has(id), 'the answer releases the session while its final write runs');
      assert.deepEqual((await notices()).notices, []);
      assert.equal(received.length, 0);

      releaseWrite();
      assert.equal(internals.bg.runningCount(id), 1);
      assert.deepEqual((await notices()).notices, [], 'the desktop must stay quiet after the answer, while the job still runs');
      assert.equal(received.length, 0, 'the phone must stay quiet during the same interval');

      await writeFile(join(workDir, 'release'), '');
      await internals.bg.settled(id);
      assert.equal(internals.bg.get(job.rec.id)?.exitCode, exitCode);
      const deadline = Date.now() + 5000;
      while (internals.turnCompletions.has(id) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
      assert.ok(!internals.turnCompletions.has(id), 'the completion decision was made');
      const desktop = await notices();
      const expected = exitCode === 0 ? ['Senka: the work is done — Completion'] : [];
      assert.deepEqual(desktop.notices.map((n) => n.title), expected);
      assert.deepEqual(received.map((n) => n.title), expected);
      assert.deepEqual((await notices(desktop.mark)).notices, [], 'the same completion is not shown again');
    } finally {
      releaseWrite();
      await turn?.catch(() => {});
      await close();
      await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
}

test('the window reads what was sent to the phone: nothing replayed on its first ask, each message once after', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-push-desktop-'));
  const chat = { label: 'Acme', url: 'https://app.example/chat', readRequests: ['/rest/v1/rpc/mark_read'] };
  const daemon = new Daemon({ port: 0, stateRoot, system: 't', providers: [], token: 'tok', chat });
  const { close, port } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  type Desktop = { ok: boolean; mark: number; notices: { title: string; body: string; url: string; at: number }[]; chat: unknown };
  const ask = async (q = ''): Promise<Desktop> => (await (await fetch(`${base}/api/desktop${q}`)).json()) as Desktop;
  // A real send, through the route the phone's "test" button uses. No phone is
  // subscribed, so it answers 502 -- and the window must get it all the same.
  const buzz = () => fetch(`${base}/api/push/test`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer tok' } });
  try {
    assert.equal((await buzz()).status, 502);
    const first = await ask();
    assert.deepEqual(first.notices, [], 'a window that just opened is not told what happened before it');
    assert.deepEqual(first.chat, chat, 'and learns which chat to show');
    assert.ok(first.mark > 0);
    assert.deepEqual((await ask(`?since=${first.mark}`)).notices, []);

    await buzz();
    const next = await ask(`?since=${first.mark}`);
    assert.deepEqual(next.notices.map((n) => [n.title, n.body, n.url]), [['Senka', 'Notifications are on.', '/']]);
    assert.deepEqual((await ask(`?since=${next.mark}`)).notices, [], 'never the same one twice');
    assert.deepEqual((await ask('?since=nope')).notices, [], 'a mark that is not a number asks for nothing');

    const status = (await (await fetch(`${base}/api/status`)).json()) as { chat: unknown };
    assert.deepEqual(status.chat, { label: 'Acme', url: 'https://app.example/chat' }, 'the page gets the button, not the read requests');
  } finally {
    await close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('sw.js: a tapped notification ends on its address, with a Senka window open and with none', async () => {
  const src = await readFile(join(import.meta.dirname, '..', 'web', 'sw.js'), 'utf8');
  const url = pageUrl('morning-brief');
  assert.equal(url, '/?page=morning-brief');
  for (const windowOpen of [true, false]) {
    const did: string[] = [];
    const client = { focus: async () => (did.push('focus'), client), navigate: async (u: string) => void did.push(`navigate ${u}`) };
    const on: Record<string, (e: unknown) => void> = {};
    let shown: { data: unknown } | undefined;
    const self = {
      addEventListener: (name: string, fn: (e: unknown) => void) => { on[name] = fn; },
      registration: { showNotification: async (_title: string, o: { data: unknown }) => { shown = o; } },
      clients: { matchAll: async () => (windowOpen ? [client] : []), openWindow: async (u: string) => void did.push(`openWindow ${u}`) },
    };
    runInNewContext(src, { self });
    let done: Promise<unknown> = Promise.resolve();
    const waitUntil = (p: Promise<unknown>): void => { done = p; };
    // The pushed message first, so the address travels the whole way: push -> notification -> tap.
    on['push']!({ data: { json: () => ({ title: 'Morning brief', body: '', url }) }, waitUntil });
    await done;
    on['notificationclick']!({ notification: { data: shown!.data, close: () => {} }, waitUntil });
    await done;
    assert.deepEqual(did, windowOpen ? ['focus', `navigate ${url}`] : [`openWindow ${url}`]);
  }
});
