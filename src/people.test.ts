/**
 * Who this daemon lets in, and what it knows about them.
 *
 * The security claim is deliberately small: possession of a secret, exactly as
 * before, plus a NAME learned from which secret matched. Most of what follows
 * pins the ways that claim could quietly become false -- a name that can be
 * asserted rather than proven, a token readable back off disk, a corrupt list
 * read as "nobody", or a revocation that does not revoke.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authorise, hashToken, refuseUnsafeBind } from './auth.ts';
import { invite, revoke, loadPeople, peopleFile } from './people.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-people-'));

/** A request from somewhere else, carrying a bearer token. */
const from = (token?: string) => ({
  headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  remoteAddress: '192.168.1.40',
});

test('a token is recognised as its person, and others are not', async () => {
  const dir = await root();
  const ana = await invite(dir, 'ana');
  const marko = await invite(dir, 'marko');
  const people = await loadPeople(dir);

  const a = authorise({ people }, from(ana));
  const m = authorise({ people }, from(marko));

  assert.equal(a.ok === true && a.who, 'ana');
  assert.equal(m.ok === true && m.who, 'marko');

  const wrong = authorise({ people }, from('not-a-real-token'));
  assert.equal(wrong.ok, false);
  assert.equal(wrong.ok === false && wrong.status, 403, 'presented something, but wrong');

  const none = authorise({ people }, from());
  assert.equal(none.ok === false && none.status, 401, 'presented nothing at all');
});

test('the stored list never contains a token', async () => {
  // A file that can hand back everyone's token is a worse thing to hold than
  // the tokens themselves -- and this file lives in the state directory, which
  // is the thing most likely to be backed up or synced.
  const dir = await root();
  const token = await invite(dir, 'ana');
  const raw = await readFile(peopleFile(dir), 'utf8');

  assert.ok(!raw.includes(token), 'the raw token is absent');
  assert.ok(raw.includes(hashToken(token)), 'its hash is what was kept');
});

test('a name cannot be asserted, only proven', async () => {
  // The whole value of attribution is that the name is a CONSEQUENCE of the
  // secret. If a header or body could name someone, a transcript saying "ana
  // approved this" would mean nothing.
  const dir = await root();
  const ana = await invite(dir, 'ana');
  const people = await loadPeople(dir);

  const claimed = authorise(
    { people },
    {
      headers: {
        authorization: `Bearer ${ana}`,
        'x-actor': 'marko',
        'x-user': 'marko',
      },
      remoteAddress: '192.168.1.40',
    },
  );

  assert.equal(claimed.ok === true && claimed.who, 'ana', 'the token decides, not the claim');
});

test('revoking one person leaves everyone else working', async () => {
  // The reason per-person tokens exist at all: with one shared secret,
  // removing one person meant rotating everybody.
  const dir = await root();
  const ana = await invite(dir, 'ana');
  const marko = await invite(dir, 'marko');

  assert.equal(await revoke(dir, 'ana'), true);
  const people = await loadPeople(dir);

  assert.equal(authorise({ people }, from(ana)).ok, false, 'ana is out');
  assert.equal(authorise({ people }, from(marko)).ok, true, 'marko is unaffected');
});

test('the shared token keeps working alongside named people', async () => {
  // Otherwise adding the first colleague locks out every script and phone
  // bookmark that already exists, which is how a migration gets reverted.
  const dir = await root();
  const ana = await invite(dir, 'ana');
  const people = await loadPeople(dir);

  const shared = authorise({ token: 'legacy-shared', people }, from('legacy-shared'));
  assert.equal(shared.ok === true && shared.who, 'owner');
  assert.equal(authorise({ token: 'legacy-shared', people }, from(ana)).ok, true);
});

test('loopback is still the owner, and still needs nothing', async () => {
  // Requiring a token on 127.0.0.1 would lock the owner out of their own
  // machine to defend against an attacker already on it.
  const dir = await root();
  await invite(dir, 'ana');
  const people = await loadPeople(dir);

  const local = authorise({ people }, { headers: { host: '127.0.0.1:7777' }, remoteAddress: '127.0.0.1' });
  assert.equal(local.ok === true && local.who, 'owner');
});

