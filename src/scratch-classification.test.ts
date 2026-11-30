import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitScratch, isScratchPath, isSourcePath } from './worktree.ts';

const files = (paths: string[]) => paths.map((path) => ({ path, isNew: true }));

test('rule-matched artefacts are scratch on first sight, source never is', async () => {
  const r = await splitScratch(files(['tmp-frames/a.png', 'src/new.ts', 'src/tmp/fake.ts', 'notes.txt']), new Map(), async () => 'x');
  assert.deepEqual(r.scratch, ['tmp-frames/a.png']);
  assert.deepEqual(r.work, ['src/new.ts', 'src/tmp/fake.ts', 'notes.txt']);
  assert.equal(isScratchPath('tmp-frames/a.png'), true);
  assert.equal(isSourcePath('src/tmp/fake.ts'), true);
});

test('explicit worker confirmation covers a disposable artefact and changed bytes become work', async () => {
  const map = new Map([['render.png', { hash: 'old', reason: 'worker: preview only' }]]);
  const same = await splitScratch(files(['render.png']), map, async () => 'old');
  assert.deepEqual(same.scratch, ['render.png']);
  const changed = await splitScratch(files(['render.png']), map, async () => 'new');
  assert.deepEqual(changed.work, ['render.png']);
});

test('finishing a commit turn cannot turn arbitrary leftovers into scratch', async () => {
  const r = await splitScratch(files(['answer.txt', 'photo.png']), new Map(), async () => 'x');
  assert.deepEqual(r.work, ['answer.txt', 'photo.png']);
  assert.deepEqual(r.scratch, []);
});
