/**
 * The Repair button's two fixes, and everything it must only REPORT.
 *
 * Real git repositories throughout: what is under test is which folders move
 * and which survive. The trigger (2026-10-11) was a detached main checkout 226
 * commits behind development, with two untracked files in it -- moved here,
 * files kept -- next to an empty worktree that must NOT be removed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { scanWorkspaceRot, fixWorkspaceRot, nearestExisting } from './workspace-rot.ts';

type G = (...args: string[]) => ReturnType<typeof spawnSync>;
const sha = (g: G, ref = 'HEAD') => String(g('rev-parse', ref).stdout).trim();
const gitIn = (dir: string): G => (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });

/** main + development two commits ahead; the main checkout detached at main, behind. */
async function staleRepo(): Promise<{ dir: string; g: G; nowhere: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rot-'));
  const g = gitIn(dir);
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('checkout', '-q', '-b', 'development');
  for (const n of ['two', 'three']) {
    await writeFile(join(dir, 'a.txt'), n, 'utf8');
    g('commit', '-qam', n);
  }
  g('checkout', '-q', '--detach', 'main');
  const nowhere = await mkdtemp(join(tmpdir(), 'senka-rot-own-'));
  return { dir, g, nowhere };
}

const opts = (ownDir: string, busyDirs: string[] = []) => ({ ownDir, busyDirs });

test('a detached, clean main checkout behind development is moved onto its tip', async () => {
  const r = await staleRepo();
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  const f = scan.findings.find((x) => x.kind === 'stale-checkout');
  assert.ok(f, JSON.stringify(scan));
  assert.equal(f.fixable, true);
  assert.match(f.reason, /2 commits behind development/);
  const out = await fixWorkspaceRot(scan);
  assert.equal(out.find((o) => o.finding.kind === 'stale-checkout')?.result, 'fixed');
  assert.equal(sha(r.g), sha(r.g, 'development'));
});

test('untracked files do not stop the move, and survive it (the 2026-10-11 case)', async () => {
  const r = await staleRepo();
  await writeFile(join(r.dir, 'notes.md'), 'mine', 'utf8');
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  await fixWorkspaceRot(scan);
  assert.equal(sha(r.g), sha(r.g, 'development'));
  assert.ok(existsSync(join(r.dir, 'notes.md')));
});

test('a main checkout with uncommitted changes is reported, not moved', async () => {
  const r = await staleRepo();
  await writeFile(join(r.dir, 'a.txt'), 'edited', 'utf8');
  const before = sha(r.g);
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  const f = scan.findings.find((x) => x.kind === 'stale-checkout');
  assert.equal(f?.fixable, false);
  assert.match(f?.reason ?? '', /uncommitted changes/);
  assert.match(f?.command ?? '', /checkout --detach development/);
  const out = await fixWorkspaceRot(scan);
  assert.equal(out.find((o) => o.finding.kind === 'stale-checkout')?.result, 'reported');
  assert.equal(sha(r.g), before);
});

test('a main checkout on a branch is someone\'s checkout: no finding', async () => {
  const r = await staleRepo();
  r.g('checkout', '-q', 'main');
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  assert.equal(scan.findings.filter((x) => x.kind === 'stale-checkout').length, 0);
});

test('a main checkout a running turn works in is not moved', async () => {
  const r = await staleRepo();
  const before = sha(r.g);
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere, [r.dir]));
  assert.equal(scan.findings.find((x) => x.kind === 'stale-checkout')?.fixable, false);
  await fixWorkspaceRot(scan);
  assert.equal(sha(r.g), before);
});

