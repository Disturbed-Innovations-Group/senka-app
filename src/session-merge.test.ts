/**
 * A session's merge status comes from what is still TRUE -- not from the
 * newest job record -- and the actions that find nothing to merge say so and
 * correct it (session-merge.ts).
 *
 * Measured 2026-10-12 on the Copilot session (f8ba7bd2): the rail said
 * "! merge needs you" for b75fc304 -- a job the owner had dismissed, a retry
 * of work already landed as feat/copilot-vocabulary-v3 -- while the session's
 * folder sat on a branch already in development and Merge said "nothing to
 * merge". Ship it changed nothing either.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { MergeJob } from './merge-jobs.ts';
import { supersededIds } from './merge-progress.ts';
import { attributeShellMerges, holdsWork, runningHolds, landedTip, measureBranch, measureProduction, mergeOf, MergeTruthCache, ProductionTruthCache, siteCommitReader, sessionLandedRows, sessionMergeRow, sessionMergeRows, sessionMergeView, stillStopped, type MergeTruth, type ProductionTruth, type SiteCommit } from './session-merge.ts';
import type { Site } from './repo-profile.ts';
import { branchState, stateLine } from './branch-state.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const job = (id: string, state: MergeJob['state'], at: string, branch: string, over: Partial<MergeJob> = {}): MergeJob =>
  ({ id, repo: 'S', root: 'C:\\senka', where: 'C:\\nowhere', sessionId: 'f8ba', title: id, branch, tip: 't-old', target: 'development', state, words: state, at, updatedAt: at, attempt: 0, ...over }) as MergeJob;

// The Copilot session's three jobs, as they were on disk on 2026-10-12.
const D5AD = job('d5ad', 'needs-owner', '2026-10-12T00:15:18Z', 'feat/copilot-vocabulary', { dismissed: '2026-10-12T06:45:09Z' });
const V3 = job('92ea', 'merged', '2026-10-12T01:14:16Z', 'feat/copilot-vocabulary-v3', { tip: 't-v3', dismissed: '2026-10-12T07:02:34Z' });
const B75F = job('b75f', 'needs-owner', '2026-10-12T06:18:08Z', 'feat/copilot-vocabulary', { dismissed: '2026-10-12T06:45:09Z' });

test('the Copilot session as it was: no job describes it, so no "merge needs you"', () => {
  const jobs = [D5AD, V3, B75F];
  // What the rail used to show: the newest job of the session, dismissed or not.
  assert.equal([...jobs].sort((a, b) => b.at.localeCompare(a.at)).find((j) => j.sessionId === 'f8ba')?.id, 'b75f');
  assert.equal(sessionMergeRow(jobs, 'f8ba'), undefined);
  assert.equal(stillStopped(sessionMergeRow(jobs, 'f8ba'), undefined), false);
});

test('not dismissed, the replaced retry still gives way to the redo that landed', () => {
  const jobs = [D5AD, V3, B75F].map(({ dismissed: _gone, ...j }) => j as MergeJob);
  const row = sessionMergeRow(jobs, 'f8ba', supersededIds(jobs));
  assert.equal(row?.id, '92ea', 'the landed redo describes the session');
  assert.equal(stillStopped(row, undefined), false);
  // The status poll's one-pass version agrees, and leaves outside jobs out.
  const all = sessionMergeRows([...jobs, job('ext', 'needs-owner', '2026-10-12T09:00:00Z', 'x', { sessionId: 'external' })]);
  assert.equal(all.get('f8ba')?.id, '92ea');
  assert.equal(all.has('external'), false);
  assert.equal(sessionMergeRows([D5AD, V3, B75F]).has('f8ba'), false, 'all dismissed: nothing describes it');
});

test('a stop that nothing replaced still stands -- and git that cannot answer never hides it', () => {
  const lone = job('lone', 'needs-owner', '2026-10-12T08:00:00Z', 'feat/real-work');
  const row = sessionMergeRow([lone], 'f8ba');
  assert.equal(row?.id, 'lone');
  assert.equal(stillStopped(row, undefined), true, 'not measured yet: stands');
  assert.equal(stillStopped(row, { kind: 'unknown', why: 'git exploded' }), true, 'unknown: stands');
  assert.equal(stillStopped(row, { kind: 'open', tip: 'x' }), true, 'work still on the branch: stands');
  assert.equal(stillStopped(row, { kind: 'gone' }), true, 'branch deleted: still says so, never "merged"');
  assert.equal(stillStopped(row, { kind: 'landed', how: 'ancestor', tip: 'x' }), false, 'in the target: done');

  const landed = sessionMergeView(lone, { kind: 'landed', how: 'ancestor', tip: 'x' });
  assert.equal(landed.state, 'already-merged');
  assert.equal(landed.truth, 'landed');
  assert.match(String(landed.truthSays), /already merged into development/);
  const gone = sessionMergeView(lone, { kind: 'gone' });
  assert.equal(gone.state, 'needs-owner', 'a deleted branch is not reported as merged');
  assert.match(String(gone.truthSays), /no longer exists/);
  assert.equal(sessionMergeView(lone, { kind: 'unknown', why: 'x' }).state, 'needs-owner');
});

type G = (...args: string[]) => ReturnType<typeof spawnSync>;

async function repo(): Promise<{ dir: string; g: G }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-sm-'));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('branch', 'development');
  return { dir, g };
}

async function commitOn(r: { dir: string; g: G }, branch: string, file: string): Promise<string> {
  // An existing branch is checked out as it is; -B would reset it to HEAD.
  if (r.g('checkout', '-q', branch).status !== 0) r.g('checkout', '-q', '-b', branch);
  await writeFile(join(r.dir, file), file, 'utf8');
  r.g('add', file);
  r.g('commit', '-qm', file);
  const tip = String(r.g('rev-parse', 'HEAD').stdout).trim();
  r.g('checkout', '-q', 'main');
  return tip;
}

test('git is asked, and each answer is its own: same commit, merged, open, gone, unknown', async () => {
  const r = await repo();
  r.g('branch', 'feat/same', 'development');
  assert.deepEqual((await measureBranch(r.dir, 'feat/same', 'development')).kind, 'landed');
  assert.equal(((await measureBranch(r.dir, 'feat/same', 'development')) as Extract<MergeTruth, { kind: 'landed' }>).how, 'same-commit');

  await commitOn(r, 'feat/in', 'in.txt');
  r.g('branch', '-f', 'development', 'feat/in');
  await commitOn(r, 'development', 'more.txt');
  const merged = await measureBranch(r.dir, 'feat/in', 'development');
  assert.equal(merged.kind, 'landed');
  assert.equal((merged as Extract<MergeTruth, { kind: 'landed' }>).how, 'ancestor');

  await commitOn(r, 'feat/open', 'open.txt');
  assert.equal((await measureBranch(r.dir, 'feat/open', 'development')).kind, 'open');
  assert.equal((await measureBranch(r.dir, 'feat/deleted', 'development')).kind, 'gone');

  const nowhere = await measureBranch(join(r.dir, 'no-such-folder'), 'feat/in', 'development');
  assert.equal(nowhere.kind, 'unknown', 'git failing is not "gone" and not "merged"');
});

test('the cache measures stopped jobs only, once per ttl, and says when an answer changed', async () => {
  let calls = 0;
  let changed = 0;
  let now = 1000;
  const cache = new MergeTruthCache(
    async () => {
      calls++;
      return { kind: 'landed', how: 'ancestor', tip: 'x' };
    },
    60_000,
    () => now,
    () => changed++,
  );
  const stop = job('s', 'needs-owner', '2026-10-12T08:00:00Z', 'feat/a');
  const done = job('d', 'merged', '2026-10-12T08:00:00Z', 'feat/b');
  cache.refresh([stop, done]);
  await cache.measureNow(stop);
  assert.equal(calls, 1, 'one measurement, shared by refresh and measureNow');
  assert.equal(cache.get(stop)?.kind, 'landed');
  assert.equal(cache.get(done), undefined, 'a landed job is not measured');
  assert.equal(changed, 1);
  cache.refresh([stop]);
  assert.equal(calls, 1, 'within the ttl: not measured again');
  now += 61_000;
  cache.refresh([stop]);
  await cache.measureNow(stop);
  assert.equal(calls >= 2, true, 'after the ttl: measured again');
  assert.equal(changed, 1, 'same answer: no change told');
  assert.equal(cache.get({ ...stop, updatedAt: 'later' }), undefined, 'a job that changed is a new question');
});

// Measured 2026-11-13: a landing through the queue's resolved copy read "could not be told" for 12 hours.
test('mergeOf finds the merge that brought a tip in through a resolved copy, and none for a fast-forward', async () => {
  const r = await repo();
  const tip = await commitOn(r, 'feat/x', 'x.txt');
  r.g('checkout', '-q', '-b', 'feat/x--resolved-1', 'feat/x');
  await commitOn(r, 'feat/x--resolved-1', 'resolution.txt');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', 'land the resolved copy', 'feat/x--resolved-1');
  const landed = String(r.g('rev-parse', 'HEAD').stdout).trim();
  await commitOn(r, 'development', 'later.txt');
  assert.equal(await mergeOf(r.dir, 'development', tip), landed, 'the job tip sits under the resolved tip');
  const ff = await commitOn(r, 'development', 'ff.txt');
  assert.equal(await mergeOf(r.dir, 'development', ff), null, 'a fast-forward has no merge');
  const open = await commitOn(r, 'feat/open', 'open.txt');
  assert.equal(await mergeOf(r.dir, 'development', open), null, 'not landed: no merge');
});

// Owner, 2026-10-12: sessions shipped to main still read "✓ in development".
test('landed work is measured against production: not yet, then in main after a ship', async () => {
  const r = await repo();
  const tip = await commitOn(r, 'feat/x', 'x.txt');
  r.g('branch', '-f', 'development', 'feat/x');
  const landed = job('l', 'merged', new Date().toISOString(), 'feat/x', { tip, root: r.dir, where: r.dir });
  assert.deepEqual(await measureProduction(landed, tip), { kind: 'not-yet', branch: 'main' });
  // The ship: development merged into main, and the session's branch deleted.
  r.g('merge', '-q', '--no-ff', '-m', 'ship', 'development');
  r.g('branch', '-D', 'feat/x');
  assert.deepEqual(await measureProduction(landed, tip), { kind: 'in', branch: 'main' }, 'measured by the landed tip, not the branch name');
  // A promotion INTO the production branch: that branch is production, no site = in it.
  assert.deepEqual(await measureProduction({ ...landed, target: 'main' }, tip), { kind: 'in', branch: 'main' });
  assert.equal((await measureProduction({ ...landed, root: join(r.dir, 'gone'), where: join(r.dir, 'gone') }, tip)).kind, 'unknown');
});

test('the panel waits for the public /senka build even after main has the page', async () => {
  const r = await repo();
  const old = String(r.g('rev-parse', 'main').stdout).trim();
  const tip = await commitOn(r, 'feat/download', 'senka.html');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', 'download', 'feat/download');
  r.g('checkout', '-q', 'main');
  r.g('merge', '-q', '--no-ff', '-m', 'ship', 'development');
  const current = String(r.g('rev-parse', 'main').stdout).trim();
  const site: Site = { name: 'Stvorio', shipId: 'stvorio', paths: [], except: ['apps/review/'],
    version: 'https://stvorio.test/build-info.json', netlifySiteId: null, deploy: null };
  let served = old;
  let now = 0;
  const read = siteCommitReader(async () => null, async () =>
    Response.json({ commit: served, dirty: false, mode: 'production' }), () => now);
  const panel = async () => {
    const truth = await measureProduction({ root: r.dir, where: r.dir, target: 'development' }, tip,
      [site], read, [], null, async () => ['stvorio']);
    const state = branchState({ branch: 'feat/download', target: 'development', ahead: 0, dirty: 0,
      production: 'main', remoteVerified: true, inProduction: true, shippedLive: truth.kind === 'in' });
    return stateLine(state, { prodWhy: truth.kind === 'not-yet' ? truth.missing ?? null : null });
  };
  const before = await panel();
  assert.equal(before.warn, true);
  assert.match(before.text, /Stvorio still serves a build/);
  assert.doesNotMatch(before.text, /Live in production/);
  served = current;
  now += 30_001;
  assert.deepEqual(await panel(), { text: 'Live in production.', warn: false });
});

// Owner, 2026-10-29: Gledao read "✓ in prod" at 10:15, gledao.com served it only at 10:21.
test('a repository with a live site is in production only once that site serves the work', async () => {
  const r = await repo();
  const old = String(r.g('rev-parse', 'main').stdout).trim();
  await mkdir(join(r.dir, 'apps', 'review'), { recursive: true });
  const tip = await commitOn(r, 'feat/g', 'apps/review/x.txt');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/g' into development", 'feat/g');
  r.g('checkout', '-q', 'main');
  r.g('merge', '-q', '--no-ff', '-m', 'ship', 'development');
  const shipped = String(r.g('rev-parse', 'main').stdout).trim();
  const landed = job('l', 'merged', new Date().toISOString(), 'feat/g', { tip, root: r.dir, where: r.dir });
  const site = (name: string, over: Partial<Site>): Site => ({ name, shipId: null, paths: [], except: [], version: null, netlifySiteId: null, deploy: null, ...over });
  const sites = [
    site('Gledao', { shipId: 'review', paths: ['apps/review/'], version: 'https://gledao.test/build-info.json' }),
    site('Stvorio', { shipId: 'stvorio', except: ['apps/review/'], version: 'https://stvorio.test/build-info.json' }),
  ];
  let serving = old;
  const asked: string[] = [];
  const f: SiteCommit = async (s) => {
    asked.push(s.name);
    return serving;
  };
  const reviewOnly = async () => ['review'];
  assert.deepEqual(await measureProduction(landed, tip, sites, f, [], null, reviewOnly), { kind: 'not-yet', branch: 'main', missing: 'Gledao still serves a build without it' }, 'the planner-selected site is required');
  serving = shipped;
  assert.deepEqual(await measureProduction(landed, tip, sites, f, [], null, reviewOnly), { kind: 'in', branch: 'main' }, 'the selected site serves it');
  assert.deepEqual([...new Set(asked)], ['Gledao'], 'one planner site means only that site is asked');

  asked.length = 0;
  assert.deepEqual(await measureProduction(landed, tip, sites, f, [], null, async () => ['review', 'stvorio']), { kind: 'in', branch: 'main' });
  assert.deepEqual(asked, ['Gledao', 'Stvorio'], 'a mixed change checks every site the planner lists');

  asked.length = 0;
  serving = old;
  assert.deepEqual(await measureProduction(landed, tip, sites, f, [], null, async () => []), { kind: 'in', branch: 'main' }, 'tools-only: an empty planner list is a successful production check');
  assert.deepEqual(asked, [], 'an empty planner list never falls back to path guessing');
  assert.equal((await measureProduction(landed, tip, sites, f, [], null, async () => ['unknown'])).kind, 'unknown', 'an unmapped planner site never suppresses a warning');
  assert.equal((await measureProduction(landed, tip, sites, f, [], null, async () => { throw new Error('planner broke'); })).kind, 'unknown', 'a planner failure never reads as shipped');

  const down: SiteCommit = async () => ({ why: 'gledao.test answered 503' });
  assert.equal((await measureProduction(landed, tip, sites, down, [], null, reviewOnly)).kind, 'unknown', 'a selected site that does not answer is never "in"');
  const silent = [site('Netlify', { netlifySiteId: 'd0005fe1-5916-47c8-b545-5bd9490b3995' })];
  assert.equal((await measureProduction(landed, tip, silent)).kind, 'unknown', 'a site with no way to tell its version is never "in"');
  assert.deepEqual(await measureProduction(landed, tip, [], f), { kind: 'in', branch: 'main' }, 'no site configured: main is production');
});

// Owner, 2026-10-29: a repository with no development is production on main -- live only once its site shows it.
test('no development branch: main is production, and its site decides', async () => {
  const r = await repo();
  r.g('branch', '-D', 'development');
  const before = String(r.g('rev-parse', 'main').stdout).trim();
  const tip = await commitOn(r, 'feat/b', 'b.txt');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/b' into main", 'feat/b');
  const landed = job('b', 'merged', new Date().toISOString(), 'feat/b', { tip, root: r.dir, where: r.dir, target: 'main' });
  const site: Site = { name: 'Bahamas', shipId: null, paths: [], except: [], version: null, netlifySiteId: 'c3fe231d-40ed-425f-a465-a8431ae3fa4e', deploy: 'netlify-build' };
  let live = before;
  const f: SiteCommit = async () => live;
  assert.deepEqual(await measureProduction(landed, tip, [site], f), { kind: 'not-yet', branch: 'main', missing: 'Bahamas still serves a build without it' }, 'merged into main, the site still old');
  live = String(r.g('rev-parse', 'main').stdout).trim();
  assert.deepEqual(await measureProduction(landed, tip, [site], f), { kind: 'in', branch: 'main' });
  assert.deepEqual(await measureProduction(landed, tip), { kind: 'in', branch: 'main' }, 'no site: main is production');
});

test('every site is read one way: build-info first, then Netlify; kept 30 s', async () => {
  const sha = 'b'.repeat(40);
  let netlifyCalls = 0;
  let t = 0;
  const read = siteCommitReader(async () => { netlifyCalls++; return null; }, (async () => new Response(JSON.stringify({ commit: sha, dirty: false, mode: 'production' }))) as unknown as typeof fetch, () => t);
  const s = (over: Partial<Site>): Site => ({ name: 'x', shipId: null, paths: [], except: [], version: null, netlifySiteId: null, deploy: null, ...over });
  assert.equal(await read(s({ version: 'https://a.test/build-info.json', netlifySiteId: 'd0005fe1-5916-47c8-b545-5bd9490b3995' })), sha);
  assert.equal(netlifyCalls, 0, 'a site with build-info is never asked through Netlify');
  const hand = await read(s({ name: 'h', netlifySiteId: 'c3fe231d-40ed-425f-a465-a8431ae3fa4e' }));
  assert.match((hand as { why: string }).why, /names no commit/);
  await read(s({ name: 'h', netlifySiteId: 'c3fe231d-40ed-425f-a465-a8431ae3fa4e' }));
  assert.equal(netlifyCalls, 1, 'kept 30 s');
  t += 31_000;
  await read(s({ name: 'h', netlifySiteId: 'c3fe231d-40ed-425f-a465-a8431ae3fa4e' }));
  assert.equal(netlifyCalls, 2);
  assert.match(((await read(s({ name: 'n' }))) as { why: string }).why, /reports no version/);
});

// Owner, 2026-10-14: work shipped by a cherry-pick promotion still read "in dev".
test('landed work cherry-picked to production reads as in main, not in dev', async () => {
  const r = await repo();
  const other = await commitOn(r, 'feat/other', 'other.txt');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/other' into development", 'feat/other');
  r.g('checkout', '-q', 'main');
  r.g('branch', '-f', 'feat/x', 'development');
  const tip = await commitOn(r, 'feat/x', 'x.txt');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/x' into development", 'feat/x');
  r.g('checkout', '-q', 'main');
  const landed = job('l', 'merged', new Date().toISOString(), 'feat/x', { tip, root: r.dir, where: r.dir });
  assert.deepEqual(await measureProduction(landed, tip), { kind: 'not-yet', branch: 'main' });
  // Only feat/x's own commit is promoted, by cherry-pick; feat/other stays behind.
  r.g('cherry-pick', tip);
  assert.deepEqual(await measureProduction(landed, tip), { kind: 'in', branch: 'main' });
  const otherJob = job('o', 'merged', new Date().toISOString(), 'feat/other', { tip: other, root: r.dir, where: r.dir });
  assert.deepEqual(await measureProduction(otherJob, other), { kind: 'not-yet', branch: 'main' }, 'what did not ship still says so');
});

// Owner, 2026-11-02 (TODO 434): the compass's branch state read "čeka Ship it" for a
// Stvorio fix live as a cherry-pick -- its branch stood on unshipped development work.
test('holdsWork: a branch is in production only when ALL it brought is there, by SHA or as a copy', async () => {
  const r = await repo();
  await commitOn(r, 'feat/other', 'other.txt');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/other' into development", 'feat/other');
  // Cut from development, so its tip carries feat/other, which never ships.
  r.g('branch', '-f', 'feat/x', 'development');
  const x1 = await commitOn(r, 'feat/x', 'x1.txt');
  const tip = await commitOn(r, 'feat/x', 'x2.txt');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/x' into development", 'feat/x');
  r.g('checkout', '-q', 'main');
  assert.equal(await holdsWork(r.dir, 'development', tip, 'main'), false, 'not shipped');
  r.g('cherry-pick', x1);
  assert.equal(await holdsWork(r.dir, 'development', tip, 'main'), false, 'one of two commits picked is NOT shipped');
  r.g('cherry-pick', tip);
  assert.equal(await holdsWork(r.dir, 'development', tip, 'main'), true, 'every commit picked: shipped');
  assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', tip, 'main'], { cwd: r.dir }).status, 1, 'and git ancestry alone still says no');
  // A plain merge into main still reads as before.
  const y = await commitOn(r, 'feat/y', 'y.txt');
  assert.equal(await holdsWork(r.dir, 'development', y, 'main'), false);
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/y' into main", 'feat/y');
  assert.equal(await holdsWork(r.dir, 'development', y, 'main'), true, 'merged: in by SHA');
  // A subtask branch (session-<id>-<n>): cut from a parent branch that sits on unshipped development
  // work, its own commits are cherry-picked into the parent branch, so its tip has no mergeOf in
  // development, yet holdsWork sees it once the parent's copy reaches main (and not while feat/other is missing).
  r.g('checkout', '-q', '-b', 'wip/parent', 'development');
  r.g('checkout', '-q', '-b', 'wip/session-sub-1', 'wip/parent');
  const sub1 = await commitOn(r, 'wip/session-sub-1', 'sub1.txt');
  const subTip = await commitOn(r, 'wip/session-sub-1', 'sub2.txt');
  r.g('checkout', '-q', 'wip/parent');
  // -x: a plain pick onto sub1's own parent in the same second re-makes sub1's SHA (a fast machine does).
  r.g('cherry-pick', '-x', sub1, subTip);
  const picked1 = String(r.g('rev-parse', 'HEAD~1').stdout).trim();
  const picked2 = String(r.g('rev-parse', 'HEAD').stdout).trim();
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'wip/parent' into development", 'wip/parent');
  assert.equal(await mergeOf(r.dir, 'development', subTip), null, 'subtask tip was cherry-picked into parent, never merged by SHA');
  assert.equal(await holdsWork(r.dir, 'development', subTip, 'main'), false, 'before ship: not in main');
  r.g('checkout', '-q', 'main');
  r.g('cherry-pick', picked1);
  assert.equal(await holdsWork(r.dir, 'development', subTip, 'main'), false, 'partial copy: not in main');
  r.g('cherry-pick', picked2);
  assert.equal(await holdsWork(r.dir, 'development', subTip, 'main'), true, 'full copy on main: subtask work is in production');
});

// Owner, 2026-11-15: a fix shipped by "Ship only this" ran in the live Senka, yet the
// line read "produkcija nije proverena" -- the running check asked git ancestry only.
test('runningHolds: the running commit carries a Ship only this copy; unshipped work it does not', async () => {
  const r = await repo();
  const tip = await commitOn(r, 'feat/x', 'x.txt');
  const other = await commitOn(r, 'feat/other', 'other.txt');
  r.g('checkout', '-q', 'development');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/x' into development", 'feat/x');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'feat/other' into development", 'feat/other');
  // Ship only this: feat/x's commit picked onto a ship/ branch cut from main, merged into main.
  // -x as ship-only.ts picks: a plain pick onto tip's own parent in the same second re-makes tip's SHA.
  r.g('checkout', '-q', '-b', 'ship/only-x', 'main');
  r.g('cherry-pick', '-x', tip);
  r.g('checkout', '-q', 'main');
  r.g('merge', '-q', '--no-ff', '-m', "Merge branch 'ship/only-x' into main", 'ship/only-x');
  const running = String(r.g('rev-parse', 'HEAD').stdout).trim();
  assert.equal(spawnSync('git', ['merge-base', '--is-ancestor', tip, running], { cwd: r.dir }).status, 1, 'a copy: new SHA');
  assert.equal(await runningHolds(r.dir, 'development', tip, running), true, 'same change, other SHA: carried');
  assert.equal(await runningHolds(r.dir, 'development', other, running), false, 'never shipped: not carried');
  assert.equal(await runningHolds(r.dir, 'development', tip, 'f'.repeat(40)), null, 'git cannot tell: unknown, not "no"');
});

test('the view says production only when git found the work there', () => {
  const m = job('m', 'merged', '2026-10-12T08:00:00Z', 'feat/m', { tip: 't-m' });
  assert.equal(sessionMergeView(m, undefined, { kind: 'in', branch: 'main' }).production, 'main');
  for (const p of [undefined, { kind: 'not-yet', branch: 'main' }, { kind: 'none' }, { kind: 'unknown', why: 'x' }] as (ProductionTruth | undefined)[]) {
    assert.equal(sessionMergeView(m, undefined, p).production, undefined);
  }
  // A stop git found landed reads as landed, and can be shipped too.
  const stop = job('s', 'needs-owner', '2026-10-12T08:00:00Z', 'feat/s');
  const t: MergeTruth = { kind: 'landed', how: 'ancestor', tip: 't-now' };
  assert.equal(landedTip(stop, t), 't-now');
  assert.equal(landedTip(stop, { kind: 'open', tip: 'x' }), null, 'a stop that has not landed is never asked about production');
  assert.equal(sessionMergeView(stop, t, { kind: 'in', branch: 'main' }).production, 'main');
  assert.equal(sessionMergeView(stop, { kind: 'gone' }, { kind: 'in', branch: 'main' }).production, undefined);
  assert.equal(landedTip(m, undefined), 't-m');
});

test('the production cache: "in" is final, "not-yet" is asked again after the ttl', async () => {
  let calls = 0;
  let answer: ProductionTruth = { kind: 'not-yet', branch: 'main' };
  let now = 1000;
  let changed = 0;
  const cache = new ProductionTruthCache(async () => (calls++, answer), 60_000, () => now, () => changed++);
  const m = job('m', 'merged', '2026-10-12T08:00:00Z', 'feat/m', { tip: 't-m' });
  const settle = () => new Promise((res) => setImmediate(res));
  cache.refresh([{ job: m, tip: 't-m' }, { job: job('o', 'needs-owner', '2026-10-12T08:00:00Z', 'o'), tip: null }]);
  await settle();
  assert.equal(calls, 1, 'a job with no landed tip is not asked');
  assert.equal(cache.get(m, 't-m')?.kind, 'not-yet');
  cache.refresh([{ job: m, tip: 't-m' }]);
  await settle();
  assert.equal(calls, 1, 'within the ttl: not asked again');
  answer = { kind: 'in', branch: 'main' };
  now += 61_000;
  cache.refresh([{ job: m, tip: 't-m' }]);
  await settle();
  assert.equal(cache.get(m, 't-m')?.kind, 'in');
  assert.equal(changed, 2, 'the ship is told, so the rail re-renders');
  now += 10 * 60_000;
  cache.refresh([{ job: m, tip: 't-m' }]);
  await settle();
  assert.equal(calls, 2, '"in" is final: never asked again');
  assert.equal(cache.get(m, 'other-tip'), undefined, 'a different tip is a new question');
});

// Owner, 2026-11-03: the rail read "in production" while the session never said
// "Ship it succeeded". Both now come from the one measurement.
test('the production cache tells "live" once, only when the measurement says in', async () => {
  let answer: ProductionTruth = { kind: 'not-yet', branch: 'main', missing: 'site still serves a build without it' };
  let now = 1000;
  const live: string[] = [];
  const cache = new ProductionTruthCache(async () => answer, 60_000, () => now, () => undefined, (j, tip) => live.push(`${j.id}@${tip}`));
  const m = job('m', 'merged', '2026-10-12T08:00:00Z', 'feat/m', { tip: 't-m' });
  const settle = () => new Promise((res) => setImmediate(res));
  cache.refresh([{ job: m, tip: 't-m' }]);
  await settle();
  assert.deepEqual(live, [], 'not confirmed live: no success is told');
  answer = { kind: 'unknown', why: 'Netlify did not answer' };
  now += 61_000;
  cache.refresh([{ job: m, tip: 't-m' }]);
  await settle();
  assert.deepEqual(live, [], 'an unanswered check is not a success');
  answer = { kind: 'in', branch: 'main' };
  now += 61_000;
  cache.refresh([{ job: m, tip: 't-m' }]);
  await settle();
  assert.deepEqual(live, ['m@t-m'], 'confirmed live: told, with the landed commit');
  assert.equal(cache.get(m, 't-m')?.kind, 'in', 'and the rail reads the same answer');
  now += 61_000;
  cache.refresh([{ job: m, tip: 't-m' }]);
  await settle();
  assert.deepEqual(live, ['m@t-m'], 'told once');
});

// Owner, 2026-11-13: "could not be told" sat in the daemon log for 12 hours, unsaid.
test('the production cache says once, with the reason, when a landing stays unmeasured ten minutes', async () => {
  let answer: ProductionTruth = { kind: 'unknown', why: 'backend not read' };
  let now = 1000;
  const stuck: string[] = [];
  const cache = new ProductionTruthCache(async () => answer, 60_000, () => now, () => undefined, () => undefined, (j, tip, why) => stuck.push(`${j.id}@${tip}: ${why}`));
  const m = job('m', 'merged', '2026-10-12T08:00:00Z', 'feat/m', { tip: 't-m' });
  const settle = () => new Promise((res) => setImmediate(res));
  const ask = async (step: number) => { now += step; cache.refresh([{ job: m, tip: 't-m' }]); await settle(); };
  await ask(0);
  await ask(5 * 60_000);
  assert.deepEqual(stuck, [], 'five minutes: not yet');
  await ask(5 * 60_000);
  assert.deepEqual(stuck, ['m@t-m: backend not read'], 'ten minutes unmeasured: told, with why');
  await ask(5 * 60_000);
  assert.equal(stuck.length, 1, 'told once');
  answer = { kind: 'not-yet', branch: 'main' };
  await ask(61_000);
  answer = { kind: 'unknown', why: 'again' };
  await ask(61_000);
  await ask(5 * 60_000);
  assert.equal(stuck.length, 1, 'an answer in between restarts the clock; already told for this tip');
});

// Owner, 2026-10-12: every session's newest job had been cleared from the
// Merge queue list, and the rail showed no place for any of them.
test('a landing taken off the list still says where the work is; a dismissed stop does not', () => {
  const jobs = [D5AD, V3, B75F];
  assert.equal(sessionMergeRows(jobs).has('f8ba'), false, 'nothing describes it as a merge in progress');
  assert.equal(sessionLandedRows(jobs).get('f8ba')?.id, '92ea', 'the dismissed landing still locates it');
  const older = job('old', 'merged', '2026-10-11T01:00:00Z', 'feat/older', { dismissed: '2026-10-11T02:00:00Z' });
  assert.equal(sessionLandedRows([older, V3]).get('f8ba')?.id, '92ea', 'the newest landing wins');
  const ext = job('e', 'merged', '2026-10-12T09:00:00Z', 'x', { sessionId: 'external' });
  assert.equal(sessionLandedRows([ext]).size, 0);
  assert.equal(sessionLandedRows([D5AD, B75F]).size, 0, 'stops never locate work');
});

test('old landings are re-asked less often, but a ship still reaches them', async () => {
  let calls = 0;
  let now = 1000;
  const cache = new ProductionTruthCache(async () => (calls++, { kind: 'not-yet', branch: 'main' }), 60_000, () => now);
  const old = job('o', 'merged', '2026-10-01T08:00:00Z', 'feat/o', { tip: 't-o' });
  const settle = () => new Promise((res) => setImmediate(res));
  cache.refresh([{ job: old, tip: 't-o', slow: true }]);
  await settle();
  now += 5 * 60_000;
  cache.refresh([{ job: old, tip: 't-o', slow: true }]);
  await settle();
  assert.equal(calls, 1, 'five minutes: a slow pair is not asked again');
  now += 15 * 60_000;
  cache.refresh([{ job: old, tip: 't-o', slow: true }]);
  await settle();
  assert.equal(calls, 2, 'after fifteen ttls: asked again');
});

// Owner, 2026-10-27: the rail said "in dev" for work the session line already
// read on main -- a slow pair waited up to fifteen minutes after the ship.
test('a promotion into production makes every not-yet answer be asked again at once', async () => {
  let answer: ProductionTruth = { kind: 'not-yet', branch: 'main' };
  let calls = 0;
  const cache = new ProductionTruthCache(async () => (calls++, answer), 60_000, () => 1000);
  const old = job('o', 'merged', '2026-10-01T08:00:00Z', 'feat/o', { tip: 't-o' });
  const settle = () => new Promise((res) => setImmediate(res));
  cache.refresh([{ job: old, tip: 't-o', slow: true }]);
  await settle();
  answer = { kind: 'in', branch: 'main' };
  cache.shipped();
  cache.refresh([{ job: old, tip: 't-o', slow: true }]);
  await settle();
  assert.equal(cache.get(old, 't-o')?.kind, 'in');
  cache.shipped();
  cache.refresh([{ job: old, tip: 't-o', slow: true }]);
  await settle();
  assert.equal(calls, 2, '"in" stays final across ships');
});

test('after a restart, production is measured a few sessions at a time', async () => {
  let running = 0;
  let peak = 0;
  let calls = 0;
  const release: (() => void)[] = [];
  const cache = new ProductionTruthCache(async () => {
    calls++;
    running++;
    peak = Math.max(peak, running);
    await new Promise<void>((res) => release.push(res));
    running--;
    return { kind: 'in', branch: 'main' };
  });
  const pairs = Array.from({ length: 20 }, (_, i) => ({ job: job(`j${i}`, 'merged', '2026-10-12T08:00:00Z', `b${i}`, { tip: `t${i}` }), tip: `t${i}` }));
  cache.refresh(pairs);
  await new Promise((res) => setImmediate(res));
  assert.equal(calls, 4, 'one poll starts four');
  while (release.length > 0) release.shift()!();
  await new Promise((res) => setImmediate(res));
  cache.refresh(pairs);
  await new Promise((res) => setImmediate(res));
  assert.equal(calls, 8, 'the next poll takes the next four, skipping the answered');
  assert.equal(peak, 4);
  while (release.length > 0) release.shift()!();
});

test('the rail no longer hides a landed mark after a day', async () => {
  const { readFile } = await import('node:fs/promises');
  const app = (await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8')).replace(/^\s*(\/\/|\*).*$/gm, '');
  assert.doesNotMatch(app, /Date\.parse\(s\.merge\.at\)\s*<\s*24/);
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  assert.match(daemon, /const lrow = mrow \?\? landedRows\.get\(row\.id\);/);
});

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: '', toolCalls: [], stop: 'end' as const };
  },
};

/** A daemon over a temp repository whose session's stored merge status is stale. */
async function staleSession(): Promise<{
  base: string;
  close: () => Promise<void>;
  store: Store;
  id: string;
  otherId: string;
  goneId: string;
  jobId: string;
  goneJobId: string;
  mqLog: string;
}> {
  const r = await repo();
  // feat/done holds one commit, and development has it since (the redo landed).
  const tip = await commitOn(r, 'feat/done', 'done.txt');
  r.g('branch', '-f', 'development', 'feat/done');
  const work = join(await mkdtemp(join(tmpdir(), 'senka-sm-wt-')), 'w');
  r.g('worktree', 'add', '-q', work, 'feat/done');

  const tools = await mkdtemp(join(tmpdir(), 'senka-sm-tools-'));
  const mqLog = join(tools, 'mq.log');
  const mq = join(tools, 'mq.ps1');
  await writeFile(mq, `Add-Content -Path '${mqLog}' -Value ran\r\nexit 0\r\n`, 'utf8');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sm-state-'));
  const store = new Store(stateRoot);
  const id = await store.create('Copilot', work, []);
  const otherId = await store.create('Other', work, []);
  const goneId = await store.create('Gone', work, []);
  const failed = { t: 'outcome' as const, at: '2026-10-12T06:33:05Z', provider: 'merge', status: 'merge-failed', report: 'Merging feat/done into development failed: still fails the checks.' };
  for (const s of [id, otherId, goneId]) await store.append(s, failed);

  await mkdir(join(stateRoot, 'merges'), { recursive: true });
  const at = new Date(Date.now() - 3600_000).toISOString();
  const stale = job('11111111-0000-4000-8000-000000000001', 'needs-owner', at, 'feat/done', { repo: r.dir, root: r.dir, where: work, sessionId: id, tip });
  const gone = job('11111111-0000-4000-8000-000000000002', 'needs-owner', at, 'feat/deleted', { repo: r.dir, root: r.dir, where: work, sessionId: goneId, tip });
  for (const j of [stale, gone]) await writeFile(join(stateRoot, 'merges', `${j.id}.json`), JSON.stringify(j), 'utf8');

  // The stopped-merge sweep would turn these stopped rows into landings before
  // the rail and "try again" are asked; what THEY answer is the subject here.
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 't', mqScriptPath: mq, ownDir: tools, sweepStoppedMerges: false });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, close, store, id, otherId, goneId, jobId: stale.id, goneJobId: gone.id, mqLog };
}

