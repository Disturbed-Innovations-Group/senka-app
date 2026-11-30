/**
 * The daemon speaks HTTP/2 when it has a certificate (http2-compat.ts).
 *
 * Measured 2026-10-15: the Senka app, a browser, held all six HTTP/1.1
 * connections it may open to one host, and the next click on a session waited
 * 20 s inside the app. Over HTTP/2 every request is a stream on ONE
 * connection. What must hold:
 *   - many requests at once -- event streams that never end among them --
 *     all answered over a single connection;
 *   - the owner is still recognised on loopback, though HTTP/2 sends
 *     `:authority` and no `host` header;
 *   - the caller's identity is looked up per CONNECTION: connSocket gives one
 *     object for every stream of a session (req.socket gives a new one each);
 *   - close() ends while the app's connection is still open, so a restart
 *     cannot hang on it.
 * HTTP/1.1 on the same port is tls.test.ts's existing fetch test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createSecureServer, type ClientHttp2Session } from 'node:http2';
import { spawnSync } from 'node:child_process';
import { certPaths } from './tls.ts';
import { Daemon } from './daemon.ts';
import { asHttp1Request, connSocket } from './http2-compat.ts';
import { effectiveRemote, type PeerAnswer } from './peer-process.ts';

test('a failed caller lookup is asked again on the same connection; a named answer is kept', async () => {
  // Under HTTP/2 the app holds ONE connection for as long as it runs: a
  // failure remembered for it would make the owner a stranger until a restart.
  const socket = { remoteAddress: '127.0.0.1', remotePort: 50001, localAddress: '127.0.0.1', localPort: 7777 };
  const answers: PeerAnswer[] = [{ why: 'netstat timed out' }, { name: 'electron' }, { name: 'nobody-asks-this' }];
  let calls = 0;
  const lookup = async (): Promise<PeerAnswer> => answers[calls++]!;
  assert.match(await effectiveRemote(socket, lookup, 'win32'), /^unverified:/);
  assert.equal(await effectiveRemote(socket, lookup, 'win32'), '127.0.0.1', 'asked again, and now the owner');
  assert.equal(await effectiveRemote(socket, lookup, 'win32'), '127.0.0.1');
  assert.equal(calls, 2, 'the answer that named the caller is kept for the connection');
});

function opensslPath(): string | null {
  for (const p of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe', '/usr/bin/openssl']) {
    if (spawnSync(p, ['version'], { windowsHide: true }).status === 0) return p;
  }
  return null;
}

/** A self-signed certificate where loadTls looks for it. Not optional: a skipped TLS test proves nothing. */
async function withCert(dir: string, domain: string): Promise<{ cert: string; key: string }> {
  const exe = opensslPath();
  assert.notEqual(exe, null, 'openssl is needed to make a test certificate');
  const paths = certPaths(dir, domain);
  await mkdir(join(dir, 'tls'), { recursive: true });
  const r = spawnSync(
    exe as string,
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', paths.key, '-out', paths.cert, '-days', '1', '-subj', `/CN=${domain}`, '-addext', `subjectAltName=DNS:${domain}`],
    { windowsHide: true, encoding: 'utf8' },
  );
  assert.equal(r.status, 0, `openssl made a certificate: ${r.stderr}`);
  return paths;
}

/** One request on the session; for an event stream, resolves on the first bytes. */
function h2(session: ClientHttp2Session, method: string, path: string, body?: unknown, firstBytesOnly = false): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const s = session.request({ ':method': method, ':path': path, ...(raw !== undefined ? { 'content-type': 'application/json' } : {}) });
    let status = 0;
    let text = '';
    s.setEncoding('utf8');
    s.on('response', (h) => (status = Number(h[':status'])));
    s.on('data', (c: string) => {
      text += c;
      if (firstBytesOnly) resolve({ status, text });
    });
    s.on('end', () => resolve({ status, text }));
    s.on('error', reject);
    s.end(raw);
  });
}

