/**
 * HTTPS, and the microphone it exists for.
 *
 * A browser grants a page the microphone only in a secure context. Over
 * Tailscale on plain http the call is refused BEFORE any permission prompt,
 * so the button does nothing and nothing is logged -- the exact shape of
 * failure this project is built against.
 *
 * The valuable test here is the one that starts a real HTTPS listener with a
 * real certificate and fetches from it. Checking that a file was read proves
 * a file was read; it does not prove the socket speaks TLS.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, X509Certificate, createPrivateKey } from 'node:crypto';
import { connect } from 'node:tls';
import { loadTls, tlsExpiryProblem, tlsMessage, certPaths } from './tls.ts';
import { Daemon } from './daemon.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-tls-'));

/**
 * A real self-signed certificate, generated here.
 *
 * Node has no certificate-signing API, so this shells out to the one tool
 * every machine with Node also has: OpenSSL ships with Git for Windows and
 * with every Unix. If it is missing the TLS listener tests skip rather than
 * fail, because their absence is a missing tool and not a broken daemon.
 */
/**
 * Where OpenSSL is.
 *
 * Named by full path on Windows rather than trusted to PATH: Git ships it at
 * a known location and does not add it. Measured -- the first version of this
 * file called bare `openssl`, found nothing, and SKIPPED the only test that
 * proves the socket speaks TLS. It passed in 6ms while testing nothing, which
 * is the exact failure this project exists against.
 */
async function opensslPath(): Promise<string | null> {
  // `import`, not `require`: this file is an ES module, where `require` is
  // not defined. The first version used it inside a try/catch, so every
  // candidate threw ReferenceError and the function always answered null --
  // which read as "openssl is not installed" on a machine that has it.
  const { spawnSync } = await import('node:child_process');

  for (const p of [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe',
    '/usr/bin/openssl',
  ]) {
    const r = spawnSync(p, ['version'], { windowsHide: true });
    if (r.status === 0) return p;
  }
  return null;
}

async function selfSigned(dir: string, domain: string, exe: string): Promise<boolean> {
  const { spawnSync } = await import('node:child_process');
  const paths = certPaths(dir, domain);
  await mkdir(join(dir, 'tls'), { recursive: true });

  const r = spawnSync(
    exe,
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', paths.key,
      '-out', paths.cert,
      '-days', '1',
      '-subj', `/CN=${domain}`,
      '-addext', `subjectAltName=DNS:${domain}`,
    ],
    { windowsHide: true, encoding: 'utf8' },
  );
  return r.status === 0;
}

test('no domain is a distinct state from no certificate', async () => {
  // Three absences, three different actions. Collapsing them into "no
  // certificate" is what makes a person try the same fix twice.
  const dir = await root();

  const none = await loadTls(dir, null);
  assert.equal(none.kind, 'no-domain');

  const missing = await loadTls(dir, 'host.example.ts.net');
  assert.equal(missing.kind, 'no-files');
  assert.equal(missing.kind === 'no-files' && missing.domain, 'host.example.ts.net');
});

test('an empty certificate file is reported as empty, not as absent', async () => {
  // A zero-exit command that leaves a stub is the failure that looks like
  // success. Reporting it as "not found" sends the reader to the wrong place.
  const dir = await root();
  const paths = certPaths(dir, 'host.example.ts.net');
  await mkdir(join(dir, 'tls'), { recursive: true });
  await writeFile(paths.cert, '');
  await writeFile(paths.key, '');

  const s = await loadTls(dir, 'host.example.ts.net');
  assert.equal(s.kind, 'unreadable');
  assert.match(s.kind === 'unreadable' ? s.why : '', /empty/);
});

test('a file that is not a certificate is caught here, not at listen time', async () => {
  // Node throws about the TLS context, which names neither the file nor what
  // is wrong with it.
  const dir = await root();
  const paths = certPaths(dir, 'host.example.ts.net');
  await mkdir(join(dir, 'tls'), { recursive: true });
  await writeFile(paths.cert, 'this is not a certificate\n');
  await writeFile(paths.key, 'nor is this\n');

  const s = await loadTls(dir, 'host.example.ts.net');
  assert.equal(s.kind, 'unreadable');
  assert.match(s.kind === 'unreadable' ? s.why : '', /not a PEM/);
});

test('every message names an action, never only a state', async () => {
  // "no certificate" tells someone nothing they can do. The point of these
  // strings is the next step.
  const dir = await root();

  const noDomain = tlsMessage(await loadTls(dir, null));
  assert.match(noDomain, /microphone/, 'it says what breaks');

  const noFiles = tlsMessage(await loadTls(dir, 'host.example.ts.net'));
  assert.match(noFiles, /enable-https\.ps1/, 'and what to run');
});

