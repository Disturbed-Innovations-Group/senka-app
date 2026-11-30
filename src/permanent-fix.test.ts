/**
 * The permanent fix (permanent-fix.ts): when it reuses, when it opens anew,
 * when it refuses, and what it says when something on the way fails.
 *
 * The case that asked for it, 2026-10-12: a worker waiting on a long test run
 * with bg_wait was ended by the repeat guard, and "Fix it" only continued that
 * one turn -- the guard would end the next one the same way.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPermanentFix, isPermanentFixSession, parseLedger, type OkPlan, type PermanentFixDeps } from './permanent-fix.ts';

const REPEAT =
  'The model asked for the same thing 5 times in a row (bg_wait), with the same arguments, after already being given the results. The run was ended rather than repeating it further.';

const plan: OkPlan = {
  ok: true,
  prefer: 'claude',
  failed: 'claude',
  attempt: 1,
  kind: 'repeat',
  klass: 'hard',
  text: '[popravi ga · attempt 1/2]',
  report: REPEAT,
  model: 'claude-sonnet-5-5',
  branch: 'feat/plan-card',
};

/** An in-memory world: ledger text, sessions, worktrees, started turns. */
function world(over: Partial<PermanentFixDeps> = {}) {
  const state = {
    ledger: null as string | null,
    sessions: new Set<string>(),
    worktrees: [] as string[],
    turns: [] as { sessionId: string; brief: string }[],
    shipped: new Set<string>(),
  };
  let n = 0;
  const deps: PermanentFixDeps = {
    readLedger: async () => state.ledger,
    writeLedger: async (t) => {
      state.ledger = t;
    },
    repoRoot: async () => 'C:/senka',
    integrationBranch: async () => 'development',
    loadSession: async (id) => (state.sessions.has(id) ? { id } : null),
    shipped: async (_m, branch) => state.shipped.has(branch),
    taken: async (_m, runId, sig) => state.worktrees.includes(`${runId}-${sig}`),
    makeWorktree: async (_m, _b, runId, sig) => {
      state.worktrees.push(`${runId}-${sig}`);
      return { dir: `C:/senka-wt/${runId}-${sig}`, branch: `fix/${runId}/${sig}` };
    },
    createSession: async () => {
      const id = `s${++n}`;
      state.sessions.add(id);
      return id;
    },
    houseFixer: () => 'Claude (subscription)',
    startFirstTurn: (sessionId, _t, brief) => state.turns.push({ sessionId, brief }),
    now: () => '2026-10-12T12:00:00.000Z',
    ...over,
  };
  return { state, deps };
}

test('the first click opens a session in a fresh worktree and starts its turn', async () => {
  const { state, deps } = world();
  const r = await openPermanentFix(deps, 'origin', plan);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.reused, false);
  assert.equal(r.worker, 'Claude (subscription)');
  assert.equal(state.worktrees.length, 1);
  assert.equal(state.turns.length, 1);
  assert.match(state.turns[0]!.brief, /bg_wait/);
  assert.match(state.turns[0]!.brief, /session origin/);
  const ledger = JSON.parse(state.ledger!) as Record<string, { sessionId: string; branch: string }>;
  assert.equal(Object.values(ledger)[0]!.sessionId, r.sessionId);
});

test('a permanent fix starts its worktree on the integration branch, never on main', async () => {
  const bases: string[] = [];
  const { deps } = world();
  const made = deps.makeWorktree;
  const r = await openPermanentFix({ ...deps, makeWorktree: (m, b, id, s) => (bases.push(b), made(m, b, id, s)) }, 'origin', plan);
  assert.ok(r.ok);
  assert.deepEqual(bases, ['development']);
});

test('the same failure again gets the SAME session while its fix is open', async () => {
  const { state, deps } = world();
  const a = await openPermanentFix(deps, 'origin-1', plan);
  const b = await openPermanentFix(deps, 'origin-2', plan);
  assert.ok(a.ok && b.ok);
  if (!a.ok || !b.ok) return;
  assert.equal(b.reused, true);
  assert.equal(b.sessionId, a.sessionId);
  assert.equal(state.worktrees.length, 1, 'no second worktree');
  assert.equal(state.turns.length, 1, 'no second turn');
});