test('named people count as authentication for a wide bind', async () => {
  // Without this, moving from the shared token to per-person tokens refuses to
  // start -- and the obvious way out of that refusal is to put the shared
  // token back, undoing the change.
  assert.notEqual(refuseUnsafeBind('0.0.0.0', undefined), null, 'nothing configured: refused');
  assert.equal(
    refuseUnsafeBind('0.0.0.0', undefined, [{ name: 'ana', hash: 'a'.repeat(64) }]),
    null,
    'people are enough',
  );
});

test('a corrupt list is loud, never read as nobody', async () => {
  // Silently returning an empty list would drop everyone's access, and on a
  // wide bind it would look like the daemon merely refusing them.
  const dir = await root();
  await writeFile(peopleFile(dir), '{ this is not json', 'utf8');
  await assert.rejects(() => loadPeople(dir), /not valid JSON/);
});

test('a missing list is simply nobody', async () => {
  // The normal state of every existing install. Treating it as an error would
  // refuse to boot.
  assert.deepEqual(await loadPeople(await root()), []);
});

test('a byte-order mark does not break the list', async () => {
  // A file touched by a Windows editor has one, and JSON.parse throws on it.
  // Already measured on this machine, in package.json.
  const dir = await root();
  await writeFile(peopleFile(dir), `﻿[{"name":"ana","hash":"${'a'.repeat(64)}"}]`, 'utf8');
  assert.equal((await loadPeople(dir)).length, 1);
});

test('inviting the same name twice is refused, not silently reissued', async () => {
  // Reissuing would revoke the token that person is already using, and they
  // would find out by being locked out.
  const dir = await root();
  await invite(dir, 'ana');
  await assert.rejects(() => invite(dir, 'Ana'), /already on the list/);
});

test('a name that would render as something else is refused', async () => {
  // It ends up in transcripts and in JSON.
  const dir = await root();
  await assert.rejects(() => invite(dir, ''), /needs a name/);
  await assert.rejects(() => invite(dir, 'ana\nmarko'), /not a usable name/);
});

test('the reachable addresses never carry the token', async () => {
  // The status payload is logged, proxied and screenshotted. The client
  // already holds the token it authenticated with, so putting it here would
  // buy nothing and spend the one boundary this system keeps.
  const src = await (await import('node:fs/promises')).readFile(
    join(import.meta.dirname, 'daemon.ts'),
    'utf8',
  );
  const block = /reach: \{[\s\S]*?\},/.exec(src)?.[0] ?? '';

  assert.notEqual(block, '', 'the reach block exists');
  assert.ok(!/token:/.test(block), 'no token field');
  assert.ok(!/this\.opts\.token \?\?/.test(block.replace(/needsToken[^,]*,/, '')), 'and no token value');
  assert.match(block, /needsToken/, 'only whether one is needed');
});

test('a loopback daemon offers nothing to a phone', async () => {
  // Listing an address that will refuse the connection reads as a broken
  // daemon rather than as a deliberate bind.
  const { reachableAddresses } = await import('./auth.ts');
  const local = reachableAddresses('127.0.0.1');

  assert.equal(local.length, 1);
  assert.equal(local[0]?.kind, 'this machine');
});

test('a Tailscale address is offered first', async () => {
  // It is the one that works away from this Wi-Fi, which is the case a phone
  // link exists for.
  const { reachableAddresses } = await import('./auth.ts');
  const wide = reachableAddresses('0.0.0.0');

  // This machine may or may not be on a tailnet; the ordering rule is what is
  // asserted, not the presence of one.
  const kinds = wide.map((a) => a.kind);
  const tail = kinds.indexOf('Tailscale');
  const lan = kinds.indexOf('this network');
  if (tail >= 0 && lan >= 0) assert.ok(tail < lan, 'Tailscale before the LAN');
  assert.equal(kinds[kinds.length - 1], 'this machine', 'loopback last, never mistaken for sendable');
});

test('two tokens never collide into one identity', async () => {
  // A cheap check that the hash is actually per-token rather than per-name.
  const dir = await root();
  const a = await invite(dir, 'ana');
  const b = await invite(dir, 'marko');
  assert.notEqual(a, b);
  assert.notEqual(hashToken(a), hashToken(b));
});
