/**
 * A session whose worktree was deleted under it (TODO -321), end to end
 * through a real daemon and real git.
 *
 * Measured 2026-10-11: session 2c6c5315 had moved into
 * `senka-wt/session-2c6c5315`; that folder and its branch were gone. Commit,
 * merge, ship it and Repair all failed with `spawn git ENOENT`, and Repair
 * only said "start a new session".
 *
 * What must hold, in the order the owner meets it:
 *   - commit and merge refuse, naming the folder and Repair -- never ENOENT,
 *     and never by running in the shared checkout instead (2026-10-01: an
 *     auto-commit landed on another session's branch that way);
 *   - Repair brings the session home and the session reads as never moved;
 *   - the next write gets a NEW worktree, and the branch someone else has
 *     checked out in the shared folder receives no commit;
 *   - while a turn runs, Repair refuses to move the session.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'senka-dead-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'development');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'a', 'utf8');
  g('add', '.');
  g('commit', '-qm', 'base');
  // Another session's branch in the shared checkout, with its loose work.
  g('checkout', '-q', '-b', 'feat/someone-else');
  await writeFile(join(dir, 'theirs.txt'), 'not yours', 'utf8');
  g('add', 'theirs.txt');
  const theirTip = String(g('rev-parse', 'HEAD').stdout).trim();

  // This session's worktree, written in, then deleted with its branch.
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-dead-wt-')), 'session-dead');
  g('worktree', 'add', '-q', '-b', 'wip/session-dead', wt, 'development');
  await rm(wt, { recursive: true, force: true });
  g('worktree', 'prune');
  g('branch', '-D', 'wip/session-dead');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-dead-state-'));
  const store = new Store(stateRoot);
  const sid = await store.create('dead folder', dir, []);
  await store.append(sid, { t: 'moved', at: new Date().toISOString(), workDir: wt, branch: 'wip/session-dead' });
  // A turn that wrote -- in the worktree, before it was deleted.
  await store.append(sid, {
    t: 'outcome', at: new Date().toISOString(), provider: 'claude', status: 'done', report: 'wrote',
    work: { files: 2, added: 3, removed: 0, committed: 0, uncommitted: true, names: [] },
  } as never);

  const live = await mkdtemp(join(tmpdir(), 'senka-dead-live-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 't', ownDir: live });
  return { dir, g, wt, theirTip, store, sid, daemon };
}

const post = async (port: number, path: string) =>
  (await (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', body: '{}' })).json()) as Record<string, unknown>;
const get = async (port: number, path: string) =>
  (await (await fetch(`http://127.0.0.1:${port}${path}`)).json()) as Record<string, unknown>;

test('commit and merge refuse by name, Repair brings the session home, and the next write isolates afresh', async () => {
  const s = await setup();
  const { port, close } = await s.daemon.start();
  try {
    // A message would run in the shared checkout the turn falls back to.
    await assert.rejects(s.daemon.send(s.sid, 'continue'), /no longer exists.*press Repair/);
    assert.equal((s.daemon as unknown as { busy: Set<string> }).busy.has(s.sid), false, 'the refused turn let go of the session');
    for (const action of ['commit', 'merge']) {
      const r = await post(port, `/api/session/${s.sid}/${action}`);
      assert.equal(r['ok'], false, `${action}: ${JSON.stringify(r)}`);
      assert.match(String(r['error']), /no longer exists.*press Repair/, action);
      assert.doesNotMatch(String(r['error']), /ENOENT/, action);
    }

    const scan = await get(port, `/api/session/${s.sid}/repair`);
    const findings = scan['findings'] as { kind: string; fixable: boolean; rehome?: { how: string } }[];
    const missing = findings.find((f) => f.kind === 'session-folder-missing');
    assert.equal(missing?.fixable, true, JSON.stringify(scan));
    assert.equal(missing?.rehome?.how, 'home');

    const fixed = await post(port, `/api/session/${s.sid}/repair`);
    const outcome = (fixed['outcomes'] as { kind: string; result: string; detail: string | null }[]).find((o) => o.kind === 'session-folder-missing');
    assert.equal(outcome?.result, 'fixed', JSON.stringify(fixed));
    const snap = await s.store.load(s.sid);
    assert.equal(snap?.movedTo, undefined, 'home again reads as never moved');

    // The write path a turn takes at its first change.
    const note = (await (s.daemon as unknown as { isolate(id: string, snap: unknown): Promise<string | null> }).isolate(s.sid, snap));
    assert.match(String(note), /moved into its own worktree/, 'a write after Repair gets a new worktree, not the shared checkout');
    const after = await s.store.load(s.sid);
    assert.ok(after?.movedTo && existsSync(after.movedTo.dir), JSON.stringify(after?.movedTo));
    assert.notEqual(after.movedTo.branch, 'feat/someone-else');
    assert.equal(String(s.g('rev-parse', 'feat/someone-else').stdout).trim(), s.theirTip, 'the other session\'s branch received no commit');
    assert.match(String(s.g('status', '--porcelain').stdout), /theirs\.txt/, 'their loose work is untouched');
  } finally {
    await close();
  }
});

test('while a turn runs in the session, Repair does not move it', async () => {
  const s = await setup();
  const { port, close } = await s.daemon.start();
  try {
    (s.daemon as unknown as { busy: Set<string> }).busy.add(s.sid);
    const fixed = await post(port, `/api/session/${s.sid}/repair`);
    const outcome = (fixed['outcomes'] as { kind: string; result: string; detail: string | null }[]).find((o) => o.kind === 'session-folder-missing');
    assert.equal(outcome?.result, 'refused', JSON.stringify(fixed));
    assert.match(String(outcome?.detail), /a turn is running/);
    assert.ok((await s.store.load(s.sid))?.movedTo, 'the session stays where it was recorded');
  } finally {
    await close();
  }
});
