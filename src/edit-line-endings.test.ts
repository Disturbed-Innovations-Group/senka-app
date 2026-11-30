/**
 * An edit lands whatever line endings the model wrote.
 *
 * Measured 2026-10-08 (session c9553308): the model sent a two-line `old` with
 * `\n` into web/app.css, which is CRLF, and got "string not found" after 55
 * minutes of reading. Judged on real files through the real tool path.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute, fitLineEndings } from './tools.ts';
import type { PolicyContext } from './policy.ts';

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const work = await mkdtemp(join(tmpdir(), 'senka-eol-'));
  t.after(() => rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const ctx: PolicyContext = { workDir: work, scope: [], autoApprove: true, reviewWrites: false, commitGate: false };
  const edit = (path: string, old: string, neu: string) => execute({ tool: 'edit', input: { path, old, new: neu } }, ctx);
  return { work, edit };
}

test('a two-line LF edit lands in a CRLF file, and the file stays CRLF', async (t) => {
  const { work, edit } = await setup(t);
  await writeFile(join(work, 'a.css'), '.a { x: 1; }\r\n.b { y: 2; }\r\n.c { z: 3; }\r\n');
  const r = await edit('a.css', '.a { x: 1; }\n.b { y: 2; }', '.a { x: 9; }\n.b { y: 8; }\n.n { w: 7; }');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await readFile(join(work, 'a.css'), 'utf8'), '.a { x: 9; }\r\n.b { y: 8; }\r\n.n { w: 7; }\r\n.c { z: 3; }\r\n');
});

test('a CRLF edit lands in an LF file, and the file stays LF', async (t) => {
  const { work, edit } = await setup(t);
  await writeFile(join(work, 'a.ts'), 'one\ntwo\nthree\n');
  const r = await edit('a.ts', 'one\r\ntwo', 'uno\r\ndos');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(await readFile(join(work, 'a.ts'), 'utf8'), 'uno\ndos\nthree\n');
});

test('a mixed file is matched exactly as sent: nothing is guessed', async (t) => {
  const { work, edit } = await setup(t);
  await writeFile(join(work, 'm.txt'), 'a\r\nb\nc\n');
  assert.equal((await edit('m.txt', 'a\nb', 'x')).ok, false, 'LF old does not match the CRLF pair in a mixed file');
  assert.equal((await edit('m.txt', 'b\nc', 'y')).ok, true);
  assert.equal(await readFile(join(work, 'm.txt'), 'utf8'), 'a\r\ny\n');
});

test('dollar signs in the new text are written, not read as replacement patterns', async (t) => {
  const { work, edit } = await setup(t);
  await writeFile(join(work, 'p.js'), 'const a = 1;\n');
  const r = await edit('p.js', 'const a = 1;', "const a = `$&${x}$'$1`;");
  assert.equal(r.ok, true);
  assert.equal(await readFile(join(work, 'p.js'), 'utf8'), "const a = `$&${x}$'$1`;\n");
});

test('fitLineEndings leaves a file with no line break alone', () => {
  assert.deepEqual(fitLineEndings('one line', 'a\nb', 'c\r\nd'), { old: 'a\nb', new: 'c\r\nd' });
});
