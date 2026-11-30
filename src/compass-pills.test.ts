/**
 * The compass and the pills say the same thing, because one function decides both.
 *
 * Measured on the owner's screen 2026-09-25, twice:
 *
 *   1. Under a turn: "NEXT: merge fix/empty-center into main". Every pill below
 *      it was grey. Another session had merged the branch in between; the text
 *      was decided when the turn ended, the pill was decided live.
 *
 *   2. A brand-new session: "commit 19 -- ask the worker to commit the 19
 *      changed files that belong to this task". The session had written
 *      nothing. The nineteen were patch scripts other sessions left behind.
 *
 * "Text tells me to press it, and I can't" is the defect. These tests hold that
 * NEXT only names a step whose pill is enabled, and that the commit count is
 * the session's own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { splitDirty, type WorkerWork } from './worktree.ts';

// web/app.js is plain JS served to the browser as-is; typed here, at the one
// place TypeScript reads it. The specifier is widened so tsc does not look for
// a declaration file the page has no use for. `branchVerdict` hangs off `mount`
// because app.js may have exactly one export (client.test.ts).
type Step = { enabled: boolean; reason: string; why?: string; ready?: boolean; merged?: unknown };
type Verdict = {
  commit: Step;
  merge: Step;
  ship: Step;
  next: { step: 'commit' | 'merge' | 'ship' | 'none'; text: string; warn?: boolean } | null;
};
const { mount } = (await import('../web/app.js' as string)) as {
  mount: {
    branchVerdict: (
      info: unknown,
      ctx: { has: boolean; busy: boolean; lastMerge?: { state: string; target: string } | null },
    ) => Verdict;
  };
};
const { branchVerdict } = mount;

const on = { has: true, busy: false };
const base = {
  ok: true,
  branch: 'fix/empty-center',
  target: 'main',
  dirty: 0,
  dirtyBefore: 0,
  ahead: 0,
  merged: null,
  canShip: false,
  shipReason: 'main is both the integration and the production branch here, so there is nothing separate to ship to',
  gitError: null,
};

test('the measured case: a branch already in main -- grey merge, and NEXT does not say merge', () => {
  const v = branchVerdict(base, on);
  assert.equal(v.merge.enabled, false);
  assert.equal(v.commit.enabled, false);
  assert.equal(v.ship.enabled, false);
  assert.equal(v.next?.step, 'none');
  assert.match(v.next?.text ?? '', /^nothing — /);
  // The row repeats the grey pill's own reason.
  assert.ok(v.next?.text.endsWith(v.merge.why ?? '\0'), `${v.next?.text} / ${v.merge.why}`);
});

test('on the integration branch: nothing to merge, and the last merge is named as the last merge', () => {
  const v = branchVerdict(
    { ...base, branch: 'main', merged: { branch: 'fix/empty-center', at: '2026-09-25T13:50:00Z', into: 'main' } },
    on,
  );
  assert.equal(v.merge.enabled, false);
  // By anyone -- so not worded as this session's work.
  assert.equal(v.next?.text, 'nothing to merge — this is main, the integration branch (last merge: fix/empty-center)');
});

test('an older daemon sends no dirtyBefore: the count is the folder\'s, never "this session changed"', () => {
  const { dirtyBefore: _gone, ...old } = base;
  const v = branchVerdict({ ...old, dirty: 19 }, on);
  assert.match(v.commit.reason, /uncommitted in this folder, not necessarily this session's/);
  assert.equal(v.next?.text, 'commit — 19 uncommitted files in this folder');
});

test('ahead unmeasured: the merge pill stays usable, and NEXT claims nothing', () => {
  const v = branchVerdict({ ...base, ahead: null }, on);
  assert.equal(v.merge.enabled, true);
  assert.equal(v.next, null);
});

test('work ahead of the target: merge is pressable, and NEXT names it', () => {
  const v = branchVerdict({ ...base, ahead: 2 }, on);
  assert.equal(v.merge.enabled, true);
  assert.equal(v.next?.step, 'merge');
  assert.equal(v.next?.text, 'merge fix/empty-center into main');
});

test('a merge that failed or waits for the owner is what NEXT says, not "merge it" (2026-10-01)', () => {
  // Measured: the rail said "merge failed" while the compass beside it said
  // "merge fix/centered-session-heading into main", as if nothing was tried.
  const ahead = { ...base, ahead: 1 };
  const failed = branchVerdict(ahead, { ...on, lastMerge: { state: 'failed', target: 'main' } });
  assert.equal(failed.next?.step, 'merge');
  assert.equal(failed.next?.warn, true, 'drawn in the warning colour');
  assert.match(failed.next?.text ?? '', /^merge into main failed/);
  const owner = branchVerdict(ahead, { ...on, lastMerge: { state: 'needs-owner', target: 'main' } });
  assert.match(owner.next?.text ?? '', /^merge into main is waiting for you/);
  // A merge still running, or one that landed, changes nothing.
  assert.equal(branchVerdict(ahead, { ...on, lastMerge: { state: 'running', target: 'main' } }).next?.text, 'merge fix/empty-center into main');
  // Already in main: the failure is history, the branch fact wins.
  const landed = branchVerdict(
    { ...base, merged: { branch: 'fix/empty-center', at: '2026-10-01T10:00:00Z', into: 'main' } },
    { ...on, lastMerge: { state: 'failed', target: 'main' } },
  );
  assert.equal(landed.next?.step, 'none');
  assert.match(landed.next?.text ?? '', /is already in main/);
});

test('English counts agree with the number', async () => {
  const one = branchVerdict({ ...base, dirty: 1, ahead: 1 }, on);
  assert.equal(one.next?.text, 'commit the changes since the session began (1 file)');
  assert.equal(branchVerdict({ ...base, dirty: 22, ahead: 1 }, on).next?.text, 'commit the changes since the session began (22 files)');
  assert.equal(branchVerdict({ ...base, dirty: 12, ahead: 1 }, on).next?.text, 'commit the changes since the session began (12 files)');
});

test('loose work of this session: commit first, and the pill is pressable', () => {
  const v = branchVerdict({ ...base, dirty: 3, ahead: 1 }, on);
  assert.equal(v.commit.enabled, true);
  assert.equal(v.next?.step, 'commit');
  assert.equal(v.next?.text, 'commit the changes since the session began (3 files)');
});

test('a new session in a folder with 19 leftovers: nothing to commit, and it says why', () => {
  const v = branchVerdict({ ...base, branch: 'main', dirty: 0, dirtyBefore: 19 }, on);
  assert.equal(v.commit.enabled, false);
  assert.match(v.commit.reason, /19 files in this folder were already uncommitted before this session began/);
  assert.notEqual(v.next?.step, 'commit');
});

test('ownership unknown (older session): the count is called the folder, not the task', () => {
  const v = branchVerdict({ ...base, dirty: 19, dirtyBefore: null }, on);
  assert.equal(v.commit.enabled, true);
  assert.doesNotMatch(v.commit.reason, /belong to this task/);
  assert.match(v.commit.reason, /uncommitted in this folder/);
});

test('ship it stays the owner\'s word: the pill is there, NEXT never proposes it', () => {
  const v = branchVerdict({ ...base, branch: 'development', target: 'development', canShip: true, shipReason: null }, on);
  assert.equal(v.ship.enabled, true);
  assert.equal(v.next?.step, 'none');
  assert.doesNotMatch(v.next?.text ?? '', /ship/);
});

test('NEXT never names a step whose pill is grey, across every state', () => {
  const pill = { commit: 'commit', merge: 'merge', ship: 'ship' } as const;
  for (const dirty of [0, 2, null]) {
    for (const dirtyBefore of [0, 5, null]) {
      for (const ahead of [0, 1, null]) {
        for (const branch of ['fix/x', 'main', null, 'detached']) {
          for (const canShip of [true, false]) {
            for (const busy of [false, true]) {
              const info = { ...base, dirty, dirtyBefore, ahead, branch, canShip };
              const v = branchVerdict(info, { has: true, busy });
              const step = v.next?.step;
              if (step === undefined || step === 'none') continue;
              const k = pill[step as keyof typeof pill];
              assert.equal(v[k].enabled, true, `NEXT says ${step} while its pill is grey: ${JSON.stringify(info)} busy=${busy}`);
            }
          }
        }
      }
    }
  }
});

test('no branch state yet: NEXT claims nothing', () => {
  assert.equal(branchVerdict(null, on).next, null);
  assert.equal(branchVerdict(base, { has: false, busy: false }).next, null);
  assert.equal(branchVerdict(base, { has: true, busy: true }).next, null);
});

const work = (files: WorkerWork['files']): WorkerWork => ({
  files,
  added: files.reduce((n, f) => n + f.added, 0),
  removed: files.reduce((n, f) => n + f.removed, 0),
  committed: 0,
  uncommitted: files.length > 0,
});

test('splitDirty by content: untouched leftovers are "before"; new, edited and binary changes are "own"', () => {
  const leftovers = Array.from({ length: 19 }, (_, i) => ({ path: `patch_${i}.py`, added: 10, removed: 0, isNew: true }));
  const baseline = new Map(
    leftovers.map((f) => [f.path, { added: f.added, removed: f.removed, hash: `h${f.path}` as string | null }]),
  );
  const same = new Map(leftovers.map((f) => [f.path, `h${f.path}`] as [string, string | null]));

  assert.deepEqual(splitDirty(work(leftovers), same, baseline), { own: 0, before: 19 }, 'the new session wrote nothing');

  // A same-size rewrite of a leftover: line counts identical, content not.
  const edited = new Map(same).set('patch_0.py', 'different');
  // A binary: numstat reports 0/0 both times; only the hash sees the change.
  const binBase = new Map(baseline).set('logo.png', { added: 0, removed: 0, hash: 'png-1' });
  const binNow = new Map(edited).set('logo.png', 'png-2').set('web/app.js', 'x');
  const now = work([
    ...leftovers,
    { path: 'logo.png', added: 0, removed: 0, isNew: false },
    { path: 'web/app.js', added: 4, removed: 1, isNew: false },
  ]);
  assert.deepEqual(splitDirty(now, binNow, binBase), { own: 3, before: 18 });

  // A deleted leftover reads null then and now: still a leftover.
  const gone = new Map(baseline).set('patch_0.py', { added: 10, removed: 0, hash: null });
  assert.deepEqual(splitDirty(work(leftovers), new Map(same).set('patch_0.py', null), gone), { own: 0, before: 19 });
});

test('splitDirty on a baseline without hashes falls back to growth, as the turn compass does', () => {
  const baseline = new Map([['old.py', { added: 10, removed: 0 }]]);
  const f = (added: number) => work([{ path: 'old.py', added, removed: 0, isNew: true }]);
  assert.deepEqual(splitDirty(f(10), new Map(), baseline), { own: 0, before: 1 });
  assert.deepEqual(splitDirty(f(12), new Map(), baseline), { own: 1, before: 0 });
});

test('turnCompass no longer decides the branch step from frozen turn data', async () => {
  const app = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  assert.doesNotMatch(app, /'merge it when you are ready'/);
  assert.doesNotMatch(app, /'review the changes, then commit them'/);
  assert.doesNotMatch(app, /that belong to this task`/, 'the commit pill no longer claims the folder is the task');
  // The pills and the NEXT row read the same verdict.
  const render = app.slice(app.indexOf('function renderBranch()'), app.indexOf('function renderLiveNext('));
  assert.match(render, /branchVerdict\(b, \{ has, busy: state\.busy, lastMerge \}\)/);
  assert.match(render, /renderLiveNext\(v\.next, v\.state\)/);
});

test('the daemon records the baseline once, on the first turn only', async () => {
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  // By an earlier USER record: a first turn that threw leaves no outcome.
  assert.match(daemon, /!snap\.records\.some\(\(r\) => r\.t === 'baseline' \|\| r\.t === 'user'\)/);
  assert.match(daemon, /dirty: ownedForState\.dirty,\s*\n\s*dirtyBefore: ownedForState\.dirtyBefore/);
});