test('once that fix shipped, the same failure opens a NEW one: the first did not hold', async () => {
  const { state, deps } = world();
  const a = await openPermanentFix(deps, 'origin-1', plan);
  assert.ok(a.ok);
  const ledger = JSON.parse(state.ledger!) as Record<string, { branch: string }>;
  state.shipped.add(Object.values(ledger)[0]!.branch);
  const b = await openPermanentFix(deps, 'origin-2', plan);
  assert.ok(b.ok);
  if (!a.ok || !b.ok) return;
  assert.equal(b.reused, false);
  assert.notEqual(b.sessionId, a.sessionId);
  assert.equal(state.worktrees.length, 2);
  assert.notEqual(state.worktrees[0], state.worktrees[1], 'a different folder and branch');
});

test('a session that is gone from the store is not reused', async () => {
  const { state, deps } = world();
  const a = await openPermanentFix(deps, 'origin', plan);
  assert.ok(a.ok);
  if (a.ok) state.sessions.delete(a.sessionId);
  const b = await openPermanentFix(deps, 'origin', plan);
  assert.ok(b.ok && !b.reused);
});

test('a session that cannot be READ is an error, never read as gone', async () => {
  const { state, deps } = world();
  await openPermanentFix(deps, 'origin', plan);
  deps.loadSession = async () => {
    throw new Error('EBUSY');
  };
  const r = await openPermanentFix(deps, 'origin', plan);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /EBUSY/);
  assert.equal(state.worktrees.length, 1, 'nothing opened twice');
});

test('a ledger that is not a JSON object is refused, not overwritten', async () => {
  for (const bad of ['[]', 'null', '"x"', '{not json']) {
    const { state, deps } = world();
    state.ledger = bad;
    const r = await openPermanentFix(deps, 'origin', plan);
    assert.equal(r.ok, false, bad);
    assert.equal(state.ledger, bad, `${bad}: left as it was`);
    assert.equal(state.worktrees.length, 0, `${bad}: nothing opened`);
  }
  assert.deepEqual(parseLedger(null), {});
});

test('a failure after the worktree exists names what it left behind', async () => {
  const { deps } = world({
    createSession: async () => {
      throw new Error('disk full');
    },
  });
  const r = await openPermanentFix(deps, 'origin', plan);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /disk full/);
    assert.match(r.error, /left behind: worktree C:\/senka-wt\/permfix-repeat-/);
  }
});

test('a worktree that cannot be made says so, with nothing left behind', async () => {
  const { state, deps } = world({
    makeWorktree: async () => {
      throw new Error('git worktree add failed');
    },
  });
  const r = await openPermanentFix(deps, 'origin', plan);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /worktree add failed/);
    assert.doesNotMatch(r.error, /left behind/);
  }
  assert.equal(state.turns.length, 0);
});

test('a ledger that cannot be written is a warning: the session still opens and runs', async () => {
  const { state, deps } = world({
    writeLedger: async () => {
      throw new Error('EACCES');
    },
  });
  const r = await openPermanentFix(deps, 'origin', plan);
  assert.ok(r.ok);
  if (r.ok) assert.match(r.warning ?? '', /EACCES/);
  assert.equal(state.turns.length, 1);
});

test('a taken folder or branch moves to the next run id', async () => {
  const { state, deps } = world();
  deps.taken = async (_m, runId) => runId === 'permfix';
  const r = await openPermanentFix(deps, 'origin', plan);
  assert.ok(r.ok);
  assert.match(state.worktrees[0]!, /^permfix2-/);
});

test('a permanent-fix session is never fixed by another permanent fix', async () => {
  const { state, deps } = world();
  const a = await openPermanentFix(deps, 'origin', plan);
  assert.ok(a.ok);
  if (!a.ok) return;
  const other = { ...plan, kind: 'stall' as const, report: 'Ended by the stall check: x.ts was read 9 times' };
  const r = await openPermanentFix(deps, a.sessionId, other);
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /itself a permanent fix/);
  assert.equal(state.worktrees.length, 1);
  assert.equal(isPermanentFixSession(JSON.parse(state.ledger!), a.sessionId), true);
  assert.equal(isPermanentFixSession(JSON.parse(state.ledger!), 'origin'), false);
});

test('with Claude down, the result says the router chose', async () => {
  const { deps } = world({ houseFixer: () => null });
  const r = await openPermanentFix(deps, 'origin', plan);
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.worker, null);
});
