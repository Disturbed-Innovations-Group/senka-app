/**
 * The voice's one search (voice-find.ts): the vault, what was said in every session
 * and the saved files, in one call (owner, 2026-12-19: asked for the house's reference
 * pictures, it looked in the vault alone and said there were none).
 *
 * The sessions, the files and the vault here are made up; what the real ones answer
 * was measured by running the same code over them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Record_ } from './state.ts';
import { filesFound, findAll, finder, sessionsFound } from './voice-find.ts';
import { termsOf } from './voice-vault.ts';

const said = (at: string, text: string): Record_ => ({ t: 'user', at, text }) as Record_;
const TALKS: Record<string, Record_[]> = {
  // The house's own session: an older one, its title without accents, the word said in every form.
  house: [said('2026-11-28T10:00:00.000Z', 'Napravi model kuće u Blenderu.'), said('2026-11-29T10:00:00.000Z', 'U kući fali stepenište, a slike kuće su mračne.'), said('2026-12-01T10:00:00.000Z', 'Referentne slike su u folderu.')],
  // Newer, and it says "typing" three times: by the letters "kuc" anywhere it was found, and by date it stood first.
  typing: [said('2026-12-19T09:00:00.000Z', 'Polje za kucanje skače, a ukucano nestane. Zakucan je i kursor.')],
  // Newer too, and it holds one of the words once.
  other: [said('2026-12-18T09:00:00.000Z', 'Pošalji slike timu.')],
};
const ROWS = [
  { id: 'typing', title: 'Polje za unos' },
  { id: 'other', title: 'Nedeljni izveštaj' },
  { id: 'house', title: 'Kuca Dizajn Blender Unreal' },
];
const sessions = { sessions: async () => ROWS, conversation: async (id: string) => TALKS[id] ?? null };

test('a word is found in every case ending, and never inside another word', () => {
  const [kuca] = termsOf('kuća');
  assert.equal(kuca?.stem, 'kuc');
  for (const yes of ['kuca', 'model kuce u blenderu', 'u kuci', 'pred kucom', 'po kucama']) assert.ok(kuca?.re.test(yes), yes);
  // Measured 2026-12-19: matched anywhere, "kuća" found 128 notes, most of them about typing.
  for (const no of ['zakucan', 'ukucao', 'polje za kucanje', 'kucanjem']) assert.equal(kuca?.re.test(no), false, no);
  assert.deepEqual(termsOf('referentne slike kuće').map((t) => t.stem), ['referentn', 'slik', 'kuc']);
  assert.deepEqual(termsOf('a i u'), [], 'nothing worth a search');
});

test('the session that fits best comes first, whatever its date; one that only types is not in it', async () => {
  const found = await sessionsFound(sessions, termsOf('referentne slike kuće'));
  const lines = found.split('\n');
  assert.match(lines[0] ?? '', /^SESSIONS: 2 of 3 hold the words/);
  assert.match(lines[1] ?? '', /^- "Kuca Dizajn Blender Unreal" \(id house, last said 2026-12-01; in 2 message\(s\), and in its title\): Referentne slike su u folderu\.$/);
  assert.match(lines[2] ?? '', /^- "Nedeljni izveštaj" \(id other, last said 2026-12-18; in 1 message\(s\)\): Pošalji slike timu\.$/);
  assert.doesNotMatch(found, /Polje za unos/);

  // A session that cannot be read is said: it must never read as "nothing was said".
  const broken = { sessions: async () => ROWS, conversation: async (id: string) => (id === 'house' ? null : TALKS[id] ?? null) };
  assert.match(await sessionsFound(broken, termsOf('kuća')), /^SESSIONS: nothing said in any of the 3 sessions holds: kuc\. 1 session\(s\) could not be read just now, so this may be incomplete\.$/);
});

test('saved files are found by the session folder and by the file name, a session\'s days together, the biggest find first', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-find-'));
  try {
    const put = async (day: string, folder: string, files: string[]): Promise<void> => {
      await mkdir(join(root, day, folder, 'renderi'), { recursive: true });
      for (const f of files) await writeFile(join(root, day, folder, f), 'x');
    };
    await put('2026-11-28', 'kuca-dizajn-blender-unreal-944a6769', ['prizemlje.png', 'renderi/sprat.jpg', 'scena.blend']);
    await put('2026-12-14', 'kuca-dizajn-blender-unreal-944a6769', ['soba.png']);
    // Newer, and one picture is NAMED "slika": by the count of words alone it tied with the house and its date won.
    await put('2026-12-19', 'promo-snimci-1bdc5256', ['slika.png', 'film.mp4']);
    await put('2026-12-18', 'nedeljni-izvestaj-0a0a0a0a', ['izvestaj.pdf']);

    const found = await filesFound(root, termsOf('slike kuće'));
    const lines = found.split('\n');
    assert.match(lines[0] ?? '', /^FILES saved by sessions: 2 session folder\(s\) hold the words/);
    assert.match(lines[1] ?? '', /^- "kuca dizajn blender unreal" \(session id begins 944a6769\): 3 picture\(s\), 1 other file\(s\), saved on 2 day\(s\) from 2026-11-28 to 2026-12-14; the newest folder is .*2026-12-14.kuca-dizajn-blender-unreal-944a6769$/);
    assert.match(lines[2] ?? '', /^- "promo snimci" \(session id begins 1bdc5256\): 1 picture\(s\), saved on 1 day\(s\)/, 'only the file that is named so, not the video beside it');
    assert.match(await filesFound(root, termsOf('vodokotlić')), /^FILES: no saved file or folder is named with: vodokotlic \(4 day\(s\) of saved files looked through\)\.$/);

    // All three places in one answer; a place that fails is named, and the others still answer.
    const vault = join(root, 'vault');
    await mkdir(join(vault, 'Daily'), { recursive: true });
    await writeFile(join(vault, 'Daily', '2026-12-09.md'), '- Kuća u Blenderu ima novu rasvetu; objavljeno 26 parova slika.\n');
    const all = await findAll({ ...sessions, downloads: root, vault }, 'slike kuće');
    assert.match(all, /^Looked for the words slik, kuc, with any ending, in three places\./);
    assert.match(all, /\n\nSESSIONS: 2 of 3 hold the words[\s\S]*\n\nFILES saved by sessions: 2 session folder\(s\)[\s\S]*\n\nVAULT \(the written record\): 1 note\(s\) match[\s\S]*> - Kuća u Blenderu ima novu rasvetu/);
    assert.match(all, /search once more with other words .{0,60} before you say it was not found\.$/);
    const partly = await findAll({ sessions: async () => { throw new Error('the list is locked'); }, conversation: sessions.conversation, downloads: root, vault: null }, 'kuća');
    assert.match(partly, /\n\nSESSIONS: could not be searched just now \(the list is locked\)\. Say so: that is not "nothing found"\./);
    assert.match(partly, /\n\nFILES saved by sessions: 1 session folder/);
    assert.match(partly, /\n\nVAULT \(the written record\): there is no Obsidian vault on this computer\./);
    assert.equal(await findAll({ ...sessions, downloads: root, vault }, 'a i'), 'Give a few key words to look for.');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a word whose own last letters look like an ending is still found in its other forms', () => {
  const [problem] = termsOf('problem');
  for (const yes of ['problem', 'problema', 'problemom', 'problemima']) assert.ok(problem?.re.test(yes), yes);
  const [kucama] = termsOf('kućama');
  assert.ok(kucama?.re.test('kuca') && kucama.re.test('kucama'));
  assert.equal(kucama?.re.test('kucanje'), false);
});

test('a question asked while the start still reads everything waits for that one reading, and a warm-up that failed does not block it', async () => {
  let lists = 0;
  let open: (() => void) | undefined;
  const gate = new Promise<void>((r) => { open = r; });
  let broken = false;
  const f = finder(() => {
    if (broken) throw new Error('no sources');
    return { sessions: async () => { lists++; await gate; return []; }, conversation: async () => [], downloads: join(tmpdir(), 'senka-nema-ovog-foldera'), vault: null };
  });
  const warm = f.warm();
  const asked = f.find('kuća');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(lists, 1, 'the question did not start a second reading beside the first');
  open?.();
  await warm;
  assert.match(await asked, /SESSIONS: nothing said[\s\S]*FILES: no saved file[\s\S]*VAULT/);
  assert.equal(lists, 2);

  broken = true;
  await assert.rejects(f.warm(), /no sources/);
  broken = false;
  assert.match(await f.find('kuća'), /SESSIONS: nothing said/);
});
