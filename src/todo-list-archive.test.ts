/**
 * Reading the TODO list, catching a problem added twice in other words, and
 * moving old closed entries to the archive without ever losing one.
 *
 * Fixtures copy the owner's real shapes (measured 2026-10-10 on
 * ~/.claude/TODO.md): an entry closed in place inside Otvoreno, old `## `
 * sections between entries, short closed entries without fields, and the
 * "Sidro brojača" anchor at the end of Zatvoreno.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTodo, listOpen, findSimilar, addTodo, archivable, appendToArchive, removeArchived, archiveTodo, nextNumber } from './todo-file.ts';

const LIST = [
  '# TODO — globalna lista',
  '',
  '## Otvoreno',
  '',
  '### -12. Senka: merge testovi padaju na "Nemaš lock" (2026-10-10)',
  '- **REPO:** Senka (C:\\Users\\A\\senka)',
  '- **GDE:** src/live-follow.test.ts:323, src/daemon.ts:100',
  '- **ŠTA:** izmereno',
  '- **SLEDEĆI KORAK:** pusti test sam',
  '- **status:** OTVORENO',
  '',
  '### -11. Stvorio: storyboard kartica bez pozadine (2026-10-09)',
  '- **REPO:** stvorio-development',
  '- **GDE:** src/components/Card.tsx:42',
  '- **SLEDEĆI KORAK:** izmeri',
  '- **status:** OTVORENO',
  '',
  '### -10. Stvorio: zatvoreno na licu mesta (2026-10-01)',
  '- **REPO:** stvorio-development',
  '- **status:** ZATVORENO 2026-10-02',
  '',
  '## Seedance naplaćuje na submitu (2026-09-09)',
  'stari format, nije stavka',
  '',
  '---',
  '',
  '## Zatvoreno',
  '',
  '### -9. Senka: nov problem — ZATVORENO 2026-10-09',
  'Kratko rešenje u jednom pasusu.',
  '',
  '### -8. Senka: star problem (2026-08-01) — ZATVORENO 2026-08-20',
  '- **REPO:** senka',
  '- **status:** ZATVORENO 2026-08-20',
  '- **rešenje:** popravljeno',
  '',
  '### -7. Stvorio: bez datuma zatvaranja',
  'nema datuma, ostaje',
  '',
  '### -6. Stvorio: još stariji — ZATVORENO 2026-07-15',
  'pasus',
  '',
  '### -5. Sidro brojača — najveći broj do 2026-09-01 (ne briši; nije stavka)',
  '',
].join('\n');

test('the list is read entry by entry: closed in place, old sections and the anchor are told apart', () => {
  const blocks = parseTodo(LIST);
  assert.deepEqual(blocks.map((b) => b.number), [12, 11, 10, 9, 8, 7, 6, 5]);
  assert.equal(blocks.find((b) => b.number === 10)?.closed, true, 'ZATVORENO in its status line, though inside Otvoreno');
  assert.equal(blocks.find((b) => b.number === 5)?.anchor, true);
  assert.equal(blocks.find((b) => b.number === 8)?.closedOn, '2026-08-20');
  assert.equal(blocks.find((b) => b.number === 7)?.closedOn, null);
  assert.equal(blocks.find((b) => b.number === 11)?.end, 16, 'a block ends at the next heading, blank lines not included');
});

test('"pogledaj to-do": only open entries, grouped by repository, with the next step', () => {
  const out = listOpen(LIST);
  assert.match(out, /^2 open entries:/);
  assert.match(out, /## Senka \(1\)\n- -12\. Senka: merge testovi[^\n]*\n  next: pusti test sam/);
  assert.match(out, /## stvorio-development \(1\)\n- -11\./);
  assert.equal(out.includes('-10.'), false, 'closed in place is not open');
  assert.equal(out.includes('Sidro'), false);
});

test('a large TODO list can be filtered and read in consecutive bounded pages', () => {
  const crowded = `## Otvoreno\n${Array.from({ length: 400 }, (_, i) => [
    `### -${400 - i}. ${i % 2 === 0 ? 'Senka' : 'Other'}: prijava ${400 - i}`,
    i % 2 === 0 ? '- **REPO:** C:/Work/Senka (development)' : '- **REPO:** Other',
    '- **SLEDEĆI KORAK:** ' + 'proveriti čuvanje podataka '.repeat(50),
    '- **status:** OTVORENO',
  ].join('\n')).join('\n\n')}`;
  const first = listOpen(crowded, { repo: 'SENKA', limit: 2 });
  assert.match(first, /^200 open entries:/);
  assert.match(first, /-400\./);
  assert.match(first, /-398\./);
  assert.doesNotMatch(first, /-399\.|^## Other/m);
  assert.match(first, /Next offset: 2\./);

  const next = listOpen(crowded, { repo: 'C:/work/Senka', limit: 2, offset: 2 });
  assert.match(next, /-396\./);
  assert.doesNotMatch(next, /-400\./);
  const largest = listOpen(crowded, { repo: 'Senka', limit: 50 });
  assert.ok(Buffer.byteLength(largest) < 13_000);
  assert.match(largest, /Next offset: \d+/);
});

test('a problem worded again is caught (diacritics ignored); the same FILE only makes it related', () => {
  const again = findSimilar(LIST, 'Senka: merge testovi padaju — Nemas lock', 'x.ts');
  assert.deepEqual(again.similar.map((b) => b.number), [12]);
  const sameFile = findSimilar(LIST, 'Senka: status ruta je spora', 'src/daemon.ts:900');
  assert.deepEqual(sameFile.similar, []);
  assert.deepEqual(sameFile.related.map((b) => b.number), [12]);
  // A closed entry with the same words is history, not a duplicate.
  assert.deepEqual(findSimilar(LIST, 'Stvorio: zatvoreno na licu mesta', '').similar, []);
});

const FIELDS = { repo: 'senka', where: 'src/daemon.ts:900', what: 'izmereno', why: 'van opsega', next: 'korak', proof: 'test' };

test('add refuses a look-alike with its number; force adds it; a same-file entry is named as related', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-todo-'));
  const file = join(dir, 'TODO.md');
  await writeFile(file, LIST, 'utf8');
  const refused = await addTodo(file, { ...FIELDS, title: 'Senka: merge testovi padaju (Nemas lock)' });
  assert.ok('error' in refused);
  assert.match(refused.error, /looks like an open entry already: -12 "Senka: merge testovi/);
  assert.equal(await readFile(file, 'utf8'), LIST, 'nothing written on a refusal');

  const forced = await addTodo(file, { ...FIELDS, title: 'Senka: merge testovi padaju (Nemas lock)' }, new Date(2026, 9, 10), true);
  assert.deepEqual(forced, { number: 13, related: ['-12 Senka: merge testovi padaju na "Nemaš lock" (2026-10-10)'] });

  const other = await addTodo(file, { ...FIELDS, title: 'Senka: status ruta je spora', where: 'src/other.ts:1' });
  assert.deepEqual(other, { number: 14 });
});

test('archive plan: only Zatvoreno entries closed before the cutoff; no date and the anchor stay', () => {
  assert.deepEqual(archivable(LIST, '2026-09-10').map((b) => b.number), [8, 6]);
});

test('removing archived entries raises the anchor to the largest number ever used', () => {
  const lines = LIST.split('\n');
  const texts = new Set(archivable(LIST, '2026-12-31').map((b) => lines.slice(b.start, b.end).join('\n')));
  const { text: out, removed } = removeArchived(LIST, texts, '2026-10-10');
  assert.equal(removed.length, 3);
  assert.deepEqual(parseTodo(out).map((b) => b.number), [12, 11, 10, 7, 12], 'entries 9, 8, 6 gone; anchor now -12');
  assert.match(out, /### -12\. Sidro brojača — najveći broj do 2026-10-10 \(ne briši; nije stavka\)/);
  assert.equal(nextNumber(out), 13, 'numbering continues where it was');
  assert.equal(out.includes('## Seedance naplaćuje'), true, 'old sections untouched');
  assert.equal(out.includes('\n\n\n'), false, 'no double gaps left behind');
});

test('archiveTodo moves entries between the two files without losing or doubling one, and a rerun moves nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-todo-'));
  const file = join(dir, 'TODO.md');
  const arch = join(dir, 'TODO-arhiva.md');
  // CRLF, as a list edited on Windows may be.
  await writeFile(file, LIST.replace(/\n/g, '\r\n'), 'utf8');
  await writeFile(arch, '# TODO — arhiva\n\n### -1. Stara arhivirana — ZATVORENO 2026-01-01\npasus\n', 'utf8');
  const count = (s: string): number => s.split(/\r?\n/).filter((l) => /^### -\d+\./.test(l) && !l.includes('Sidro')).length;
  const before = count(LIST) + count(await readFile(arch, 'utf8'));

  const r = await archiveTodo(file, arch, 30, new Date(2026, 9, 10));
  assert.deepEqual(r, { moved: 2, kept: 2 });
  const list = await readFile(file, 'utf8');
  const archive = await readFile(arch, 'utf8');
  assert.equal(count(list) + count(archive), before, 'every entry is in exactly one of the two files');
  assert.match(archive, /### -8\. Senka: star problem[^\n]*\n- \*\*REPO:\*\* senka\n- \*\*status:\*\* ZATVORENO 2026-08-20\n- \*\*rešenje:\*\* popravljeno\n/);
  assert.match(archive, /### -6\. Stvorio: još stariji/);
  assert.equal(list.includes('\r\n'), true, 'the list stays CRLF');
  assert.equal(list.includes('-8. Senka: star problem'), false);

  assert.deepEqual(await archiveTodo(file, arch, 30, new Date(2026, 9, 10)), { moved: 0, kept: 2 });
  assert.equal(await readFile(arch, 'utf8'), archive);
});

test('an entry already in the archive is not appended twice', () => {
  const block = '### -8. x — ZATVORENO 2026-08-20\npasus';
  const once = appendToArchive('', [block]);
  assert.equal(appendToArchive(once, [block]), once);
  assert.match(once, /^# TODO — arhiva zatvorenih stavki\n/);
});

/** Archive a list in a temp folder; return both files after. */
async function archiveOnce(list: string, archive: string): Promise<{ r: unknown; list: string; archive: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-todo-'));
  const file = join(dir, 'TODO.md');
  const arch = join(dir, 'TODO-arhiva.md');
  await writeFile(file, list, 'utf8');
  if (archive !== '') await writeFile(arch, archive, 'utf8');
  const r = await archiveTodo(file, arch, 30, new Date(2026, 9, 10));
  return { r, list: await readFile(file, 'utf8'), archive: await readFile(arch, 'utf8').catch(() => '') };
}

