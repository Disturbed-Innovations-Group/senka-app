import { test } from 'node:test';
import assert from 'node:assert/strict';
// @ts-expect-error -- a plain .mjs script, no type declarations
import { pickTests, typecheckFor } from '../scripts/affected-tests.mjs';

const repo = (): Map<string, string> =>
  new Map([
    ['src/a.ts', "export const a = 1;"],
    ['src/b.ts', "import { a } from './a.ts'; export const b = a;"],
    ['src/c.ts', "export const c = 3;"],
    ['src/a.test.ts', "import { b } from './b.ts';"],
    ['src/c.test.ts', "import { c } from './c.ts';"],
    ['src/page.test.ts', "const html = readFileSync(join(root, 'web', 'app.js'), 'utf8');"],
    ['src/d.test.ts', "import { c } from './c.ts';"],
    ['web/app.js', 'console.log(1)'],
  ]);

test('a test runs when what it imports, through any chain, changed', () => {
  assert.deepEqual(pickTests(repo(), ['src/a.ts']), { kind: 'FILES', tests: ['src/a.test.ts'] });
});

test('a test that reads a file by name runs when that file changed', () => {
  assert.deepEqual(pickTests(repo(), ['web/app.js']), { kind: 'FILES', tests: ['src/page.test.ts'] });
});

test('a changed test runs itself; a change nothing reaches runs no test', () => {
  assert.deepEqual(pickTests(repo(), ['src/d.test.ts']), { kind: 'FILES', tests: ['src/d.test.ts'] });
  assert.equal(pickTests(repo(), ['docs/x.md']).kind, 'NONE');
});

test('the registry check (TIM or KREATOR) runs for every change, even one nothing else reaches', () => {
  const files = repo().set('src/systems.test.ts', "import { audit } from './systems.ts';");
  assert.deepEqual(pickTests(files, ['docs/x.md']), { kind: 'FILES', tests: ['src/systems.test.ts'] });
  assert.deepEqual(pickTests(files, ['src/a.ts']), { kind: 'FILES', tests: ['src/a.test.ts', 'src/systems.test.ts'] });
});

test('the manifest or the runner means the full suite', () => {
  assert.equal(pickTests(repo(), ['package.json']).kind, 'FULL');
  assert.equal(pickTests(repo(), ['scripts/run-tests.mjs']).kind, 'FULL');
});

test('most of the suite reached is BROAD: those tests only, said, never the whole suite (TODO -452)', () => {
  const r = pickTests(repo(), ['src/a.ts', 'src/c.ts', 'web/app.js']);
  assert.equal(r.kind, 'FILES');
  assert.deepEqual(r.tests, ['src/a.test.ts', 'src/c.test.ts', 'src/d.test.ts', 'src/page.test.ts'], 'every picked test, none dropped');
  assert.match(r.broad, /^4 of 4 tests reach the change, above 60%$/);
  // At or under the share nothing changes: no broad mark.
  assert.deepEqual(pickTests(repo(), ['src/c.ts', 'web/app.js']), { kind: 'FILES', tests: ['src/c.test.ts', 'src/d.test.ts', 'src/page.test.ts'], broad: '3 of 4 tests reach the change, above 60%' });
  assert.deepEqual(pickTests(repo(), ['src/c.ts']), { kind: 'FILES', tests: ['src/c.test.ts', 'src/d.test.ts'] }, '2 of 4 is 50%: as before');
});

test('the walk stops at a hub: a test importing the daemon does not run for every module it imports', () => {
  const files = repo();
  const many = Array.from({ length: 45 }, (_, i) => `src/m${i}.ts`);
  for (const m of many) files.set(m, 'export {};');
  files.set('src/hub.ts', many.map((m) => `import './${m.slice(4)}';`).join('\n'));
  files.set('src/hub.test.ts', "import './hub.ts';");
  assert.equal(pickTests(files, ['src/m7.ts']).kind, 'NONE');
  assert.deepEqual(pickTests(files, ['src/hub.ts']), { kind: 'FILES', tests: ['src/hub.test.ts'] });
});

test('a deleted module still reaches the tests that import it; a config file a test reads reaches that test', () => {
  const files = repo();
  files.delete('src/c.ts');
  files.set('src/conf.test.ts', "const cfg = readFileSync(join(root, 'config', 'previews.json'), 'utf8');");
  assert.deepEqual(pickTests(files, ['src/c.ts']), { kind: 'FILES', tests: ['src/c.test.ts', 'src/d.test.ts'] });
  assert.deepEqual(pickTests(files, ['config/previews.json']), { kind: 'FILES', tests: ['src/conf.test.ts'] });
});

test('the typecheck is asked only about a change it can see: a TypeScript file changed, added or deleted', () => {
  assert.deepEqual(typecheckFor([]), { run: false, why: 'no file changed against the integration branch' });
  assert.deepEqual(typecheckFor(['README.md', 'web/app.js', 'scripts/proof.ps1', 'config/previews.json']), { run: false, why: 'none of the 4 changed file(s) is TypeScript' });
  assert.equal(typecheckFor(['web/app.js', 'src/a.ts']).run, true);
  assert.equal(typecheckFor(['src/gone.test.ts']).run, true, 'a deleted file is a changed path too');
  for (const f of ['src/x.mts', 'src/x.cts', 'src/x.d.ts', 'app/x.tsx']) assert.equal(typecheckFor([f]).run, true, f);
  // Not TypeScript, whatever the name looks like.
  for (const f of ['notes/ts', 'docs/x.ts.md', 'scripts/x.mjs']) assert.equal(typecheckFor([f]).run, false, f);
});
