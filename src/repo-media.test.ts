import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportRepositoryMedia, mediaRepositoryName } from './repo-media.ts';
import { git } from './worktree.ts';
import type { RenderTarget } from './render-attempts.ts';

test('a judged Stvorio result is exported with its exact prompt and without overwriting an asset', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'senka-repo-media-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal((await git(['init'], root)).code, 0);
  assert.match(await mediaRepositoryName(root), /^senka-repo-media-/i);

  const prompt = 'Make a hero image '.repeat(130);
  const target: RenderTarget = {
    name: 'hero', kind: 'image', must: [], removes: false, ownModel: false, round: 1,
    attempts: [{ n: 1, at: '2026-12-23T00:00:00.000Z', round: 1, status: 'made', change: 'first',
      estimate: 6, wrong: [], url: 'https://media.example/image.png?token=temporary',
      model: 'nano-banana-3', prompt, projectId: 'repository-folder', quality: '1K' }],
  };
  let downloads = 0;
  const download = async () => {
    downloads++;
    return new Response('fixture image bytes', { headers: { 'Content-Type': 'image/png' } });
  };

  await assert.rejects(exportRepositoryMedia('Stvorio', root, '../escaped.png', target, undefined, download), /repository-relative/);
  const saved = await exportRepositoryMedia('Stvorio', root, 'hero.png', target, undefined, download);
  assert.equal(await readFile(join(root, saved.file), 'utf8'), 'fixture image bytes');
  const record = await readFile(join(root, saved.provenance), 'utf8');
  const info = JSON.parse(record) as { prompt: string; projectId: string; model: string };
  assert.equal(info.prompt, prompt);
  assert.equal(info.projectId, 'repository-folder');
  assert.equal(info.model, 'nano-banana-3');
  assert.doesNotMatch(record, /token=temporary/);
  await assert.rejects(exportRepositoryMedia('Stvorio', root, 'hero.png', target, undefined, download), /already exists/);
  assert.equal(downloads, 1);
});