const CLOSED = (blocks: string): string => `# TODO\n\n## Otvoreno\n\n## Zatvoreno\n\n${blocks}`;

test('two closed entries with the SAME heading and different bodies both reach the archive (hunter #1)', async () => {
  const h = '### -8. Isti naslov — ZATVORENO 2026-08-20';
  const out = await archiveOnce(CLOSED(`${h}\nBODY-ONE\n\n${h}\nBODY-TWO\n`), '');
  assert.deepEqual(out.r, { moved: 2, kept: 0 });
  assert.match(out.archive, /BODY-ONE/);
  assert.match(out.archive, /BODY-TWO/);
});

test('a heading that already appears in the archive does not stand in for a different body (hunter #2)', async () => {
  const h = '### -8. Ponovljen — ZATVORENO 2026-08-20';
  // An earlier archived entry quotes the heading inside its own code fence.
  const archive = `# TODO — arhiva\n\n### -1. Stara — ZATVORENO 2026-01-01\n\`\`\`\n${h}\n\`\`\`\n`;
  const out = await archiveOnce(CLOSED(`${h}\nBODY-Y\n`), archive);
  assert.deepEqual(out.r, { moved: 1, kept: 0 });
  assert.match(out.archive, new RegExp(`${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nBODY-Y`));
});

