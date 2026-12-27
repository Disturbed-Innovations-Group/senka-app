/**
 * The Obsidian daily log keeps the vault's own hierarchy, and only ever adds.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { insertEntry, formatHead, formatPoints, projectPrefix, writeJournal, localDay, findProject, safeNoteName, isInside } from './journal.ts';

const DAY = '2026-09-25';

/** Every original line is still there, in order: the file was only added to. */
function onlyAdded(before: string, after: string): boolean {
  const a = after.split('\n');
  let i = 0;
  for (const line of before.split('\n')) {
    while (i < a.length && a[i] !== line) i++;
    if (i === a.length) return false;
    i++;
  }
  return true;
}

test('a new day gets the vault shape: # day, ## Urađeno, the entry', () => {
  const out = insertEntry('', 's1', '- **Senka — x** (`b` `abc`) %% senka:s1 %%', ['  - Dokaz: y'], DAY);
  assert.equal(out, `# ${DAY}\n\n## Urađeno\n\n- **Senka — x** (\`b\` \`abc\`) %% senka:s1 %%\n  - Dokaz: y\n`);
});

test('a new entry goes at the END of Urađeno, before a following section, and nothing is rewritten', () => {
  const before = [
    `# ${DAY}`,
    '',
    '## Urađeno',
    '',
    '- **[[Stvorio]] Director** — grana `fix/a`.',
    '  - Uzrok: prvi',
    '',
    '### Ručno napisan podnaslov',
    '',
    'Proza koju je vlasnik pisao.',
    '',
    '## Sutra',
    '',
    '- nešto',
    '',
  ].join('\n');
  const out = insertEntry(before, 's2', '- **Senka — novo** %% senka:s2 %%', ['  - Popravka: z'], DAY);
  assert.ok(onlyAdded(before, out), 'every original line survives, in order');
  const lines = out.split('\n');
  const entry = lines.indexOf('- **Senka — novo** %% senka:s2 %%');
  assert.ok(entry > lines.indexOf('Proza koju je vlasnik pisao.'), 'after the section content');
  assert.ok(entry < lines.indexOf('## Sutra'), 'before the next ## section');
  assert.equal(lines[entry - 1], '', 'one blank line before it, like the hand-written entries');
});

test('a later turn of the SAME session adds under its entry, not a second entry', () => {
  const first = insertEntry('', 's1', '- **Senka — x** %% senka:s1 %%', ['  - Uzrok: a'], DAY);
  const withOther = insertEntry(first, 's9', '- **Senka — drugo** %% senka:s9 %%', ['  - Uzrok: b'], DAY);
  const second = insertEntry(withOther, 's1', 'IGNORED HEAD', ['  - Dokaz: c'], DAY);
  const lines = second.split('\n');
  assert.equal(second.includes('IGNORED HEAD'), false);
  assert.equal(lines.filter((l) => l.includes('%% senka:s1 %%')).length, 1);
  assert.equal(lines[lines.indexOf('  - Uzrok: a') + 1], '  - Dokaz: c', 'directly under its own points');
  assert.ok(lines.indexOf('  - Dokaz: c') < lines.indexOf('- **Senka — drugo** %% senka:s9 %%'), 'not after the other session');
});

test('a day without ## Urađeno gets the section added, never a rewrite', () => {
  const before = `# ${DAY}\n\nsamo beleška\n`;
  const out = insertEntry(before, 's1', '- **x** %% senka:s1 %%', [], DAY);
  assert.ok(onlyAdded(before, out));
  assert.match(out, /## Urađeno\n\n- \*\*x\*\*/);
});

test('points are one line each; the measured line comes last', () => {
  assert.deepEqual(formatPoints(['Uzrok: a\nb', '  ', 'Dokaz: c'], 'Senka: gpt · proof pass'), ['  - Uzrok: a b', '  - Dokaz: c', '  - Senka: gpt · proof pass']);
  assert.equal(formatHead('Senka — ', 'naslov', 'feat/x', 'abc1234', 's'), '- **Senka — naslov** (`feat/x` `abc1234`) %% senka:s %%');
  assert.equal(formatHead('', 'n', null, null, 's'), '- **n** %% senka:s %%');
});

test('the project link comes from the vault\'s projects/ notes, else the repo name', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  await mkdir(join(vault, 'Projects'));
  for (const n of ['Stvorio.md', 'HyperMe - Dvoprolazna generacija slike.md', '_index.md']) await writeFile(join(vault, 'Projects', n), 'x', 'utf8');
  assert.equal(await projectPrefix(vault, 'C:/x/stvorio-development'), '[[Stvorio]] ');
  assert.equal(await projectPrefix(vault, 'C:/x/HyperMe'), '[[HyperMe - Dvoprolazna generacija slike]] ');
  assert.equal(await projectPrefix(vault, 'C:/x/senka'), 'Senka — ');
  assert.equal(await projectPrefix(vault, 'C:/x/stvoriox'), 'Stvoriox — ', 'a prefix match needs a word boundary');
});

