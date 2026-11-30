/**
 * The folder check, against a real filesystem.
 *
 * These use actual temp directories rather than a mocked `stat`: the whole
 * value of this check is that it touches the disk, and a mock keyed on the
 * path would pass against a function that never called anything.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';

import { checkRepoPath } from './repo-path.ts';

describe('checking a folder for a session', () => {
  it('accepts a real directory and answers with an absolute path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-repo-'));
    const r = await checkRepoPath(dir, process.cwd());
    assert.equal(r.ok, true, `should accept a real directory: ${r.ok ? '' : r.why}`);
    assert.ok(r.ok && isAbsolute(r.path), 'the answer is absolute');
  });

  it('accepts a directory that is NOT a git repository', async () => {
    // The deliberate allowance. `git init` may not have run yet, and refusing
    // here would block a legitimate first step. A test for it exists because
    // "only allow git repos" is the obvious tightening someone would make.
    const dir = await mkdtemp(join(tmpdir(), 'senka-nogit-'));
    const r = await checkRepoPath(dir, process.cwd());
    assert.equal(r.ok, true, 'a plain folder is usable');
  });

  it('accepts the legacy bare "." and resolves it against the base', async () => {
    // MEASURED 2026-09-22 on the live daemon: two of three existing sessions
    // carry `workDir: "."`. An absolute-path rule would be defensible in the
    // abstract and would have broken most of the owner's real sessions. This
    // test is the reason that rule cannot be added back without noticing.
    const base = await mkdtemp(join(tmpdir(), 'senka-base-'));
    const r = await checkRepoPath('.', base);
    assert.equal(r.ok, true, `"." must stay usable: ${r.ok ? '' : r.why}`);
    assert.ok(r.ok && isAbsolute(r.path), 'and it resolves to an absolute path');
  });

  it('resolves a relative path against the base, not against process.cwd()', async () => {
    const base = await mkdtemp(join(tmpdir(), 'senka-base-'));
    await mkdir(join(base, 'inner'));
    const r = await checkRepoPath('inner', base);
    assert.equal(r.ok, true, 'a relative path below the base is usable');
    // The specific failure this catches: resolving against the daemon's own cwd
    // instead of the base silently points every relative path at one repo.
    assert.ok(r.ok && r.path.includes('inner'), 'and it points inside the base');
  });

  it('refuses a folder that does not exist, and names it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-repo-'));
    const missing = join(dir, 'no-such-folder');
    const r = await checkRepoPath(missing, process.cwd());
    assert.equal(r.ok, false, 'a missing folder is refused');
    assert.ok(!r.ok && r.why.includes(missing), 'the message names the path the owner typed');
  });

  it('refuses a file, and says it is a file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-repo-'));
    const file = join(dir, 'notes.txt');
    await writeFile(file, 'hello', 'utf8');
    const r = await checkRepoPath(file, process.cwd());
    assert.equal(r.ok, false, 'a file is refused');
    assert.ok(!r.ok && /file, not a folder/.test(r.why), `the reason is specific: ${r.ok ? '' : r.why}`);
  });

  it('refuses empty and non-string input without throwing', async () => {
    for (const bad of ['', '   ', null, undefined, 42, {}, []]) {
      const r = await checkRepoPath(bad, process.cwd());
      assert.equal(r.ok, false, `refused: ${JSON.stringify(bad)}`);
    }
  });

  it('answers rather than throwing on a path a filesystem cannot hold', async () => {
    // `stat` THROWS on a NUL byte rather than returning an error code. Without
    // the guard this call rejects, and inside session creation that reads to
    // the panel as "the daemon is broken" instead of "check what you typed".
    const r = await checkRepoPath('C:\\tmp\\bad\0name', process.cwd());
    assert.equal(r.ok, false, 'refused, not thrown');
  });

  it('never expands shell syntax', async () => {
    // `~` and `%VAR%` are shell syntax, and this value never goes through a
    // shell. Expanding them would make the stored path depend on an
    // environment the session may not run in. They are treated as literal
    // characters, so these simply do not exist as folders.
    for (const bad of ['~', '~/senka', '%USERPROFILE%', '$HOME']) {
      const r = await checkRepoPath(bad, await mkdtemp(join(tmpdir(), 'senka-base-')));
      assert.equal(r.ok, false, `not expanded, so not found: ${bad}`);
    }
  });
});
