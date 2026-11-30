/**
 * Telling a container from the owner on a loopback connection.
 *
 * The parsers run against output in the exact shape this machine's netstat and
 * tasklist print; the decision runs with a stubbed lookup for every branch; and
 * one test opens a REAL loopback connection from this process and asks the
 * real lookup who is on the other end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { effectiveRemote, nameFromLsof, nameFromTasklist, peerProcess, pidFromNetstat, remoteNote, settledRemote, type PeerAnswer } from './peer-process.ts';
import { authorise } from './auth.ts';

const NETSTAT = [
  '',
  'Active Connections',
  '',
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    0.0.0.0:7777           0.0.0.0:0              LISTENING       4120',
  '  TCP    127.0.0.1:7777         127.0.0.1:59602        ESTABLISHED     4120',
  '  TCP    127.0.0.1:59602        127.0.0.1:7777         ESTABLISHED     36720',
  '  TCP    127.0.0.1:59600        127.0.0.1:7777         HERGESTELLT     11560',
  '  TCP    127.0.0.2:59610        127.0.0.1:7777         ESTABLISHED     777',
  '  TCP    [::1]:61000            [::1]:7777             ESTABLISHED     900',
  '  UDP    0.0.0.0:5353           *:*                                    2222',
].join('\r\n');

const S = { host: '127.0.0.1', port: 7777 };

test('netstat: the CLIENT row of a loopback connection names its pid, whatever the state word', () => {
  assert.equal(pidFromNetstat(NETSTAT, S, { host: '127.0.0.1', port: 59602 }), 36720);
  assert.equal(pidFromNetstat(NETSTAT, S, { host: '127.0.0.1', port: 59600 }), 11560, 'a localized state column does not matter');
  assert.equal(pidFromNetstat(NETSTAT, { host: '::1', port: 7777 }, { host: '::1', port: 61000 }), 900, 'IPv6 loopback');
  assert.equal(pidFromNetstat(NETSTAT, S, { host: '::ffff:127.0.0.1', port: 59602 }), 36720, 'IPv4-mapped form');
  assert.equal(pidFromNetstat(NETSTAT, S, { host: '127.0.0.1', port: 59610 }), null, 'another loopback address on the same port is not this client');
  assert.equal(pidFromNetstat(NETSTAT, S, { host: '127.0.0.1', port: 12345 }), null);
});

test('tasklist CSV gives the image name, lower case, without .exe', () => {
  assert.equal(nameFromTasklist('"com.docker.backend.exe","36720","Console","2","56,176 K"\r\n'), 'com.docker.backend');
  assert.equal(nameFromTasklist('INFO: No tasks are running which match the specified criteria.'), null);
});

const sock = (o: { remoteAddress?: string; remotePort?: number; localPort?: number; senkaVerified?: true }) => ({ localAddress: '127.0.0.1', ...o });
const said = (a: PeerAnswer) => async () => a;
const TOKEN = 'tok-0123456789';

test('a container proxy is not the owner -- and a forged local Host header does not help', async () => {
  const s = sock({ remoteAddress: '127.0.0.1', remotePort: 59602, localPort: 7777 });
  const remote = await effectiveRemote(s, said({ name: 'com.docker.backend' }), 'win32');
  assert.equal(remote, 'client:com.docker.backend');
  const v = authorise({ token: TOKEN }, { headers: { host: 'localhost:7777' }, remoteAddress: remote });
  assert.equal(v.ok, false);
  assert.match(remoteNote(remote) ?? '', /"com\.docker\.backend" is not one of the owner's clients/);
  assert.equal(settledRemote(s), 'client:com.docker.backend', 're-dispatch carries the verdict');
});

test('an unknown program or a tunnel is not the owner either: an allow-list, not a deny-list', async () => {
  for (const name of ['gvproxy', 'wslrelay', 'cloudflared', 'ssh', 'ngrok', 'python']) {
    const remote = await effectiveRemote(sock({ remoteAddress: '127.0.0.1', remotePort: 1, localPort: 7777 }), said({ name }), 'win32');
    assert.equal(remote, `client:${name}`, name);
  }
});

test('the owner\'s own programs stay the owner', async () => {
  for (const name of ['chrome', 'msedge', 'code', 'senka', 'node', 'curl', 'claude']) {
    const remote = await effectiveRemote(sock({ remoteAddress: '127.0.0.1', remotePort: 2, localPort: 7777 }), said({ name }), 'win32');
    assert.equal(remote, '127.0.0.1', name);
    assert.equal(authorise({ token: TOKEN }, { headers: { host: '127.0.0.1:7777' }, remoteAddress: remote }).ok, true, name);
  }
});

test('a lookup that cannot answer, or throws, is NOT the owner, and says why', async () => {
  const a = await effectiveRemote(sock({ remoteAddress: '127.0.0.1', remotePort: 3, localPort: 7777 }), said({ why: 'netstat failed: ETIMEDOUT' }), 'win32');
  assert.equal(a, 'unverified:netstat failed: ETIMEDOUT');
  assert.match(remoteNote(a) ?? '', /could not be identified \(netstat failed: ETIMEDOUT\)/);
  const b = await effectiveRemote(sock({ remoteAddress: '::1', remotePort: 4, localPort: 7777 }), async () => Promise.reject(new Error('boom')), 'win32');
  assert.match(b, /^unverified:lookup threw: Error: boom/);
  assert.equal(await effectiveRemote(sock({ remoteAddress: '127.0.0.1' }), said({ name: 'curl' }), 'win32'), 'unverified:no port pair');
  assert.match(settledRemote(sock({ remoteAddress: '127.0.0.1' })), /^unverified:/, 'undecided reads as remote');
});

// The shape `lsof -nP +c 0 -iTCP@127.0.0.1:59602 -sTCP:ESTABLISHED -Fpcn` prints:
// the daemon's own socket for the pair, and the client's.
const LSOF = [
  'p4120', 'cnode', 'f23', 'n127.0.0.1:7777->127.0.0.1:59602',
  'p36720', 'ccom.docker.backend', 'f41', 'n127.0.0.1:59602->127.0.0.1:7777',
  'p900', 'cGoogle Chrome Helper', 'f12', 'n[::1]:61000->[::1]:7777',
].join('\n');

test('lsof (macOS): the CLIENT row names the program, never the daemon\'s own row for the same pair', () => {
  assert.equal(nameFromLsof(LSOF, S, { host: '127.0.0.1', port: 59602 }), 'com.docker.backend');
  assert.equal(nameFromLsof(LSOF, { host: '::1', port: 7777 }, { host: '::1', port: 61000 }), 'google chrome helper', 'IPv6, full name, lower case');
  assert.equal(nameFromLsof(LSOF, S, { host: '127.0.0.1', port: 5 }), null, 'no row: null, never a guess');
  assert.equal(nameFromLsof('', S, { host: '127.0.0.1', port: 59602 }), null);
});

test('macOS is checked like Windows: Docker\'s backend needs the token, the owner\'s browser does not', async () => {
  assert.equal(await effectiveRemote(sock({ remoteAddress: '127.0.0.1', remotePort: 7, localPort: 7777 }), said({ name: 'com.docker.backend' }), 'darwin'), 'client:com.docker.backend');
  assert.equal(await effectiveRemote(sock({ remoteAddress: '127.0.0.1', remotePort: 8, localPort: 7777 }), said({ name: 'google chrome helper' }), 'darwin'), '127.0.0.1');
  assert.match(await effectiveRemote(sock({ remoteAddress: '127.0.0.1', remotePort: 9, localPort: 7777 }), said({ why: 'lsof failed: 1' }), 'darwin'), /^unverified:/);
});

test('non-loopback, other platforms and the in-process stand-in are passed through', async () => {
  let asked = 0;
  const lookup = async (): Promise<PeerAnswer> => {
    asked++;
    return { name: 'com.docker.backend' };
  };
  assert.equal(await effectiveRemote(sock({ remoteAddress: '100.64.0.2', remotePort: 1, localPort: 7777 }), lookup, 'win32'), '100.64.0.2');
  assert.equal(await effectiveRemote(sock({ remoteAddress: '127.0.0.1', remotePort: 1, localPort: 7777 }), lookup, 'linux'), '127.0.0.1');
  assert.equal(await effectiveRemote(sock({ remoteAddress: 'client:x', senkaVerified: true }), lookup, 'win32'), 'client:x');
  assert.equal(asked, 0);
  assert.equal(remoteNote('127.0.0.1'), null);
});

test('looked up once per connection', async () => {
  let asked = 0;
  const s = sock({ remoteAddress: '127.0.0.1', remotePort: 5, localPort: 7777 });
  const lookup = async (): Promise<PeerAnswer> => {
    asked++;
    return { name: 'code' };
  };
  await effectiveRemote(s, lookup, 'win32');
  await effectiveRemote(s, lookup, 'win32');
  assert.equal(asked, 1);
});

test('LIVE: the real lookup names this very process as the peer of its own loopback connection', { skip: process.platform !== 'win32' && 'netstat/tasklist are Windows' }, async (t) => {
  let seen: Socket | null = null;
  const srv = http.createServer((req, res) => {
    seen = req.socket;
    res.end('ok');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = (srv.address() as AddressInfo).port;
  const agent = new http.Agent({ keepAlive: true });
  t.after(() => agent.destroy());
  await new Promise<void>((r) => http.get({ host: '127.0.0.1', port, agent }, (res) => res.resume().on('end', r)));
  assert.ok(seen !== null);
  const s = seen as Socket;
  const a = await peerProcess({ host: s.localAddress ?? '127.0.0.1', port: s.localPort ?? 0 }, { host: s.remoteAddress ?? '', port: s.remotePort ?? 0 });
  assert.deepEqual(a, { name: 'node' });
  assert.equal(await effectiveRemote(s), '127.0.0.1');
});
