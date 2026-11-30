/**
 * The hand-typed folder list.
 *
 * What these pin is that it stays a CONVENIENCE: every failure is silent and
 * costs a retyped path, never a session that will not start.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { typedRepos, rememberRepo, KEEP } from './recent-repos.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-typed-'));

describe('remembering a folder the owner typed', () => {
  it('reads back what was written, newest first', async () => {
    const dir = await root();
    await rememberRepo(dir, 'C:\one');
    await rememberRepo(dir, 'C:\two');
    assert.deepEqual(await typedRepos(dir), ['C:\two', 'C:\one'], 'most recent leads');
  });

  it('moves a repeat to the front instead of duplicating it', async () => {
    const dir = await root();
    await rememberRepo(dir, 'C:\a');
    await rememberRepo(dir, 'C:\b');
    await rememberRepo(dir, 'C:\a');
    assert.deepEqual(await typedRepos(dir), ['C:\a', 'C:\b'], 'one entry, moved up');
  });

  it('keeps the list capped', async () => {
    const dir = await root();
    for (let i = 0; i < KEEP + 5; i++) await rememberRepo(dir, `C:\repo${i}`);
    const list = await typedRepos(dir);
    assert.equal(list.length, KEEP, 'capped');
    assert.equal(list[0], `C:\repo${KEEP + 4}`, 'and the newest survived');
  });

  it('treats a missing file as an empty list', async () => {
    // The first run ever. An error here would mean the picker cannot open
    // until something has been typed into it.
    assert.deepEqual(await typedRepos(await root()), []);
  });

  it('treats a damaged file as an empty list, never an error', async () => {
    // A half-written file is reachable: this is written during session
    // creation, and the daemon can be killed mid-write. A throw here would
    // take down the panel over a cache.
    const dir = await root();
    await writeFile(join(dir, 'typed-repos.json'), '{"version":2,"repos":["C:\\half', 'utf8');
    assert.deepEqual(await typedRepos(dir), [], 'empty, not thrown');
  });

  it('ignores entries that are not usable strings', async () => {
    // The file is on disk and something else may have written it. Filtered on
    // the way out rather than trusted on the way in.
    const dir = await root();
    await writeFile(join(dir, 'typed-repos.json'), JSON.stringify({ version: 2, repos: ['C:\good', 42, null, '', '   ', {}] }), 'utf8');
    assert.deepEqual(await typedRepos(dir), ['C:\good']);
  });

  it('ignores version 1 files (bare array) as contaminated', async () => {
    // Version 1 was a bare array, written automatically for every session.
    // It contained worktree paths and System32. It must not be read.
    const dir = await root();
    await writeFile(join(dir, 'typed-repos.json'), JSON.stringify(['C:\Windows\System32', 'C:\good']), 'utf8');
    assert.deepEqual(await typedRepos(dir), [], 'old format ignored');
  });

  it('refuses to store an empty path', async () => {
    const dir = await root();
    assert.equal(await rememberRepo(dir, '   '), false, 'not stored');
    assert.deepEqual(await typedRepos(dir), []);
  });

  it('reports a write it could not do, rather than throwing', async () => {
    // Provoked with a path collision: the state root exists as a FILE, so the
    // mkdir and the write both fail. Session creation ignores this answer on
    // purpose -- it must never fail over a convenience list -- but it has to be
    // an answer rather than an exception for that to be possible.
    const parent = await mkdtemp(join(tmpdir(), 'senka-typed-'));
    const asFile = join(parent, 'state');
    await writeFile(asFile, 'not a directory', 'utf8');
    assert.equal(await rememberRepo(asFile, 'C:\somewhere'), false, 'answered false');
  });

  it('writes valid JSON that reads back identically', async () => {
    // Windows paths carry backslashes, which is exactly the class of string a
    // hand-rolled serialiser gets wrong.
    const dir = await root();
    const tricky = 'C:\Users\Korisnik\Documents\GitHub\stvorio-development';
    await rememberRepo(dir, tricky);
    const raw = await readFile(join(dir, 'typed-repos.json'), 'utf8');
    assert.deepEqual(JSON.parse(raw), { version: 2, repos: [tricky] }, 'round-trips through JSON');
  });

  it('lists one folder ONCE however it was spelled', { skip: process.platform !== 'win32' }, async () => {
    // The live file on 2026-10-01: the editor's `c:\...\senka\` and a typed
    // `C:\...\senka`. Both were shown, and the first rendered as `\c:\...`.
    const dir = await root();
    await writeFile(
      join(dir, 'typed-repos.json'),
      JSON.stringify({
        version: 2,
        repos: ['c:\\Users\\Korisnik\\senka\\', 'C:\\Users\\Korisnik\\Documents\\GitHub\\stvorio-development', 'C:\\Users\\Korisnik\\senka'],
      }),
      'utf8',
    );
    assert.deepEqual(
      await typedRepos(dir),
      ['C:\\Users\\Korisnik\\senka', 'C:\\Users\\Korisnik\\Documents\\GitHub\\stvorio-development'],
      'deduplicated on read, newest spelling canonicalised',
    );

    await rememberRepo(dir, 'c:/Users/Korisnik/Documents/GitHub/stvorio-development/');
    const after = await typedRepos(dir);
    assert.equal(after.length, 2, 'a re-spelled repeat is still one entry');
    assert.equal(after[0], 'C:/Users/Korisnik/Documents/GitHub/stvorio-development', 'moved up, canonical');
  });

  it('keeps the one separator of a drive root', async () => {
    const { canonicalRepo } = await import('./recent-repos.ts');
    assert.equal(canonicalRepo('d:\\'), 'D:\\');
    assert.equal(canonicalRepo('  c:\\x\\\\ '), 'C:\\x');
  });

  it('creates the folder it writes into', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'senka-typed-'));
    const nested = join(parent, 'does', 'not', 'exist', 'yet');
    assert.equal(await rememberRepo(nested, 'C:\\x'), true, 'wrote');
    assert.deepEqual(await typedRepos(nested), ['C:\\x']);
    await mkdir(nested, { recursive: true }); // no-op; proves the path is real
  });
});
