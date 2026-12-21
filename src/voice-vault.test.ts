/**
 * The voice reads the owner's Obsidian vault (voice-vault.ts): it finds a note by
 * the owner's spoken words, reads it, and never reports an unreadable vault as empty.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vaultRead, vaultSearch } from './voice-vault.ts';

test('a note is found by spoken words without accents and in another case, read whole, and a missing vault is an error', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  try {
    await mkdir(join(vault, 'Projects', 'Senka', 'Decisions'), { recursive: true });
    await mkdir(join(vault, 'Daily'));
    await mkdir(join(vault, '.obsidian'));
    await mkdir(join(vault, 'Templates'));
    await writeFile(join(vault, 'Projects', 'Senka', 'Decisions', 'Google glas staje na 2 dolara dnevno.md'), '# Odluka\n\nIkonica u ćošku ekrana pokazuje trošak glasa.\n');
    await writeFile(join(vault, 'Daily', '2026-12-17.md'), `## Urađeno\n\n${'- nešto drugo\n'.repeat(900)}- Senka u uglu: ikonica i prečica predate redu\n- kraj\n`);
    await writeFile(join(vault, '.obsidian', 'workspace.md'), 'ikonica ikonica');
    await writeFile(join(vault, 'Templates', 'Odluka.md'), 'ikonica');

    const found = await vaultSearch(vault, 'ikonicu u cosku');
    assert.match(found, /^2 note\(s\) match/);
    const lines = found.split('\n');
    assert.match(lines[1] ?? '', /^- Projects\/Senka\/Decisions\/Google glas staje na 2 dolara dnevno\.md \(\d{4}-\d\d-\d\d\)$/, 'the note that holds both words comes first');
    assert.match(found, /> Ikonica u ćošku ekrana pokazuje trošak glasa\./);
    assert.match(found, /- Daily\/2026-12-17\.md/);
    assert.doesNotMatch(found, /workspace|Templates/, 'settings and templates are not the record');

    assert.match(await vaultSearch(vault, 'vodokotlić'), /^Nothing in the vault holds any of: vodokotl/);
    assert.equal(await vaultSearch(vault, 'a i'), 'Give a few key words to look for.');

    assert.match(await vaultRead(vault, 'Projects/Senka/Decisions/Google glas staje na 2 dolara dnevno.md'), /^Projects\/Senka\/Decisions\/Google glas staje na 2 dolara dnevno\.md:\n# Odluka/);
    assert.match(await vaultRead(vault, 'google glas staje na 2 dolara dnevno'), /# Odluka/, 'a name alone finds it');
    // A long daily note is read from the line the owner asked about, not from its top.
    const long = await vaultRead(vault, 'Daily/2026-12-17', 'ikonica prečica');
    assert.match(long, /\(long: from line 90\d of 90\d\)/);
    assert.match(long, /Senka u uglu: ikonica i prečica predate redu/);
    assert.match(await vaultRead(vault, 'nema je'), /^There is no note "nema je"/);

    await assert.rejects(vaultSearch(join(vault, 'gone'), 'ikonica'), /ENOENT/);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test('the note whose own line says it comes before a big index that holds every word somewhere (measured 2026-12-19)', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  try {
    await mkdir(join(vault, 'Daily'));
    // An index: both words are in it, far apart, among hundreds of lines -- by words counted over the whole note it came first.
    await writeFile(join(vault, 'MEMORY.md'), `- prečice: gola slova ne rade dok se kuca\n${'- nešto treće\n'.repeat(300)}- slike se čuvaju u folderu sesije\n`);
    await writeFile(join(vault, 'Daily', '2026-12-09.md'), '- Kuća u Blenderu: objavljeno 26 parova slika pre i posle.\n');
    await writeFile(join(vault, 'Daily', '2026-12-17.md'), '- Polje za kucanje skače, a ukucano nestane.\n');

    const found = await vaultSearch(vault, 'slike kuće');
    const lines = found.split('\n');
    assert.match(lines[0] ?? '', /^2 note\(s\) match/, 'the note about typing ("kucanje", "ukucano") is not about the house');
    assert.match(lines[1] ?? '', /^- Daily\/2026-12-09\.md/);
    assert.match(lines[2] ?? '', /> - Kuća u Blenderu: objavljeno 26 parova slika pre i posle\./);
    assert.match(found, /- MEMORY\.md/);
    assert.match(await vaultSearch(vault, 'kućama'), /^2 note\(s\) match/, 'any case of the word finds the others');
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test('a place that cannot be looked at is said; a link whose target is gone is not', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  try {
    await writeFile(join(vault, 'zoo.md'), 'flamingo');
    await symlink(join(vault, 'nema'), join(vault, 'gone'), 'junction');
    assert.doesNotMatch(await vaultSearch(vault, 'flamingo'), /could not be read/);
    await symlink(join(vault, 'loop'), join(vault, 'loop'), 'junction');
    assert.match(await vaultSearch(vault, 'flamingo'), /1 note\(s\) or folder\(s\) could not be read/);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});
