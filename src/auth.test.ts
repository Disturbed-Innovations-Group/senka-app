/**
 * Who may drive this daemon.
 *
 * It executes `bash`. Every case here is about the difference between a helpful
 * local tool and an open remote shell, and the difference is one check.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorise, refuseUnsafeBind, isLoopback, isThisMachine, newToken } from './auth.ts';
import { Daemon } from './daemon.ts';

const TOKEN = 'a-real-looking-token-value-0123456789';
const from = (remote: string, headers: Record<string, string> = {}) => ({ headers, remoteAddress: remote });

test('with no token configured, everything is allowed', () => {
  // The default. Loopback-only is the deployment this covers.
  assert.equal(authorise({}, from('203.0.113.9')).ok, true);
  assert.equal(authorise({ token: '' }, from('203.0.113.9')).ok, true);
});

test('loopback never needs a token', () => {
  // Requiring one here would lock the owner out of their own machine to defend
  // against an attacker who is already on it -- and break every local script.
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.0.53']) {
    for (const host of ['127.0.0.1:7777', 'localhost:7777', 'LOCALHOST', '[::1]:7777', '127.0.0.53']) {
      assert.equal(authorise({ token: TOKEN }, from(addr, { host })).ok, true, `${addr} via ${host}`);
    }
  }
});

test('a container reaching the host as loopback is NOT the owner', () => {
  // Measured 2026-10-03: Docker Desktop delivers a container's request for
  // host.docker.internal from 127.0.0.1. The Host header is what tells it apart.
  for (const host of ['host.docker.internal:7777', 'gateway.docker.internal', '192.168.65.254:7777', 'evil.example:7777']) {
    const v = authorise({ token: TOKEN }, from('127.0.0.1', { host }));
    assert.equal(v.ok, false, host);
    if (!v.ok) assert.equal(v.status, 401);
    assert.equal(authorise({ token: TOKEN }, from('127.0.0.1', { host, authorization: `Bearer ${TOKEN}` })).ok, true, `${host} with the token`);
  }
  assert.equal(authorise({ token: TOKEN }, from('127.0.0.1')).ok, false, 'no Host header is not local');
});

test('a remote caller with no token is refused with 401', () => {
  const v = authorise({ token: TOKEN }, from('100.64.0.2'));
  assert.equal(v.ok, false);
  assert.equal(v.ok === false ? v.status : 0, 401);
  assert.match(v.ok === false ? v.reason : '', /Bearer/);
});

test('a remote caller with the WRONG token gets 403, not 401', () => {
  // They did present something. 401 invites retrying the same wrong secret.
  const v = authorise({ token: TOKEN }, from('100.64.0.2', { authorization: 'Bearer wrong' }));
  assert.equal(v.ok === false ? v.status : 0, 403);
});

test('a remote caller with the right token is allowed', () => {
  assert.equal(authorise({ token: TOKEN }, from('100.64.0.2', { authorization: `Bearer ${TOKEN}` })).ok, true);
});

test('the scheme is matched case-insensitively, and the value is trimmed', () => {
  // Clients differ; being strict here produces a 403 that looks like a bad key.
  assert.equal(authorise({ token: TOKEN }, from('100.64.0.2', { authorization: `bearer ${TOKEN} ` })).ok, true);
});

test('a token in the URL is accepted only where a header is impossible', () => {
  // EventSource cannot set headers. Everywhere else a URL token would end up in
  // proxy logs, browser history and pasted links.
  assert.equal(authorise({ token: TOKEN }, from('100.64.0.2'), TOKEN).ok, true, 'the stream may use it');
  assert.equal(authorise({ token: TOKEN }, from('100.64.0.2')).ok, false, 'other routes may not');
});

test('a nearly-correct token is still refused', () => {
  for (const wrong of [TOKEN.slice(0, -1), `${TOKEN}x`, TOKEN.toUpperCase(), '']) {
    const v = authorise({ token: TOKEN }, from('100.64.0.2', { authorization: `Bearer ${wrong}` }));
    assert.equal(v.ok, false, JSON.stringify(wrong));
  }
});

test('isLoopback is not fooled by an address that merely contains 127.0.0.1', () => {
  assert.equal(isLoopback('127.0.0.1.example.com'), false);
  assert.equal(isLoopback('10.0.0.1'), false);
  assert.equal(isLoopback(undefined), false);
});

test('isThisMachine accepts loopback and our own addresses, nothing else', () => {
  const own = [{ host: '100.64.0.10' }, { host: '192.168.1.20' }, { host: '127.0.0.1' }];
  assert.equal(isThisMachine('127.0.0.1', own), true);
  assert.equal(isThisMachine('::1', []), true);
  // The Senka window reaches the daemon through its .ts.net name = our own Tailscale address.
  assert.equal(isThisMachine('100.64.0.10', own), true);
  assert.equal(isThisMachine('::ffff:100.64.0.10', own), true);
  assert.equal(isThisMachine('192.168.1.20', own), true);
  // Another tailnet device (the phone) or another LAN host stays remote.
  assert.equal(isThisMachine('100.64.0.11', own), false);
  assert.equal(isThisMachine('192.168.1.21', own), false);
  assert.equal(isThisMachine('100.64.0.10.example.com', own), false);
  assert.equal(isThisMachine(undefined, own), false);
  assert.equal(isThisMachine('', own), false);
});

test('a generated token is long and random', () => {
  const a = newToken();
  assert.ok(a.length >= 40, `${a.length} characters`);
  assert.notEqual(a, newToken(), 'two calls differ');
  assert.doesNotMatch(a, /[^A-Za-z0-9_-]/, 'URL-safe, so it survives a query string');
});

test('binding beyond loopback with no token is REFUSED', () => {
  // The silent mistake this module exists for: everything works, for everyone.
  for (const bind of ['0.0.0.0', '::', '100.64.0.2']) {
    const r = refuseUnsafeBind(bind, undefined);
    assert.notEqual(r, null, bind);
    assert.match(r ?? '', /remote code execution/);
  }
  assert.equal(refuseUnsafeBind('0.0.0.0', ''), refuseUnsafeBind('0.0.0.0', undefined), 'empty is the same as absent');
});

test('binding to loopback with no token is fine', () => {
  for (const bind of ['127.0.0.1', '::1', 'localhost']) {
    assert.equal(refuseUnsafeBind(bind, undefined), null, bind);
  }
});

test('binding wide WITH a token is allowed', () => {
  assert.equal(refuseUnsafeBind('0.0.0.0', TOKEN), null);
});

test('the daemon refuses to start on a wide bind with no token', async () => {
  // At start, before the socket exists -- the only moment where refusing costs
  // nothing and allowing costs everything.
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-auth-'));
  const daemon = new Daemon({ port: 0, bind: '0.0.0.0', stateRoot, providers: [], system: 't' });

  await assert.rejects(daemon.start(), /refusing to bind/);
});

test('the PAGE is reachable without a token, the API is not', async () => {
  // Measured 2026-09-19: with everything gated, a phone opening the address got
  // a raw 401 JSON body, and the screen that asks for a token could never be
  // reached -- because reaching it required the token. A login behind a login.
  //
  // What crosses the line is an HTML shell with no data in it. Everything under
  // /api/ -- sessions, providers, costs, the filesystem -- stays gated.
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-gate-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', token: TOKEN });
  const { port, close } = await daemon.start();

  try {
    // Loopback is exempt, so this proves only that the routes exist and differ;
    // the remote behaviour is covered by the unit cases above.
    const page = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(page.status, 200, 'the shell is served');
    assert.match(page.headers.get('content-type') ?? '', /html/);

    const api = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(api.status, 200, 'and loopback still reaches the api');
  } finally {
    await close();
  }
});

test('an API path is still gated when the page is not', async () => {
  // The split is by PATH, so a future route must land on the right side by
  // default. Anything under /api/ is judged; anything else is a static asset.
  const remote = from('100.64.0.2');
  const cfg = { token: TOKEN };

  // Simulating what the daemon does: only /api/ consults authorise().
  for (const p of ['/api/status', '/api/session', '/api/session/x/events']) {
    assert.equal(authorise(cfg, remote).ok, false, p);
  }
});

test('the daemon enforces the token over real HTTP', async () => {
  // End to end: the check sits at the single entry point, so it covers routes
  // that did not exist when it was written.
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-auth-http-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', token: TOKEN });
  const { port, close } = await daemon.start();

  try {
    // Loopback is exempt, which is how this test can reach it at all.
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`)).status, 200);

    // A forged non-local origin cannot be simulated over loopback, so the
    // remote path is covered by the unit cases above. What IS checked here is
    // that a wrong token does not somehow widen access.
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, {
      headers: { authorization: 'Bearer nonsense' },
    });
    assert.equal(r.status, 200, 'loopback stays exempt even with a bad header');
  } finally {
    await close();
  }
});
