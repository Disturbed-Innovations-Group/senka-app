/**
 * The TODO parser and the archive, on a list shaped like the owner's real one.
 *
 * Until 2026-11-19 these two tests read ~/.claude/TODO.md itself. On a machine
 * where that file was a blank starter they failed, and a teammate's merge
 * stood for a day on the owner's private list (Elmer, 2026-11-18/19). They now
 * run on a probe list written here, carrying what fixtures were said not to
 * reproduce (Fable, gate 2026-10-10): duplicate numbers, an old `## ` section,
 * an entry closed in place, a fenced block with a heading-shaped line, the
 * anchor, and an archive that already holds entries. No file outside the temp
 * folder is read or written.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTodo, listOpen, archiveTodo, nextNumber } from './todo-file.ts';

const LIST = [
  '# TODO',
  '',
  '## Kako se piše stavka',
  '',
  '```',
  '### -999. Primer naslova (ovo je u ogradi, nije stavka)',
  '```',
  '',
  '## Otvoreno',
  '',
  '### -210. Senka: otvoreno (2026-11-10)',
  '- **REPO:** senka',
  '- **status:** OTVORENO',
  '',
  '### -209. Stvorio: zatvoreno na mestu (2026-08-01) — ZATVORENO 2026-08-03',
  '- **status:** ZATVORENO 2026-08-03',
  '',
  '### -205. Stvorio: dupli broj A (2026-11-01)',
  '- **status:** OTVORENO',
  '',
  '### -205. Stvorio: dupli broj B (2026-11-01)',
  '- **status:** OTVORENO',
  '',
  '## Staro pravilo kao H2 sekcija',
  '',
  'tekst',
  '',
  '## Zatvoreno',
  '',
  '### -150. Staro (2026-08-01) — ZATVORENO 2026-08-02',
  '- **status:** ZATVORENO 2026-08-02',
  '',
  '### -12. Sidro brojača — najveći broj do 2026-10-02 (ne briši; nije stavka)',
  '',
].join('\n');

const ARCHIVE = ['# TODO arhiva', '', '### -40. Davno (2026-07-01) — ZATVORENO 2026-07-02', '- **status:** ZATVORENO 2026-07-02', ''].join('\n');

/** `### -N.` headings outside ``` fences -- what the parser must find. */
function headings(text: string): number {
  let fenced = false;
  let n = 0;
  for (const l of text.split('\n')) {
    if (/^\s*```/.test(l)) fenced = !fenced;
    else if (!fenced && /^### -\d+\./.test(l)) n++;
  }
  return n;
}

const lf = (s: string): string => s.replace(/^﻿/, '').replace(/\r\n/g, '\n');

test('every entry of a real-shaped list is parsed, and the anchor holds the numbering', () => {
  const blocks = parseTodo(LIST);
  assert.equal(blocks.length, headings(LIST));
  const anchor = blocks.find((b) => b.anchor);
  assert.ok(anchor !== undefined, 'the list keeps a "Sidro brojača" anchor');
  assert.ok(nextNumber(LIST) > anchor.number, 'numbering continues above the anchor');
  assert.match(listOpen(LIST), /^\d+ open entr(y|ies):/);
});

test('archiving a real-shaped list loses and doubles nothing, and keeps the numbering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-todo-real-'));
  const list = join(dir, 'TODO.md');
  const arch = join(dir, 'TODO-arhiva.md');
  await writeFile(list, LIST, 'utf8');
  await writeFile(arch, ARCHIVE, 'utf8');
  const before = lf(await readFile(list, 'utf8'));
  const archBefore = existsSync(arch) ? lf(await readFile(arch, 'utf8')) : '';
  const entries = (s: string): string[] => s.split('\n').filter((l) => /^### -\d+\./.test(l) && !/Sidro brojača/.test(l));

  const r = await archiveTodo(list, arch, 7);
  assert.ok(!('error' in r), JSON.stringify(r));
  const after = lf(await readFile(list, 'utf8'));
  const archAfter = lf(await readFile(arch, 'utf8'));
  // Every entry heading that was in either file is in exactly the union after.
  const all = new Set([...entries(before), ...entries(archBefore)]);
  const now = new Set([...entries(after), ...entries(archAfter)]);
  assert.deepEqual([...all].filter((h) => !now.has(h)), [], 'no entry lost');
  assert.equal(entries(after).filter((h) => entries(archAfter).includes(h) && !entries(archBefore).includes(h)).length, 0, 'no entry in both files');
  assert.equal(nextNumber(after), nextNumber(before), 'the next number is unchanged');
  assert.ok(entries(archAfter).length > entries(archBefore).length, 'the old closed entries moved to the archive');
});
