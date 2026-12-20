/**
 * The parsers against the compilers' real output shapes, and one run of the
 * real `tsc` on a throwaway project -- a parser test alone would prove only
 * that the regex matches text I wrote for it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { parseEslint, parseTsc, referencePaths, runDiagnostics } from './diagnostics.ts';
import { execute } from './tools.ts';

test('tsc --pretty false lines become file:line:col, relative to the work folder', () => {
  const out = parseTsc('src/a.ts(10,5): error TS2322: Type \'string\' is not assignable to type \'number\'.\nnoise\n', 'C:/w');
  assert.deepEqual(out, [{ file: 'src/a.ts', line: 10, col: 5, message: "TS2322: Type 'string' is not assignable to type 'number'." }]);
});

test('ESLint JSON keeps the location, severity, rule, and ignored-file note', () => {
  const dir = resolve('fixture');
  const out = parseEslint(JSON.stringify([
    { filePath: join(dir, 'src', 'b.ts'), messages: [
      { line: 3, column: 7, severity: 1, ruleId: '@typescript-eslint/no-explicit-any', message: 'Unexpected any.' },
    ] },
    { filePath: join(dir, 'ignored.ts'), messages: [{ severity: 1, ruleId: null, message: 'File ignored by config.' }] },
  ]), dir);
  assert.deepEqual(out, [
    { file: 'src/b.ts', line: 3, col: 7, message: 'Unexpected any. [Warning/@typescript-eslint/no-explicit-any]' },
    { file: 'ignored.ts', line: 0, col: 0, message: 'File ignored by config. [Warning]' },
  ]);
  assert.equal(parseEslint('broken output', dir), null);
});

test('reference paths are read through comments and trailing commas, never from compilerOptions.paths', () => {
  assert.deepEqual(
    referencePaths('{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } }, "files": [], // solution\n "references": [{ "path": "./tsconfig.app.json" }, { "path": "./tsconfig.node.json" },], }'),
    ['./tsconfig.app.json', './tsconfig.node.json'],
  );
  assert.deepEqual(referencePaths('{ "include": ["src"] }'), []);
});

test('no tsconfig and no compiler are said, never reported as a clean pass', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-diag-none-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  assert.match(await runDiagnostics({ workDir: dir }), /not checked -- no tsconfig\.json/);
  await writeFile(join(dir, 'tsconfig.json'), '{}', 'utf8');
  assert.match(await runDiagnostics({ workDir: dir }), /not checked -- typescript is not installed/);
});

const ownModules = resolve(import.meta.dirname, '..', 'node_modules');

test('the real tsc finds the error in the named file and counts the others', { skip: !existsSync(join(ownModules, 'typescript')) }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-diag-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await symlink(ownModules, join(dir, 'node_modules'), 'junction');
  await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [] }, include: ['*.ts'] }), 'utf8');
  await writeFile(join(dir, 'bad.ts'), 'export const n: number = "text";\n', 'utf8');
  await writeFile(join(dir, 'other.ts'), 'export const s: string = 1;\n', 'utf8');
  await writeFile(join(dir, 'good.ts'), 'export const ok = 1;\n', 'utf8');

  const named = await runDiagnostics({ workDir: dir, paths: ['bad.ts'] });
  assert.match(named, /TypeScript \(tsc --noEmit\): 1 error in the named files/);
  assert.match(named, /bad\.ts:1:14 TS2322/);
  assert.match(named, /1 more in other files/);

  const clean = await runDiagnostics({ workDir: dir, paths: ['good.ts'] });
  assert.match(clean, /no errors in the named files/);

  // A file outside the program is NOT CHECKED, never "no errors".
  await writeFile(join(dir, 'outside.js'), 'const x: number = "no";\n', 'utf8');
  const outside = await runDiagnostics({ workDir: dir, paths: ['outside.js'] });
  assert.match(outside, /none of the named files is part of this folder's TypeScript project/);
  assert.match(outside, /NOT checked by TypeScript .*outside\.js/);
  assert.doesNotMatch(outside, /no errors/);

  // Through the tool path a worker uses, in plan mode: checking is looking.
  const r = await execute({ tool: 'diagnostics', input: { paths: ['bad.ts'] } }, { workDir: dir, scope: [], planOnly: true });
  assert.equal(r.ok, true);
  assert.match(r.ok ? r.content : '', /TS2322/);
});

test('a references-only root (the Stvorio shape, with a comment) runs in build mode over the referenced program', { skip: !existsSync(join(ownModules, 'typescript')) }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-diag-b-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await symlink(ownModules, join(dir, 'node_modules'), 'junction');
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'tsconfig.json'), '{\n  "files": [], // solution style\n  "references": [{ "path": "./tsconfig.app.json" },],\n}\n', 'utf8');
  await writeFile(
    join(dir, 'tsconfig.app.json'),
    JSON.stringify({ compilerOptions: { strict: true, noEmit: true, types: [], tsBuildInfoFile: './.tmp/app.tsbuildinfo' }, include: ['src'] }),
    'utf8',
  );
  await writeFile(join(dir, 'src', 'bad.ts'), 'export const n: number = "text";\n', 'utf8');
  const out = await runDiagnostics({ workDir: dir, paths: ['src/bad.ts'] });
  assert.match(out, /TypeScript \(tsc -b\): 1 error in the named files/);
  assert.match(out, /src\/bad\.ts:1:14 TS2322/);
});

test('a tsconfig that selects nothing is said, not reported clean', { skip: !existsSync(join(ownModules, 'typescript')) }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-diag-e-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await symlink(ownModules, join(dir, 'node_modules'), 'junction');
  // tsc itself refuses an empty `files` without references (TS18002), and an
  // `include` that matches nothing (TS18003): either way the answer must be
  // "not checked" with the reason, never "no errors".
  await writeFile(join(dir, 'tsconfig.json'), '{ "files": [] }', 'utf8');
  const empty = await runDiagnostics({ workDir: dir });
  assert.match(empty, /not checked -- .*TS18002/);
  await writeFile(join(dir, 'tsconfig.json'), '{ "include": ["nothing-here/**/*.ts"] }', 'utf8');
  const none = await runDiagnostics({ workDir: dir });
  assert.match(none, /not checked/);
  assert.doesNotMatch(`${empty}\n${none}`, /no errors/);
});
