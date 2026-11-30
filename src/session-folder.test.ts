/**
 * Which folder a session's git questions go to once the worktree it moved into
 * was deleted (TODO -321), and the load() rule that makes a move back home no
 * move at all.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { lostFolder, lostFolderSays, repoFolder, writtenSinceLastMove } from './session-folder.ts';
import { Store } from './state.ts';

const exists = (alive: string[]) => (p: string) => alive.includes(p);

test('a recorded move whose folder is gone is the lost folder; repository questions go home', () => {
  const snap = { workDir: 'C:/repo', movedTo: { dir: 'C:/repo-wt/s' } };
  assert.equal(lostFolder(snap, exists(['C:/repo'])), 'C:/repo-wt/s');
  assert.equal(repoFolder(snap, exists(['C:/repo'])), 'C:/repo');
});

test('a move whose folder exists, and a session that never moved, have nothing lost', () => {
  const moved = { workDir: 'C:/repo', movedTo: { dir: 'C:/repo-wt/s' } };
  assert.equal(lostFolder(moved, exists(['C:/repo', 'C:/repo-wt/s'])), null);
  assert.equal(repoFolder(moved, exists(['C:/repo', 'C:/repo-wt/s'])), 'C:/repo-wt/s');
  // A session that never moved is never "lost", even if its folder is gone:
  // that is not a dead move, and its git failure is said as one elsewhere.
  assert.equal(lostFolder({ workDir: 'C:/gone' }, exists([])), null);
  assert.equal(repoFolder({ workDir: 'C:/repo' }, exists([])), 'C:/repo');
});

test('the refusal names the folder and the way out, never ENOENT', () => {
  const said = lostFolderSays('C:/repo-wt/s');
  assert.match(said, /C:\/repo-wt\/s no longer exists/);
  assert.match(said, /press Repair/);
  assert.doesNotMatch(said, /ENOENT/);
});

test('only writes after the last move count as written here', () => {
  const work = (files: number) => ({ t: 'outcome', work: { files } });
  assert.equal(writtenSinceLastMove([]), false);
  assert.equal(writtenSinceLastMove([work(2)]), true, 'a session that never moved: every write counts');
  assert.equal(writtenSinceLastMove([work(2), { t: 'moved' }]), false, 'writes made before the move were made elsewhere');
  assert.equal(writtenSinceLastMove([work(2), { t: 'moved' }, work(0), work(1)]), true);
});

test('a move back into the folder the session started in reads as no move', async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-sf-')));
  const home = await mkdtemp(join(tmpdir(), 'senka-sf-home-'));
  const sid = await store.create('t', home, []);
  await store.append(sid, { t: 'moved', at: new Date().toISOString(), workDir: join(home, '..', 'wt'), branch: 'wip/x' });
  assert.ok((await store.load(sid))?.movedTo, 'a real move is kept');
  // Spelled differently, same folder: the comparison resolves both.
  const spelled = `${home}${sep}sub${sep}..${sep}`;
  await store.append(sid, { t: 'moved', at: new Date().toISOString(), workDir: spelled, branch: 'detached' });
  assert.equal((await store.load(sid))?.movedTo, undefined);
});