/**
 * A daemon over a temp repository with three stopped rows, for the
 * stopped-merge sweep (MergeQueue.reconcileStopped, 2026-10-14) run through
 * the daemon's real git -- including the deleted-branch path the real
 * ship/all-441ecb71 row needs.
 */
async function sweptRepo(sweep: boolean): Promise<{ stateRoot: string; close: () => Promise<void>; ids: { done: string; shipped: string; open: string } }> {
  const r = await repo();
  // feat/done: in development, still there.
  await commitOn(r, 'feat/done', 'done.txt');
  r.g('branch', '-f', 'development', 'feat/done');
  // feat/shipped: in development, then deleted -- a swept ship branch.
  r.g('branch', 'feat/shipped', 'development');
  const shipped = await commitOn(r, 'feat/shipped', 'shipped.txt');
  r.g('branch', '-f', 'development', 'feat/shipped');
  r.g('branch', '-D', 'feat/shipped');
  // feat/open: never landed, then deleted -- its work is NOT in development.
  const open = await commitOn(r, 'feat/open', 'open.txt');
  r.g('branch', '-D', 'feat/open');
  const doneTip = String(r.g('rev-parse', 'development~1').stdout).trim();

  const tools = await mkdtemp(join(tmpdir(), 'senka-sw-tools-'));
  const mq = join(tools, 'mq.ps1');
  await writeFile(mq, 'exit 0\r\n', 'utf8');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sw-state-'));
  await mkdir(join(stateRoot, 'merges'), { recursive: true });
  const at = new Date(Date.now() - 3600_000).toISOString();
  const over = { repo: r.dir, root: r.dir, where: r.dir, sessionId: 'external', reason: 'conflicts' };
  const ids = { done: '22222222-0000-4000-8000-000000000001', shipped: '22222222-0000-4000-8000-000000000002', open: '22222222-0000-4000-8000-000000000003' };
  const rows = [
    job(ids.done, 'needs-owner', at, 'feat/done', { ...over, tip: doneTip }),
    job(ids.shipped, 'needs-owner', at, 'feat/shipped', { ...over, tip: shipped }),
    job(ids.open, 'needs-owner', at, 'feat/open', { ...over, tip: open }),
  ];
  for (const j of rows) await writeFile(join(stateRoot, 'merges', `${j.id}.json`), JSON.stringify(j), 'utf8');
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 't', mqScriptPath: mq, ownDir: tools, ...(sweep ? {} : { sweepStoppedMerges: false as const }) });
  const { close } = await daemon.start();
  return { stateRoot, close, ids };
}

