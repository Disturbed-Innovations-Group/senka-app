// A short map of a repository for a worker (docs/PLAN-mapa-projekta.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { cachedRepoMap, indexRepo, rankFiles, renderMap, repoMapFor, symbolsOf } from './repo-map.ts';

const run = promisify(execFile);

test('declarations are read with the TypeScript compiler, other files by a line scan', () => {
  const ts = symbolsOf('src/a.ts', `import { b } from './b.ts';\nexport function go(x: number, y: string) {}\nexport class Box { open() {} private hide() {} }\nexport interface Shape {}\nexport type Id = string;\nexport const LIMIT = 3;\nfunction inner() {}\n`);
  assert.deepEqual(ts.symbols, ['function go(x, y)', 'class Box { open }', 'interface Shape', 'type Id', 'const LIMIT']);
  assert.deepEqual(ts.imports, ['./b.ts']);
  assert.deepEqual(symbolsOf('scripts/x.mjs', 'export async function probe(a) {}\nfunction helper() {}').symbols, ['function probe()', 'function helper()']);
  assert.deepEqual(symbolsOf('db/m.sql', 'create table public.jobs (id int);').symbols, ['TABLE public.jobs']);
});

test('a repository is indexed, ranked for the request, and cut to its budget with the cut said', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-repomap-'));
  try {
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'core.ts'), 'export function base() {}\n');
    await writeFile(join(root, 'src', 'journal.ts'), "import { base } from './core.ts';\nexport function writeJournal() {}\n");
    await writeFile(join(root, 'src', 'policy.ts'), "import { base } from './core.ts';\nexport function allowDelete() {}\n");
    await writeFile(join(root, 'src', 'policy.test.ts'), 'export const t = 1;\n');
    await run('git', ['-C', root, 'init', '-q']);
    await run('git', ['-C', root, 'add', '.']);
    await run('git', ['-C', root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'x']);
    const index = await indexRepo(root);
    assert.deepEqual(index.map((f) => f.path).sort(), ['src/core.ts', 'src/journal.ts', 'src/policy.ts'], 'tests left out by default');
    assert.deepEqual(index.find((f) => f.path === 'src/journal.ts')?.imports, ['src/core.ts']);
    assert.equal(rankFiles(index, 'where is the journal written')[0]!.path, 'src/journal.ts');
    assert.equal(rankFiles(index, '')[0]!.path, 'src/core.ts', 'with no words, the most imported file first');
    assert.deepEqual(rankFiles(index, 'x').map((f) => f.path), rankFiles(index, 'x').map((f) => f.path), 'deterministic');
    const small = renderMap(rankFiles(index, 'journal'), 330);
    assert.match(small, /src\/journal\.ts/);
    assert.match(small, /\[\.\.\. \d file\(s\) left out of the 330-byte budget\]/);
    assert.ok(Buffer.byteLength(small, 'utf8') <= 330);
    assert.match(await repoMapFor(root, 'policy delete'), /^# Project map \(to commit [0-9a-f]{8}\)[\s\S]*src\/policy\.ts\n  function allowDelete\(\)/);
    await writeFile(join(root, 'src', 'policy.ts'), 'export const NEW_POLICY = 1;\n');
    await run('git', ['-C', root, 'add', '--', 'src/policy.ts']);
    assert.match(cachedRepoMap(root, 'policy'), /function allowDelete/);
    assert.match(await repoMapFor(root, 'policy'), /const NEW_POLICY/);
    assert.doesNotMatch(cachedRepoMap(root, 'policy'), /function allowDelete/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
