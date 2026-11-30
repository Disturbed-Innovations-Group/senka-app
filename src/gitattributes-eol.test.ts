/**
 * Source files are stored with LF whatever a tool writes.
 *
 * Measured 2026-11-14 (ba8593b): a script left one lone CR in src/daemon.ts,
 * Git then called the file binary, autocrlf stopped normalising, and a 9-line
 * change was committed as a rewrite of all 14,911 lines. Judged with the
 * repository's own .gitattributes in a throwaway repository.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('a .ts file written with mixed line endings stays a text diff', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-gitattr-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=true', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  await copyFile(join(import.meta.dirname, '..', '.gitattributes'), join(dir, '.gitattributes'));
  await writeFile(join(dir, 'a.ts'), 'const a = 1;\n\nconst b = 2;\n');
  git('add', '.gitattributes', 'a.ts');
  git('commit', '-qm', 'baseline');
  await writeFile(join(dir, 'a.ts'), 'const a = 1;\r\nconst marker = "\r";\r\nconst b = 3;\r\n');
  git('add', 'a.ts');

  assert.doesNotMatch(git('diff', '--cached', '--numstat'), /^-\s+-\s+/);
  assert.equal(git('show', ':a.ts').includes('\r\n'), false);
});
