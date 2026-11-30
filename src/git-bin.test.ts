/**
 * git is run by absolute path (git-bin.ts, TODO -340): a git.exe planted in a
 * session's worktree or in node_modules/.bin must never be the one answering.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitBin, knownGitPaths, resolveGit } from './git-bin.ts';

const HERE = dirname(fileURLToPath(import.meta.url));

test('the install location wins over anything on PATH', () => {
  const known = knownGitPaths('win32', { ProgramFiles: 'C:\\Program Files' })[0] as string;
  const got = resolveGit({
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files', PATH: 'C:\\evil;C:\\Program Files\\Git\\cmd' },
    home: 'C:\\Users\\u',
    exists: (p) => p === known || p === 'C:\\evil\\git.exe',
  });
  assert.equal(got, known);
});

test('PATH: relative entries and node_modules folders are never used', () => {
  const got = resolveGit({
    platform: 'win32',
    env: { PATH: '.;tools;C:\\w\\node_modules\\.bin;D:\\Git\\cmd' },
    home: 'C:\\Users\\u',
    exists: (p) => p !== 'C:\\Program Files\\Git\\cmd\\git.exe',
  });
  assert.equal(got, 'D:\\Git\\cmd\\git.exe');
});

test('strict skips folders under the profile; the daemon default does not', () => {
  const opts = {
    platform: 'win32' as const,
    env: { PATH: 'C:\\Users\\u\\scoop\\shims' },
    home: 'C:\\Users\\u',
    exists: (p: string) => p === 'C:\\Users\\u\\scoop\\shims\\git.exe',
  };
  assert.equal(resolveGit(opts), 'C:\\Users\\u\\scoop\\shims\\git.exe', 'scoop users keep a working daemon');
  assert.equal(resolveGit({ ...opts, strict: true }), null, 'remove refuses rather than trust it');
});

test('strict sees through a short (8.3) spelling of the profile', () => {
  const got = resolveGit({
    platform: 'win32',
    env: { PATH: 'C:\\Users\\KORISN~1\\bin' },
    home: 'C:\\Users\\Korisnik',
    exists: (p) => p === 'C:\\Users\\KORISN~1\\bin\\git.exe',
    realpath: (p) => p.replace('KORISN~1', 'Korisnik'),
    strict: true,
  });
  assert.equal(got, null);
});

test('macOS/Linux: PATH order decides, never a fixed /usr/bin/git (the Mac xcrun shim)', () => {
  const got = resolveGit({
    platform: 'darwin',
    env: { PATH: '/opt/homebrew/bin:/usr/bin' },
    home: '/Users/u',
    exists: (p) => p === '/opt/homebrew/bin/git' || p === '/usr/bin/git',
  });
  assert.equal(got, '/opt/homebrew/bin/git');
});

test('Windows: programs are never looked up in the working folder', () => {
  if (process.platform !== 'win32') {
    assert.equal(process.env['NoDefaultCurrentDirectoryInExePath'] === '1', false, 'the switch is Windows-only');
    return;
  }
  assert.equal(process.env['NoDefaultCurrentDirectoryInExePath'], '1');
});

test('nothing qualifies: null', () => {
  assert.equal(resolveGit({ platform: 'linux', env: { PATH: '/x' }, home: '/home/u', exists: () => false }), null);
});

test('on this machine gitBin() is an absolute path', () => {
  const g = gitBin();
  assert.ok(/^([A-Za-z]:\\|\/)/.test(g), g);
});

test('no source file starts git by its bare name', () => {
  // The regression this guards: a new spawn('git', ...) put back where libuv
  // looks in the working folder first. git-bin.ts is the one place allowed to
  // name git, and it never spawns.
  // Whole-file match, so a call split across lines is seen too.
  const bare = /\b(spawn|spawnSync|execFile|execFileSync|exec|runProcess)\(\s*['"`]git(\.exe)?['"`]/g;
  const hits: string[] = [];
  for (const f of readdirSync(HERE)) {
    if (!f.endsWith('.ts') || f.endsWith('.test.ts') || f === 'git-bin.ts') continue;
    const text = readFileSync(join(HERE, f), 'utf8');
    for (const m of text.matchAll(bare)) hits.push(`${f}:${text.slice(0, m.index).split('\n').length}`);
  }
  assert.deepEqual(hits, []);
});