test('a worktree entry whose folder is gone is pruned', async () => {
  const r = await staleRepo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-rot-wt-')), 'w');
  r.g('worktree', 'add', '-q', '-b', 'feat/gone', wt, 'development');
  await rm(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  const f = scan.findings.find((x) => x.kind === 'missing-worktree');
  assert.equal(f?.fixable, true, JSON.stringify(scan));
  const out = await fixWorkspaceRot(scan);
  assert.equal(out.find((o) => o.finding.kind === 'missing-worktree')?.result, 'fixed');
  assert.doesNotMatch(String(r.g('worktree', 'list').stdout), /senka-rot-wt-/);
});

test('a clean worktree with nothing of its own is reported and its folder stays', async () => {
  const r = await staleRepo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-rot-wt-')), 'w');
  r.g('worktree', 'add', '-q', '-b', 'feat/empty', wt, 'development');
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  const f = scan.findings.find((x) => x.kind === 'leftover-worktree');
  assert.equal(f?.fixable, false, JSON.stringify(scan));
  assert.match(f?.command ?? '', /git worktree remove/);
  const out = await fixWorkspaceRot(scan);
  assert.equal(out.find((o) => o.finding.kind === 'leftover-worktree')?.result, 'reported');
  assert.ok(existsSync(wt));
});

test('a worktree holding a commit of its own is not called a leftover', async () => {
  const r = await staleRepo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-rot-wt-')), 'w');
  r.g('worktree', 'add', '-q', '-b', 'feat/work', wt, 'development');
  const w = gitIn(wt);
  await writeFile(join(wt, 'b.txt'), 'work', 'utf8');
  w('add', 'b.txt');
  w('commit', '-qm', 'work');
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  assert.equal(scan.findings.filter((x) => x.kind === 'leftover-worktree').length, 0);
});

test('the folder Senka runs from is never moved by Repair', async () => {
  const r = await staleRepo();
  const before = sha(r.g);
  const scan = await scanWorkspaceRot(r.dir, opts(r.dir));
  assert.equal(scan.findings.filter((x) => x.kind === 'stale-checkout').length, 0);
  assert.ok(scan.findings.every((x) => x.kind !== 'live-behind' || !x.fixable));
  await fixWorkspaceRot(scan);
  assert.equal(sha(r.g), before);
});

test('a session folder that was deleted is a finding, and the scan goes on from its parent', async () => {
  const r = await staleRepo();
  const gone = join(r.dir, 'state', 'deep');
  assert.equal(nearestExisting(gone), r.dir);
  const scan = await scanWorkspaceRot(gone, opts(r.nowhere));
  assert.equal(scan.findings.find((x) => x.kind === 'session-folder-missing')?.fixable, false);
  assert.ok(scan.findings.some((x) => x.kind === 'stale-checkout'));
});

test('a merge left half-done is reported with its abort command', async () => {
  const r = await staleRepo();
  r.g('checkout', '-q', 'main');
  const gd = String(r.g('rev-parse', '--absolute-git-dir').stdout).trim();
  await writeFile(join(gd, 'MERGE_HEAD'), sha(r.g, 'development') + '\n', 'utf8');
  const scan = await scanWorkspaceRot(r.dir, opts(r.nowhere));
  const f = scan.findings.find((x) => x.kind === 'stuck-merge');
  assert.equal(f?.fixable, false);
  assert.match(f?.command ?? '', /merge --abort/);
});

test('a count git cannot give is a failed check, never "up to date"', async () => {
  const r = await staleRepo();
  // An integration branch that does not resolve makes rev-list fail.
  const scan = await scanWorkspaceRot(r.dir, { ...opts(r.nowhere), integration: 'no-such-branch' });
  assert.ok(scan.findings.some((x) => x.kind === 'check-failed' && /how far behind/.test(x.reason)), JSON.stringify(scan));
  assert.equal(scan.findings.filter((x) => x.kind === 'stale-checkout').length, 0);
});

test('a repository whose integration branch cannot be told says so', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rot-noint-'));
  const g = gitIn(dir);
  g('init', '-q', '-b', 'trunk');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('checkout', '-q', '--detach');
  g('branch', '-D', 'trunk');
  const scan = await scanWorkspaceRot(dir, opts(await mkdtemp(join(tmpdir(), 'senka-rot-own-'))));
  assert.match(scan.error ?? '', /integration branch/);
});