async function rowState(stateRoot: string, id: string): Promise<string> {
  return (JSON.parse(await readFile(join(stateRoot, 'merges', `${id}.json`), 'utf8')) as MergeJob).state;
}

test('the daemon clears, at start, stopped rows whose work is in the target -- a deleted branch included -- and keeps the one that is not', async () => {
  const s = await sweptRepo(true);
  try {
    const deadline = Date.now() + 30_000;
    while (((await rowState(s.stateRoot, s.ids.done)) !== 'already-merged' || (await rowState(s.stateRoot, s.ids.shipped)) !== 'already-merged') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(await rowState(s.stateRoot, s.ids.done), 'already-merged', 'branch still there, its tip in development');
    assert.equal(await rowState(s.stateRoot, s.ids.shipped), 'already-merged', 'branch deleted, the tip it stopped on is in development');
    assert.equal(await rowState(s.stateRoot, s.ids.open), 'needs-owner', 'branch deleted, its work never landed: the stop stands');
  } finally {
    await s.close();
  }
});

test('with the sweep turned off, the daemon leaves stopped rows as they are', async () => {
  const s = await sweptRepo(false);
  try {
    // Past the sweep's 3 s debounce, with room for a loaded machine.
    await new Promise((r) => setTimeout(r, 6_000));
    assert.equal(await rowState(s.stateRoot, s.ids.done), 'needs-owner');
    assert.equal(await rowState(s.stateRoot, s.ids.shipped), 'needs-owner');
  } finally {
    await s.close();
  }
});

async function getJson(url: string, init?: RequestInit): Promise<Record<string, unknown>> {
  return (await (await fetch(url, init)).json()) as Record<string, unknown>;
}

async function railRow(base: string, id: string): Promise<Record<string, unknown>> {
  const s = await getJson(`${base}/api/status`);
  const row = (s['sessions'] as Record<string, unknown>[]).find((x) => x['id'] === id);
  assert.ok(row, `session ${id} on the rail`);
  return row;
}

async function lastOutcome(store: Store, id: string): Promise<Record<string, unknown> | undefined> {
  const snap = await store.load(id);
  return [...(snap?.records ?? [])].reverse().find((r) => r.t === 'outcome') as Record<string, unknown> | undefined;
}

test('(a) a stale "merge needs you" corrects itself on the next refresh of the rail', async () => {
  const s = await staleSession();
  try {
    let row = await railRow(s.base, s.id);
    const deadline = Date.now() + 20_000;
    while ((row['merge'] as Record<string, unknown>)['truth'] !== 'landed' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      row = await railRow(s.base, s.id);
    }
    const merge = row['merge'] as Record<string, unknown>;
    assert.equal(merge['truth'], 'landed', JSON.stringify(merge));
    assert.equal(merge['state'], 'already-merged', 'read as merged, not "needs you"');
    assert.equal(row['state'], 'done', 'no attention for work that is in development');
    assert.equal(row['why'], undefined);

    // A deleted branch keeps the warning, says why, and is never called merged.
    let gone = await railRow(s.base, s.goneId);
    while ((gone['merge'] as Record<string, unknown>)['truth'] !== 'gone' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      gone = await railRow(s.base, s.goneId);
    }
    assert.equal((gone['merge'] as Record<string, unknown>)['truth'], 'gone');
    assert.equal((gone['merge'] as Record<string, unknown>)['state'], 'needs-owner');
    assert.equal(gone['state'], 'attention');
  } finally {
    await s.close();
  }
});

test('(b) "try again", Merge and ship it on work already in development say so and correct the status', async () => {
  const s = await staleSession();
  try {
    // "try again" on the stale job: nothing queued, a plain answer, the session corrected.
    const retry = await getJson(`${s.base}/api/merge-jobs/${s.jobId}/retry`, { method: 'POST' });
    assert.equal(retry['ok'], false);
    assert.equal(retry['truth'], 'landed');
    assert.match(String(retry['error']), /feat\/done is at the same commit as development|already merged into development/);
    assert.match(String(retry['settled']), /Merge status corrected/);
    assert.equal((await lastOutcome(s.store, s.id))?.['status'], 'merge-landed');
    assert.equal((await railRow(s.base, s.id))['state'], 'done');

    // A deleted branch: its own sentence, never "merged", nothing queued.
    const gone = await getJson(`${s.base}/api/merge-jobs/${s.goneJobId}/retry`, { method: 'POST' });
    assert.equal(gone['ok'], false);
    assert.equal(gone['truth'], 'gone');
    assert.match(String(gone['error']), /feat\/deleted no longer exists/);
    assert.equal(gone['merged'], undefined);
    assert.equal((await lastOutcome(s.store, s.goneId))?.['status'], 'merge-failed', 'a deleted branch does not clear the stop');

    // Merge in a session whose folder is on a branch already in development.
    const merge = await getJson(`${s.base}/api/session/${s.otherId}/merge`, { method: 'POST' });
    assert.equal(merge['ok'], false, JSON.stringify(merge));
    assert.deepEqual((merge['merged'] as Record<string, unknown>)['into'], 'development');
    assert.match(String(merge['error']), /nothing to merge/);
    assert.equal(merge['jobId'], undefined, 'no job queued for nothing');

    assert.equal(existsSync(s.mqLog), false, 'mq.ps1 never ran');
  } finally {
    await s.close();
  }
});

test('(b) ship it re-reads the session and answers the correction with what is waiting', async () => {
  const s = await staleSession();
  try {
    const w = await getJson(`${s.base}/api/session/${s.id}/ship-it/waiting`);
    assert.match(String(w['settled']), /Merge status corrected: feat\/done .*development/, JSON.stringify(w));
    assert.equal((await lastOutcome(s.store, s.id))?.['status'], 'merge-landed');
    // Asked again, there is nothing left to correct.
    const again = await getJson(`${s.base}/api/session/${s.id}/ship-it/waiting`);
    assert.equal(again['settled'], undefined);
  } finally {
    await s.close();
  }
});

/*
 * "Chat fajlovi dizajn" (07b06f58), 2026-10-15: two button merges landed (and
 * reached main by ship it, so the rail said "✓ in main"); the third piece of
 * work was handed in from a shell in the session's worktree, stopped at
 * "needs you", and the rail never saw it -- 'external' jobs belonged to nobody.
 */
const WT = 'C:\\Users\\A\\GitHub\\stvorio-development-wt\\session-07b06f58';
const A3A0 = job('a3a0', 'merged', '2026-10-14T12:33:43Z', 'wip/session-07b06f58', { sessionId: '07b0', where: WT, dismissed: '2026-10-14T20:00:00Z' });
const C0CC = job('0cc1', 'merged', '2026-10-14T13:12:22Z', 'wip/session-07b06f58', { sessionId: '07b0', where: WT, dismissed: '2026-10-14T20:00:00Z' });
const SHELL = job('ae9c', 'needs-owner', '2026-10-14T21:20:58Z', 'feat/chat-file-preview-demo', { sessionId: 'external', where: WT });

test('before: a shell merge from the session worktree is invisible, the old landing stays the rail mark', () => {
  const jobs = [A3A0, C0CC, SHELL];
  assert.equal(sessionMergeRows(jobs).get('07b0'), undefined);
  assert.equal(sessionLandedRows(jobs).get('07b0')?.id, '0cc1');
});

test('a shell merge from the one folder a session works in describes that session', () => {
  const jobs = attributeShellMerges([A3A0, C0CC, SHELL], new Map([['07b0', WT.toUpperCase() + '\\'], ['other', 'C:\\elsewhere']]));
  const row = sessionMergeRows(jobs).get('07b0');
  assert.equal(row?.id, 'ae9c', 'the stopped shell merge, not the old landing');
  assert.equal(stillStopped(row, undefined), true, 'so the rail says "merge needs you"');
  assert.equal(SHELL.sessionId, 'external', 'the stored job is not changed');
});

test('a folder two sessions share names nobody, and an unmatched folder stays external', () => {
  const shared = attributeShellMerges([SHELL], new Map([['07b0', WT], ['twin', WT.replace(/\\/g, '/')]]));
  assert.equal(shared[0]?.sessionId, 'external');
  const none = attributeShellMerges([SHELL], new Map([['other', 'C:\\elsewhere']]));
  assert.equal(none[0]?.sessionId, 'external');
  const button = attributeShellMerges([A3A0], new Map([['zzz', WT]]));
  assert.equal(button[0]?.sessionId, '07b0', 'a job that already names its session keeps it');
});
