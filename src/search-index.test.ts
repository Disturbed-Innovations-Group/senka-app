/**
 * The one search index (search-index.ts): it answers as the full reading did, it is
 * brought up to date by the originals' stamps, and a damaged file is started again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchIndex } from './search-index.ts';
import type { Record_ } from './state.ts';
import { sessionsFound } from './voice-find.ts';
import { termsOf, vaultSearch } from './voice-vault.ts';

const said = (at: string, text: string): Record_ => ({ t: 'user', at, text }) as Record_;

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-index-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('one original is replaced whole, never doubled, and a removed one is dropped', () => withDir(async (dir) => {
  const index = new SearchIndex(join(dir, 'i.db'));
  try {
    const row = (part: number, body: string) => ({ part, at: '2026-12-20', title: '', body });
    index.put('note', 'a', '1', [row(0, 'flamingo na jezeru')]);
    index.put('note', 'a', '2', [row(0, 'flamingo u zoo vrtu')]);
    index.put('note', 'b', '1', [row(0, 'druga beleska o flamingu')]);
    assert.equal(index.stamps('note').get('a'), '2');
    assert.deepEqual(index.matchNotes(termsOf('flamingo'), 10).map((m) => m.key).sort(), ['a', 'b']);
    assert.equal(index.matchNotes(termsOf('jezeru'), 10).length, 0, 'the old text is gone');
    index.keepOnly('note', new Set(['b']));
    assert.equal(index.stamps('note').get('a'), undefined);
    assert.deepEqual(index.matchNotes(termsOf('flamingo'), 10).map((m) => m.key), ['b']);
    assert.equal(index.matchSessions(termsOf('flamingo'), ['a', 'b'], 10).length, 0, 'sessions and notes are apart');
  } finally {
    index.close();
  }
}));

test('a damaged index file is started again from the originals, never an error to the search', () => withDir(async (dir) => {
  const file = join(dir, 'i.db');
  const first = new SearchIndex(file);
  first.put('note', 'a', '1', [{ part: 0, at: '', title: '', body: 'flamingo' }]);
  first.close();
  // Measured 2026-12-20: cut to 60 % the file read "database disk image is malformed".
  const bytes = await readFile(file);
  await writeFile(file, bytes.subarray(0, Math.floor(bytes.length * 0.6)));
  const again = new SearchIndex(file);
  try {
    // Either it opened empty or the first use threw it away: the next use works, and the stamp is gone so the original is read again.
    try {
      again.stamps('note').get('a');
    } catch {
      /* thrown away and opened anew; the caller searches the old way this once */
    }
    assert.equal(again.stamps('note').get('a'), undefined);
    again.put('note', 'a', '1', [{ part: 0, at: '', title: '', body: 'flamingo' }]);
    assert.equal(again.matchNotes(termsOf('flamingo'), 10).length, 1);
  } finally {
    again.close();
  }
  await writeFile(file, 'not a database at all');
  const garbage = new SearchIndex(file);
  try {
    assert.equal(garbage.matchNotes(termsOf('flamingo'), 10).length, 0);
  } finally {
    garbage.close();
  }
}));

