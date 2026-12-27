import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { audit, foundInCode, loadRegistry, ownerOf, type Registry } from './systems.ts';
import { isExcluded } from './public-copy.ts';

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function repositoryFiles(cwd: string): string[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\0').filter(Boolean);
}

test('the audit sees an untracked file before staging and skips ignored files', (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'senka-systems-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const init = spawnSync('git', ['init', '--quiet'], { cwd: repo, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  writeFileSync(join(repo, '.gitignore'), 'ignored.ts\n');
  writeFileSync(join(repo, 'ignored.ts'), '');
  writeFileSync(join(repo, 'novi fajl.ts'), '');
  const files = repositoryFiles(repo);
  assert.ok(!files.includes('ignored.ts'));
  const result = audit({ systems: [], izuzeci: [] }, files, { tabele: [], rute: [], tabovi: [] }, () => true);
  assert.ok(result.unassigned.includes('novi fajl.ts'));
});

test('every part of the repository has exactly one place: TIM or KREATOR (config/systems.json)', () => {
  const reg = loadRegistry(root);
  for (const s of reg.systems) assert.ok(s.namena === 'TIM' || s.namena === 'KREATOR', `${s.id}: namena is TIM or KREATOR`);
  assert.equal(new Set(reg.systems.map((s) => s.id)).size, reg.systems.length, 'system ids are unique');
  const a = audit(reg, repositoryFiles(root), foundInCode(root), (p) => !isExcluded(p));
  const say = 'Give it a place in config/systems.json in the same change; when the task does not say TIM or KREATOR, ask the owner.';
  assert.deepEqual(a.unassigned, [], `files with no system. ${say}`);
  assert.deepEqual(a.conflicts, [], 'files two systems claim equally');
  assert.deepEqual(a.unclaimed, [], `cloud tables, /api/ prefixes or Settings tabs with no system. ${say}`);
  assert.deepEqual(a.twice, [], 'names two systems claim');
  assert.deepEqual(a.unmarked, [], 'KREATOR files that would go into the public copy unmarked: exclude them in src/public-copy.ts, or, on the owner\'s word only, list them in izuzeci');
  assert.deepEqual(a.stale, [], 'izuzeci entries that no longer match a KREATOR file in the public copy: remove them');
});

test('a file no system claims fails the audit, and passes once it is given a place', () => {
  const reg: Registry = { systems: [{ id: 'a', ime: 'A', namena: 'TIM', kanal: 'x', src: ['alpha'] }, { id: 'k', ime: 'K', namena: 'KREATOR', kanal: 'nema', paths: ['docs/'] }], izuzeci: [] };
  const none = { tabele: [], rute: [], tabovi: [] };
  const files = ['src/alpha.ts', 'src/alpha.test.ts', 'src/beta.ts', 'docs/x.md'];
  const before = audit(reg, files, none, () => true);
  assert.deepEqual(before.unassigned, ['src/beta.ts']);
  assert.deepEqual(before.unmarked, ['docs/x.md (k)'], 'a KREATOR file in the public copy needs a mark');
  reg.systems[0]!.src!.push('beta');
  reg.izuzeci.push({ file: 'docs/x.md', system: 'k', oznaka: 'test' });
  const after = audit(reg, files, none, () => true);
  assert.deepEqual([after.unassigned, after.unmarked, after.stale], [[], [], []]);
  assert.deepEqual(after.perSystem.get('a'), ['src/alpha.ts', 'src/beta.ts'], 'tests are not assigned on their own');
});

test('the most specific claim wins; an equal one is a conflict', () => {
  const reg: Registry = { systems: [{ id: 'a', ime: 'A', namena: 'TIM', kanal: 'x', paths: ['web/'] }, { id: 'b', ime: 'B', namena: 'TIM', kanal: 'x', paths: ['web/voice*'] }, { id: 'c', ime: 'C', namena: 'TIM', kanal: 'x', paths: ['web/'] }], izuzeci: [] };
  assert.deepEqual(ownerOf(reg, 'web/voice.js'), { id: 'b' });
  assert.deepEqual(ownerOf(reg, 'web/app.js'), { id: null, conflict: ['a', 'c'] });
});
