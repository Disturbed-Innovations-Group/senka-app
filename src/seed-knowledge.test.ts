/**
 * The installer's notes step (scripts/seed-knowledge.ps1): a colleague gets
 * their OWN vault, TODO list and rules, in the shape Senka's tools write -- and
 * a person who already has them gets nothing overwritten.
 *
 * The seeded files are then handed to the real writers (addTodo, writeJournal),
 * so "the kit has the right shape" is proved by the code that depends on it,
 * not by a list of file names.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { addTodo } from './todo-file.ts';
import { writeJournal, findProject } from './journal.ts';

const SCRIPT = resolve(import.meta.dirname, '..', 'scripts', 'seed-knowledge.ps1');

function seed(home: string): { code: number | null; lines: string[] } {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-HomeDir', home], {
    encoding: 'utf8',
    windowsHide: true,
  });
  return { code: r.status, lines: r.stdout.split(/\r?\n/).filter((l) => l.trim() !== '') };
}

const windows = process.platform === 'win32';

test('an empty home gets a vault, a TODO list and rules; a second run creates nothing', { skip: !windows && 'PowerShell script' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'senka-seed-'));
  const first = seed(home);
  assert.equal(first.code, 0, first.lines.join('\n'));
  assert.equal(first.lines.filter((l) => l.startsWith('failed')).length, 0);

  const vault = join(home, 'Documents', 'Obsidian', 'Vault');
  for (const rel of ['CLAUDE.md', 'Home.md', 'Templates/Daily.md', 'Templates/Incident.md', 'Templates/Odluka.md', 'Templates/Projekat.md']) {
    assert.ok(first.lines.includes(`created ${join(vault, rel)}`), `vault ${rel}`);
  }
  for (const d of ['Daily', 'Inbox', 'Projects', 'Archive']) assert.ok(first.lines.includes(`created ${join(vault, d)}`), `vault folder ${d}`);
  assert.ok(first.lines.includes(`created ${join(home, '.claude', 'TODO.md')}`));
  assert.ok(first.lines.includes(`created ${join(home, '.claude', 'CLAUDE.md')}`));

  // Bytes as in the kit: UTF-8 without BOM, diacritics intact.
  const rules = await readFile(join(home, '.claude', 'CLAUDE.md'));
  assert.notDeepEqual([...rules.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.match(rules.toString('utf8'), /Beleženje/);

  const second = seed(home);
  assert.equal(second.code, 0);
  assert.deepEqual(second.lines.filter((l) => !l.startsWith('kept ')), [], 'a rerun only keeps');
});

test('a file the person already has is never overwritten -- only what is missing is added', { skip: !windows && 'PowerShell script' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'senka-seed-'));
  const mine = '# moja pravila\n';
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', 'CLAUDE.md'), mine, 'utf8');
  const vault = join(home, 'Documents', 'Obsidian', 'Vault');
  await mkdir(join(vault, 'Templates'), { recursive: true });
  await writeFile(join(vault, 'Templates', 'Daily.md'), 'MOJ DNEVNIK\n', 'utf8');

  const r = seed(home);
  assert.equal(r.code, 0);
  assert.equal(await readFile(join(home, '.claude', 'CLAUDE.md'), 'utf8'), mine);
  assert.equal(await readFile(join(vault, 'Templates', 'Daily.md'), 'utf8'), 'MOJ DNEVNIK\n');
  assert.ok(r.lines.includes(`kept ${join(home, '.claude', 'CLAUDE.md')}`));
  assert.ok(r.lines.includes(`created ${join(home, '.claude', 'TODO.md')}`), 'the missing list is still added');
});

test('a kit folder given by its 8.3 short name still lands every file at its own path', { skip: !windows && 'PowerShell script' }, async () => {
  // A kit copy under a long folder name with a space, passed in SHORT form:
  // Resolve-Path kept the short name and the relative paths were cut wrong.
  const base = await mkdtemp(join(tmpdir(), 'senka-seed-'));
  const kit = join(base, 'kit folder with long name');
  await cp(resolve(import.meta.dirname, '..', 'kit'), kit, { recursive: true });
  // Verbatim: Node would otherwise escape the quotes as \" and cmd sees them.
  const short = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${kit}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true }).stdout.trim();
  assert.ok(short.includes('~'), `no short name was produced for ${kit}: ${short}`);
  const home = join(base, 'home');
  await mkdir(home);
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-HomeDir', home, '-KitDir', short], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stdout);
  assert.equal(await readFile(join(home, 'Documents', 'Obsidian', 'Vault', 'Templates', 'Daily.md'), 'utf8'), await readFile(join(kit, 'vault', 'Templates', 'Daily.md'), 'utf8'));
  assert.equal(await readFile(join(home, '.claude', 'TODO.md'), 'utf8'), await readFile(join(kit, 'claude', 'TODO.md'), 'utf8'));
});

test('a folder where a kit file belongs is reported failed, never "kept"', { skip: !windows && 'PowerShell script' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'senka-seed-'));
  await mkdir(join(home, '.claude', 'TODO.md'), { recursive: true });
  const r = seed(home);
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => l.startsWith(`failed ${join(home, '.claude', 'TODO.md')}: exists but is a folder`)), r.lines.join('\n'));
  assert.ok(r.lines.includes(`created ${join(home, '.claude', 'CLAUDE.md')}`), 'the rest is still seeded');
});

test('the seeded TODO list and vault work with the writers Senka uses', { skip: !windows && 'PowerShell script' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'senka-seed-'));
  assert.equal(seed(home).code, 0);

  const todo = join(home, '.claude', 'TODO.md');
  const added = await addTodo(todo, { title: 'Shop: korpa', repo: 'shop', where: 'cart.ts:1', what: 'izmereno', why: 'van opsega', next: 'korak', proof: 'test' });
  assert.deepEqual(added, { number: 1 });
  const list = await readFile(todo, 'utf8');
  assert.match(list, /## Otvoreno\n\n### -1\. Shop: korpa \(\d{4}-\d{2}-\d{2}\)\n/);
  assert.ok(list.indexOf('### -1.') < list.indexOf('## Zatvoreno'), 'the entry sits under Otvoreno');

  const vault = join(home, 'Documents', 'Obsidian', 'Vault');
  const repo = join(home, 'code', 'shop');
  const day = await writeJournal(
    { title: 'Korpa', points: ['Dokaz: y'], decision: { title: 'Korpa se čuva na serveru', why: 'izmereno' } },
    { vaultDir: vault, repoDir: repo, createProject: true, branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now: new Date(2026, 9, 10) },
  );
  // Daily from the kit's template, the map from the kit's Projekat template.
  assert.match(await readFile(day, 'utf8'), /^## Urađeno\n\n<!--[^\n]*-->\n\n- \*\*\[\[Shop\]\] Korpa\*\*[^\n]*\n  - Dokaz: y\n  - Odluka: \[\[Korpa se čuva na serveru\]\][^\n]*\n\n## Beleške\n$/);
  const map = await readFile(join(vault, 'Projects', 'Shop', 'Shop.md'), 'utf8');
  assert.match(map, new RegExp(`^---\\ntip: projekat\\nstatus: aktivan\\nrepo: ${repo.replace(/\\/g, '\\\\')}\\nkreirano: 2026-10-10\\n---\\n\\n# Shop\\n`));
  assert.equal((await findProject(vault, repo))?.name, 'Shop');
  assert.match(await readFile(join(vault, 'Projects', 'Shop', 'Decisions', 'Korpa se čuva na serveru.md'), 'utf8'), /projekat: "\[\[Shop\]\]"/);
});
