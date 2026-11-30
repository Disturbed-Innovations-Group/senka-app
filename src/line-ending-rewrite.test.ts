import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lineEndingRewrite, lineEndingRewriteMessage } from './line-ending-rewrite.ts';

function lines(ending: string, changed = -1): string {
  return Array.from({ length: 250 }, (_, i) => `const line${i} = ${i === changed ? 999 : i};`).join(ending) + ending;
}

test('a branch that mostly changes line endings is refused before the merge queue', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-eol-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(dir, 'source.ts'), lines('\n'));
  git('add', 'source.ts');
  git('commit', '-qm', 'baseline');
  git('checkout', '-qb', 'bad-endings');
  await writeFile(join(dir, 'source.ts'), lines('\r\n', 125));
  git('add', 'source.ts');

  assert.ok(await lineEndingRewrite(dir, 'main', null), 'the done gate sees the staged rewrite');
  git('commit', '-qm', 'rewrite');
  const issue = await lineEndingRewrite(dir, 'main', 'bad-endings');
  assert.ok(issue, 'the merge-entry gate sees the committed rewrite');
  assert.equal(issue.files[0]?.path, 'source.ts');
  assert.match(lineEndingRewriteMessage(issue), /^not queued:.*line endings/);
});

test('a normal source change passes the line-ending gate', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-eol-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  await writeFile(join(dir, 'source.ts'), lines('\n'));
  git('add', 'source.ts');
  git('commit', '-qm', 'baseline');
  git('checkout', '-qb', 'normal');
  await writeFile(join(dir, 'source.ts'), lines('\n', 125));
  git('add', 'source.ts');
  git('commit', '-qm', 'one change');

  assert.equal(await lineEndingRewrite(dir, 'main', 'normal'), null);
});