test('the daemon serves HTTPS when a certificate is there', async () => {
  // The claim that matters: the socket speaks TLS. Everything above this line
  // proves a file was read.
  const dir = await root();
  const domain = 'senka-test.local';

  // A skip that cannot be silent. The first version of this test returned
  // early when openssl was not on PATH and reported PASS in six
  // milliseconds -- proving nothing, and looking exactly like proof.
  const exe = await opensslPath();
  assert.notEqual(exe, null, 'openssl is needed to make a test certificate; install it or add it to PATH');

  const made = await selfSigned(dir, domain, exe as string);
  assert.equal(made, true, 'openssl produced a certificate');

  const daemon = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', tlsDomain: domain });
  const { port, close, tls } = await daemon.start();

  try {
    assert.match(tls, /^https on/, `TLS did not come up: ${tls}`);

    // A self-signed certificate is not trusted, which is correct -- so the
    // fetch is told to accept it for this test only. A fetch that failed the
    // name check would prove the socket is TLS just as well, but less
    // clearly.
    const before = process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
    process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = '0';
    try {
      const r = await fetch(`https://127.0.0.1:${port}/api/status`);
      assert.equal(r.status, 200, 'the daemon answered over https');
      const body = (await r.json()) as { reach?: { scheme?: string; certDomain?: string } };
      assert.equal(body.reach?.scheme, 'https', 'and says so, so the client builds https links');
      assert.equal(body.reach?.certDomain, domain, 'naming the host the certificate is for');
    } finally {
      if (before === undefined) delete process.env['NODE_TLS_REJECT_UNAUTHORIZED'];
      else process.env['NODE_TLS_REJECT_UNAUTHORIZED'] = before;
    }
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a renewed certificate is served without a restart, and one about to expire is said', async () => {
  // 2026-12-19: the certificate expired under a running daemon that still said "https on".
  const dir = await root();
  const domain = 'senka-test.local';
  const exe = await opensslPath();
  assert.notEqual(exe, null, 'openssl is needed to make a test certificate; install it or add it to PATH');
  assert.equal(await selfSigned(dir, domain, exe as string), true);

  const first = await loadTls(dir, domain);
  assert.match(tlsExpiryProblem(first) ?? '', /expires on .* not renewed/, 'one day left is said');
  assert.match(tlsExpiryProblem(first, Date.now() + 2 * 86_400_000) ?? '', /expired on/);
  assert.equal(tlsExpiryProblem(first, Date.now() - 30 * 86_400_000), null, 'a month left is not');

  const daemon = new Daemon({ port: 0, stateRoot: dir, providers: [], system: 't', tlsDomain: domain, tlsCheckMs: 50 });
  const { port, close } = await daemon.start();
  const served = () =>
    new Promise<string>((resolve, reject) => {
      const s = connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => {
        resolve(s.getPeerCertificate().fingerprint256);
        s.destroy();
      });
      s.on('error', reject);
    });
  const onDisk = async () => {
    const s = await loadTls(dir, domain);
    assert.equal(s.kind, 'ready');
    return s.kind === 'ready' ? new X509Certificate(s.material.cert).fingerprint256 : '';
  };
  try {
    const before = await served();
    assert.equal(before, await onDisk());
    assert.equal(await selfSigned(dir, domain, exe as string), true, 'the renewal');
    const renewed = await onDisk();
    assert.notEqual(renewed, before);
    const until = Date.now() + 15_000;
    while ((await served()) !== renewed && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.equal(await served(), renewed, 'the same daemon serves the new certificate');
  } finally {
    await close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a missing certificate leaves the daemon on http rather than dead', async () => {
  // A daemon that refuses to start because it has no certificate is worse
  // than one that starts and says the microphone will not work.
  const dir = await root();
  const daemon = new Daemon({
    port: 0,
    stateRoot: dir,
    providers: [],
    system: 't',
    tlsDomain: 'nothing-here.ts.net',
  });

  const { port, close, tls } = await daemon.start();
  try {
    assert.match(tls, /^http only/);
    const r = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(r.status, 200, 'it still serves');

    const body = (await r.json()) as { reach?: { scheme?: string; microphone?: string } };
    assert.equal(body.reach?.scheme, 'http');
    assert.match(body.reach?.microphone ?? '', /microphone/, 'and the reason reaches the client');
  } finally {
    await close();
  }
});

test('the client builds its link from the reported scheme, not a constant', async () => {
  // An http:// link against an HTTPS daemon fails to connect, and one built
  // against the IP rather than the certificate's name fails the name check.
  // Both read as a broken daemon rather than as a wrong link.
  const { readFile } = await import('node:fs/promises');
  const ui = await readFile(join(import.meta.dirname, '..', 'web', 'settings-ui.js'), 'utf8');

  assert.match(ui, /const scheme = reach\.scheme \?\? 'http'/, 'the scheme comes from the daemon');
  assert.match(ui, /reach\.certDomain/, 'and the host from the certificate when there is one');
  assert.ok(!/`http:\/\/\$\{a\.host\}/.test(ui), 'no hard-coded http link remains');
});

test('the key is never logged, reported, or sent anywhere', async () => {
  // It is a private key. The rule is the same as for the token: it exists to
  // be used, never to be seen.
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(join(import.meta.dirname, 'tls.ts'), 'utf8');
  const daemonSrc = await readFile(join(import.meta.dirname, 'daemon.ts'), 'utf8');

  assert.ok(!/console\.log[^;]*\bkey\b/.test(src), 'tls.ts never prints the key');

  // The status payload may name the certificate's DOMAIN and nothing else
  // from the material. Sliced from the start of the block to the next
  // top-level key rather than matched by a lazy brace pair, which stops at
  // the first nested `}` and measures a fragment.
  const start = daemonSrc.indexOf('reach: {');
  assert.notEqual(start, -1, 'the reach block exists');
  const reach = daemonSrc.slice(start, daemonSrc.indexOf('\n        ...(this.startupProblems', start));
  assert.ok(reach.length > 200, `the whole block was captured, got ${reach.length} chars`);

  assert.ok(!/material\.key/.test(reach), 'it carries no key material');
  assert.ok(!/\bkey\s*[:,]/.test(reach), 'and no key field');
  assert.match(reach, /certDomain/, 'only the name the certificate is for');
});