test('sessions through the index: best fit first, whole words only, and a new message is found at the next search', () => withDir(async (dir) => {
  const talks: Record<string, Record_[]> = {
    house: [said('2026-11-28T10:00:00.000Z', 'Napravi model kuće u Blenderu.'), said('2026-11-29T10:00:00.000Z', 'U kući fali stepenište, a slike kuće su mračne.'), said('2026-12-01T10:00:00.000Z', 'Referentne slike su u folderu.')],
    typing: [said('2026-12-19T09:00:00.000Z', 'Polje za kucanje skače, a ukucano nestane. Zakucan je i kursor.')],
    other: [said('2026-12-18T09:00:00.000Z', 'Pošalji slike timu.')],
  };
  const rows = [{ id: 'typing', title: 'Polje za unos' }, { id: 'other', title: 'Nedeljni izveštaj' }, { id: 'house', title: 'Kuca Dizajn Blender Unreal' }];
  const read: string[] = [];
  const index = new SearchIndex(join(dir, 'i.db'));
  try {
    const src = {
      sessions: async () => rows,
      conversation: async (id: string) => (read.push(id), talks[id] ?? null),
      index: () => index,
      stamp: async (id: string) => (talks[id] === undefined ? null : String(talks[id].length)),
    };
    const found = (await sessionsFound(src, termsOf('referentne slike kuće'))).split('\n');
    assert.match(found[0] ?? '', /^SESSIONS: 2 of 3 hold the words/);
    assert.match(found[1] ?? '', /^- "Kuca Dizajn Blender Unreal" \(id house, last said 2026-12-01; in 3 message\(s\), and in its title\)/);
    assert.match(found[2] ?? '', /^- "Nedeljni izveštaj" \(id other, last said 2026-12-18; in 1 message\(s\)\): Pošalji slike timu\.$/);
    assert.doesNotMatch(found.join('\n'), /Polje za unos/, '"kucanje" begins with "kuc" but is not the house');

    assert.match(await sessionsFound(src, termsOf('kod vodokotlić')), /holds: vodokotlic\./);
    const capped = await sessionsFound(src, termsOf('kod slike'), 1);
    assert.match(capped, /at least 1 of 3 hold the words.*match limit/);
    assert.match(capped, /in at least 1 message/);
    assert.match(capped, /session index looked for: slik\./);

    // Nothing changed: no log is read again but the two shown.
    read.length = 0;
    await sessionsFound(src, termsOf('kuća'));
    assert.deepEqual(read.sort(), ['house']);

    talks['typing']!.push(said('2026-12-20T09:00:00.000Z', 'A kuća ima novi krov.'));
    assert.match(await sessionsFound(src, termsOf('krov')), /id typing, last said 2026-12-20; in 1 message\(s\)\): A kuća ima novi krov\./);

    // An unreadable log is said, never "nothing was said".
    const broken = { ...src, stamp: async (id: string) => (id === 'house' ? null : String(talks[id]?.length ?? 0)) };
    assert.match(await sessionsFound(broken, termsOf('stepenište')), /1 session\(s\) could not be read just now/);
  } finally {
    index.close();
  }
}));

test('the vault through the index answers as reading every note does, and follows a new and a removed note', () => withDir(async (dir) => {
  const vault = join(dir, 'vault');
  await mkdir(join(vault, 'Daily'), { recursive: true });
  await writeFile(join(vault, 'MEMORY.md'), `- prečice: gola slova ne rade dok se kuca\n${'- nešto treće\n'.repeat(300)}- slike se čuvaju u folderu sesije\n`);
  await writeFile(join(vault, 'Daily', '2026-12-09.md'), '- Kuća u Blenderu: objavljeno 26 parova slika pre i posle.\n');
  await writeFile(join(vault, 'Daily', '2026-12-17.md'), '- Polje za kucanje skače, a ukucano nestane.\n');
  const index = new SearchIndex(join(dir, 'i.db'));
  try {
    for (const q of ['slike kuće', 'kućama', 'prečice', 'vodokotlić']) {
      assert.equal(await vaultSearch(vault, q, 6, index), await vaultSearch(vault, q, 6), q);
    }
    await writeFile(join(vault, 'Daily', '2026-12-20.md'), '- Flamingo je stigao.\n');
    assert.match(await vaultSearch(vault, 'flamingo', 6, index), /^1 note\(s\) match[^\n]*\n- Daily\/2026-12-20\.md/);
    await rm(join(vault, 'Daily', '2026-12-20.md'));
    assert.match(await vaultSearch(vault, 'flamingo', 6, index), /^Nothing in the vault holds any of: flaming/);
  } finally {
    index.close();
  }
}));

test('a closed index stays closed: a late use throws instead of opening the file again', () => withDir(async (dir) => {
  const file = join(dir, 'i.db');
  const index = new SearchIndex(file);
  index.close();
  assert.throws(() => index.stamps('note').get('x'), /closed/);
  // Nothing holds the file, so it can be removed (on Windows an open handle refuses this).
  await rm(file);
  await rm(`${file}-wal`, { force: true });
  await rm(`${file}-shm`, { force: true });
}));

test('an index started again in the middle of a search is not believed: the sessions are read instead', () => withDir(async (dir) => {
  const index = new SearchIndex(join(dir, 'i.db'));
  try {
    const src = {
      index: () => index,
      sessions: async () => [{ id: 'zoo', title: 'Zoo' }],
      conversation: async () => [said('2026-12-20T10:00:00.000Z', 'Flamingo stoji na jednoj nozi.')],
      stamp: async () => '1',
    };
    assert.match(await sessionsFound(src, termsOf('flamingo')), /1 of 1 hold the words/);
    // The vault's half of the same search finds the file damaged while this half waits for a stamp.
    const damaged = { ...src, stamp: async () => {
      const inner = index as unknown as { shut(): void; remove(): void; open(): void };
      inner.shut();
      inner.remove();
      inner.open();
      return '1';
    } };
    assert.match(await sessionsFound(damaged, termsOf('flamingo')), /1 of 1 hold the words/);
  } finally {
    index.close();
  }
}));
