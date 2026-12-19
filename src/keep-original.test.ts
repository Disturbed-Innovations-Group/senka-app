import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keepOriginal, maskOf, polygonsOf } from './keep-original.ts';
import { ffmpeg } from './media.ts';
import { asksToMake, isConfused, sameAnswer } from './repeat-answer.ts';

const have = spawnSync(ffmpeg(), ['-version']).status === 0;

test('only the marked place changes, the original file does not, another frame is refused', { skip: !have }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-keep-'));
  const make = (src: string, size: string, name: string): string => {
    const f = join(dir, name);
    assert.equal(spawnSync(ffmpeg(), ['-loglevel', 'error', '-f', 'lavfi', '-i', `${src}${src.includes('=') ? ':' : '='}s=${size}`, '-frames:v', '1', f]).status, 0);
    return f;
  };
  const original = make('testsrc', '200x100', 'a.png');
  const result = make('color=c=red:d=1', '400x200', 'b.png');
  const bytes = await readFile(original);
  const r = await keepOriginal({ original, result, regions: [[[50, 20], [150, 20], [150, 80], [50, 80]]], feather: 0, out: join(dir, 'out.png') });
  assert.deepEqual({ w: r.w, h: r.h, outside: r.changedOutside, share: r.changedShare }, { w: 200, h: 100, outside: 0, share: 0.3 });
  assert.deepEqual(await readFile(original), bytes);
  await assert.rejects(keepOriginal({ original, result, regions: [[[0, 0], [9, 0], [9, 9]]], out: join(dir, 'out.png') }), /already exists/);
  await assert.rejects(keepOriginal({ original, result: make('color=c=red:d=1', '300x300', 'c.png'), regions: [[[0, 0], [9, 0], [9, 9]]], out: join(dir, 'o2.png') }), /not the same frame/);
});

test('the soft edge stays inside the marked place, and the picture\'s border is not an edge', () => {
  const m = maskOf([[[0, 0], [10, 0], [10, 10], [0, 10]]], 20, 10, 4);
  assert.equal(m[0], 1);
  assert.equal(m[10], 0);
  assert.ok(m[9]! > 0 && m[9]! < 0.5);
  assert.throws(() => polygonsOf([[[1, 2]]]), /polygons/);
});

test('"ne razumem" is heard, and the same answer is told from a new one', () => {
  const owner = 'Ne razumem šta ti znači poruka. Dao sam ti zadatak da mi generišeš fotografije. Molim te generiši.';
  assert.ok(isConfused(owner) && asksToMake(owner));
  assert.ok(isConfused('Šta to znači?') && !asksToMake('Šta to znači?'));
  assert.ok(!isConfused('Napravi sliku prazne sobe'));
  const a = 'Tražio si dve fotografije kao osnovu za dizajn. Nove slike još nisu završene, na pogledu prema stepenicama vide se predmeti. Senka je zaustavila zahtev za doradu.';
  assert.ok(sameAnswer(a, a.replace('još nisu završene', 'nisu gotove')));
  assert.ok(!sameAnswer(a, 'Napravila sam novu sliku stepenica: soba je prazna, kadar je isti, ostao je samo prekidač pored vrata koji postoji i na originalu.'));
  assert.ok(!sameAnswer('Gotovo.', 'Gotovo.'));
});