/** A vault in the 2026-09-25 layout: Projects/<X>/<X>.md with `repo:`, and the owner's templates. */
async function newVault(): Promise<string> {
  const v = await mkdtemp(join(tmpdir(), 'senka-vault2-'));
  await mkdir(join(v, 'Projects', 'Stvorio'), { recursive: true });
  await mkdir(join(v, 'Projects', 'Senka'), { recursive: true });
  await mkdir(join(v, 'Templates'));
  await writeFile(join(v, 'Projects', 'Stvorio', 'Stvorio.md'), '---\ntip: projekat\nrepo: C:\\Users\\A\\Documents\\GitHub\\stvorio-development\n---\n\n# Stvorio\n', 'utf8');
  await writeFile(join(v, 'Projects', 'Senka', 'Senka.md'), '---\ntip: projekat\nrepo: C:\\Users\\A\\senka\n---\n\n# Senka\n', 'utf8');
  await writeFile(join(v, 'Templates', 'Daily.md'), '## Urađeno\n\n<!-- Po stavci 3–10 linija -->\n\n## Beleške\n', 'utf8');
  await writeFile(
    join(v, 'Templates', 'Incident.md'),
    '---\ntip: incident\nprojekat: "[[]]"\nstatus: otvoren\nozbiljnost: srednja\ndatum: {{date}}\n---\n\n# {{date}} {{title}}\n\n## Simptom\n\nTačna poruka greške.\n\n## Uticaj\n\n## Uzrok\n\n## Popravka\n\n## Dokaz\n\nČime je dokazano.\n\n## Prevencija\n\n## Veze\n\n- commit / PR:\n',
    'utf8',
  );
  await writeFile(
    join(v, 'Templates', 'Odluka.md'),
    '---\ntip: odluka\nprojekat: "[[]]"\nstatus: predložena\nimplementirano: false\ndatum: {{date}}\n---\n\n# {{title}}\n\n<!-- Naslov je sama odluka, npr. „Naplata ide PRE posla", ne „Naplata". -->\n\n## Kontekst\n\n## Opcije\n\n## Odluka\n\n## Zašto\n\n## Posledice\n\n## Veze\n',
    'utf8',
  );
  return v;
}

test('the project is found by the map\'s repo: path, in the folder layout; the flat layout still works', async () => {
  const v = await newVault();
  assert.deepEqual(await findProject(v, 'C:/Users/A/senka'), { name: 'Senka', dir: join(v, 'Projects', 'Senka'), byRepo: true }, 'by repo: (slashes and case ignored)');
  assert.equal(await findProject(v, 'D:/elsewhere/stvorio-development'), null, 'a map that names ITS repo is not claimed by another folder of a similar name');
  assert.equal(await findProject(v, 'C:/x/unknown'), null);
  // By name only for a map that does not say which repository it is.
  await mkdir(join(v, 'Projects', 'Age of Crowns'));
  await writeFile(join(v, 'Projects', 'Age of Crowns', 'Age of Crowns.md'), '---\ntip: projekat\n---\n', 'utf8');
  assert.equal((await findProject(v, 'C:/x/age-rts'))?.name, 'Age of Crowns');
  assert.equal((await findProject(v, 'C:/x/age-rts'))?.byRepo, undefined, 'found by name: never rewritten');
});

test('a new day is made from Templates/Daily.md, the entry goes into Urađeno before Beleške', async () => {
  const v = await newVault();
  const now = new Date(2026, 8, 26);
  const file = await writeJournal({ title: 'x', points: ['Dokaz: y'] }, { vaultDir: v, repoDir: 'C:/Users/A/senka', branch: 'b', sha: 's', sessionId: 's1', turnId: 't', measured: null, now });
  const text = await readFile(file, 'utf8');
  assert.equal(text, '## Urađeno\n\n<!-- Po stavci 3–10 linija -->\n\n- **[[Senka]] x** (`b` `s`) %% senka:s1 %%\n  - Dokaz: y %% t:t %%\n\n## Beleške\n');
});