test('"moved" counts the blocks actually removed, not heading lines quoted elsewhere (hunter #3)', async () => {
  const h = '### -8. Citiran — ZATVORENO 2026-08-20';
  const list = `# TODO\n\n## Otvoreno\n\n### -9. Otvorena (2026-10-01)\n\`\`\`\n${h}\n\`\`\`\n\n## Zatvoreno\n\n${h}\nBODY-Z\n`;
  const out = await archiveOnce(list, '');
  assert.deepEqual(out.r, { moved: 1, kept: 0 });
  assert.match(out.list, /### -9\. Otvorena/, 'the open entry with the quote stays whole');
  assert.match(out.list, new RegExp('```\\n' + h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\n```'), 'the quoted line stays');
  assert.match(out.archive, /BODY-Z/);
});

test('a list that is not valid UTF-8 is refused before anything reaches the archive (hunter #4)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-todo-'));
  const file = join(dir, 'TODO.md');
  const arch = join(dir, 'TODO-arhiva.md');
  await writeFile(file, Buffer.concat([Buffer.from(CLOSED('### -8. x — ZATVORENO 2026-08-20\n'), 'utf8'), Buffer.from([0xff, 0xfe])]));
  const r = await archiveTodo(file, arch, 30, new Date(2026, 9, 10));
  assert.ok('error' in r);
  assert.match(r.error, /could not be read as UTF-8, nothing moved/);
  assert.equal(await readFile(arch, 'utf8').catch(() => 'absent'), 'absent');
});

test('TODO -858: an entry counts for its repository when REPO carries more than the name, or is written without the colon', async () => {
  const entry = (n: number, repoLine: string) => [`### -${n}. Naslov ${n} (2026-12-27)`, repoLine, '- **SLEDEĆI KORAK:** korak', '- **status:** OTVORENO', ''];
  const list = [
    '## Otvoreno',
    ...entry(1, '- **REPO:** senka, grana fix/dl-range'),
    ...entry(2, '- **REPO:** senka — `scripts/proof.ps1` (proof lock)'),
    ...entry(3, '- **REPO:** senka · `src/restart.test.ts:124`'),
    ...entry(4, '- **REPO:** `senka`, `src/client-nan.test.ts` (regex).'),
    ...entry(5, '- **REPO:** Senka i Stvorio'),
    ...entry(6, '- **REPO** — `senka`, grana `feat/god-mode` (uskoro merge u `main`).'),
    ...entry(7, '- **REPO:** C:/Users/A/senka, `src/daemon.ts`'),
    // Another repository that only mentions this one, and a name that merely starts the same.
    ...entry(8, '- **REPO:** stvorio-development (+ senka cloud/supabase), pogađa senka'),
    ...entry(9, '- **REPO:** senka-wt, grana x'),
    ...entry(10, '- **REPO:** Stvorio'),
  ].join('\n');
  const { todoMaxLeft } = await import('./todo-file.ts');
  assert.deepEqual(todoMaxLeft(list, '', 'senka').left, [1, 2, 3, 4, 5, 6, 7]);
  // The TODO max gate owes a row for each of them.
  const journal = ['| -1 a | URAĐENO | x | 2026-12-27 |', '| -6 b | PRESKOČENO | y | 2026-12-27 |'].join('\n');
  assert.deepEqual(todoMaxLeft(list, journal, 'C:/Users/A/senka').left, [2, 3, 4, 5, 7]);
  assert.deepEqual(todoMaxLeft(list, '', 'Stvorio').left, [5, 10]);
  assert.match(listOpen(list, { repo: 'senka' }), /^7 open entries:/);
});
