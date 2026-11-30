/**
 * The compass reports what a TURN did, not what the folder happens to hold.
 *
 * Measured on the owner's screen 2026-09-22. Gemini read two files, wrote
 * nothing, and the compass under its answer said:
 *
 *   WHERE   development - 18 files, +13780 -1
 *   OPEN    nothing is committed - this work is only in the working folder
 *   NEXT    review the changes, then commit them
 *
 * Every one of those files was the owner's own uncommitted work from before the
 * turn started. The advice was to review and commit work the model had never
 * touched -- worse than no compass, because it is confident and wrong.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { subtractPrior, type WorkerWork } from './worktree.ts';

const work = (files: WorkerWork['files'], extra?: Partial<WorkerWork>): WorkerWork => ({
  files,
  added: files.reduce((n, f) => n + f.added, 0),
  removed: files.reduce((n, f) => n + f.removed, 0),
  committed: 0,
  uncommitted: files.length > 0,
  ...extra,
});

test('a turn that wrote nothing claims nothing, however dirty the folder', () => {
  // The exact defect, with the owner's own shape: a folder holding eighteen
  // already-changed files, and a turn that only read.
  const dirty = Array.from({ length: 18 }, (_, i) => ({
    path: `existing-${i}.ts`,
    added: 765,
    removed: 0,
    isNew: true,
  }));

  const before = new Map(dirty.map((f) => [f.path, { added: f.added, removed: f.removed }]));
  const after = subtractPrior(work(dirty), before);

  assert.equal(after.files.length, 0, 'the turn claims no files');
  assert.equal(after.added, 0, 'and no lines');
  assert.equal(after.uncommitted, false, 'so there is nothing of ITS to be loose');
});

test('a file the turn actually created is claimed whole', () => {
  const before = new Map([['old.ts', { added: 10, removed: 0 }]]);
  const after = subtractPrior(
    work([
      { path: 'old.ts', added: 10, removed: 0, isNew: false },
      { path: 'new.ts', added: 42, removed: 0, isNew: true },
    ]),
    before,
  );

  assert.deepEqual(after.files.map((f) => f.path), ['new.ts'], 'only the new one');
  assert.equal(after.added, 42);
  assert.equal(after.files[0]?.isNew, true, 'and it is still marked new');
});

test('a file the owner had edited and the model edited AGAIN keeps the growth', () => {
  /**
   * The case that makes this a subtraction rather than a filter. Dropping every
   * already-dirty path would hide real work behind whatever happened to be
   * dirty first -- and the owner's repo is dirty most of the time.
   */
  const before = new Map([['shared.ts', { added: 100, removed: 5 }]]);
  const after = subtractPrior(
    work([{ path: 'shared.ts', added: 130, removed: 12, isNew: false }]),
    before,
  );

  assert.equal(after.files.length, 1, 'the file is claimed');
  assert.equal(after.added, 30, 'but only the lines this turn added');
  assert.equal(after.removed, 7, 'and only the lines it removed');
});

test('a file that SHRANK since the turn began is not claimed', () => {
  // Someone else's session reverting a file mid-turn, or an editor undo. Either
  // way this turn did not produce it.
  const before = new Map([['x.ts', { added: 200, removed: 0 }]]);
  const after = subtractPrior(work([{ path: 'x.ts', added: 40, removed: 0, isNew: false }]), before);
  assert.equal(after.files.length, 0);
});

test('a clean folder is untouched by the subtraction', () => {
  // The common case and the one that must not regress: nothing was dirty, so
  // everything measured belongs to the turn.
  const after = subtractPrior(
    work([
      { path: 'a.ts', added: 10, removed: 1, isNew: false },
      { path: 'b.ts', added: 5, removed: 0, isNew: true },
    ]),
    new Map(),
  );

  assert.equal(after.files.length, 2, 'both files are the turn\'s');
  assert.equal(after.added, 15);
  assert.equal(after.removed, 1);
  assert.equal(after.uncommitted, true);
});

test('commits are left exactly as measured', () => {
  // A commit count is already against the turn's base: commits do not pile up
  // in a working folder the way edits do, and a pre-existing one would have
  // moved the base itself.
  const after = subtractPrior(
    work([{ path: 'a.ts', added: 3, removed: 0, isNew: true }], { committed: 2 }),
    new Map(),
  );
  assert.equal(after.committed, 2);
});

test('the daemon subtracts, rather than reporting the raw folder', async () => {
  // Pinned in the daemon too: the helper being correct is worthless if the call
  // site goes back to handing `inspect`'s answer straight to the compass.
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const src = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');

  // Captured inside the git-before deadline (deadline.ts); a late or failed
  // capture is NO before and NO base, never an empty before against a base.
  assert.match(src, /const files = base === null \? null : await inspect\(startDir, base, signal\)/, 'state is captured before the run');
  assert.match(src, /const turnBase = before === null \? null :/, 'no before means no compass');
  // Subtracted in the folder it was captured in; a worktree the turn moved
  // into started clean, so nothing from the origin is subtracted there.
  assert.match(src, /subtractPrior\(after, endDir === startDir \? beforeSizes : new Map\(\)\)/, 'and subtracted after it');
  // A move is recorded while the worker runs, after the opening snapshot was
  // loaded. The outcome must reload that record and measure from the branch's
  // creation point, not from the old shared checkout HEAD.
  assert.match(src, /const movedNow = endDir === startDir[\s\S]*this\.store\.load\(sessionId\)/, 'the move is reloaded after the run');
  assert.match(src, /branchStart\(endDir, movedNow\.branch\)/, 'the new branch start is the measurement base');
  assert.doesNotMatch(src, /branchStart\(endDir, snap\.movedTo\.branch\)/, 'the stale opening snapshot is never used');
  // And only this turn's own files reach the compass and the reviewer.
  assert.match(src, /const work = split === null \? null : split\.own;/, "another session's files are split off");

  const captured = src.indexOf('const beforeSizes');
  const used = src.indexOf('subtractPrior(after, endDir === startDir ? beforeSizes');
  assert.ok(captured !== -1 && used !== -1 && captured < used, 'captured BEFORE the run, not after');
});
