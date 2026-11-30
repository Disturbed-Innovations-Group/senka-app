/**
 * The profile store, and the one property that justifies its existence.
 *
 * `people.json` is the authentication list. This file proves that nothing about
 * profiles can reach it: an invite/revoke cycle leaves `profiles.json` untouched
 * byte for byte, and a corrupt `profiles.json` leaves `authorise()` working.
 * Those two assertions are the whole reason the data lives in a second file.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { Profiles, loadProfiles, profilesFile, avatarDir, newAvatarId, NAME_MAX, ROLE_MAX } from './profiles.ts';
import { invite, revoke, loadPeople } from './people.ts';
import { authorise, hashToken } from './auth.ts';

async function root(tag: string): Promise<string> {
  return await mkdtemp(join(tmpdir(), `senka-prof-${tag}-`));
}

describe('profiles file', () => {
  it('a missing file is an empty store, not a problem', async () => {
    const dir = await root('none');
    const p = new Profiles(dir);
    await p.load();
    assert.equal(p.reason(), null);
    assert.deepEqual(p.get('owner'), {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('round-trips text through a SECOND instance, so it came off disk', async () => {
    const dir = await root('rt');
    const w = new Profiles(dir);
    await w.setText('owner', 'Korisnik', 'Vlasnik');

    const r = new Profiles(dir);
    await r.load();
    assert.equal(r.get('owner').displayName, 'Korisnik');
    assert.equal(r.get('owner').role, 'Vlasnik');
    assert.match(String(r.get('owner').updatedAt), /^\d{4}-\d{2}-\d{2}T/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('a corrupt file reads as EMPTY with a reason -- it never throws', async () => {
    const dir = await root('corrupt');
    await writeFile(profilesFile(dir), '{ not json', 'utf8');

    const p = new Profiles(dir);
    // The mirror image of loadPeople, which throws on purpose. A bad profile
    // file must not stop a daemon from serving conversations.
    await p.load();
    assert.notEqual(p.reason(), null);
    assert.match(String(p.reason()), /not valid JSON/);
    assert.deepEqual(p.get('owner'), {});
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('an ARRAY is refused with a reason, not read as records', async () => {
    const dir = await root('array');
    await writeFile(profilesFile(dir), '[{"displayName":"x"}]', 'utf8');
    const p = new Profiles(dir);
    await p.load();
    assert.match(String(p.reason()), /keyed by name/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('a corrupt profiles file leaves AUTHENTICATION working', async () => {
    const dir = await root('auth');
    const token = await invite(dir, 'Korisnik');
    await writeFile(profilesFile(dir), 'rubbish', 'utf8');

    const p = new Profiles(dir);
    await p.load();
    assert.notEqual(p.reason(), null, 'the profile store is broken');

    // And the thing that actually matters still works.
    const people = await loadPeople(dir);
    const v = authorise(
      { token: '', people },
      { headers: { authorization: `Bearer ${token}` }, remoteAddress: '100.64.0.9' },
    );
    assert.equal(v.ok, true);
    assert.equal(v.ok === true ? v.who : '', 'Korisnik');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('RETRIES after a problem, so a hand-fixed file is picked up', async () => {
    const dir = await root('retry');
    await writeFile(profilesFile(dir), 'broken', 'utf8');
    const p = new Profiles(dir);
    await p.load();
    assert.notEqual(p.reason(), null);

    await writeFile(profilesFile(dir), '{"owner":{"role":"fixed"}}', 'utf8');
    await p.load();
    assert.equal(p.reason(), null);
    assert.equal(p.get('owner').role, 'fixed');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe('profiles never touch the people list', () => {
  it('an invite/revoke cycle leaves profiles.json BYTE-IDENTICAL', async () => {
    const dir = await root('cycle');
    const p = new Profiles(dir);
    await p.setText('owner', 'Korisnik', 'Vlasnik');
    await p.setAvatar('owner', newAvatarId());
    const before = await readFile(profilesFile(dir), 'utf8');

    // The measured hazard this design avoids: people.ts rebuilds each record as
    // {name, hash} and drops everything else, and invite/revoke rewrite the
    // whole file from that trimmed array. Had the profile lived there, this
    // cycle would have erased it.
    await invite(dir, 'Kolega');
    await revoke(dir, 'Kolega');

    const after = await readFile(profilesFile(dir), 'utf8');
    assert.equal(after, before, 'profiles.json must be untouched by invite/revoke');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('writing a profile does not create or modify people.json', async () => {
    const dir = await root('nopeople');
    const p = new Profiles(dir);
    await p.setText('owner', 'Korisnik', 'Vlasnik');

    const people = await readFile(join(dir, 'people.json'), 'utf8').catch(() => null);
    assert.equal(people, null, 'no people.json should exist');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('a profile for a name that is NOT a person is kept', async () => {
    // `owner` has no record in people.json and never will -- it is a literal
    // returned by authorise. A store that only served enrolled people would
    // leave the owner looking at the chip they complained about.
    const dir = await root('owner');
    const p = new Profiles(dir);
    await p.setText('owner', 'Korisnik', 'Vlasnik');
    const again = new Profiles(dir);
    await again.load();
    assert.equal(again.get('owner').displayName, 'Korisnik');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe('what a profile will accept', () => {
  it('trims, and truncates to the documented limits', async () => {
    const dir = await root('limits');
    const p = new Profiles(dir);
    const saved = await p.setText('owner', `  ${'n'.repeat(NAME_MAX + 20)}  `, 'r'.repeat(ROLE_MAX + 50));
    assert.equal(saved.displayName?.length, NAME_MAX);
    assert.equal(saved.role?.length, ROLE_MAX);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('strips control characters and zero-width marks', async () => {
    const dir = await root('ctrl');
    const p = new Profiles(dir);
    // A name pasted out of a document brings these along. They must never reach
    // a transcript, a title attribute or a log line.
    const saved = await p.setText('owner', 'Kori\u0000snik​', 'Vla\nsnik');
    assert.equal(saved.displayName, 'Korisnik');
    assert.equal(saved.role, 'Vlasnik');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('an empty value CLEARS the field rather than storing a blank', async () => {
    const dir = await root('clear');
    const p = new Profiles(dir);
    await p.setText('owner', 'Korisnik', 'Vlasnik');
    const cleared = await p.setText('owner', '', '');
    assert.equal(cleared.displayName, undefined);
    assert.equal(cleared.role, undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('refuses an avatarId that is not a uuid -- it becomes a filename', async () => {
    const dir = await root('badid');
    await writeFile(profilesFile(dir), JSON.stringify({ owner: { avatarId: '../../etc/passwd' } }), 'utf8');
    const p = new Profiles(dir);
    await p.load();
    assert.equal(p.get('owner').avatarId, undefined);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('drops unknown fields, and says so by keeping only what it declares', async () => {
    const dir = await root('unknown');
    await writeFile(
      profilesFile(dir),
      JSON.stringify({ owner: { displayName: 'A', invented: 'x', role: 'R' } }),
      'utf8',
    );
    const { byName } = await loadProfiles(dir);
    assert.deepEqual(Object.keys(byName.get('owner') ?? {}).sort(), ['displayName', 'role']);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe('avatar bookkeeping', () => {
  it('a new upload deletes the bytes it replaces', async () => {
    const dir = await root('swap');
    const dirAv = avatarDir(dir);
    await mkdir(dirAv, { recursive: true });

    const first = newAvatarId();
    await writeFile(join(dirAv, first), Buffer.from([1, 2, 3]));
    await writeFile(join(dirAv, `${first}.type`), 'image/png', 'utf8');

    const p = new Profiles(dir);
    await p.setAvatar('owner', first);

    const second = newAvatarId();
    await writeFile(join(dirAv, second), Buffer.from([4, 5, 6]));
    await writeFile(join(dirAv, `${second}.type`), 'image/png', 'utf8');
    await p.setAvatar('owner', second);

    assert.equal(p.get('owner').avatarId, second);
    // The old id lived only in the record, so a file left behind would be an
    // orphan nothing can reach.
    assert.equal(await readFile(join(dirAv, first)).catch(() => null), null);
    assert.equal(await readFile(join(dirAv, `${first}.type`), 'utf8').catch(() => null), null);
    // And the new one is still there.
    assert.notEqual(await readFile(join(dirAv, second)).catch(() => null), null);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('clearing the picture removes its bytes too', async () => {
    const dir = await root('clearav');
    const dirAv = avatarDir(dir);
    await mkdir(dirAv, { recursive: true });
    const id = newAvatarId();
    await writeFile(join(dirAv, id), Buffer.from([7]));
    await writeFile(join(dirAv, `${id}.type`), 'image/png', 'utf8');

    const p = new Profiles(dir);
    await p.setAvatar('owner', id);
    await p.clearAvatar('owner');

    assert.equal(p.get('owner').avatarId, undefined);
    assert.equal(await readFile(join(dirAv, id)).catch(() => null), null);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('setting the SAME id twice does not delete the file it points at', async () => {
    const dir = await root('same');
    const dirAv = avatarDir(dir);
    await mkdir(dirAv, { recursive: true });
    const id = newAvatarId();
    await writeFile(join(dirAv, id), Buffer.from([9]));

    const p = new Profiles(dir);
    await p.setAvatar('owner', id);
    await p.setAvatar('owner', id);

    assert.notEqual(await readFile(join(dirAv, id)).catch(() => null), null, 'the picture must survive');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe('the write is atomic', () => {
  it('leaves no temp file behind', async () => {
    const dir = await root('tmp');
    const p = new Profiles(dir);
    await p.setText('owner', 'Korisnik', 'Vlasnik');
    const { readdir } = await import('node:fs/promises');
    const left = (await readdir(dir)).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(left, []);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('hashToken is untouched by any of this', () => {
    // A canary: if a future change reaches into auth.ts, this is the cheapest
    // place it shows up.
    assert.match(hashToken('abc'), /^[0-9a-f]{64}$/);
  });
});