test('a deleted worktree session folder is traced back through the folder the session started in', async () => {
  const r = await staleRepo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-rot-wt-')), 'w');
  r.g('worktree', 'add', '-q', '-b', 'feat/vanished', wt, 'development');
  await rm(wt, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  // Its nearest surviving parent is a temp folder outside the repository.
  const blind = await scanWorkspaceRot(wt, opts(r.nowhere));
  assert.match(blind.error ?? '', /could not be found/, 'never silent when the repository was not reached');
  const found = await scanWorkspaceRot(wt, { ...opts(r.nowhere), fallbackDir: r.dir });
  assert.ok(found.findings.some((x) => x.kind === 'session-folder-missing'));
  assert.ok(found.findings.some((x) => x.kind === 'missing-worktree' && x.fixable), JSON.stringify(found));
});

test('a deleted session worktree whose branch survives is added again at the same place (TODO -321)', async () => {
  const r = await staleRepo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-rot-wt-')), 'w');
  r.g('worktree', 'add', '-q', '-b', 'wip/kept', wt, 'development');
  await writeFile(join(wt, 'b.txt'), 'b', 'utf8');
  gitIn(wt)('add', 'b.txt');
  gitIn(wt)('commit', '-qm', 'unmerged work');
  const tip = sha(gitIn(wt));
  await rm(wt, { recursive: true, force: true });
  const scan = await scanWorkspaceRot(wt, { ...opts(r.nowhere), fallbackDir: r.dir, movedBranch: 'wip/kept' });
  const f = scan.findings.find((x) => x.kind === 'session-folder-missing');
  assert.equal(f?.fixable, true, JSON.stringify(scan));
  assert.equal(f?.rehome?.how, 'recreate');
  assert.match(f?.reason ?? '', /adds the worktree again/);
  const recorded: unknown[] = [];
  const out = await fixWorkspaceRot(scan, undefined, { ready: () => null, write: async (d) => void recorded.push(d) });
  assert.equal(out.find((o) => o.finding.kind === 'session-folder-missing')?.result, 'fixed', JSON.stringify(out));
  assert.ok(existsSync(wt));
  assert.equal(sha(gitIn(wt)), tip, 'the branch and its unmerged commit are back, nothing rewritten');
  assert.equal(recorded.length, 1);
});

test('a deleted session worktree whose branch another folder holds is not moved there, and the folder is named', async () => {
  const r = await staleRepo();
  const base = await mkdtemp(join(tmpdir(), 'senka-rot-wt-'));
  const other = join(base, 'other');
  r.g('worktree', 'add', '-q', '-b', 'wip/held', other, 'development');
  const gone = join(base, 'gone');
  const scan = await scanWorkspaceRot(gone, { ...opts(r.nowhere), fallbackDir: r.dir, movedBranch: 'wip/held' });
  const f = scan.findings.find((x) => x.kind === 'session-folder-missing');
  // That folder may be another session's: two sessions in one folder is what worktrees exist against.
  assert.equal(f?.fixable, false, JSON.stringify(scan));
  assert.equal(f?.rehome, undefined);
  // realpath: tmpdir() may be the 8.3 short form (KORISN~1), git reports the long one.
  assert.ok(f?.reason.includes(realpathSync.native(other)) || f?.reason.toLowerCase().includes(other.toLowerCase()), f?.reason);
});

test('a deleted session worktree whose branch is gone goes back to the folder the session started in', async () => {
  const r = await staleRepo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-rot-wt-')), 'w');
  r.g('worktree', 'add', '-q', '-b', 'wip/vanished', wt, 'development');
  await rm(wt, { recursive: true, force: true });
  r.g('worktree', 'prune');
  r.g('branch', '-D', 'wip/vanished');
  const scan = await scanWorkspaceRot(wt, { ...opts(r.nowhere), fallbackDir: r.dir, movedBranch: 'wip/vanished' });
  const f = scan.findings.find((x) => x.kind === 'session-folder-missing');
  assert.equal(f?.rehome?.how, 'home', JSON.stringify(scan));
  assert.match(f?.reason ?? '', /as if it had never moved/);
  // Without a way to record the move, Repair refuses rather than half-fixing.
  const out = await fixWorkspaceRot(scan);
  assert.equal(out.find((o) => o.finding.kind === 'session-folder-missing')?.result, 'refused');
  // Not ready (a turn running) is said, and nothing is written.
  let wrote = 0;
  const busy = await fixWorkspaceRot(scan, undefined, { ready: () => 'a turn is running in this session', write: async () => void wrote++ });
  const b = busy.find((o) => o.finding.kind === 'session-folder-missing');
  assert.equal(b?.result, 'refused');
  assert.match(b?.result === 'refused' ? b.detail : '', /a turn is running/);
  assert.equal(wrote, 0);
});

test('a recreate is asked about BEFORE the worktree is added: a running turn changes nothing on disk', async () => {
  const r = await staleRepo();
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-rot-wt-')), 'w');
  r.g('worktree', 'add', '-q', '-b', 'wip/kept2', wt, 'development');
  await rm(wt, { recursive: true, force: true });
  const scan = await scanWorkspaceRot(wt, { ...opts(r.nowhere), fallbackDir: r.dir, movedBranch: 'wip/kept2' });
  assert.equal(scan.findings.find((x) => x.kind === 'session-folder-missing')?.rehome?.how, 'recreate', JSON.stringify(scan));
  const out = await fixWorkspaceRot(scan, undefined, { ready: () => 'a turn is running in this session', write: async () => undefined });
  assert.equal(out.find((o) => o.finding.kind === 'session-folder-missing')?.result, 'refused');
  assert.equal(existsSync(wt), false, 'refused means nothing happened');
});

test('a folder that is not a repository has nothing to repair', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-rot-plain-'));
  const scan = await scanWorkspaceRot(dir, opts(dir));
  assert.deepEqual(scan.findings, []);
  assert.equal(scan.error, null);
});
