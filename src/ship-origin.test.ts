/**
 * The ship-it sheet marks THIS session's branch (green, ticked) apart from the
 * branches offered alongside (yellow, unticked) -- owner, 2026-10-15.
 *
 * The unit half pins what counts as "this session's": recorded facts only,
 * never a name or a position. The route half drives the real daemon: a session
 * moved into its own worktree on feat/x sees feat/x as 'current' and the other
 * two waiting branches as 'other', and shipping just the pre-ticked row puts
 * feat/x in main and leaves the others out.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { MergeJob } from './merge-jobs.ts';
import { repoIdentity, type WaitingMerge } from './worktree.ts';
import { markShipOrigin, sessionShipBranches, shipOwners, shipSessionTitles } from './ship-origin.ts';
import type { SessionListing } from './state.ts';

const job = (sessionId: string, branch: string, where: string, repo = 'c:/repo/.git'): MergeJob =>
  ({ id: `${sessionId}-${branch}`, sessionId, branch, where, repo, target: 'development', state: 'merged', at: '2026-10-15T10:00:00Z' }) as unknown as MergeJob;
const row = (branch: string): WaitingMerge => ({ branch, merge: 'm', tip: 't', subject: `Merge branch '${branch}' into development`, at: '', carries: [], unverified: false });

test('own branches: this session\'s merge jobs, shell merges from its own worktree, and that worktree\'s branch', () => {
  const jobs = [
    job('S', 'wip/session-a', 'C:/repo'),
    job('OTHER', 'wip/session-b', 'C:/repo-wt/b'),
    job('external', 'feat/from-shell', 'C:\\Repo-wt\\S\\'),
    job('external', 'feat/shared-shell', 'C:/repo'),
  ];
  const own = sessionShipBranches(jobs, 'S', 'C:/repo-wt/s', ['feat/moved', 'feat/now', null], 'C:/repo/.git');
  assert.deepEqual([...own].sort(), ['feat/from-shell', 'feat/moved', 'feat/now', 'wip/session-a']);
});

test('no own worktree: only the session\'s own merge jobs count -- a shared checkout\'s branch is anybody\'s', () => {
  const jobs = [job('S', 'wip/session-a', 'C:/repo'), job('external', 'feat/shell', 'C:/repo')];
  assert.deepEqual([...sessionShipBranches(jobs, 'S', null, ['feat/checked-out-here'], 'C:/repo/.git')], ['wip/session-a']);
});

test('the shell pseudo-session and an empty id own nothing', () => {
  const jobs = [job('external', 'feat/x', 'C:/a')];
  assert.equal(sessionShipBranches(jobs, 'external', 'C:/a', ['feat/x'], 'C:/repo/.git').size, 0);
  assert.equal(sessionShipBranches(jobs, '', 'C:/a', ['feat/x'], 'C:/repo/.git').size, 0);
});

test('resolved and cross-repository work stays owned by the session without marking an unrelated branch', () => {
  const jobs = [
    { ...job('S', 'feat/original', 'C:/repo-wt/s', 'C:/repo/.git'), landedAs: 'feat/original--resolved-1' },
    job('S', 'feat/other-repo', 'D:/other-wt/s', 'D:/other/.git'),
    job('OTHER', 'feat/unrelated', 'C:/repo-wt/other', 'C:/repo/.git'),
    job('S', 'feat/same-name', 'D:/other-wt/s', 'D:/other/.git'),
  ] as MergeJob[];

  const mainOwn = sessionShipBranches(jobs, 'S', 'C:/repo-wt/s', ['feat/original'], 'C:/repo/.git');
  const otherOwn = sessionShipBranches(jobs, 'S', 'D:/other-wt/s', ['feat/other-repo'], 'D:/other/.git');
  assert.deepEqual(
    markShipOrigin([row('feat/original--resolved-1'), row('feat/unrelated'), row('feat/same-name')], mainOwn).map((r) => [r.branch, r.origin]),
    [
      ['feat/original--resolved-1', 'current'],
      ['feat/unrelated', 'other'],
      ['feat/same-name', 'other'],
    ],
    'the resolved copy is preselected, while another session and the same name from another repo are not',
  );
  assert.deepEqual(
    markShipOrigin([row('feat/other-repo'), row('feat/unrelated')], otherOwn).map((r) => [r.branch, r.origin]),
    [
      ['feat/other-repo', 'current'],
      ['feat/unrelated', 'other'],
    ],
    'the session branch in the other repository is also preselected',
  );
  // Repository unreadable: no recorded job counts, only the own worktree's branch.
  assert.deepEqual([...sessionShipBranches(jobs, 'S', 'C:/repo-wt/s', ['feat/original'], null)], ['feat/original']);
});

test('shipOwners: the sessions whose branch a ship carried, not the presser, not another repository, not a whole-integration ship', () => {
  const j = (sessionId: string, branch: string, repo = 'r', target = 'development') => ({ ...job(sessionId, branch, 'C:/w'), repo, target }) as MergeJob;
  const jobs = [j('KIMI', 'wip/session-k'), j('KIMI', 'wip/session-k'), j('PRESS', 'wip/session-k'), j('OTHER', 'wip/session-k', 'other-repo'), j('external', 'wip/session-k'), j('FOOT', 'wip/session-f')];
  const ship = { title: 'ship it: wip/session-k → main', repo: 'r', target: 'main', sessionId: 'PRESS' };
  assert.deepEqual(shipOwners(ship, jobs), ['KIMI']);
  assert.deepEqual(shipOwners({ ...ship, title: 'ship only: wip/session-f (2 commits) → main' }, jobs), ['FOOT']);
  assert.deepEqual(shipOwners({ ...ship, title: 'ship/development-ff56770a' }, jobs), []);
});

test('marking keeps the offered list and its order; only the label changes', () => {
  const waiting = [row('a'), row('mine'), row('b')];
  const marked = markShipOrigin(waiting, new Set(['mine', 'not-waiting']));
  assert.deepEqual(marked.map((m) => m.branch), ['a', 'mine', 'b']);
  assert.deepEqual(marked.map((m) => m.origin), ['other', 'current', 'other']);
});

test('session names under the branches: from merge records, current title, newest job wins, unknown stays unnamed', () => {
  const at = (j: MergeJob, when: string, extra: Partial<MergeJob> = {}): MergeJob => ({ ...j, at: when, title: 'old name', ...extra }) as MergeJob;
  const sessions = [
    { id: 'A', title: 'balance coffee AR', at: '', workDir: 'C:/repo', workingIn: 'C:/repo-wt/a' },
    { id: 'B', title: 'ship nazivi', at: '', workDir: 'C:/repo' },
  ] as SessionListing[];
  const jobs = [
    at(job('A', 'wip/session-a', 'C:/repo-wt/a'), '2026-10-20T10:00:00Z'),
    at(job('B', 'wip/session-a', 'C:/repo'), '2026-10-19T10:00:00Z'),
    at(job('GONE', 'feat/deleted', 'C:/x'), '2026-10-20T10:00:00Z', { title: 'obrisana sesija' }),
    at(job('external', 'feat/shell', 'C:\\Repo-wt\\A\\'), '2026-10-20T10:00:00Z'),
    at(job('external', 'feat/stranger', 'C:/somewhere'), '2026-10-20T10:00:00Z'),
    at(job('B', 'ship/x-1234', 'C:/repo'), '2026-10-21T10:00:00Z', { target: 'main', branch: 'wip/session-a' }),
  ];
  const t = shipSessionTitles(jobs, sessions, 'development');
  assert.equal(t.get('wip/session-a'), 'balance coffee AR', 'the current title of the newest job into development, not a ship into main');
  assert.equal(t.get('feat/deleted'), 'obrisana sesija', 'a deleted session keeps the name it had');
  assert.equal(t.get('feat/shell'), 'balance coffee AR', 'a shell merge from a session\'s own worktree');
  assert.equal(t.has('feat/stranger'), false, 'a shell merge from nowhere known has no name');
  const marked = markShipOrigin([row('wip/session-a'), row('feat/unknown')], new Set(), t);
  assert.deepEqual(marked.map((m) => m.sessionTitle), ['balance coffee AR', undefined]);
  assert.deepEqual(marked.map((m) => m.branch), ['wip/session-a', 'feat/unknown']);
});

type G = (...args: string[]) => ReturnType<typeof spawnSync>;
const git = (cwd: string): G => (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const out = (r: ReturnType<typeof spawnSync>) => String(r.stdout ?? '').trim();

async function merging(dir: string): Promise<string> {
  const path = join(dir, 'mq.ps1');
  await writeFile(
    path,
    [
      "if ($args[0] -eq 'which') { Write-Output 'fallback nema mq-home.txt'; exit 0 }",
      '$b = $args[2]; $t = $args[4]',
      '$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mqstub-" + [guid]::NewGuid())',
      'git worktree add -q $tmp $t 2>&1 | Out-Null',
      "git -C $tmp merge --no-ff -q $b -m \"Merge branch '$b' into $t\" 2>&1 | Out-Null",
      '$code = $LASTEXITCODE',
      'git worktree remove --force $tmp 2>&1 | Out-Null',
      'if ($code -ne 0) { Write-Output \"KONFLIKT\"; exit 20 }',
      "Write-Output 'MERGE-OVANO'",
      'exit 0',
    ].join('\r\n'),
    'utf8',
  );
  return path;
}

async function jobDone(base: string, id: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 1200; i++) {
    const j = (await (await fetch(`${base}/api/merge-jobs/${id}`)).json()) as Record<string, unknown>;
    if (['merged', 'already-merged', 'needs-owner', 'failed'].includes(String(j['state']))) return j;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`merge job ${id} did not finish`);
}

test('the waiting list marks the session\'s own branch; shipping only it leaves the offered ones out of main', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship-origin-'));
  const origin = join(root, 'origin.git');
  spawnSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const dir = join(root, 'repo');
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  const g = git(dir);
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  g('remote', 'add', 'origin', origin);
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('push', '-q', 'origin', 'main');
  g('checkout', '-q', '-b', 'development');
  // Three pieces of work merged into development: the session's own in the
  // MIDDLE, so neither first nor last place could be what marks it.
  // All cut from the same point, so none carries another (ancestor drag is
  // the sheet's existing, separate concern).
  const work = [['feat/other-1', 'o1.txt'], ['feat/mine', 'm.txt'], ['feat/other-2', 'o2.txt']] as const;
  for (const [b, f] of work) {
    g('checkout', '-q', '-b', b, 'development');
    await writeFile(join(dir, f), b, 'utf8');
    g('add', f);
    g('commit', '-qm', `work on ${b}`);
    g('checkout', '-q', 'development');
  }
  for (const [b] of work) g('merge', '--no-ff', '-q', b, '-m', `Merge branch '${b}' into development`);
  // The session was opened on the main checkout and moved into its own
  // worktree on feat/mine, as Senka does.
  const wt = join(root, 'session-wt');
  g('worktree', 'add', '-q', wt, 'feat/mine');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship-origin-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: await merging(root) });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const get = async (p: string) => (await (await fetch(`${base}${p}`)).json()) as Record<string, unknown>;
  const post = async (p: string, b: unknown) =>
    (await (await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(b) })).json()) as Record<string, unknown>;
  try {
    const store = new Store(stateRoot);
    const sid = await store.create('ship origin', dir, []);
    await store.append(sid, { t: 'moved', at: new Date().toISOString(), workDir: wt, branch: 'feat/mine' });
    // A second session on the same repository sees the same list, none of it green.
    const other = await store.create('someone else', dir, []);
    // The rail's row says which branch the session works on; one that never moved says none.
    // Read before the slow requests: the daemon records a measured branch for every session each 30 s.
    const listed = new Map((await store.list()).map((r) => [r.id, r.branch]));
    assert.deepEqual([listed.get(sid), listed.get(other)], ['feat/mine', undefined]);

    const w = await get(`/api/session/${sid}/ship-it/waiting`);
    assert.equal(w['ok'], true, JSON.stringify(w));
    const rows = (w['waiting'] as { branch: string; origin: string }[]).map((r) => [r.branch, r.origin]);
    assert.deepEqual(
      rows.sort(),
      [
        ['feat/mine', 'current'],
        ['feat/other-1', 'other'],
        ['feat/other-2', 'other'],
      ],
    );
    const named = Object.fromEntries((w['waiting'] as { branch: string; sessionTitle?: string }[]).map((r) => [r.branch, r.sessionTitle ?? null]));
    assert.deepEqual(named, { 'feat/mine': 'ship origin', 'feat/other-1': null, 'feat/other-2': null }, 'own row named, rows of no session left unnamed');

    // The press itself asks for this session's own work only, and is told how much More would add.
    const mine = await get(`/api/session/${sid}/ship-it/waiting?mine=1`);
    assert.deepEqual((mine['waiting'] as { branch: string; origin: string; sessionTitle?: string }[]).map((r) => [r.branch, r.origin, r.sessionTitle]), [['feat/mine', 'current', 'ship origin']]);
    assert.equal(mine['others'], 2);
    assert.equal('others' in w, false, 'the whole list does not claim there is more');
    const none = await get(`/api/session/${other}/ship-it/waiting?mine=1`);
    assert.deepEqual([none['waiting'], none['others']], [[], 3]);

    // A session list that cannot be read leaves names out and nothing else: same rows, order, origins, HTTP answer.
    const realList = Store.prototype.list;
    Store.prototype.list = () => Promise.reject(new Error('disk gone'));
    let broken: Record<string, unknown>;
    try {
      broken = await get(`/api/session/${sid}/ship-it/waiting`);
    } finally {
      Store.prototype.list = realList;
    }
    assert.equal(broken['ok'], true, JSON.stringify(broken));
    const shape = (x: Record<string, unknown>) => (x['waiting'] as { branch: string; origin: string; tip: string; carries: string[] }[]).map((r) => [r.branch, r.origin, r.tip, r.carries]);
    assert.deepEqual(shape(broken), shape(w), 'the offered list does not change when names cannot be read');
    assert.deepEqual(
      Object.fromEntries((broken['waiting'] as { branch: string; sessionTitle?: string }[]).map((r) => [r.branch, r.sessionTitle ?? null])),
      { 'feat/mine': 'ship origin', 'feat/other-1': null, 'feat/other-2': null },
      'only the session\'s own row keeps its name (from the session itself)',
    );
    const w2 = await get(`/api/session/${other}/ship-it/waiting`);
    assert.deepEqual(
      (w2['waiting'] as { origin: string }[]).map((r) => r.origin),
      ['other', 'other', 'other'],
      'a session that did not do the work never gets it marked as its own',
    );

    // The sheet's default selection is the 'current' rows: ship exactly those.
    const preTicked = (w['waiting'] as { branch: string; origin: string }[]).filter((r) => r.origin === 'current').map((r) => r.branch);
    const shipped = await post(`/api/session/${sid}/ship-it`, { branches: preTicked });
    assert.equal(shipped['ok'], true, JSON.stringify(shipped));
    const j = await jobDone(base, String((shipped['jobIds'] as string[])[0]));
    assert.equal(j['state'], 'merged', JSON.stringify(j));
    const inMain = (b: string) => spawnSync('git', ['merge-base', '--is-ancestor', out(g('rev-parse', b)), 'main'], { cwd: dir }).status;
    assert.equal(inMain('feat/mine'), 0, 'the session\'s own branch is in main');
    assert.equal(inMain('feat/other-1'), 1, 'an offered branch nobody ticked is NOT');
    assert.equal(inMain('feat/other-2'), 1, 'nor the other one');
  } finally {
    await close();
  }
});

test('the real waiting endpoint keeps resolved and other-repository work green without claiming strangers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship-origin-endpoint-'));
  const makeRepo = async (name: string, mine: string, stranger: string): Promise<{ dir: string; g: G }> => {
    const dir = join(root, name);
    spawnSync('git', ['init', '-q', '-b', 'main', dir]);
    const g = git(dir);
    g('config', 'user.email', 't@t');
    g('config', 'user.name', 't');
    g('config', 'commit.gpgsign', 'false');
    await writeFile(join(dir, 'base.txt'), 'base', 'utf8');
    g('add', 'base.txt');
    g('commit', '-qm', 'base');
    g('checkout', '-q', '-b', 'development');
    for (const [branch, file] of [[mine, 'mine.txt'], [stranger, 'stranger.txt']] as const) {
      g('checkout', '-q', '-b', branch, 'development');
      await writeFile(join(dir, file), branch, 'utf8');
      g('add', file);
      g('commit', '-qm', `work on ${branch}`);
      g('checkout', '-q', 'development');
    }
    return { dir, g };
  };

  const primary = await makeRepo('primary', 'feat/original', 'feat/unrelated');
  primary.g('branch', 'feat/original--resolved-1', 'feat/original');
  primary.g('merge', '--no-ff', '-q', 'feat/original--resolved-1', '-m', "Merge branch 'feat/original--resolved-1' into development");
  primary.g('merge', '--no-ff', '-q', 'feat/unrelated', '-m', "Merge branch 'feat/unrelated' into development");
  const primaryWt = join(root, 'primary-wt');
  primary.g('worktree', 'add', '-q', primaryWt, 'feat/original');

  const secondary = await makeRepo('secondary', 'feat/cross-mine', 'feat/cross-other');
  secondary.g('merge', '--no-ff', '-q', 'feat/cross-mine', '-m', "Merge branch 'feat/cross-mine' into development");
  secondary.g('merge', '--no-ff', '-q', 'feat/cross-other', '-m', "Merge branch 'feat/cross-other' into development");
  const secondaryWt = join(root, 'secondary-wt');
  secondary.g('worktree', 'add', '-q', secondaryWt, 'feat/cross-mine');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship-origin-endpoint-state-'));
  const store = new Store(stateRoot);
  const sid = await store.create('resolved and cross repo', primary.dir, []);
  await store.append(sid, { t: 'moved', at: new Date().toISOString(), workDir: primaryWt, branch: 'feat/original' });
  await store.append(sid, { t: 'repo', at: new Date().toISOString(), repo: secondary.dir, dir: secondaryWt, branch: 'feat/cross-mine' });

  const primaryIdentity = await repoIdentity(primary.dir);
  const secondaryIdentity = await repoIdentity(secondary.dir);
  assert.ok('repo' in primaryIdentity, JSON.stringify(primaryIdentity));
  assert.ok('repo' in secondaryIdentity, JSON.stringify(secondaryIdentity));
  const at = '2026-11-03T12:00:00.000Z';
  const stored = [
    { ...job(sid, 'feat/original', primaryWt, primaryIdentity.repo), id: 'resolved-own', root: primary.dir, tip: out(primary.g('rev-parse', 'feat/original')), words: 'merged', updatedAt: at, attempt: 1, landedAs: 'feat/original--resolved-1' },
    { ...job('OTHER', 'feat/unrelated', primary.dir, primaryIdentity.repo), id: 'primary-other', root: primary.dir, tip: out(primary.g('rev-parse', 'feat/unrelated')), words: 'merged', updatedAt: at, attempt: 1 },
    { ...job(sid, 'feat/cross-mine', secondaryWt, secondaryIdentity.repo), id: 'cross-own', root: secondary.dir, tip: out(secondary.g('rev-parse', 'feat/cross-mine')), words: 'merged', updatedAt: at, attempt: 1 },
    { ...job('OTHER', 'feat/cross-other', secondary.dir, secondaryIdentity.repo), id: 'cross-other', root: secondary.dir, tip: out(secondary.g('rev-parse', 'feat/cross-other')), words: 'merged', updatedAt: at, attempt: 1 },
  ];
  await mkdir(join(stateRoot, 'merges'), { recursive: true });
  for (const j of stored) await writeFile(join(stateRoot, 'merges', `${j.id}.json`), JSON.stringify(j), 'utf8');

  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: await merging(root) });
  const { port, close } = await daemon.start();
  try {
    const response = (await (await fetch(`http://127.0.0.1:${port}/api/session/${sid}/ship-it/waiting`)).json()) as Record<string, unknown>;
    assert.equal(response['ok'], true, JSON.stringify(response));
    assert.deepEqual(
      (response['waiting'] as { branch: string; origin: string }[]).map((r) => [r.branch, r.origin]).sort(),
      [['feat/original--resolved-1', 'current'], ['feat/unrelated', 'other']],
      'the conflict-resolved branch is green and checked, the unrelated primary branch is not',
    );
    const repos = response['repos'] as { ok: boolean; via?: string; waiting?: { branch: string; origin: string }[] }[];
    assert.equal(repos[0]?.ok, true, JSON.stringify(repos));
    assert.equal(repos[0]?.via, 'push', 'another repository without jobq uses the same merge-to-main path as a primary repository');
    assert.deepEqual(
      repos[0]?.waiting?.map((r) => [r.branch, r.origin]).sort(),
      [['feat/cross-mine', 'current'], ['feat/cross-other', 'other']],
      'the session work in the other repository is green and checked, its stranger is not',
    );
    const shipped = (await (await fetch(`http://127.0.0.1:${port}/api/session/${sid}/ship-it`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ repo: 0, branches: ['feat/cross-mine'] }),
    })).json()) as { ok: boolean; jobIds?: string[] };
    assert.equal(shipped.ok, true, JSON.stringify(shipped));
    const landed = await jobDone(`http://127.0.0.1:${port}`, shipped.jobIds?.[0] ?? 'missing');
    assert.equal(landed['state'], 'merged', JSON.stringify(landed));
    assert.equal(secondary.g('merge-base', '--is-ancestor', 'feat/cross-mine', 'main').status, 0, 'the selected other-repository branch reached main');
    assert.equal(secondary.g('merge-base', '--is-ancestor', 'feat/cross-other', 'main').status, 1, 'the unticked branch stayed out of main');
  } finally {
    await close();
  }
});

test('a subtask session marks its split parent branch green only once all its own commits are carried in that merge', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-ship-origin-subtask-'));
  const dir = join(root, 'repo');
  spawnSync('git', ['init', '-q', '-b', 'main', dir]);
  const g = git(dir);
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'base.txt'), 'base', 'utf8');
  g('add', 'base.txt');
  g('commit', '-qm', 'base');
  g('checkout', '-q', '-b', 'development');

  // Another session's branch waiting in development.
  g('checkout', '-q', '-b', 'feat/unrelated', 'development');
  await writeFile(join(dir, 'stranger.txt'), 'stranger', 'utf8');
  g('add', 'stranger.txt');
  g('commit', '-qm', 'stranger work');
  g('checkout', '-q', 'development');
  g('merge', '--no-ff', '-q', 'feat/unrelated', '-m', "Merge branch 'feat/unrelated' into development");

  // Parent session worktree and branch, with an initial parent commit merged into development before subtasks land.
  const parentWt = join(root, 'parent-wt');
  g('worktree', 'add', '-q', '-b', 'wip/session-parent', parentWt, 'development');
  const pg = git(parentWt);
  await writeFile(join(parentWt, 'parent.txt'), 'parent before split', 'utf8');
  pg('add', 'parent.txt');
  pg('commit', '-qm', 'parent pre-split');
  const splitBase = out(pg('rev-parse', 'HEAD'));
  g('merge', '--no-ff', '-q', 'wip/session-parent', '-m', "Merge branch 'wip/session-parent' into development");

  // Subtask worktree cut from splitBase on wip/session-sub1.
  const subWt = join(root, 'sub-wt');
  pg('worktree', 'add', '-q', '-b', 'wip/session-sub1', subWt, splitBase);
  const sg = git(subWt);
  await writeFile(join(subWt, 'sub1.txt'), 'subtask change', 'utf8');
  sg('add', 'sub1.txt');
  sg('commit', '-qm', 'subtask work');
  const subCommit = out(sg('rev-parse', 'HEAD'));

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship-origin-subtask-state-'));
  const store = new Store(stateRoot);
  const parentId = await store.create('parent task', dir, []);
  await store.append(parentId, { t: 'moved', at: new Date().toISOString(), workDir: parentWt, branch: 'wip/session-parent' });
  const subId = await store.create('1/2 subtask', parentWt, [], false, true, true, undefined, undefined, undefined, parentId);
  await store.append(subId, { t: 'moved', at: new Date().toISOString(), workDir: subWt, branch: 'wip/session-sub1' });
  await store.append(parentId, {
    t: 'split',
    at: new Date().toISOString(),
    children: [subId],
    titles: ['1/2 subtask'],
    base: splitBase,
    homeDir: parentWt,
    homeBranch: 'wip/session-parent',
  });

  const daemon = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: await merging(root) });
  const { port, close } = await daemon.start();
  try {
    // Before the subtask commit is cherry-picked and merged into development:
    // the parent's earlier merge in development does NOT carry subCommit, so it must NOT be green.
    const before = (await (await fetch(`http://127.0.0.1:${port}/api/session/${subId}/ship-it/waiting`)).json()) as Record<string, unknown>;
    assert.equal(before['ok'], true, JSON.stringify(before));
    assert.deepEqual(
      (before['waiting'] as { branch: string; origin: string }[]).map((r) => [r.branch, r.origin]).sort(),
      [['feat/unrelated', 'other'], ['wip/session-parent', 'other']],
      'parent merge without the subtask commit stays yellow (other)',
    );

    // Now cherry-pick the subtask commit into the parent branch and merge into development (as a conflict-resolved branch).
    pg('cherry-pick', subCommit);
  } finally {
    await close();
  }

  g('branch', 'wip/session-parent--resolved-1', 'wip/session-parent');
  g('merge', '--no-ff', '-q', 'wip/session-parent--resolved-1', '-m', "Merge branch 'wip/session-parent--resolved-1' into development");
  const identity = await repoIdentity(dir);
  assert.ok('repo' in identity);
  const at = '2026-11-23T12:00:00.000Z';
  await mkdir(join(stateRoot, 'merges'), { recursive: true });
  await writeFile(
    join(stateRoot, 'merges', 'parent-resolved.json'),
    JSON.stringify({
      ...job(parentId, 'wip/session-parent', parentWt, identity.repo),
      id: 'parent-resolved',
      root: dir,
      tip: out(g('rev-parse', 'wip/session-parent--resolved-1')),
      words: 'merged',
      updatedAt: at,
      attempt: 1,
      landedAs: 'wip/session-parent--resolved-1',
    }),
    'utf8',
  );

  const daemon2 = new Daemon({ port: 0, stateRoot, providers: [], system: 'test', mqScriptPath: await merging(root) });
  const { port: port2, close: close2 } = await daemon2.start();
  try {
    const after = (await (await fetch(`http://127.0.0.1:${port2}/api/session/${subId}/ship-it/waiting`)).json()) as Record<string, unknown>;
    assert.equal(after['ok'], true, JSON.stringify(after));
    assert.deepEqual(
      (after['waiting'] as { branch: string; origin: string }[]).map((r) => [r.branch, r.origin]).sort(),
      [['feat/unrelated', 'other'], ['wip/session-parent', 'other'], ['wip/session-parent--resolved-1', 'current']],
      'the parent merge carrying the cherry-picked subtask commit is green (current), while older and stranger merges stay yellow (other)',
    );
  } finally {
    await close2();
  }
});
