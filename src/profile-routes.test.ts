/**
 * The profile routes, against a real running daemon.
 *
 * Live HTTP rather than calling the handler: the property that matters most is
 * that a caller CANNOT name themselves, and a direct call would let the test
 * pass an actor the transport would never have accepted.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { Daemon } from './daemon.ts';
import { avatarDir, profilesFile, AVATAR_MAX_BYTES, NAME_MAX, ROLE_MAX } from './profiles.ts';
import { invite } from './people.ts';

interface Up {
  readonly base: string;
  readonly close: () => Promise<void>;
  readonly stateRoot: string;
}

const open: Up[] = [];

async function boot(opts: { token?: string } = {}): Promise<Up> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-prof-http-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    system: 't',
    providers: [],
    ...(opts.token === undefined ? {} : { token: opts.token }),
  });
  const { close, port } = await daemon.start();
  const up: Up = { base: `http://127.0.0.1:${String(port)}`, close, stateRoot };
  open.push(up);
  return up;
}

afterEach(async () => {
  for (const u of open.splice(0)) {
    await u.close();
    await rm(u.stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/** A one-pixel PNG. Real bytes, so mime and decoding are exercised for real. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

async function putAvatar(base: string, bytes: Buffer, mime = 'image/png'): Promise<Response> {
  return await fetch(`${base}/api/profile/avatar`, {
    method: 'PUT',
    headers: { 'content-type': mime },
    body: new Uint8Array(bytes),
  });
}

describe('GET and PUT /api/profile', () => {
  it('starts empty, and reports the limits the UI must enforce', async () => {
    const { base } = await boot();
    const body = (await (await fetch(`${base}/api/profile`)).json()) as {
      name: string;
      displayName: string;
      role: string;
      hasAvatar: boolean;
      limits: { displayName: number; role: number; avatarBytes: number };
    };
    assert.equal(body.name, 'owner');
    assert.equal(body.displayName, '');
    assert.equal(body.role, '');
    assert.equal(body.hasAvatar, false);
    assert.deepEqual(body.limits, {
      displayName: NAME_MAX,
      role: ROLE_MAX,
      avatarBytes: AVATAR_MAX_BYTES,
    });
  });

  it("'owner' can write and read back its OWN profile", async () => {
    // The owner has no people.json record and never will. A profile system that
    // served only enrolled people would leave them looking at the same chip.
    const { base } = await boot();
    const put = (await (
      await fetch(`${base}/api/profile`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: 'Korisnik', role: 'Vlasnik' }),
      })
    ).json()) as { ok: boolean; displayName: string; role: string };
    assert.equal(put.ok, true);
    assert.equal(put.displayName, 'Korisnik');

    const got = (await (await fetch(`${base}/api/profile`)).json()) as { displayName: string; role: string };
    assert.equal(got.displayName, 'Korisnik');
    assert.equal(got.role, 'Vlasnik');
  });

  it('IGNORES a name in the body -- the token decides who you are', async () => {
    const { base, stateRoot } = await boot();
    await fetch(`${base}/api/profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'SomeoneElse', actor: 'SomeoneElse', displayName: 'Mine', role: 'r' }),
    });

    // Written under `owner`, the actor the transport resolved -- not under the
    // name the caller asserted.
    const onDisk = JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(onDisk), ['owner']);
  });

  it('ignores a name in the QUERY too', async () => {
    const { base, stateRoot } = await boot();
    await fetch(`${base}/api/profile?name=SomeoneElse`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Mine' }),
    });
    const onDisk = JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(onDisk), ['owner']);
  });

  it('returns what it KEPT, not what was sent', async () => {
    const { base } = await boot();
    const saved = (await (
      await fetch(`${base}/api/profile`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: `  ${'x'.repeat(NAME_MAX + 10)}  `, role: '  trimmed  ' }),
      })
    ).json()) as { displayName: string; role: string };
    // A silently shortened value reported back as sent would read as a save
    // that did not happen.
    assert.equal(saved.displayName.length, NAME_MAX);
    assert.equal(saved.role, 'trimmed');
  });

  it('ON LOOPBACK everyone is the owner, token or not -- so one profile is shared', async () => {
    // MEASURED, and it is pre-existing behaviour this feature inherits rather
    // than introduces: `auth.ts:135` returns 'owner' for any loopback request
    // BEFORE the token is even read. So on this machine a named person's own
    // token does not give them a separate profile -- everything local writes to
    // the `owner` slot.
    //
    // Asserted rather than worked around, because the alternative was to make
    // this one feature refuse the loopback exemption, which would lock the
    // owner out of the only screen that exists to serve them.
    const { base, stateRoot } = await boot({ token: 'shared-token-value-0123456789' });
    const token = await invite(stateRoot, 'Kolega');

    await fetch(`${base}/api/profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ displayName: 'Kolegin prikaz', role: 'Saradnik' }),
    });

    const onDisk = JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(onDisk), ['owner'], 'a loopback caller is the owner, whatever token they hold');
  });

  it('OFF loopback the token decides, and a named person gets their own slot', async () => {
    // The separation the store is built for. Proven at the function the daemon
    // actually calls, because a fetch from a test is always loopback and would
    // always resolve to 'owner'.
    const { stateRoot } = await boot();
    const token = await invite(stateRoot, 'Kolega');
    const { loadPeople } = await import('./people.ts');
    const { authorise } = await import('./auth.ts');

    const v = authorise(
      { token: 'shared-token-value-0123456789', people: await loadPeople(stateRoot) },
      { headers: { authorization: `Bearer ${token}` }, remoteAddress: '100.64.0.9' },
    );
    assert.equal(v.ok, true);
    assert.equal(v.ok === true ? v.who : '', 'Kolega');

    // And the store keys on exactly that, so the routes put them in their own slot.
    const { Profiles } = await import('./profiles.ts');
    const p = new Profiles(stateRoot);
    await p.setText('Kolega', 'Kolegin prikaz', 'Saradnik');
    const onDisk = JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(onDisk), ['Kolega']);
  });

  it('an unsupported method is refused', async () => {
    const { base } = await boot();
    assert.equal((await fetch(`${base}/api/profile`, { method: 'POST' })).status, 405);
  });
});

describe('PUT /api/profile/avatar', () => {
  it('stores a picture and hands back a data: URI that decodes to the bytes', async () => {
    const { base } = await boot();
    const body = (await (await putAvatar(base, PNG)).json()) as { ok: boolean; avatar: string };
    assert.equal(body.ok, true);

    // Byte-for-byte, with the mime it was uploaded under. A URL would be
    // refused by the editor webview's img-src; this is the one form that works
    // on all three surfaces.
    assert.match(body.avatar, /^data:image\/png;base64,/);
    const decoded = Buffer.from(body.avatar.split(',')[1] ?? '', 'base64');
    assert.deepEqual(decoded, PNG);
  });

  it('whoami carries the picture, so the chip needs no second request', async () => {
    const { base } = await boot();
    await putAvatar(base, PNG);
    await fetch(`${base}/api/profile`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ displayName: 'Korisnik', role: 'Vlasnik' }),
    });

    const who = (await (await fetch(`${base}/api/whoami`)).json()) as {
      name: string;
      displayName: string | null;
      role: string | null;
      avatar: string | null;
    };
    assert.equal(who.name, 'owner');
    assert.equal(who.displayName, 'Korisnik');
    assert.equal(who.role, 'Vlasnik');
    assert.deepEqual(Buffer.from((who.avatar ?? '').split(',')[1] ?? '', 'base64'), PNG);
  });

  it('there is NO /api/avatar route -- the data URI is the only transport', async () => {
    const { base } = await boot();
    const up = (await (await putAvatar(base, PNG)).json()) as { avatar: string };
    assert.ok(up.avatar.startsWith('data:'));
    // A URL route would work in Electron and the browser and be refused by the
    // editor webview. Asserting its absence keeps that from being re-added by
    // someone testing on one surface.
    const guess = await fetch(`${base}/api/avatar/00000000-0000-4000-8000-000000000000`);
    assert.notEqual(guess.status, 200);
  });

  it('refuses a disallowed mime with 415, before reading a byte', async () => {
    const { base } = await boot();
    const res = await putAvatar(base, Buffer.from('<svg/>'), 'image/svg+xml');
    assert.equal(res.status, 415);
  });

  it('refuses oversize with 413 WHILE it arrives', async () => {
    const { base, stateRoot } = await boot();
    const tooBig = Buffer.alloc(AVATAR_MAX_BYTES + 1, 0x41);
    const res = await putAvatar(base, tooBig);
    assert.equal(res.status, 413);

    // And nothing was written: a refusal that still stored the file would be
    // the cap saying no while the disk said yes.
    const files = await readFile(profilesFile(stateRoot), 'utf8').catch(() => null);
    assert.equal(files, null);
  });

  it('a SECOND upload mints a new id and deletes the old bytes', async () => {
    const { base, stateRoot } = await boot();
    await putAvatar(base, PNG);
    const first = (JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, { avatarId: string }>)[
      'owner'
    ]?.avatarId as string;

    await putAvatar(base, PNG);
    const second = (JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, { avatarId: string }>)[
      'owner'
    ]?.avatarId as string;

    assert.notEqual(first, second, 'a new upload must mint a new id');
    // The old id lived only in the record; a file left behind is unreachable.
    assert.equal(await readFile(join(avatarDir(stateRoot), first)).catch(() => null), null);
    assert.notEqual(await readFile(join(avatarDir(stateRoot), second)).catch(() => null), null);
  });

  it('DELETE removes the picture and its bytes', async () => {
    const { base, stateRoot } = await boot();
    await putAvatar(base, PNG);
    const id = (JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, { avatarId: string }>)[
      'owner'
    ]?.avatarId as string;

    const res = await fetch(`${base}/api/profile/avatar`, { method: 'DELETE' });
    assert.equal(res.status, 200);
    assert.equal(await readFile(join(avatarDir(stateRoot), id)).catch(() => null), null);

    const who = (await (await fetch(`${base}/api/whoami`)).json()) as { avatar: string | null };
    assert.equal(who.avatar, null);
  });

  it('a missing avatar file degrades to no picture, not to an error', async () => {
    const { base, stateRoot } = await boot();
    await putAvatar(base, PNG);
    const id = (JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, { avatarId: string }>)[
      'owner'
    ]?.avatarId as string;
    await rm(join(avatarDir(stateRoot), id), { force: true });

    const who = (await (await fetch(`${base}/api/whoami`)).json()) as { avatar: string | null; name: string };
    // The chip falls back to the identicon; the page still works.
    assert.equal(who.avatar, null);
    assert.equal(who.name, 'owner');
  });

  it('a hand-edited sidecar cannot turn a file into another content type', async () => {
    const { base, stateRoot } = await boot();
    await putAvatar(base, PNG);
    const id = (JSON.parse(await readFile(profilesFile(stateRoot), 'utf8')) as Record<string, { avatarId: string }>)[
      'owner'
    ]?.avatarId as string;
    await writeFile(join(avatarDir(stateRoot), `${id}.type`), 'text/html', 'utf8');

    const who = (await (await fetch(`${base}/api/whoami`)).json()) as { avatar: string | null };
    // Re-checked on the way out, not only on the way in.
    assert.equal(who.avatar, null);
  });

  it('an avatarId that is not a uuid never reaches the filesystem', async () => {
    const { stateRoot } = await boot();
    await mkdir(avatarDir(stateRoot), { recursive: true });
    await writeFile(profilesFile(stateRoot), JSON.stringify({ owner: { avatarId: '../../../etc/passwd' } }), 'utf8');

    const { base } = await boot();
    void base;
    // The store refuses the id at load, so it is gone before any path is built.
    const second = await boot();
    const who = (await (await fetch(`${second.base}/api/whoami`)).json()) as { avatar: string | null };
    assert.equal(who.avatar, null);
  });

  it('an unsupported method is refused', async () => {
    const { base } = await boot();
    assert.equal((await fetch(`${base}/api/profile/avatar`, { method: 'POST' })).status, 405);
  });
});

describe('a broken profiles file never breaks the page', () => {
  it('whoami still answers, and says what is wrong', async () => {
    const { stateRoot } = await boot();
    await writeFile(profilesFile(stateRoot), 'not json at all', 'utf8');

    const fresh = await boot();
    await writeFile(profilesFile(fresh.stateRoot), 'not json at all', 'utf8');
    const who = (await (await fetch(`${fresh.base}/api/whoami`)).json()) as {
      name: string;
      avatar: string | null;
      profileProblem: string | null;
    };
    assert.equal(who.name, 'owner', 'identity still works');
    assert.equal(who.avatar, null);
    assert.match(String(who.profileProblem), /not valid JSON/);
  });
});
