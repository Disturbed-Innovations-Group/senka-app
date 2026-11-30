/**
 * The project map follows the work: "Trenutno stanje" and "Otvoreno" are
 * updated through the journal -- added to and struck through, never deleted --
 * and memories carry Claude Code's metadata.type.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyProjectUpdate, writeJournal } from './journal.ts';
import { memoryType, memoryTask } from './memory-index.ts';

const MAP = [
  '---',
  'tip: projekat',
  'repo: C:\\x',
  '---',
  '',
  '# Shop',
  '',
  '## Trenutno stanje',
  '',
  '- Integraciona grana: `development`.',
  '',
  '## Otvoreno',
  '',
  '- `docs/a.md` skripta #9 prodaje model koji ne postoji.',
  '- Globalna lista: `~/.claude/TODO.md`.',
  '- [x] ~~Stara stavka~~ (rešeno 2026-09-01)',
  '',
  '## Beleške',
  '',
  'ručno',
  '',
].join('\n');

const DAY = '2026-10-10';

test('a state goes on top of "Trenutno stanje", dated; nothing that was there moves or goes', () => {
  const { text, problems } = applyProjectUpdate(MAP, { state: 'Korpa radi na serveru' }, DAY);
  assert.deepEqual(problems, []);
  assert.match(text, /## Trenutno stanje\n\n- 2026-10-10: Korpa radi na serveru\n- Integraciona grana: `development`\.\n\n## Otvoreno/);
  assert.equal(text.replace('- 2026-10-10: Korpa radi na serveru\n', ''), MAP);
});

test('an open item is added once, at the end of "Otvoreno", as a checkbox', () => {
  const once = applyProjectUpdate(MAP, { open: ['Mamo webhook ne stiže'] }, DAY).text;
  assert.match(once, /- \[x\] ~~Stara stavka~~ \(rešeno 2026-09-01\)\n- \[ \] Mamo webhook ne stiže \(2026-10-10\)\n\n## Beleške/);
  assert.equal(applyProjectUpdate(once, { open: ['mamo WEBHOOK ne stize'] }, DAY).text, once, 'the same item (case, diacritics) is not added twice');
});

test('resolved strikes through exactly one open line; none or several matches change nothing and are said', () => {
  const r = applyProjectUpdate(MAP, { resolved: ['skripta #9'] }, DAY);
  assert.deepEqual(r.problems, []);
  assert.match(r.text, /^- \[x\] ~~`docs\/a\.md` skripta #9 prodaje model koji ne postoji\.~~ \(rešeno 2026-10-10\)$/m);
  assert.equal(r.text.split('\n').length, MAP.split('\n').length, 'struck through, not deleted');

  const none = applyProjectUpdate(MAP, { resolved: ['nešto čega nema'] }, DAY);
  assert.equal(none.text, MAP);
  assert.match(none.problems[0] ?? '', /matches 0 open lines/);
  const two = applyProjectUpdate(MAP, { resolved: ['`'] }, DAY);
  assert.equal(two.text, MAP);
  assert.match(two.problems[0] ?? '', /matches 2 open lines/);
  assert.match(applyProjectUpdate(MAP, { resolved: ['Stara stavka'] }, DAY).problems[0] ?? '', /matches 0/, 'an already struck line is not open');
});

test('an open item is skipped only when the SAME item is still open; a struck or longer line does not hide it (hunter #5)', () => {
  const map = '# X\n\n## Otvoreno\n\n- [x] ~~Topaz refund ne radi~~ (rešeno 2026-09-01)\n- [ ] Merge queue spor kad su tri sesije (2026-09-02)\n';
  const { text } = applyProjectUpdate(map, { open: ['Topaz refund ne radi', 'merge queue', 'MERGE QUEUE SPOR KAD SU TRI SESIJE'] }, DAY);
  assert.match(text, /- \[ \] Topaz refund ne radi \(2026-10-10\)/, 'reopened: the struck line does not count');
  assert.match(text, /- \[ \] merge queue \(2026-10-10\)/, 'a shorter item is its own item');
  assert.equal(text.match(/Merge queue spor/gi)?.length, 1, 'the same open item (other case) is not added twice');
});

test('an item that is already open is SAID in the day\'s entry, not silently skipped (Fable, review)', async () => {
  const notes = applyProjectUpdate(MAP.replace('- Globalna lista: `~/.claude/TODO.md`.', '- [ ] Webhook ne stiže (2026-09-30)'), { open: ['webhook ne stize'] }, DAY).notes;
  assert.deepEqual(notes, ['"webhook ne stize" je već otvoreno od 2026-09-30, nije menjano']);

  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const repo = join(tmpdir(), 'code', 'shop');
  await mkdir(join(v, 'Projects', 'Shop'), { recursive: true });
  await writeFile(join(v, 'Projects', 'Shop', 'Shop.md'), MAP.replace('repo: C:\\x', `repo: ${repo}`).replace('- Globalna lista: `~/.claude/TODO.md`.', '- [ ] Webhook ne stiže (2026-09-30)'), 'utf8');
  const day = await writeJournal(
    { title: 'x', points: ['Dokaz: y'], project: { open: ['Webhook ne stiže'] } },
    { vaultDir: v, repoDir: repo, branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now: new Date(2026, 9, 10) },
  );
  assert.match(await readFile(day, 'utf8'), /  - Mapa: "Webhook ne stiže" je već otvoreno od 2026-09-30, nije menjano/);
});

test('a section heading with more after the name is the same section; a new one goes before "## Pregled" (hunter #6)', () => {
  const withSuffix = applyProjectUpdate('# X\n\n## Otvoreno (2)\n\n- a\n', { open: ['b'] }, DAY).text;
  assert.equal(withSuffix, '# X\n\n## Otvoreno (2)\n\n- a\n- [ ] b (2026-10-10)\n');
  const pregled = applyProjectUpdate('# X\n\n## Beleške\n\nx\n\n## Pregled\n\n![[Bases/Projekat.base]]\n', { state: 's', open: ['o'] }, DAY).text;
  assert.equal(pregled, '# X\n\n## Beleške\n\nx\n\n## Trenutno stanje\n\n- 2026-10-10: s\n\n## Otvoreno\n\n- [ ] o (2026-10-10)\n\n## Pregled\n\n![[Bases/Projekat.base]]\n');
});

test('a map found only by folder name is never rewritten (hunter #7)', async () => {
  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  await mkdir(join(v, 'Projects', 'Shop'), { recursive: true });
  const mine = '---\ntip: projekat\n---\n\n# Shop\n\n## Trenutno stanje\n\n- ručno\n';
  await writeFile(join(v, 'Projects', 'Shop', 'Shop.md'), mine, 'utf8');
  const ctx = { vaultDir: v, repoDir: join(tmpdir(), 'code', 'shop-site'), branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now: new Date(2026, 9, 10) };
  await assert.rejects(writeJournal({ title: 'x', points: ['Dokaz: y'], project: { state: 's' } }, ctx), /matched to this repository only by its folder name -- add "repo: /);
  assert.equal(await readFile(join(v, 'Projects', 'Shop', 'Shop.md'), 'utf8'), mine);
});

test('a map without the sections gets them added at the end', () => {
  const { text } = applyProjectUpdate('---\nrepo: C:\\x\n---\n\n# X\n', { state: 's', open: ['o'] }, DAY);
  assert.equal(text, '---\nrepo: C:\\x\n---\n\n# X\n\n## Trenutno stanje\n\n- 2026-10-10: s\n\n## Otvoreno\n\n- [ ] o (2026-10-10)\n');
});

test('writeJournal updates the map of THIS repository; a repository without a map is said, nothing invented', async () => {
  const v = await mkdtemp(join(tmpdir(), 'senka-vault-'));
  const repo = join(tmpdir(), 'code', 'shop');
  await mkdir(join(v, 'Projects', 'Shop'), { recursive: true });
  await writeFile(join(v, 'Projects', 'Shop', 'Shop.md'), MAP.replace('repo: C:\\x', `repo: ${repo}`).replace(/\n/g, '\r\n'), 'utf8');
  const ctx = { vaultDir: v, repoDir: repo, branch: null, sha: null, sessionId: 's', turnId: 't', measured: null, now: new Date(2026, 9, 10) };
  await writeJournal({ title: 'Korpa', points: ['Dokaz: y'], project: { state: 'Korpa gotova', resolved: ['skripta #9'] } }, ctx);
  const map = await readFile(join(v, 'Projects', 'Shop', 'Shop.md'), 'utf8');
  assert.match(map, /- 2026-10-10: Korpa gotova\r\n/);
  assert.match(map, /- \[x\] ~~`docs\/a\.md` skripta #9[^\r]*~~ \(rešeno 2026-10-10\)\r\n/);
  assert.equal(map.includes('\n') && !/[^\r]\n/.test(map), true, 'the map stays CRLF');

  await assert.rejects(
    writeJournal({ title: 'x', points: ['Dokaz: y'], project: { state: 's' } }, { ...ctx, repoDir: join(tmpdir(), 'code', 'nema-mape'), turnId: 't2' }),
    /day's entry was written, but project map not updated: this repository has no project map/,
  );
});

test('the memory writer is asked for Claude Code\'s format and shown the memories it could duplicate', () => {
  const t = memoryTask('popravi korpu', 'gotovo', 'C:\\mem', [{ file: 'cart-cache.md', description: 'korpa kešira prazno' }]);
  assert.match(t, /metadata:\n  type: <user \| feedback \| project \| reference>/);
  assert.match(t, /\*\*Why:\*\*.*\*\*How to apply:\*\*/s);
  assert.match(t, /\[\[ime-druge-memorije\]\]/);
  assert.match(t, /- cart-cache\.md — korpa kešira prazno\nAko jedna od njih već pokriva ovo učenje, DOPUNI taj fajl/);
  assert.equal(memoryTask('a', 'b', 'C:\\mem', []).includes('Postojeće memorije'), false, 'no list when nothing is close');
});

test('memoryType reads Claude Code\'s nested metadata.type, and nothing else', () => {
  assert.equal(memoryType('---\nname: x\ndescription: y\nmetadata:\n  type: feedback\n---\n\nbody'), 'feedback');
  assert.equal(memoryType('---\nname: x\nmetadata:\n  node_type: memory\n  type: project\n  originSessionId: z\n---\n'), 'project');
  assert.equal(memoryType('---\nname: x\ntype: feedback\n---\n'), null, 'a flat type: is not metadata.type');
  assert.equal(memoryType('---\nname: x\nmetadata:\n  node_type: memory\n---\ntype: user\n'), null, 'a type: in the body is not in the frontmatter');
  assert.equal(memoryType('no frontmatter'), null);
});
