/**
 * The VS Code extension opens a file a model's text names (web/app.js turns
 * `path:line` into a link). That path is model-written, so it must stay inside
 * the open workspace folder (bug hunt 2026-11-14, finding 4).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
// Loaded at run time: the extension is its own CommonJS package, outside this tsconfig.
const { insideFolder } = (await import('../extension/src/inside.ts' as string)) as {
  insideFolder: (folderPath: string, rel: string) => string | null;
};

test('a file link inside the workspace opens there', () => {
  assert.equal(insideFolder('/c:/repo', 'src/a.ts'), '/c:/repo/src/a.ts');
  assert.equal(insideFolder('/c:/repo/', './src/../docs/b.md'), '/c:/repo/docs/b.md');
  assert.equal(insideFolder('/c:/repo', 'src\\deep\\c.ts'), '/c:/repo/src/deep/c.ts');
});

test('a file link that climbs out of the workspace is refused', () => {
  for (const p of ['../../outside.txt', '..', '..\\..\\Windows\\win.ini', 'src/../../repo-other/x.ts', '.']) {
    assert.equal(insideFolder('/c:/repo', p), null, p);
  }
});
