/**
 * The file the editor reads to find the daemon and prove it may talk to it.
 *
 * What these pin is the part that was silently broken for the owner: a daemon
 * with a token, an editor without one, and a Settings panel that rendered
 * controls nothing behind them could reach.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type AddressInfo } from 'node:net';

import { writeDiscovery, clearDiscovery, discoveryPath } from './discovery.ts';

// These tests pin the DEFAULT port's ownership (7777). A daemon on a non-default
// port exports SENKA_PORT into its workers' environment; a test inheriting that
// reads OWNED_PORT=7791, treats every write at 7777 as "not mine", and never
// writes the file the assertion then reads -- ENOENT for reasons unrelated to
// the code under test. MEASURED 2026-09-26 (TODO -162): SENKA_PORT=7791 turns
// this file from 9/9 into 3/9. This file owns the default, so clear the variable
// before any test binds it.
delete process.env['SENKA_PORT'];

test('the token the daemon runs with is what the editor gets', async () => {
  // The whole point. Anything else here -- a second token, a derived one, an
  // empty string -- leaves the panel on the 401 it was already getting.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  const problem = await writeDiscovery(
    { port: 7777, scheme: 'http', host: '127.0.0.1', token: 'TOK-abc123', pid: 42, startedUtc: '2026-09-21T10:00:00.000Z' },
    home,
  );
  assert.equal(problem, null, `writing should succeed: ${problem}`);

  const parsed = JSON.parse(await readFile(discoveryPath(home), 'utf8')) as Record<string, unknown>;
  assert.equal(parsed['token'], 'TOK-abc123');
  assert.equal(parsed['port'], 7777);
  assert.equal(parsed['scheme'], 'http');
});

test('a daemon with no token writes an EMPTY one, not a missing field', async () => {
  // Running without a token is a legitimate setup, and the reader distinguishes
  // "no token needed" from "field absent, so something is wrong with the file".
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await writeDiscovery({ port: 7777, scheme: 'http', host: '127.0.0.1', token: '', pid: 1, startedUtc: 'x' }, home);
  const parsed = JSON.parse(await readFile(discoveryPath(home), 'utf8')) as Record<string, unknown>;
  assert.equal(parsed['token'], '', 'present and empty');
  assert.ok('token' in parsed, 'the field exists');
});

test('a clean exit takes the token with it', async () => {
  // A token for a dead port opens nothing, but leaving it behind means the next
  // editor session sends a stale header at whatever binds that port next.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await writeDiscovery({ port: 7777, scheme: 'http', host: '127.0.0.1', token: 'TOK', pid: 1, startedUtc: 'x' }, home);
  await stat(discoveryPath(home));

  assert.equal(await clearDiscovery({ pid: 1, port: 7777, startedUtc: 'x' }, home), null);
  await assert.rejects(() => stat(discoveryPath(home)), /ENOENT/);

  // And clearing a file that is already gone is not an error: the daemon can be
  // killed twice, and a second close must not throw inside shutdown.
  assert.equal(await clearDiscovery({ pid: 1, port: 7777, startedUtc: 'x' }, home), null);
});

test('the real process pid round-trips, so a live daemon does clean up its own file', async () => {
  // The path close() takes: written with process.pid, cleared with the same
  // record. A type drift between what is written and what is compared would
  // leave every token on disk with all the explicit-pid tests still green.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  const mine = { port: 7777, scheme: 'https' as const, host: 'h', token: 'T', pid: process.pid, startedUtc: new Date().toISOString() };
  await writeDiscovery(mine, home);
  assert.equal(await clearDiscovery(mine, home), null);
  await assert.rejects(() => stat(discoveryPath(home)), /ENOENT/);
});

test('a second daemon in the SAME process does not take the first one\'s file', async () => {
  // A test process runs several daemons under one pid, so pid alone is not
  // ownership. The instance is: same pid, different start.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await writeDiscovery({ port: 7777, scheme: 'https', host: 'h', token: 'LIVE', pid: process.pid, startedUtc: 'first' }, home);
  assert.equal(await clearDiscovery({ pid: process.pid, port: 8791, startedUtc: 'second' }, home), null);
  const parsed = JSON.parse(await readFile(discoveryPath(home), 'utf8')) as Record<string, unknown>;
  assert.equal(parsed['startedUtc'], 'first');
});

test('a torn file is left in place and SAID, not silently skipped', async () => {
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await mkdir(join(home, '.senka'), { recursive: true });
  await writeFile(discoveryPath(home), '{"port":7777,"tok', 'utf8');
  const problem = await clearDiscovery({ pid: process.pid, port: 7777, startedUtc: 'x' }, home);
  assert.match(problem ?? '', /does not parse/);
  await stat(discoveryPath(home));
});

test("a daemon that did not write the file leaves it alone on exit", async () => {
  // Measured 2026-10-01: the live daemon (7777) was up and answering, and its
  // file was gone. The test suite had started and closed daemons on test ports;
  // writing was already guarded by port, clearing was not, so every close
  // removed the LIVE daemon's file and the editor panel lost its address and
  // token until the next restart.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await writeDiscovery({ port: 7777, scheme: 'https', host: 'h', token: 'LIVE', pid: 4242, startedUtc: 'x' }, home);

  assert.equal(await clearDiscovery({ pid: 9999, port: 8791, startedUtc: 'y' }, home), null);

  const parsed = JSON.parse(await readFile(discoveryPath(home), 'utf8')) as Record<string, unknown>;
  assert.equal(parsed['pid'], 4242, "the live daemon's file survives another process's exit");
  assert.equal(parsed['token'], 'LIVE');
});

test('a write failure is REPORTED, never thrown', async () => {
  // A daemon that refuses to start because it could not write a convenience
  // file is worse than one that starts and says the editor needs the token by
  // hand. Provoked with a path collision: `.senka` as a FILE.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await writeFile(join(home, '.senka'), 'not a directory', 'utf8');

  const problem = await writeDiscovery(
    { port: 7777, scheme: 'http', host: '127.0.0.1', token: 'TOK-CANARY', pid: 1, startedUtc: 'x' },
    home,
  );
  assert.equal(typeof problem, 'string', 'it answers with a problem');
  // The message may name the path -- that is not a secret. The VALUE must not
  // be in it: this string goes onto the startup problem list, which the panel
  // shows and the transcript can record.
  assert.equal(/CANARY/.test(String(problem)), false, 'the token is not in the message');
});

test('the file is restricted to this account', async (t) => {
  // It holds a token. On Windows the real work is icacls, and a machine
  // without it reports that rather than pretending the file is protected.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  const problem = await writeDiscovery({ port: 7777, scheme: 'http', host: '127.0.0.1', token: 'TOK', pid: 1, startedUtc: 'x' }, home);

  if (problem !== null) {
    // A reported restriction failure is an acceptable outcome -- it is the
    // honest one -- but it must name the situation rather than be silent.
    assert.match(problem, /icacls|restrict|permission/i, `an unexpected problem: ${problem}`);
    return;
  }

  if (process.platform !== 'win32') {
    const s = await stat(discoveryPath(home));
    assert.equal(s.mode & 0o077, 0, 'no group or other access');
    return;
  }

  // Windows: read the ACL back and assert inheritance is gone. Measured rather
  // than assumed, because `chmod` on Windows sets a read-only attribute and
  // nothing about who may read the file.
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync('icacls', [discoveryPath(home)], { encoding: 'utf8' });
  if (r.error !== undefined) {
    t.skip('icacls is not available on this machine');
    return;
  }
  const acl = r.stdout ?? '';
  assert.equal(/BUILTIN\\Users|Everyone/i.test(acl), false, `the ACL still grants others: ${acl}`);
});

test('the extension reads the same shape the daemon writes', async () => {
  // A contract test across two packages that never import each other. The
  // daemon writing `{token}` while the reader expects `{auth}` is a silent
  // failure with exactly the symptom this whole change exists to fix: a 401
  // nobody can explain.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await writeDiscovery({ port: 7777, scheme: 'http', host: '127.0.0.1', token: 'TOK-xyz', pid: 1, startedUtc: 'x' }, home);

  const src = await readFile(join(process.cwd(), 'extension', 'src', 'extension.ts'), 'utf8');
  // The reader looks under ~/.senka/daemon.json for a `token` field.
  assert.match(src, /'\.senka', 'daemon\.json'/, 'the extension reads the same path');
  // The fields, not the exact cast. That cast named one field when the reader
  // only wanted a token; it names four now that the same file carries the
  // address too, and a test pinned to its spelling fails on the growth rather
  // than on a drift between the two sides.
  for (const field of ['scheme', 'host', 'port', 'token']) {
    assert.match(src, new RegExp(`${field}\\?: unknown`), `the extension reads ${field}`);
  }

  // And the path helper agrees with the literal the extension uses.
  assert.equal(discoveryPath(home), join(home, '.senka', 'daemon.json'));
});

test('a half-written file does not take the editor down', async () => {
  // The daemon restarts while the editor is open, so the reader can catch the
  // file mid-write. It must fall back to sending no header, which is what it
  // did before this file existed.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await mkdir(join(home, '.senka'), { recursive: true });
  await writeFile(discoveryPath(home), '{"port":7777,"tok', 'utf8');

  // The reader's logic, exercised directly: JSON.parse throws, the catch
  // returns ''. Mirrored here because the extension is not importable from a
  // node test (it requires the `vscode` module).
  let token = 'unchanged';
  try {
    const parsed: unknown = JSON.parse(await readFile(discoveryPath(home), 'utf8'));
    token = typeof parsed === 'object' && parsed !== null && typeof (parsed as { token?: unknown }).token === 'string'
      ? String((parsed as { token?: unknown }).token)
      : '';
  } catch {
    token = '';
  }
  assert.equal(token, '', 'a broken file means no header, not a crash');
});

test('a daemon on another port never overwrites the main one', async () => {
  // MEASURED 2026-09-21, live and by accident: a probe daemon on a test port
  // overwrote this file with an EMPTY token while the real daemon required one.
  // The editor would then have sent no header and got the same 401 this whole
  // change exists to remove -- reintroduced by the mechanism meant to fix it,
  // and invisible, because both files are perfectly well-formed.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));

  // The real daemon, on the port the editor talks to.
  await writeDiscovery({ port: 7777, scheme: 'http', host: '127.0.0.1', token: 'REAL', pid: 1, startedUtc: 'x' }, home);

  // A probe on a test port. It must be SILENT here.
  const problem = await writeDiscovery({ port: 8791, scheme: 'http', host: '127.0.0.1', token: '', pid: 2, startedUtc: 'y' }, home);
  assert.equal(problem, null, 'a non-owning daemon reports no problem');

  const parsed = JSON.parse(await readFile(discoveryPath(home), 'utf8')) as Record<string, unknown>;
  assert.equal(parsed['token'], 'REAL', 'the real token survived');
  assert.equal(parsed['port'], 7777, 'and so did its port');
});

/** A real listener, so "the owner is serving" is a fact and not a stub. */
async function listening(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((s) => s.destroy());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return { port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function ownerFile(home: string, owner: Record<string, unknown>): Promise<void> {
  await mkdir(join(home, '.senka'), { recursive: true });
  await writeFile(discoveryPath(home), JSON.stringify(owner), 'utf8');
}

/**
 * A daemon started the way the 2026-10-08 probe was: `SENKA_PORT=7796`, so the
 * port guard sees it as the owner of its own port.
 */
async function writeAsProbe(home: string): Promise<string | null> {
  process.env['SENKA_PORT'] = '7796';
  try {
    return await writeDiscovery({ port: 7796, scheme: 'http', host: '127.0.0.1', token: 'PROBE', pid: 2, startedUtc: 'p' }, home);
  } finally {
    delete process.env['SENKA_PORT'];
  }
}

async function readOwner(home: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(discoveryPath(home), 'utf8')) as Record<string, unknown>;
}

test('a probe with its own SENKA_PORT does not take the file from a LIVE daemon', async () => {
  // MEASURED 2026-10-08: a probe started with SENKA_PORT=7796 passed the port
  // guard (it compares against the process's OWN SENKA_PORT), wrote 7796/http
  // over the live daemon's file, and died. Every editor session after that
  // dialled the dead port. Here the owner is alive -- pid exists AND its port
  // answers -- so the probe must leave the file alone, and say so.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  const owner = await listening();
  try {
    await ownerFile(home, { port: owner.port, scheme: 'https', host: 'h', token: 'LIVE', pid: process.pid, startedUtc: 'o' });
    const problem = await writeAsProbe(home);
    assert.match(String(problem), new RegExp(`live daemon \\(pid ${process.pid}, port ${owner.port}\\)`), 'deferring is said');
    assert.equal(/LIVE|PROBE/.test(String(problem)), false, 'no token in the message');
    const parsed = await readOwner(home);
    assert.equal(parsed['token'], 'LIVE', 'the live owner keeps its token');
    assert.equal(parsed['port'], owner.port, 'and its port');
  } finally {
    await owner.close();
  }
});

test('the canonical daemon takes the file back even from a LIVE probe', async () => {
  // The order the first version of this guard got wrong: the probe writes while
  // 7777 is down for a restart, then the real daemon comes back. "First live
  // writer keeps it" would leave every client on the probe -- and on a dead
  // port once the probe dies. Discovery is written once, at startup, so the
  // real daemon would never get another chance.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  const probe = await listening();
  try {
    await ownerFile(home, { port: probe.port, scheme: 'http', host: '127.0.0.1', token: 'PROBE', pid: process.pid, startedUtc: 'p' });
    assert.equal(
      await writeDiscovery({ port: 7777, scheme: 'https', host: 'h', token: 'REAL', pid: 2, startedUtc: 'r' }, home),
      null,
    );
    const parsed = await readOwner(home);
    assert.equal(parsed['token'], 'REAL');
    assert.equal(parsed['port'], 7777);
  } finally {
    await probe.close();
  }
});

test('a dead owner\'s file is taken -- port closed', async () => {
  // The other side of the same guard: a file left by a daemon that is gone must
  // not lock anyone out, or the dead-port failure just moves.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  const gone = await listening();
  await gone.close();
  await ownerFile(home, { port: gone.port, scheme: 'http', host: '127.0.0.1', token: 'STALE', pid: process.pid, startedUtc: 'o' });
  assert.equal(await writeAsProbe(home), null);
  assert.equal((await readOwner(home))['token'], 'PROBE');
});

test('a dead owner\'s file is taken -- pid gone even though something answers its port', async () => {
  // Alive is pid AND port. A port that answers for some other program does not
  // make a dead daemon's file worth keeping.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  const other = await listening();
  try {
    await ownerFile(home, { port: other.port, scheme: 'http', host: '127.0.0.1', token: 'STALE', pid: 2_147_000_000, startedUtc: 'o' });
    assert.equal(await writeAsProbe(home), null);
    assert.equal((await readOwner(home))['token'], 'PROBE');
  } finally {
    await other.close();
  }
});

test('a file holding JSON null does not throw out of writeDiscovery', async () => {
  // JSON.parse('null') returns null without throwing; reading .pid off it would
  // escape writeDiscovery, which must never throw -- it would stop daemon startup.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await mkdir(join(home, '.senka'), { recursive: true });
  await writeFile(discoveryPath(home), 'null', 'utf8');
  assert.equal(await writeAsProbe(home), null);
  assert.equal((await readOwner(home))['token'], 'PROBE');
});

test('the host a client must USE is carried, not guessed', async () => {
  // MEASURED 2026-09-22: with a Tailscale certificate the daemon serves HTTPS,
  // and that certificate is issued for mainunit.tail0example.ts.net with NO IP
  // among its names. https://127.0.0.1:7777 is refused outright
  // (ERR_TLS_CERT_ALTNAME_INVALID) while the same request to the certificate
  // name answers with every row. A client told only scheme and port would
  // swap one broken address for another -- which is what my first fix did.
  const home = await mkdtemp(join(tmpdir(), 'senka-disc-'));
  await writeDiscovery(
    { port: 7777, scheme: 'https', host: 'mainunit.tail0example.ts.net', token: 'T', pid: 1, startedUtc: 'x' },
    home,
  );
  const parsed = JSON.parse(await readFile(discoveryPath(home), 'utf8')) as Record<string, unknown>;
  assert.equal(parsed['host'], 'mainunit.tail0example.ts.net', 'the cert name, not loopback');

  // And the extension builds its url from all three, not from a literal.
  const src = await readFile(join(process.cwd(), 'extension', 'src', 'extension.ts'), 'utf8');
  assert.ok(src.includes(String.fromCharCode(36) + "{d.scheme}://" + String.fromCharCode(36) + "{d.host}:" + String.fromCharCode(36) + "{d.port}"), 'scheme, host and port all come from the file');
  // Comments stripped first: the phrase appears in prose explaining WHY that
  // address is refused, and a probe that cannot tell code from commentary
  // fails on the explanation of the very bug it guards.
  const code = src
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//') && !line.trimStart().startsWith('*'))
    .join('\n');
  assert.equal(code.includes('https://127.0.0.1'), false, 'no hard-coded https loopback in CODE');
});
