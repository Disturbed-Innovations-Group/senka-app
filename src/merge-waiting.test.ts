import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionsWaitingToMerge, type MergeWaitingDeps } from './merge-waiting.ts';
import type { SessionListing } from './state.ts';
import type { MergeJob } from './merge-jobs.ts';

/** A listing in its own worktree unless `workingIn` is null: then it works in the shared checkout and the field is absent. */
const session = (id: string, over: Omit<Partial<SessionListing>, 'workingIn'> & { workingIn?: string | null } = {}): SessionListing => {
  const { workingIn = `/worktrees/${id}`, ...rest } = over;
  return { id, title: id, at: '2026-10-16T10:00:00Z', workDir: '/repo', ...(workingIn === null ? {} : { workingIn }), ...rest };
};
const job = (branch: string, state: MergeJob['state'], over: Partial<MergeJob> = {}): MergeJob => ({
  id: branch, repo: '/repo/.git', root: '/repo', where: '/worktrees/a', sessionId: 'a', title: 'a',
  branch, tip: 'tip', target: 'development', state, words: state, at: '2026-10-16T10:00:00Z',
  updatedAt: '2026-10-16T10:00:00Z', attempt: 0, ...over,
});
function fixture(sessions: SessionListing[], overrides: Partial<MergeWaitingDeps> = {}) {
  const errors: string[] = [];
  const deps: MergeWaitingDeps = {
    sessions: async () => sessions, jobs: () => [], folderExists: () => true, rootOf: async () => '/repo',
    checkoutTop: async (where) => where, currentBranch: async (where) => `feat/${where.split('/').pop()}`,
    measureBranch: async () => ({ kind: 'open', tip: 'tip' }), heldReview: async () => null,
    onError: (id, error) => errors.push(`${id}: ${error}`), ...overrides,
  };
  return { errors, run: () => sessionsWaitingToMerge('/repo', 'development', 'main', deps) };
}

test('offers only open work in a recorded own worktree of this repository', async () => {
  const f = fixture([
    session('good'), session('done', { done: true }), session('shared', { workingIn: null }),
    session('root', { workingIn: '/repo/' }), session('subfolder', { workingIn: '/repo/src' }),
    session('foreign'), session('missing'), session('vanished'), session('landed'), session('gone'), session('unknown'),
    session('development'), session('main'), session('ship'), session('detached'), session('git-failed'), session('empty'),
  ], {
    folderExists: (where) => !where.endsWith('/vanished'),
    rootOf: async (where) => {
      if (where.endsWith('/vanished')) throw new Error('git must not be asked about a folder that is gone');
      return where.endsWith('/foreign') ? '/other' : where.endsWith('/missing') ? null : '/repo';
    },
    checkoutTop: async (where) => where === '/repo/src' ? '/repo' : where,
    currentBranch: async (where) => {
      // 'detached' is currentBranch's own word for a detached HEAD; null is git failing.
      const branches: Record<string, string | null> = {
        '/worktrees/development': 'development', '/worktrees/main': 'main', '/worktrees/ship': 'ship/a',
        '/worktrees/detached': 'detached', '/worktrees/git-failed': null, '/worktrees/empty': '',
      };
      return where in branches ? branches[where]! : `feat/${where.split('/').pop()}`;
    },
    measureBranch: async (_where, branch) => {
      if (branch === 'feat/landed') return { kind: 'landed', how: 'ancestor', tip: 'tip' };
      if (branch === 'feat/gone') return { kind: 'gone' };
      if (branch === 'feat/unknown') return { kind: 'unknown', why: 'git timed out' };
      return { kind: 'open', tip: 'tip' };
    },
  });
  assert.deepEqual((await f.run()).map((r) => r.sessionId), ['good']);
  assert.deepEqual(f.errors, ['unknown: git timed out']);
});

test('moving jobs suppress a branch even for another target; another repository does not', async () => {
  const moving = ['queued', 'checking', 'merging', 'waiting-lock', 'resolving'] as const;
  const f = fixture([...moving.map((s) => session(s)), session('other-repo')], {
    jobs: () => [...moving.map((s) => job(`feat/${s}`, s, { target: 'main' })),
      job('feat/other-repo', 'queued', { root: '/other' })],
  });
  assert.deepEqual((await f.run()).map((r) => r.sessionId), ['other-repo']);
});

test('one row per branch, from the newest session regardless of input or completion order', async () => {
  const f = fixture([session('old'), session('new', { at: '2026-10-16T11:00:00Z' })], {
    currentBranch: async () => 'feat/same',
    heldReview: async (id) => {
      if (id === 'new') await new Promise((r) => setTimeout(r, 5));
      return id === 'new' ? { at: 'now', status: 'rejected' } : null;
    },
  });
  assert.deepEqual(await f.run(), [{ sessionId: 'new', title: 'new', branch: 'feat/same', why: 'rejected' }]);
});

test('review hold takes precedence; only the newest stopped job supplies its reason', async () => {
  const f = fixture(['rejected', 'fix-skipped', 'stopped', 'new-work', 'plain'].map((id) => session(id)), {
    heldReview: async (id) => id === 'rejected' || id === 'fix-skipped' ? { at: 'now', status: id } : null,
    jobs: () => [job('feat/rejected', 'failed', { reason: 'older failure' }),
      job('feat/stopped', 'needs-owner', { reason: 'conflict needs a decision' }),
      job('feat/new-work', 'failed'),
      job('feat/new-work', 'merged', { at: '2026-10-16T11:00:00Z' })],
  });
  const rows = new Map((await f.run()).map((r) => [r.sessionId, r]));
  assert.equal(rows.get('rejected')?.why, 'rejected');
  assert.equal(rows.get('rejected')?.words, undefined);
  assert.equal(rows.get('fix-skipped')?.why, 'fix-skipped');
  assert.equal(rows.get('stopped')?.why, 'stopped');
  assert.equal(rows.get('stopped')?.words, 'conflict needs a decision');
  assert.equal(rows.get('new-work')?.why, 'not-merged');
  assert.equal(rows.get('plain')?.why, 'not-merged');
});

test('one failed session is isolated and reported; at most six measurements run together', async () => {
  let active = 0;
  let max = 0;
  const f = fixture(Array.from({ length: 16 }, (_, n) => session(String(n))), {
    measureBranch: async (_where, branch) => {
      active++; max = Math.max(max, active);
      try {
        await new Promise((r) => setTimeout(r, 5));
        if (branch === 'feat/3') throw new Error('cannot read folder');
        return { kind: 'open', tip: 'tip' };
      } finally { active--; }
    },
  });
  assert.equal((await f.run()).length, 15);
  assert.equal(max, 6);
  assert.match(f.errors[0]!, /3:.*cannot read folder/);
});

test('a job queued during measurement suppresses the row', async () => {
  const jobs: MergeJob[] = [];
  const f = fixture([session('a')], {
    jobs: () => jobs, heldReview: async () => { jobs.push(job('feat/a', 'queued')); return null; },
  });
  assert.deepEqual(await f.run(), []);
});

test('failure to list sessions is reported without failing the ship sheet', async () => {
  const f = fixture([], { sessions: async () => { throw new Error('store unavailable'); } });
  assert.deepEqual(await f.run(), []);
  assert.match(f.errors[0]!, /could not list sessions:.*store unavailable/);
});