test('an incident becomes its own note from the template, and the day links to it', async () => {
  const v = await newVault();
  const now = new Date(2026, 8, 26);
  const file = await writeJournal(
    {
      title: 'Director obrisao scene',
      points: ['Popravka: chooseSceneSource'],
      incident: { symptom: 'Refresh obrisao 19 scena', cause: 'hidratacija: paneli pobeđuju', fix: 'nacrt je istina', proof: '19/19 posle', severity: 'visoka' },
    },
    { vaultDir: v, repoDir: 'C:/Users/A/Documents/GitHub/stvorio-development', branch: 'fix/x', sha: 'abc', sessionId: 's1', turnId: 't', measured: null, now },
  );
  const day = await readFile(file, 'utf8');
  assert.match(day, /  - Incident: \[\[2026-09-26 Refresh obrisao 19 scena\]\]/);
  const note = await readFile(join(v, 'Projects', 'Stvorio', 'Incidents', '2026-09-26 Refresh obrisao 19 scena.md'), 'utf8');
  assert.match(note, /^---\ntip: incident\nprojekat: "\[\[Stvorio\]\]"\nstatus: zatvoren\nozbiljnost: visoka\ndatum: 2026-09-26\n---/);
  assert.match(note, /## Uzrok\n\nhidratacija: paneli pobeđuju\n/);
  assert.match(note, /## Dokaz\n\n19\/19 posle\n/);
  assert.equal(note.includes('Čime je dokazano.'), false, 'the template placeholder is replaced');
  assert.match(note, /## Uticaj\n\n## Uzrok/, 'a section with nothing to say is left as the template has it');
  assert.match(note, /- commit \/ PR: `fix\/x` `abc`/);
});

test('an existing note is never overwritten -- a second one gets (2)', async () => {
  const v = await newVault();
  const now = new Date(2026, 8, 26);
  const dir = join(v, 'Projects', 'Senka', 'Decisions');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'Naplata ide PRE posla.md'), 'VLASNIKOVA BELEŠKA', 'utf8');
  const file = await writeJournal(
    { title: 'x', points: [], decision: { title: 'Naplata ide PRE posla', decision: 'naplata pre', why: 'izmereno', status: 'prihvaćena' } },
    { vaultDir: v, repoDir: 'C:/Users/A/senka', branch: null, sha: null, sessionId: 's1', turnId: 't', measured: null, now },
  );
  assert.equal(await readFile(join(dir, 'Naplata ide PRE posla.md'), 'utf8'), 'VLASNIKOVA BELEŠKA');
  const second = await readFile(join(dir, 'Naplata ide PRE posla (2).md'), 'utf8');
  assert.match(second, /status: prihvaćena/);
  assert.match(second, /## Odluka\n\nnaplata pre\n/);
  assert.equal(second.includes('Naslov je sama odluka'), false, 'the template hint is dropped once filled');
  assert.match(await readFile(file, 'utf8'), /  - Odluka: \[\[Naplata ide PRE posla \(2\)\]\]/);
});

test('without a project map the incident stays a line in the day -- nothing is dropped, nothing invented', async () => {
  const v = await newVault();
  const file = await writeJournal(
    { title: 'x', points: [], incident: { symptom: 'pad', cause: 'y' } },
    { vaultDir: v, repoDir: 'C:/x/unknown', branch: null, sha: null, sessionId: 's1', turnId: 't', measured: null, now: new Date(2026, 8, 26) },
  );
  assert.match(await readFile(file, 'utf8'), /  - Incident: pad — uzrok: y/);
});

test('a repository with no map gets one, with its repo: line, and the incident becomes a note in it', async () => {
  // A colleague's vault as the installer leaves it: templates, no projects.
  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  await mkdir(join(v, 'Templates'), { recursive: true });
  await writeFile(join(v, 'Templates', 'Projekat.md'), '---\ntip: projekat\nstatus: aktivan\nrepo:\nkreirano: {{date}}\n---\n\n# {{title}}\n\n## Otvoreno\n', 'utf8');
  // A path of THIS platform: basename() of a Windows path does not cut on Linux.
  const repo = join(tmpdir(), 'kolega', 'code', 'web-shop');
  const now = new Date(2026, 9, 10);
  const file = await writeJournal(
    { title: 'Korpa', points: ['Popravka: x'], incident: { symptom: 'korpa prazna', cause: 'keš' } },
    { vaultDir: v, repoDir: repo, createProject: true, branch: null, sha: null, sessionId: 's1', turnId: 't', measured: null, now },
  );
  const map = await readFile(join(v, 'Projects', 'Web-shop', 'Web-shop.md'), 'utf8');
  assert.equal(map, `---\ntip: projekat\nstatus: aktivan\nrepo: ${repo}\nkreirano: 2026-10-10\n---\n\n# Web-shop\n\n## Otvoreno\n`);
  assert.deepEqual(await readdir(join(v, 'Projects', 'Web-shop', 'Incidents')), ['2026-10-10 korpa prazna.md']);
  assert.deepEqual(await readdir(join(v, 'Projects', 'Web-shop', 'Decisions')), []);
  const day = await readFile(file, 'utf8');
  assert.match(day, /- \*\*\[\[Web-shop\]\] Korpa\*\*/);
  assert.match(day, /  - Incident: \[\[2026-10-10 korpa prazna\]\]/);
  // The point of the map: the next turn finds the project by its repo: line.
  assert.deepEqual(await findProject(v, repo), { name: 'Web-shop', dir: join(v, 'Projects', 'Web-shop'), byRepo: true });
});

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('a made map never takes a folder another repository owns, and two turns never make two maps', async () => {
  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const other = join(v, 'Projects', 'Shop');
  await mkdir(other, { recursive: true });
  const theirs = '---\ntip: projekat\nrepo: D:\\drugi\\shop\n---\n\n# Shop\n';
  await writeFile(join(other, 'Shop.md'), theirs, 'utf8');
  const repo = join(tmpdir(), 'code', 'shop');
  const ctx = { vaultDir: v, repoDir: repo, createProject: true, branch: null, sha: null, measured: null, now: new Date(2026, 9, 10) };
  // No template in this vault: the built-in shape still names the repository.
  await Promise.all([1, 2].map((i) => writeJournal({ title: `posao ${i}`, points: ['Dokaz: y'] }, { ...ctx, sessionId: `s${i}`, turnId: `t${i}` })));
  assert.equal(await readFile(join(other, 'Shop.md'), 'utf8'), theirs, 'the other repository\'s map is untouched');
  assert.deepEqual((await readdir(join(v, 'Projects'))).sort(), ['Shop', 'Shop (2)'], 'one new map, not one per turn');
  assert.match(await readFile(join(v, 'Projects', 'Shop (2)', 'Shop (2).md'), 'utf8'), new RegExp(`^---\\ntip: projekat\\nstatus: aktivan\\nrepo: ${esc(repo)}\\n`));
});

test('an old flat map (Projects/<Name>.md) of another repository is respected: the new one takes "(2)"', async () => {
  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  await mkdir(join(v, 'Projects'), { recursive: true });
  const theirs = '---\nrepo: D:\\drugi\\shop\n---\n';
  await writeFile(join(v, 'Projects', 'Shop.md'), theirs, 'utf8');
  const repo = join(tmpdir(), 'code', 'shop');
  await writeJournal({ title: 'x', points: ['Dokaz: y'] }, { vaultDir: v, repoDir: repo, createProject: true, branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now: new Date(2026, 9, 10) });
  assert.equal(await readFile(join(v, 'Projects', 'Shop.md'), 'utf8'), theirs);
  assert.deepEqual((await readdir(join(v, 'Projects'))).sort(), ['Shop (2)', 'Shop.md'], 'no Projects/Shop/ folder shared with the flat map');
});

test('isInside compares folders the way maps do: slashes and case, never a prefix of a name', () => {
  assert.equal(isInside('C:\\Users\\A\\AppData\\Local\\Temp\\x', 'c:/users/a/appdata/local/temp'), true);
  assert.equal(isInside('C:\\Temp', 'C:\\Temp\\'), true);
  assert.equal(isInside('C:\\Temporary\\x', 'C:\\Temp'), false);
  assert.equal(isInside('C:\\x', ''), false);
});

test('a folder whose map has NO repo: line gets no "(2)" -- the entry lands and the missing line is said', async () => {
  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  // A hand-made map named unlike the repository (findProject's name match
  // misses it), but in the folder createProjectMap would take.
  // ("shop#io" -> folder "Shop-io": safeNoteName replaces the #.)
  const dir = join(v, 'Projects', 'Shop-io');
  await mkdir(dir, { recursive: true });
  const mine = '---\ntip: projekat\n---\n\n# Shop\n';
  await writeFile(join(dir, 'Shop-io.md'), mine, 'utf8');
  const repo = join(tmpdir(), 'code', 'shop#io');
  const ctx = { vaultDir: v, repoDir: repo, createProject: true, branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now: new Date(2026, 9, 10) };
  await assert.rejects(writeJournal({ title: 'x', points: ['Dokaz: y'] }, ctx), new RegExp(`day's entry was written, but project map: .*has no repo: line -- add "repo: ${esc(repo)}"`));
  assert.deepEqual(await readdir(join(v, 'Projects')), ['Shop-io'], 'no second map');
  assert.equal(await readFile(join(dir, 'Shop-io.md'), 'utf8'), mine);
  assert.match(await readFile(join(v, 'Daily', '2026-10-10.md'), 'utf8'), /Shop#io — x/);
});

test('without createProject no map is made -- a plain folder is not a project', async () => {
  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  await writeJournal({ title: 'x', points: ['Dokaz: y'] }, { vaultDir: v, repoDir: join(tmpdir(), 'scratch', 'tmp'), branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now: new Date(2026, 9, 10) });
  assert.deepEqual(await readdir(v), ['Daily']);
});

test('a note name is safe for Windows and Obsidian: no path, no hidden, no empty, no device name', () => {
  assert.equal(safeNoteName('a/b:c*d?"e<f>g|h#i^j[k]l.  '), 'a-b-c-d--e-f-g-h-i-j-k-l');
  assert.equal(safeNoteName('../../x'), 'x', 'no leading dots, no separators: stays in its folder');
  assert.equal(safeNoteName('...', 'odluka'), 'odluka');
  assert.equal(safeNoteName('.skriveno'), 'skriveno');
  assert.equal(safeNoteName('NUL'), 'NUL-');
});

test('Veze keeps the template\'s other lines; the commit line is filled, not the section replaced', async () => {
  const v = await newVault();
  await writeJournal(
    { title: 'x', points: [], incident: { symptom: 'pad $& $$ $\'', cause: 'y' } },
    { vaultDir: v, repoDir: 'C:/Users/A/senka', branch: 'b', sha: 's', sessionId: 's1', turnId: 't', measured: null, now: new Date(2026, 8, 26) },
  );
  const [name] = await readdir(join(v, 'Projects', 'Senka', 'Incidents'));
  const note = await readFile(join(v, 'Projects', 'Senka', 'Incidents', name!), 'utf8');
  assert.match(note, /## Veze\n\n- commit \/ PR: `b` `s`\n- zapisala: Senka\n/);
  assert.match(note, /# 2026-09-26 pad \$& \$\$ \$'/, 'dollar sequences in a title are written literally');
});

test('a note that cannot be made costs its link, never the day\'s entry -- and is said', async () => {
  const v = await newVault();
  // A FILE where the Incidents folder must go: mkdir fails.
  await writeFile(join(v, 'Projects', 'Senka', 'Incidents'), 'not a folder', 'utf8');
  const ctx = { vaultDir: v, repoDir: 'C:/Users/A/senka', branch: null, sha: null, sessionId: 's1', turnId: 't', measured: null, now: new Date(2026, 8, 26) };
  await assert.rejects(writeJournal({ title: 'x', points: ['Dokaz: y'], incident: { symptom: 'pad', cause: 'z' } }, ctx), /day's entry was written, but incident note/);
  const day = await readFile(join(v, 'Daily', '2026-09-26.md'), 'utf8');
  assert.match(day, /  - Incident: pad — uzrok: z \(beleška nije napravljena: /, 'the words stay in the day');
});

test('writeJournal writes today\'s file in UTF-8 without BOM, LF, and keeps diacritics', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const now = new Date(2026, 8, 25, 23, 30);
  const file = await writeJournal(
    { title: 'Ćirilica — ne, latinica: č ć š ž đ', points: ['Dokaz: „izmereno" → prošlo'] },
    { vaultDir: vault, repoDir: 'C:/x/senka', branch: 'feat/j', sha: 'abc1234', sessionId: 's1', turnId: 't1', measured: 'Senka: kimi · proof pass', now },
  );
  assert.equal(file, join(vault, 'Daily', `${localDay(now)}.md`));
  const bytes = await readFile(file);
  assert.notEqual(bytes[0], 0xef, 'no BOM');
  const text = bytes.toString('utf8');
  assert.equal(text.includes('\r\n'), false);
  assert.match(text, /- \*\*Senka — Ćirilica — ne, latinica: č ć š ž đ\*\* \(`feat\/j` `abc1234`\)/);
  assert.match(text, /  - Dokaz: „izmereno" → prošlo\n  - Senka: kimi · proof pass %% t:t1 %%\n$/);
});

test('a second turn of the same session adds under its entry; a NEW title becomes a bold point, never dropped', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const base = { vaultDir: vault, repoDir: 'C:/x/senka', branch: 'b', sha: 's', sessionId: 's1', measured: null, now: new Date(2026, 8, 25) };
  const file = await writeJournal({ title: 'Prvi posao', points: ['Uzrok: a'] }, { ...base, turnId: 't1' });
  await writeJournal({ title: 'Drugi posao', points: ['Popravka: b'] }, { ...base, turnId: 't2' });
  const text = await readFile(file, 'utf8');
  assert.equal(text.split('\n').filter((l) => l.includes('%% senka:s1 %%')).length, 1, 'one entry');
  assert.match(text, /  - Uzrok: a %% t:t1 %%\n  - \*\*Drugi posao\*\*\n  - Popravka: b %% t:t2 %%\n$/);
});

test('a CRLF note stays CRLF; a note with a BOM keeps it', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const now = new Date(2026, 8, 25);
  await mkdir(join(vault, 'Daily'));
  const file = join(vault, 'Daily', `${localDay(now)}.md`);
  await writeFile(file, `\uFEFF# ${localDay(now)}\r\n\r\n## Urađeno\r\n\r\n- ručno\r\n`, 'utf8');
  await writeJournal({ title: 'x', points: ['Dokaz: y'] }, { vaultDir: vault, repoDir: null, branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now });
  const bytes = await readFile(file);
  assert.equal(bytes[0], 0xef);
  const text = bytes.toString('utf8');
  assert.equal(text.replace(/\r\n/g, '').includes('\n'), false, 'every line ending is CRLF');
  assert.match(text, /- ručno\r\n\r\n- \*\*x\*\* %% senka:s %%\r\n  - Dokaz: y %% t:t %%\r\n$/);
});

test('two writes to the same day at once both land -- neither erases the other', async () => {
  const vault = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const now = new Date(2026, 8, 25);
  const one = (i: number) =>
    writeJournal({ title: `posao ${i}`, points: [`Dokaz: ${i}`] }, { vaultDir: vault, repoDir: null, branch: null, sha: null, sessionId: `s${i}`, turnId: `t${i}`, measured: null, now });
  await Promise.all([one(1), one(2), one(3), one(4)]);
  const text = await readFile(join(vault, 'Daily', `${localDay(now)}.md`), 'utf8');
  for (const i of [1, 2, 3, 4]) assert.ok(text.includes(`%% senka:s${i} %%`), `entry ${i} survived`);
});

test('TODO -161: a project map is found when its repo: line and the repository are two spellings of one folder', async () => {
  const v = await newVault();
  // What mkdtemp gives may be an 8.3 short name (KORISN~1); realpath is the long one git reports.
  const given = await mkdtemp(join(tmpdir(), 'senka-repo-'));
  const real = await realpath(given);
  // A second spelling on every platform: a junction (a symlink off Windows) to the same folder.
  const link = join(await mkdtemp(join(tmpdir(), 'senka-link-')), 'other');
  await symlink(real, link, 'junction');
  await mkdir(join(v, 'Projects', 'Two'));
  const map = join(v, 'Projects', 'Two', 'Two.md');
  for (const [written, asked] of [[given, real], [real, given], [link, real], [real, link]] as const) {
    await writeFile(map, `---\ntip: projekat\nrepo: ${written}\n---\n`, 'utf8');
    assert.deepEqual(await findProject(v, asked), { name: 'Two', dir: join(v, 'Projects', 'Two'), byRepo: true }, `repo: ${written} is the repository ${asked}`);
  }
});