test('over HTTP/2: owner trusted on loopback with a token configured; forty requests at once, ten of them open event streams, all on one connection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-h2-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-h2-work-'));
  const domain = 'senka-h2.local';
  await withCert(dir, domain);
  // A token, so auth.ts actually decides: without one every caller is the owner
  // and the `host` fill in front of it would go untested.
  const daemon = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', tlsDomain: domain, token: 'h2-test-secret' });
  const { port, close, tls } = await daemon.start();
  // Chromium's flow-control windows (6 MB a stream, 15 MB the connection), not
  // node's 64 KB default: with node's, the server never buffers enough for the
  // session-memory limit below to show, and the test would pass on a daemon
  // that freezes the real app.
  const session = connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false, maxSessionMemory: 200, settings: { initialWindowSize: 6_291_456 } });
  session.on('connect', () => session.setLocalWindowSize(15_728_640));
  try {
    assert.match(tls, /^https on/, `TLS did not come up: ${tls}`);
    // No token: trusted only as the owner on loopback, which auth.ts decides
    // from the `host` header HTTP/2 does not send.
    const created = await h2(session, 'POST', '/api/session', { title: 't', workDir: work, scope: [] });
    assert.equal(created.status, 200, `the owner on loopback creates a session over HTTP/2 with no token: ${created.text}`);
    // The same connection naming another host is not the owner (the Docker case in auth.ts).
    const foreign = await new Promise<number>((resolve, reject) => {
      const s = session.request({ ':method': 'GET', ':path': '/api/sessions', ':authority': 'evil.example.com' });
      s.on('response', (h) => resolve(Number(h[':status'])));
      s.on('error', reject);
      s.resume();
      s.end();
    });
    assert.equal(foreign, 401, 'a request through a non-local name still needs the token');
    const { id } = JSON.parse(created.text) as { id: string };

    const streams = Array.from({ length: 10 }, () => h2(session, 'GET', `/api/session/${id}/events`, undefined, true));
    const polls = Array.from({ length: 30 }, () => h2(session, 'GET', '/api/status'));
    const all = await Promise.race([
      Promise.all([...streams, ...polls]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('requests queued: not all forty answered in 20 s')), 20_000)),
    ]);
    assert.ok(all.every((r) => r.status === 200), `every request answered 200: ${all.map((r) => r.status).join(',')}`);
    const status = JSON.parse(all[all.length - 1]!.text) as { eventStreams?: Record<string, number> };
    assert.equal(status.eventStreams?.[id], 10, 'ten event streams open at once, beside thirty polls -- more than six, on one client session');

    // A 24 MB pasted video sent back while the panel keeps polling. With
    // node's default 10 MB session memory every poll during the download was
    // reset (ENHANCE_YOUR_CALM), measured 2026-10-15.
    const video = Buffer.alloc(24_000_000, 7);
    const up = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const s = session.request({ ':method': 'POST', ':path': `/api/image?session=${id}&name=v.mp4`, 'content-type': 'video/mp4' });
      let status = 0;
      let text = '';
      s.setEncoding('utf8');
      s.on('response', (h) => (status = Number(h[':status'])));
      s.on('data', (c: string) => (text += c));
      s.on('end', () => resolve({ status, text }));
      s.on('error', reject);
      s.end(video);
    });
    assert.equal(up.status, 200, `the video was stored: ${up.text}`);
    const vid = (JSON.parse(up.text) as { id: string }).id;
    // The polls start once the video is flowing -- started together with the
    // GET they finished before the file was even read, and proved nothing.
    let pollsDuring: Promise<{ status: number; text: string }[]> | null = null;
    const download = new Promise<number>((resolve, reject) => {
      const s = session.request({ ':method': 'GET', ':path': `/api/image/${vid}?session=${id}` });
      let n = 0;
      s.on('data', (c: Buffer) => {
        n += c.length;
        pollsDuring ??= Promise.all(Array.from({ length: 20 }, () => h2(session, 'GET', '/api/status')));
      });
      s.on('end', () => resolve(n));
      s.on('error', reject);
      s.end();
    });
    const got = await download;
    assert.notEqual(pollsDuring, null, 'the polls ran during the download');
    const during = [got, ...(await pollsDuring!)] as const;
    assert.equal(during[0], video.length, 'the whole video came back');
    assert.ok(
      (during.slice(1) as { status: number }[]).every((r) => r.status === 200),
      'every poll during the download answered',
    );
  } finally {
    // Closed with the app's connection still open. The daemon ends its event
    // streams itself before closing; this proves close() is not held by the session.
    const t0 = Date.now();
    await close();
    assert.ok(Date.now() - t0 < 10_000, `close() ended with the app's connection open (${Date.now() - t0} ms)`);
    session.destroy();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('connSocket is one object per connection; req.socket is not; host comes from :authority', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-h2-unit-'));
  const paths = await withCert(dir, 'senka-h2-unit.local');
  const { readFile } = await import('node:fs/promises');
  const seen: { conn: unknown; raw: unknown; host: unknown }[] = [];
  const server = createSecureServer({ cert: await readFile(paths.cert), key: await readFile(paths.key), allowHTTP1: true }, (req, res) => {
    const r = asHttp1Request(req);
    seen.push({ conn: connSocket(r), raw: r.socket, host: r.headers['host'] });
    res.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const session = connect(`https://127.0.0.1:${port}`, { rejectUnauthorized: false });
  try {
    await h2(session, 'GET', '/a');
    await h2(session, 'GET', '/b');
    assert.equal(seen.length, 2);
    assert.equal(seen[0]!.conn, seen[1]!.conn, 'the same connection object for both streams -- one identity lookup');
    assert.notEqual(seen[0]!.raw, seen[1]!.raw, 'req.socket differs per stream, which is why connSocket exists');
    assert.equal(seen[0]!.host, `127.0.0.1:${port}`, 'host filled from :authority');
  } finally {
    session.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** The private measurement branchState reads as `runningHealthy`. */
type Health = { checkRuntimeHealth(): Promise<void>; runtimeHealth: { healthy: boolean; reason: string } | null };

/** A git that knows only the loaded commit -- or nothing, for a version that cannot be read. */
const versionGit = (known: boolean) => async (args: readonly string[]) =>
  known && args.join(' ') === 'log -1 --format=%H %h %cI HEAD'
    ? { code: 0, text: 'aaaaaaaaaaaa1111 aaaaaaa 2026-11-02T10:00:00+01:00' }
    : { code: 128, text: 'unscripted' };

test('runtime health over https: healthy, measured in process -- the plain-http self-call never answered (2026-11-02)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-h2-health-'));
  const domain = 'senka-h2-health.local';
  await withCert(dir, domain);
  const daemon = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', tlsDomain: domain, updates: { git: versionGit(true), everyMs: 3_600_000 } });
  const { close, tls } = await daemon.start();
  try {
    assert.match(tls, /^https on/, `TLS did not come up: ${tls}`);
    const d = daemon as unknown as Health;
    await d.checkRuntimeHealth();
    assert.equal(d.runtimeHealth?.healthy, true, `"Živo u produkciji" needs this: ${d.runtimeHealth?.reason}`);
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('runtime health: not healthy before listening, nor when the loaded version cannot be read', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-h2-health-no-'));
  try {
    const idle = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', updates: { git: versionGit(true), everyMs: 3_600_000 } }) as unknown as Health;
    await idle.checkRuntimeHealth();
    assert.equal(idle.runtimeHealth?.healthy, false, 'never started: nothing serves it');
    const blind = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', updates: { git: versionGit(false), everyMs: 3_600_000 } });
    const { close } = await blind.start();
    try {
      const b = blind as unknown as Health;
      await b.checkRuntimeHealth();
      assert.equal(b.runtimeHealth?.healthy, false, 'no loaded version: production cannot be proven');
    } finally { await close(); }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
