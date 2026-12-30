/**
 * The merge job lifecycle, with every effect faked: what is under test is the
 * order of states, what the owner is told, and that nothing waits forever.
 * The git and model sides have their own tests on real repositories.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MergeJobStore, MergeQueue, NO_ROOM_STOP, readRed, REFUSED, repairsSaid, landedJournalEntry, overdueShips, reactToMergeJob, repeatedStop, SHIP_FUSE_MS, TERMINAL, type MergeDeps, type MergeJob, type RedIntegration, type Resolution } from './merge-jobs.ts';

interface Script {
  tips?: string[];
  ancestor?: boolean[];
  clean?: boolean[];
  land?: { code: number; output?: string }[];
  resolve?: Resolution[];
  landHangs?: boolean;
  /** Answers of landedAsCopy; absent = deps has no landedAsCopy. */
  copy?: boolean[];
  /** Readings of the lock holder while waiting; absent = deps has no lockHolder. */
  holder?: ({ verdict: 'ok' | 'too-long' | 'dead' | 'human' | 'unreadable'; words: string } | null)[];
  /** Answers of fixRed; absent = deps has no fixRed. Empty = every fix succeeds. */
  fixRed?: Resolution[];
  /** Answer of promotion; 'throws' = git could not say; absent = deps has no promotion. */
  promotion?: boolean | 'throws';
  /** Answers of held, per landing attempt; 'throws' = the session could not be read; absent = deps has no held. */
  held?: (string | null | 'throws')[];
  /** healPromotion; absent = deps has none. */
  heal?: NonNullable<MergeDeps['healPromotion']>;
  /** Whether returning a [WORKER] finding to its author session succeeds. */
  returnToSession?: boolean[];
}

function fakes(s: Script): { deps: MergeDeps; calls: string[] } {
  const calls: string[] = [];
  const next = <T>(arr: T[] | undefined, fallback: T): T => (arr !== undefined && arr.length > 0 ? (arr.shift() as T) : fallback);
  const deps: MergeDeps = {
    async branchTip() {
      return next(s.tips, 'abc');
    },
    async isAncestor(_j, tip) {
      calls.push(`isAncestor ${tip}`);
      return next(s.ancestor, false);
    },
    async preCheck() {
      calls.push('preCheck');
      return next(s.clean, true) ? { clean: true } : { clean: false, files: ['src/state.ts'] };
    },
    async land(_j, branch, opts) {
      calls.push(`land ${branch}${opts?.force === true ? ' force' : ''}`);
      if (s.landHangs === true) return new Promise(() => undefined);
      const r = next(s.land, { code: 0 });
      return { code: r.code, output: r.output ?? '' };
    },
    async resolve(_j, n) {
      calls.push(`resolve ${n}`);
      return next(s.resolve, { ok: true, branch: `feat/x--resolved-${n}`, cleanup: async () => (calls.push(`cleanup ${n}`), null) });
    },
    async cleanupLeftovers() {
      calls.push('leftovers');
      return null;
    },
    async after() {
      calls.push('after');
      return 'live folder moved a -> b';
    },
    async sleep(ms) {
      calls.push(`sleep ${ms}`);
    },
    now: () => new Date('2026-09-27T20:00:00Z'),
    alert(_j, text) {
      calls.push(`alert ${text}`);
    },
    ...(s.copy !== undefined
      ? {
          async landedAsCopy(_j: MergeJob, tip: string) {
            calls.push(`landedAsCopy ${tip}`);
            return next(s.copy, false);
          },
        }
      : {}),
    ...(s.holder !== undefined
      ? {
          async lockHolder() {
            calls.push('lockHolder');
            return next(s.holder, null);
          },
        }
      : {}),
    ...(s.fixRed !== undefined
      ? {
          async fixRed(_j: MergeJob, n: number, red: RedIntegration, _s: AbortSignal, from: string) {
            calls.push(`fixRed ${n} ${red.kind} ${red.files.join(',')}`);
            calls.push(`fixRed-from ${from}`);
            return next(s.fixRed, { ok: true, branch: `feat/x--fixed-${n}`, cleanup: async () => (calls.push(`cleanup ${n}`), null) } as Resolution);
          },
        }
      : {}),
    ...(s.promotion !== undefined
      ? {
          async promotion() {
            calls.push('promotion');
            if (s.promotion === 'throws') throw new Error('git did not answer');
            return s.promotion as boolean;
          },
        }
      : {}),
    ...(s.held !== undefined
      ? {
          async held() {
            calls.push('held');
            const a = next<string | null | 'throws'>(s.held, null);
            if (a === 'throws') throw new Error('session unreadable');
            return a;
          },
        }
      : {}),
    ...(s.heal !== undefined
      ? {
          async healPromotion(j: MergeJob, runNow: (id: string) => Promise<MergeJob | undefined>) {
            calls.push('heal');
            return s.heal!(j, runNow);
          },
        }
      : {}),
    ...(s.returnToSession !== undefined
      ? {
          async returnToSession(_j: MergeJob, task: string) {
            calls.push(`returnToSession ${task}`);
            return next(s.returnToSession, false);
          },
        }
      : {}),
  };
  return { deps, calls };
}

const REQ = { repo: 'r', root: 'C:\\repo', where: 'C:\\w', sessionId: 's1', title: 'Rail', branch: 'feat/x', tip: 'abc', target: 'main' };

async function run(s: Script, onChange?: (j: MergeJob) => void, deadlineMs?: number) {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps, calls } = fakes(s);
  const q = new MergeQueue(store, deps, onChange, deadlineMs);
  const job = await q.enqueue(REQ);
  await q.idle('r');
  return { q, store, calls, job: q.get(job.id) as MergeJob };
}

test('a clean merge lands, git confirms it, and the live folder follows', async () => {
  const seen: string[] = [];
  const { job, calls } = await run({ ancestor: [false, true] }, (j) => seen.push(j.state));
  assert.equal(job.state, 'merged');
  assert.equal(job.live, 'live folder moved a -> b');
  assert.deepEqual(calls, ['isAncestor abc', 'preCheck', 'land feat/x', 'isAncestor abc', 'after']);
  assert.deepEqual(seen, ['queued', 'checking', 'merging', 'merged']);
});

test('queue code changed on disk: the job stays queued, untouched, and does not hold the restart', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps, calls } = fakes({ ancestor: [false, true] });
  const q = new MergeQueue(store, { ...deps, waitForRestart: async () => 'the queue code changed' });
  const job = await q.enqueue(REQ);
  await q.idle('r');
  const j = q.get(job.id) as MergeJob;
  assert.equal(j.state, 'queued');
  assert.match(j.words, /waiting for Senka to restart/);
  assert.deepEqual(calls, [], 'git, mq and the live folder were never touched');
  assert.equal(q.moving(), 0);
});

test('TODO -351: a job the supervisor\'s "no" overtook stops before landing, as the owner\'s decision', async () => {
  const { job, calls } = await run({ ancestor: [false], held: ['the supervisor rejected this session\'s work after this merge was queued'] });
  assert.equal(job.state, 'needs-owner');
  assert.match(job.reason ?? '', /rejected this session's work after this merge was queued/);
  assert.ok(!calls.some((c) => c.startsWith('land')), 'nothing landed');
  assert.deepEqual(calls, ['isAncestor abc', 'preCheck', 'held']);
});

test('TODO -351: not held -> it lands as before; unreadable -> it stops and says so', async () => {
  const ok = await run({ ancestor: [false, true], held: [null] });
  assert.equal(ok.job.state, 'merged');
  assert.deepEqual(ok.calls, ['isAncestor abc', 'preCheck', 'held', 'land feat/x', 'isAncestor abc', 'after']);
  const unread = await run({ ancestor: [false], held: ['throws'] });
  assert.equal(unread.job.state, 'needs-owner');
  assert.match(unread.job.reason ?? '', /could not be read \(session unreadable\), so it was not landed/);
  assert.ok(!unread.calls.some((c) => c.startsWith('land')));
});

test('TODO -351: a "no" that arrives while the job waits for the merge lock stops its next attempt', async () => {
  const { job, calls } = await run({ ancestor: [false, false], land: [{ code: 11, output: 'held by another merge' }], held: [null, 'held after queueing'] });
  assert.equal(job.state, 'needs-owner', JSON.stringify(job));
  assert.equal(job.reason, 'held after queueing');
  assert.equal(calls.filter((c) => c.startsWith('land')).length, 1, 'the first attempt only, the one before the hold');
  assert.equal(calls.filter((c) => c === 'held').length, 2, 'asked again on the second attempt');
});

test('landed as a copy under another name: already merged, and no model is asked to combine it', async () => {
  const { job, calls } = await run({ ancestor: [false], copy: [true] });
  assert.equal(job.state, 'already-merged');
  assert.match(job.words, /landed as a copy/);
  assert.deepEqual(calls, ['isAncestor abc', 'landedAsCopy abc']);
});

test('a backmerge whose commits landed as a copy still merges: production must become an ancestor', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps, calls } = fakes({ ancestor: [false, true], copy: [true] });
  const q = new MergeQueue(store, deps);
  const queued = await q.enqueue({ ...REQ, branch: 'backmerge/main-0011aabb', target: 'development' });
  await q.idle('r');
  assert.equal(q.get(queued.id)?.state, 'merged', JSON.stringify(q.get(queued.id)));
  assert.ok(!calls.some((c) => c.startsWith('landedAsCopy')), 'a copy is not asked about');
  assert.ok(calls.includes('land backmerge/main-0011aabb'));
});

test('a copy is never the proof after a merge: mq says 0, git has no ancestor, the job fails', async () => {
  // landedAsCopy would say yes if asked again; only isAncestor may judge a landing.
  const { job, calls } = await run({ ancestor: [false, false], copy: [false, true], land: [{ code: 0 }] });
  assert.equal(job.state, 'failed', JSON.stringify(job));
  assert.deepEqual(calls.filter((c) => c.startsWith('landedAsCopy')), ['landedAsCopy abc'], 'asked once, before the merge');
});

test('already in the target: no merge is attempted', async () => {
  const { job, calls } = await run({ ancestor: [true] });
  assert.equal(job.state, 'already-merged');
  assert.deepEqual(calls, ['isAncestor abc']);
});

// 2026-11-24, job 69318bd8: a restart cut the ship off after mq landed it; resumed, it read
// "already in main" and never pushed, so GitHub's main lacked the work and the rail said "čeka Ship it".
test('a promotion already in production still runs its after step (the push), an integration merge does not', async () => {
  const shipped = await run({ promotion: true, ancestor: [true] });
  assert.equal(shipped.job.state, 'already-merged');
  assert.deepEqual(shipped.calls, ['promotion', 'isAncestor abc', 'after']);
  assert.equal(shipped.job.live, 'live folder moved a -> b');
  const copy = await run({ promotion: true, ancestor: [false], copy: [true] });
  assert.deepEqual(copy.calls, ['promotion', 'isAncestor abc', 'landedAsCopy abc', 'after']);
  const dev = await run({ promotion: false, ancestor: [true] });
  assert.deepEqual(dev.calls, ['promotion', 'isAncestor abc']);
});

test('the job follows the branch: commits made while it waited are checked before they land', async () => {
  const { job, calls } = await run({ tips: ['def', 'def'], ancestor: [false, true] });
  assert.equal(job.state, 'merged');
  assert.equal(job.tip, 'def');
  assert.deepEqual(calls.slice(0, 2), ['isAncestor def', 'preCheck']);
});

test('TODO -883: a commit made during land reaches development before the job says merged', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps } = fakes({});
  let tip = 'old';
  const development = new Set<string>();
  const q = new MergeQueue(store, {
    ...deps,
    branchTip: async () => tip,
    isAncestor: async (_job, ref) => development.has(ref),
    async land(job) {
      development.add(job.tip);
      tip = 'new';
      return { code: 0, output: '' };
    },
  });
  const job = await q.enqueue({ ...REQ, target: 'development', tip });
  await q.idle('r');
  const finished = q.get(job.id);
  assert.equal(finished?.state, 'merged');
  assert.equal(finished?.tip, 'new');
  assert.deepEqual([...development], ['old', 'new']);
  assert.match((finished?.repairs ?? []).join('; '), /merging the newer commits/);
});

test('TODO -1001: commits submitted during the last try land too; commits only made then go back to the author', async () => {
  for (const submitted of [true, false]) {
    const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
    const { deps, calls } = fakes({ returnToSession: [true] });
    const tips = ['c1', 'c2', 'c3', 'c4'];
    let at = 0;
    const development = new Set<string>();
    const q: MergeQueue = new MergeQueue(store, {
      ...deps,
      branchTip: async () => tips[at]!,
      isAncestor: async (_job, ref) => development.has(ref),
      async land(job) {
        development.add(job.tip);
        if (at < 3) at++;
        if (submitted && job.tip === 'c3') assert.equal((await q.enqueue({ ...REQ, target: 'development', tip: 'c4' })).id, job.id);
        return { code: 0, output: '' };
      },
    });
    const job = await q.enqueue({ ...REQ, target: 'development', tip: 'c1' });
    await q.idle('r');
    assert.equal(q.get(job.id)?.state, submitted ? 'merged' : 'failed', JSON.stringify(q.get(job.id)));
    assert.deepEqual([...development], submitted ? tips : tips.slice(0, 3));
    assert.equal(calls.filter((c) => c.startsWith('returnToSession')).length, submitted ? 0 : 1);
  }
});

test('a conflict is resolved on a copy, the copy lands, and the copy is gone before "merged" is said', async () => {
  const { job, calls } = await run({ ancestor: [false, true], clean: [false] });
  assert.equal(job.state, 'merged');
  assert.equal(job.landedAs, 'feat/x--resolved-1');
  assert.deepEqual(job.files, ['src/state.ts']);
  assert.deepEqual(calls, ['isAncestor abc', 'preCheck', 'resolve 1', 'land feat/x--resolved-1', 'isAncestor abc', 'after', 'cleanup 1']);
});

/** A small stand-in for git: what is in the target is what a successful `land` put there. */
async function runMoving(tips: string[], mqCode = 0) {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps, calls } = fakes({ fixRed: [], returnToSession: [true] });
  const inTarget = new Set<string>();
  let tip = tips.shift() as string;
  let red = true;
  const q = new MergeQueue(store, {
    ...deps,
    branchTip: async () => tip,
    isAncestor: async (_j, ref) => inTarget.has(ref),
    async fixRed(j, n, r, s, from) {
      const base = tip;
      const fixed = await deps.fixRed!(j, n, r, s, from);
      copies.set(`feat/x--fixed-${n}`, base);
      tip = tips.shift() ?? tip; // the session commits while the copy is being fixed
      return fixed;
    },
    async land(_j, branch) {
      calls.push(`land ${branch}`);
      if (red) {
        red = false;
        return { code: 30, output: MQ_RED };
      }
      inTarget.add(branch).add(copies.get(branch) ?? tip);
      return { code: mqCode, output: '  worktree uklonjen, lock pusten.\n\nSLEDECE:  ./scripts/merge-queue.ps1 plan   (preracunava ostatak)' };
    },
  });
  const copies = new Map<string, string>();
  const job = await q.enqueue({ ...REQ, tip });
  await q.idle('r');
  return { job: q.get(job.id) as MergeJob, calls, inTarget };
}

test('jobs e2e7957f, ef178c85: the session commits while its copy is fixed -> the copy landed, so the newer commit lands next; never "not in development"', async () => {
  for (const code of [0, 124]) {
    const { job, calls, inTarget } = await runMoving(['old', 'new'], code);
    assert.equal(job.state, 'merged', JSON.stringify(job));
    assert.equal(job.tip, 'new');
    assert.ok(inTarget.has('new'), 'merged is said only with the newer commit in the target');
    assert.deepEqual(calls.filter((c) => c.startsWith('land ')), ['land feat/x', 'land feat/x--fixed-11', 'land feat/x']);
    assert.equal(calls.filter((c) => c === 'after').length, 2, 'each landing is followed');
    assert.match((job.repairs ?? []).join('; '), /newer commits/);
  }
});

test('a branch that keeps moving is not merged forever: after three tries its author hears what landed and what did not', async () => {
  const { job, calls } = await run({
    ancestor: [false, false, false, false, false, false, true],
    land: [{ code: 20 }, { code: 20 }, { code: 30, output: MQ_RED }, { code: 0 }],
    fixRed: [],
    returnToSession: [true],
  });
  assert.equal(job.state, 'failed');
  assert.match(job.reason ?? '', /feat\/x--fixed-11 landed in main, but feat\/x has newer commits that are not there yet/);
  assert.equal(calls.filter((c) => c.startsWith('returnToSession')).length, 1);
});

test('a copy mq says it landed but git does not find in the target is still a failure', async () => {
  const { job, calls } = await run({ tips: ['abc', 'def'], land: [{ code: 30, output: MQ_RED }, { code: 0 }], fixRed: [] });
  assert.equal(job.state, 'failed');
  assert.match(job.reason ?? '', /mq\.ps1 answered 0, but feat\/x is not in main/);
  assert.equal(calls.filter((c) => c.startsWith('land ')).length, 2, 'nothing is landed again on a merge that is not there');
});

test('a resolved copy that landed is handed back to the branch while the copy still exists; a clean merge is not', async () => {
  const mk = async (clean: boolean) => {
    const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
    const { deps, calls } = fakes({ ancestor: [false, true], clean: [clean] });
    deps.adoptLanded = async (_j, landed) => (calls.push(`adopt ${landed}`), 'feat/x now holds the resolution');
    const q = new MergeQueue(store, deps);
    const j = await q.enqueue(REQ);
    await q.idle('r');
    return { job: q.get(j.id) as MergeJob, calls };
  };
  const resolved = await mk(false);
  assert.equal(resolved.job.state, 'merged');
  assert.equal(resolved.job.adopted, 'feat/x now holds the resolution');
  assert.ok(resolved.calls.indexOf('adopt feat/x--resolved-1') < resolved.calls.indexOf('cleanup 1'), resolved.calls.join(' / '));
  const clean = await mk(true);
  assert.equal(clean.job.adopted, undefined);
  assert.ok(!clean.calls.some((c) => c.startsWith('adopt')));
});

test('a real contradiction reaches the owner as one sentence; an outage is a failure, not his decision', async () => {
  const owner = await run({ clean: [false], resolve: [{ ok: false, infra: false, why: 'one change lets tasks reopen and the other forbids it', cleanup: async () => null }] });
  assert.equal(owner.job.state, 'needs-owner');
  assert.equal(owner.job.reason, 'one change lets tasks reopen and the other forbids it');

  const outage = await run({ clean: [false], resolve: [{ ok: false, infra: true, why: 'no model could combine the changes right now: 529', cleanup: async () => null }] });
  assert.equal(outage.job.state, 'failed');
  assert.match(String(outage.job.reason), /no model could combine/);
});

test('a [WORKER] review failure returns to its author session, not the owner', async () => {
  const { job, calls } = await run({
    clean: [false],
    returnToSession: [true],
    resolve: [{
      ok: false,
      infra: false,
      why: 'the reviewer rejected the rewrite',
      returnToSession: 'Restore only the intended lines.',
      cleanup: async () => null,
    }],
  });
  assert.equal(job.state, 'failed');
  assert.equal(job.words, 'returned to author session');
  assert.match(job.reason ?? '', /returned to the author session/);
  assert.ok(calls.includes('returnToSession Restore only the intended lines.'));
});

test('what a cleanup could not remove is on the job, not only in a log', async () => {
  const { job } = await run({ clean: [false], resolve: [{ ok: false, infra: false, why: 'x', cleanup: async () => 'worktree C:\\wt\\senka-merge-1: in use' }] });
  assert.equal(job.leftover, 'worktree C:\\wt\\senka-merge-1: in use');
});

test('a held lock is waited out, never reported as a failure', async () => {
  const { job, calls } = await run({ ancestor: [false, false, true], land: [{ code: 11 }, { code: 0 }] });
  assert.equal(job.state, 'merged');
  assert.ok(calls.includes('sleep 15000'), calls.join(','));
});

test('an earlier run of the same merge holding the lock is waited out, then found landed -- not failed', async () => {
  // land answers 11 (mergeThroughOrchestrator: the lock names this branch's
  // merge folder, holder alive); after one poll git says the tip is in.
  const { job, calls } = await run({ ancestor: [false, true], land: [{ code: 11 }], holder: [{ verdict: 'ok', words: 'wip/a · checking the merge · 3 min · running' }] });
  assert.equal(job.state, 'already-merged', calls.join(','));
  assert.equal(calls.filter((c) => c.startsWith('land ')).length, 1, calls.join(','));
  assert.ok(calls.indexOf('sleep 15000') < calls.lastIndexOf(`isAncestor ${job.tip}`), calls.join(','));
});

test('a live holder inside its time is waited out at a 15 s poll, and its words are on the row', async () => {
  const words: string[] = [];
  const { job, calls } = await run(
    { ancestor: [false, false, true], land: [{ code: 11 }, { code: 0 }], holder: [{ verdict: 'ok', words: 'wip/a · checking the merge · 12 min · running' }] },
    (j) => { if (j.state === 'waiting-lock') words.push(j.words); },
  );
  assert.equal(job.state, 'merged');
  assert.ok(calls.includes('sleep 15000'), calls.join(','));
  assert.match(words.join(' | '), /waiting for the lock: wip\/a · checking the merge · 12 min · running/);
});

test('a HUNG holder is said AT ONCE (one push) and the wait goes on -- nothing is cut off or killed by itself', async () => {
  const { job, calls } = await run({
    ancestor: [false, false, false, true],
    land: [{ code: 11 }, { code: 11 }, { code: 0 }],
    holder: [
      { verdict: 'too-long', words: 'wip/a · checking the merge · 52 min · held longer than 45 min' },
      { verdict: 'too-long', words: 'wip/a · checking the merge · 52 min · held longer than 45 min' },
    ],
  });
  assert.equal(job.state, 'merged');
  assert.equal(calls.filter((c) => c.startsWith('alert')).length, 1, 'one push for one kind of trouble');
  assert.match(calls.find((c) => c.startsWith('alert')) ?? '', /merge lock: wip\/a .* longer than 45 min/);
  assert.ok(calls.includes('sleep 15000'), calls.join(','));
});

test('ONE odd reading (owner.json caught mid-write) does not ring the phone; the next fine reading clears it', async () => {
  const { job, calls } = await run({
    ancestor: [false, false, false, true],
    land: [{ code: 11 }, { code: 11 }, { code: 0 }],
    holder: [{ verdict: 'unreadable', words: 'lock with no readable owner' }, { verdict: 'ok', words: 'wip/a · merging · 1 min · running' }],
  });
  assert.equal(job.state, 'merged');
  assert.equal(calls.filter((c) => c.startsWith('alert')).length, 0);
});

test('a DEAD reading: one immediate retry (the orchestrator reclaims dead locks), then said and watched', async () => {
  const dead = { verdict: 'dead' as const, words: 'wip/a · merging · 3 min · the process is no longer running' };
  const { job, calls } = await run({ ancestor: [false, false, false, true], land: [{ code: 11 }, { code: 11 }, { code: 0 }], holder: [dead, dead] });
  assert.equal(job.state, 'merged');
  const lands = calls.filter((c) => c.startsWith('land'));
  assert.equal(lands.length, 3);
  // The first retry came without a sleep before it.
  assert.ok(calls.indexOf('sleep 15000') > calls.indexOf(lands[1] ?? ''), calls.join(','));
  assert.equal(calls.filter((c) => c.startsWith('alert')).length, 1);
});

test('a lock that cannot be READ is said on the row, never waited on silently', async () => {
  const words: string[] = [];
  const { deps, calls } = fakes({ ancestor: [false, false, true], land: [{ code: 11 }, { code: 0 }] });
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const q = new MergeQueue(store, { ...deps, async lockHolder() { throw new Error('EPERM: stat lock'); } }, (j) => { if (j.state === 'waiting-lock') words.push(j.words); });
  const j = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(q.get(j.id)?.state, 'merged');
  assert.match(words.join(' | '), /the lock cannot be read: EPERM: stat lock/);
  assert.ok(calls.includes('sleep 15000'));
});

test('"queued behind others" (orchestrator exit 10) is waited out like a held lock', async () => {
  const { job, calls } = await run({ ancestor: [false, false, true], land: [{ code: 10 }, { code: 0 }] });
  assert.equal(job.state, 'merged');
  assert.ok(calls.includes('sleep 15000'), calls.join(','));
});

test('an ABANDONED lock goes to the owner at once, with no half hour of "waiting"', async () => {
  const { job, calls } = await run({ land: [{ code: 12, output: 'lock napusten: pid 4242' }] });
  assert.equal(job.state, 'needs-owner');
  assert.match(String(job.reason), /cleared by hand: lock napusten: pid 4242/);
  assert.ok(!calls.some((c) => c.startsWith('sleep')));
});

test('a refusal before mq.ps1 ran is said as the refusal, not as an mq.ps1 exit code', async () => {
  const { job } = await run({ land: [{ code: REFUSED, output: 'the live daemon runs from X, which holds main' }] });
  assert.equal(job.state, 'needs-owner');
  assert.equal(job.reason, 'the live daemon runs from X, which holds main');
});

test('the branch or target moving under a landing starts the job again; after three tries it goes to its author session', async () => {
  const again = await run({ ancestor: [false, false, true], land: [{ code: 20 }, { code: 0 }] });
  assert.equal(again.job.state, 'merged');
  assert.equal(again.job.attempt, 1);

  const never = await run({ land: [{ code: 20 }, { code: 20 }, { code: 20 }, { code: 20 }] });
  assert.equal(never.job.state, 'needs-owner', 'no author session to take it in this fake');
  assert.match(String(never.job.reason), /kept changing/);

  const back = await run({ land: [{ code: 20 }, { code: 20 }, { code: 20 }], returnToSession: [true] });
  assert.equal(back.job.state, 'failed');
  assert.match(String(back.job.reason), /^returned to the author session: .*kept changing/);
});

test('exit codes are checked against git both ways: 0 without the merge fails, a timeout after it landed is merged', async () => {
  const zero = await run({ ancestor: [false, false], land: [{ code: 0 }] });
  assert.equal(zero.job.state, 'failed');
  assert.match(String(zero.job.reason), /is not in main/);

  const late = await run({ ancestor: [false, true], land: [{ code: 124, output: 'timed out' }] });
  assert.equal(late.job.state, 'merged');
});

test('saves of one job that overlap all land, and the last one called is what stays on disk', async () => {
  // Measured 2026-10-05: the deadline's "failed" and the cut-off run's own
  // save of the same job shared one `<id>.json.<pid>.tmp`; the first rename
  // took it and the second failed with ENOENT -- "the merge worker stopped".
  const dir = await mkdtemp(join(tmpdir(), 'senka-mj-'));
  const store = new MergeJobStore(dir);
  const base = { id: 'race', state: 'queued' } as unknown as MergeJob;
  const writes = Array.from({ length: 40 }, (_, i) => store.save({ ...base, words: `write ${i}` } as MergeJob));
  await Promise.all(writes);
  const { jobs, unreadable } = await store.all();
  assert.deepEqual(unreadable, []);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.words, 'write 39');
  const left = (await readdir(dir)).filter((n) => n.endsWith('.tmp'));
  assert.deepEqual(left, [], 'no temp file is left behind');
});

test('a failed save rejects to its own caller, leaves no temp file, and the next save of that job still lands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mj-'));
  const store = new MergeJobStore(dir);
  const base = { id: 'blocked', state: 'queued' } as unknown as MergeJob;
  // A folder where the job's file goes: the temp file is written, the rename fails.
  await mkdir(join(dir, 'blocked.json'));
  await assert.rejects(store.save({ ...base, words: 'first' } as MergeJob));
  assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith('.tmp')), [], 'the failed save removed its temp file');
  await rm(join(dir, 'blocked.json'), { recursive: true });
  await store.save({ ...base, words: 'second' } as MergeJob);
  const { jobs } = await store.all();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0]!.words, 'second');
});

// The deadline in the tests below. 150 ms was shorter than the disk writes
// that come before the hang under the full suite on Windows (measured
// 2026-10-06): the deadline fired while the job was still 'checking', and the
// verdict's own save timed out. The job reaches its hang well inside this.
const DEADLINE_MS = 1000;

test('a deadline verdict whose save hangs is still shown, and the queue still moves on', async () => {
  class HangingFailedStore extends MergeJobStore {
    override save(job: MergeJob): Promise<void> {
      return job.state === 'failed' ? new Promise<void>(() => undefined) : super.save(job);
    }
  }
  const store = new HangingFailedStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const hung = fakes({ landHangs: true });
  const q = new MergeQueue(store, hung.deps, undefined, DEADLINE_MS);
  const a = await q.enqueue(REQ);
  const b = await q.enqueue({ ...REQ, branch: 'feat/y' });
  await q.idle('r');
  assert.equal(q.get(a.id)?.state, 'failed');
  assert.match(String(q.get(a.id)?.reason), /took longer than.*not saved to disk/);
  assert.equal(q.get(b.id)?.state, 'failed', 'the next job ran too');
});

test('a step save still in flight at the deadline cannot replace the shown verdict in memory', async () => {
  // Measured 2026-10-06 (the "save hangs" test, under load): the step's own
  // save of "checking" was in flight when the deadline tripped; the verdict's
  // save hung, so the verdict was only shown; then the step's save finished
  // and put() wrote "checking" over it -- the panel said "checking" forever.
  let releaseStep: () => void = () => undefined;
  const stepHeld = new Promise<void>((res) => (releaseStep = res));
  let stepSaved: Promise<void> | undefined;
  class Store extends MergeJobStore {
    override save(job: MergeJob): Promise<void> {
      if (job.state === 'failed') return new Promise<void>(() => undefined);
      if (job.state === 'checking' && stepSaved === undefined) return (stepSaved = stepHeld.then(() => super.save(job)));
      return super.save(job);
    }
  }
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const q = new MergeQueue(store, fakes({}).deps, undefined, 150);
  const a = await q.enqueue(REQ);
  await q.idle('r'); // the deadline tripped, the verdict was shown unsaved
  assert.equal(q.get(a.id)?.state, 'failed', 'the verdict is shown');
  releaseStep();
  await stepSaved;
  await new Promise((res) => setImmediate(res));
  assert.equal(q.get(a.id)?.state, 'failed', 'the cut-off step did not write over it');
});

test('a cut-off run that wakes while the deadline verdict is being saved cannot replace that verdict', async () => {
  // Every wait is on an event, never a fixed sleep: under load (five sessions
  // proving at once, measured 2026-10-06) "400 ms is past the deadline" and
  // "100 ms is enough for the save" were both false, 1 run in 2.
  let releaseVerdict: () => void = () => undefined;
  const verdictHeld = new Promise<void>((res) => (releaseVerdict = res));
  let verdictEntered: () => void = () => undefined;
  const entered = new Promise<void>((res) => (verdictEntered = res));
  let verdictSaved: Promise<void> | undefined;
  class HeldVerdictStore extends MergeJobStore {
    override save(job: MergeJob): Promise<void> {
      if (job.state !== 'failed') return super.save(job);
      verdictEntered();
      verdictSaved = verdictHeld.then(() => super.save(job));
      return verdictSaved;
    }
  }
  const dir = await mkdtemp(join(tmpdir(), 'senka-mj-'));
  const store = new HeldVerdictStore(dir);
  let answerLand: (r: { code: number; output: string }) => void = () => undefined;
  let trip: () => void = () => undefined;
  const { deps } = fakes({});
  // The landing step trips the deadline itself: the step is running when the
  // deadline trips, on any machine (a wall-clock budget ran out first under load).
  const lateDeps: MergeDeps = {
    ...deps,
    land: () => {
      const answer = new Promise<{ code: number; output: string }>((res) => (answerLand = res));
      trip();
      return answer;
    },
    deadlineTimer: (_ms, onTrip) => ((trip = onTrip), () => undefined),
  };
  const q = new MergeQueue(store, lateDeps, undefined, 2000);
  const a = await q.enqueue(REQ);
  await entered; // past the deadline, with the verdict's save still open: the step answers
  answerLand({ code: REFUSED, output: 'late answer' });
  releaseVerdict();
  await q.idle('r');
  await verdictSaved;
  assert.equal(q.get(a.id)?.state, 'failed', 'in memory the verdict stands');
  // The released verdict is written after idle() returns (its save timed out
  // first). A fixed 100 ms wait for that write failed under load on main too
  // (measured 2026-10-06), so read the disk until it settles, with a bound.
  let onDisk: string | undefined;
  for (let i = 0; i < 50; i++) {
    onDisk = (await store.all()).jobs.find((j) => j.id === a.id)?.state;
    if (onDisk === 'failed') break;
    await new Promise((res) => setTimeout(res, 100));
  }
  assert.equal(onDisk, 'failed', 'on disk the verdict stands');
});

test('a step that hangs is cut off by the deadline, and the queue moves on to the next job', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const hung = fakes({ landHangs: true });
  const q = new MergeQueue(store, hung.deps, undefined, DEADLINE_MS);
  const a = await q.enqueue(REQ);
  const b = await q.enqueue({ ...REQ, branch: 'feat/y' });
  await q.idle('r');
  assert.equal(q.get(a.id)?.state, 'failed');
  assert.match(String(q.get(a.id)?.reason), /took longer than/);
  assert.equal(q.get(b.id)?.state, 'failed', 'the next job ran too (and hung the same way)');
});

test('at the deadline the verdict comes from git: a merge that landed in its last minutes reads merged, not failed', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  // The deadline trips the moment the landing starts, and git says "in" from
  // then on: by what happened, not by the clock or by call order. Measured
  // 2026-10-06: under load a 150 ms (then 2 s) budget ran out before the run
  // reached land(), and a positional [false, true] then gave the deadline's
  // check the `false`.
  const hung = fakes({ landHangs: true });
  let landed = false;
  let trip: () => void = () => undefined;
  const deps: MergeDeps = {
    ...hung.deps,
    isAncestor: async () => landed,
    land: (j, b) => {
      landed = true;
      const hanging = hung.deps.land(j, b);
      trip();
      return hanging;
    },
    deadlineTimer: (_ms, onTrip) => ((trip = onTrip), () => undefined),
  };
  const q = new MergeQueue(store, deps, undefined, 2000);
  const a = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(q.get(a.id)?.state, 'merged', JSON.stringify(q.get(a.id)));
  assert.match(String(q.get(a.id)?.words), /found landed after/);
});

test('a job cut off at its deadline never lands afterwards, even when its step wakes up later', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps, calls } = fakes({ clean: [false] });
  let sawAbort = false;
  let entered = false;
  let trip: () => void = () => undefined;
  const slowResolve: MergeDeps['resolve'] = async (_j, n, signal) => {
    entered = true;
    calls.push(`resolve ${n}`);
    // The deadline trips now, while the step runs -- no budget to race.
    trip();
    // The model is still thinking at the deadline: wake up exactly WHEN it
    // trips, not after a fixed sleep. A sleep raced the deadline -- and the
    // deadline itself raced the disk writes before this step (TODO -196a).
    if (!signal.aborted) await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
    sawAbort = signal.aborted;
    return { ok: true, branch: 'feat/x--resolved-1', cleanup: async () => (calls.push('cleanup'), null) };
  };
  // The deadline starts BEFORE the state writes that precede this step. At
  // 300 ms a loaded disk (antivirus, five sessions) used up the whole budget
  // first, the step was never entered, and `sawAbort` stayed false -- 2 runs in
  // 3 on clean main, measured 2026-10-01. 3 s then failed too, 1 run in 12
  // with 51 node processes up (2026-10-06): no budget is safe, so the step
  // itself trips the deadline (deadlineTimer) and the order is fixed.
  const q = new MergeQueue(
    store,
    { ...deps, resolve: slowResolve, deadlineTimer: (_ms, onTrip) => ((trip = onTrip), () => undefined) },
    undefined,
    3000,
  );
  const j = await q.enqueue(REQ);
  await q.idle('r');
  await new Promise((r) => setTimeout(r, 300)); // let the woken step try to land
  assert.equal(entered, true, 'the step was reached before the deadline (else this test proves nothing)');
  assert.equal(q.get(j.id)?.state, 'failed');
  assert.equal(sawAbort, true, 'the step was told it is past the deadline');
  assert.ok(!calls.some((c) => c.startsWith('land')), `nothing landed: ${calls.join(', ')}`);
  assert.ok(calls.includes('cleanup'), 'and the copy was still removed');
});

test('two presses at the same instant are one job, even while the first is still being written to disk', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps } = fakes({ ancestor: [true] });
  const q = new MergeQueue(store, deps);
  const [a, b] = await Promise.all([q.enqueue(REQ), q.enqueue(REQ)]);
  assert.equal(a.id, b.id);
  await q.idle('r');
});

test('pressing Merge twice for one branch is one job; jobs of one repository run one at a time, in order', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps, calls } = fakes({ ancestor: [false, true, false, true] });
  const q = new MergeQueue(store, deps);
  const a = await q.enqueue(REQ);
  const again = await q.enqueue({ ...REQ, tip: 'newer' });
  const b = await q.enqueue({ ...REQ, branch: 'feat/y', tip: 'def' });
  assert.equal(again.id, a.id);
  await q.idle('r');
  assert.deepEqual(calls.filter((c) => c.startsWith('land')), ['land feat/x', 'land feat/y']);
  assert.equal(q.get(b.id)?.state, 'merged');
});

test('a job the disk would not take is not kept: the next press makes a real one', async () => {
  // Kept in memory as "queued" but never scheduled, it would answer every later
  // press as the running job -- and nothing would ever run.
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const realSave = store.save.bind(store);
  let fail = true;
  store.save = async (job: MergeJob) => {
    if (fail) throw new Error('EPERM: rename');
    return realSave(job);
  };
  const { deps } = fakes({ ancestor: [true] });
  const q = new MergeQueue(store, deps);
  await assert.rejects(q.enqueue(REQ), /EPERM/);
  assert.equal(q.list().length, 0, 'nothing left behind');
  fail = false;
  const j = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(q.get(j.id)?.state, 'already-merged');
});

test('a worker that throws leaves the job failed with the reason, never stuck running', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  const { deps } = fakes({});
  const q = new MergeQueue(store, { ...deps, isAncestor: async () => { throw new Error('git vanished'); } });
  const j = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(q.get(j.id)?.state, 'failed');
  assert.match(String(q.get(j.id)?.reason), /git vanished/);
});

test('after the restart a merge waited for, its live line ends with "the new code is live" -- once', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mj-'));
  const store = new MergeJobStore(dir);
  const base = { ...REQ, words: '', at: '2026-09-27T19:00:00Z', updatedAt: '2026-09-27T19:00:00Z', attempt: 0 };
  await store.save({ ...base, id: 'waited', state: 'merged', live: 'live folder moved a -> b; Senka restarts itself to load it as soon as nothing is running (restart pending)' });
  await store.save({ ...base, id: 'manual', state: 'merged', live: 'live folder moved a -> b; restart Senka to load the new server code (restart pending)' });
  await store.save({ ...base, id: 'other', state: 'merged', live: 'live folder already at b' });
  const { deps } = fakes({});
  const q = new MergeQueue(store, deps);
  await q.recover();
  assert.equal(await q.noteRestarted(new Date('2026-09-27T21:05:00')), 2);
  assert.match(String(q.get('waited')?.live), /— restarted 2026-09-27 21:05, the new code is live$/);
  assert.match(String(q.get('manual')?.live), /— restarted 2026-09-27 21:05, the new code is live$/);
  assert.equal(q.get('other')?.live, 'live folder already at b');
  assert.equal(await q.noteRestarted(new Date()), 0, 'said once');
});

test('after a restart a running job keeps only the deadline time it had left', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mj-'));
  const store = new MergeJobStore(dir);
  await store.save({
    ...REQ,
    id: 'resumed',
    state: 'merging',
    words: 'merging',
    at: '2026-09-27T19:58:00Z',
    updatedAt: '2026-09-27T19:58:00Z',
    startedAt: '2026-09-27T19:58:00Z',
    attempt: 0,
  });
  const { deps } = fakes({ ancestor: [true] });
  let budget = -1;
  const q = new MergeQueue(store, {
    ...deps,
    deadlineTimer: (ms) => {
      budget = ms;
      return () => undefined;
    },
  }, undefined, 3 * 60_000);
  await q.recover();
  await q.idle('r');
  assert.equal(budget, 60_000, 'the two minutes before restart count against the three-minute deadline');
  assert.equal(q.get('resumed')?.state, 'already-merged');
});

test('after a restart every leftover is removed BEFORE any job runs; finished jobs are kept as they are', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-mj-'));
  const store = new MergeJobStore(dir);
  const base = { ...REQ, words: '', at: '2026-09-27T19:00:00Z', updatedAt: '2026-09-27T19:00:00Z', attempt: 0 };
  await store.save({ ...base, id: 'done-1', state: 'merged' });
  await store.save({ ...base, id: 'half-1', state: 'resolving' });
  await store.save({ ...base, id: 'half-2', branch: 'feat/y', state: 'merging', at: '2026-09-27T19:01:00Z' });
  await writeFile(join(dir, 'broken.json'), '{ not json', 'utf8');

  const { deps, calls } = fakes({ ancestor: [true, true] });
  const q = new MergeQueue(store, deps);
  const r = await q.recover();
  await q.idle('r');
  assert.equal(r.resumed, 2);
  assert.equal(r.unreadable.length, 1, 'a file that does not parse is reported');
  assert.deepEqual(calls, ['leftovers', 'leftovers', 'isAncestor abc', 'isAncestor abc']);
  assert.equal(q.get('half-1')?.state, 'already-merged');
  assert.equal(q.get('done-1')?.state, 'merged');
  for (const j of q.list()) assert.ok(TERMINAL.has(j.state));
});

// ---- exit 30: the merged code is red (2026-10-06) ---------------------------
// The texts below are what mq.ps1 prints (merge-queue.ps1 Invoke-Merge), with the
// lines that FOLLOW the detail -- a reader that took the last lines got these.
const TAIL = "\n  development NIJE pomeren -- crveni kod nije objavljen.\n  Lock je pusten -- ostale grane nastavljaju; ova ceka popravku.\n  Spojeno stablo za pregled:  git worktree add --detach <put> refs/merge-queue/red/feat/x\n  Popravi granu pa:  ./scripts/merge-queue.ps1 merge -Branch feat/x";
const MQ_RED = "Provera integracije (proof + build) na spojenom stablu...\n\nINTEGRACIJA PADA (proof) -- 'feat/x' NIJE spojena.\n  proof.ps1 failed (exit 4) -- typecheck or tests red on the merged tree | palo: src/a.test.ts, src/b.test.tsx" + TAIL;
const MQ_CACHED = "\nPRESKACEM: 'feat/x' je vec pala integraciju na ISTIM ulazima (2026-10-06).\n  proof.ps1 failed (exit 4) -- typecheck or tests red on the merged tree | palo: src/a.test.ts\n  grana abc1234 + development def5678 -- isti par, isti ishod.";
const MQ_TRANSIENT = "\nINTEGRACIJA PADA (proof) -- 'feat/x' NIJE spojena.\n  proof visi: proof.ps1 prekinut posle 1200 s (transient) (od toga cekao na test-slot 300 s)" + TAIL;
const MQ_PROVISION = "\nINTEGRACIJA PADA (provision) -- 'feat/x' NIJE spojena.\n  npm ci failed (exit 1)" + TAIL;
const MQ_BUILD_AV = "\nINTEGRACIJA PADA (build) -- 'feat/x' NIJE spojena.\n  npm run build pukao sa 0xC0000005 DVAPUT (access violation, verovatno opterecenje masine, ne kod)" + TAIL;
const MQ_BUILD = "\nINTEGRACIJA PADA (build) -- 'feat/x' NIJE spojena.\n  npm run build failed (exit 1)" + TAIL;
// A commit subject that happens to say "(transient" must not make a red read as a hiccup.
const MQ_RED_NOISY = "  abc1234 fix: retry (transient) uploads\n" + MQ_RED;

test('readRed: reads mq\'s DETAIL line, so red code, a cached verdict, a hiccup and a failed install are told apart', () => {
  const red = readRed(MQ_RED);
  assert.equal(red.kind, 'code');
  assert.equal(red.phase, 'proof');
  assert.deepEqual(red.files, ['src/a.test.ts', 'src/b.test.tsx']);
  assert.match(red.detail, /^proof\.ps1 failed \(exit 4\)/);
  assert.equal(readRed(MQ_CACHED).kind, 'code');
  assert.deepEqual(readRed(MQ_CACHED).files, ['src/a.test.ts']);
  assert.equal(readRed(MQ_TRANSIENT).kind, 'transient');
  assert.equal(readRed(MQ_PROVISION).kind, 'infra');
  const noRoom = readRed(MQ_TRANSIENT.replace(/\(transient[^)]*\)/, '(no room)'));
  assert.equal(noRoom.kind, 'no-room', 'no place in the line is not a red and not a hiccup to repeat');
  assert.equal(readRed(MQ_BUILD_AV).kind, 'transient', 'an access violation is the machine (mq says so itself)');
  const build = readRed(MQ_BUILD);
  assert.equal(build.kind, 'code');
  assert.equal(build.phase, 'build');
  assert.equal(readRed(MQ_RED_NOISY).kind, 'code', '"(transient" outside the detail line is not read');
  assert.equal(readRed('something mq never prints').kind, 'infra', 'unknown output is never treated as red code to "fix"');
});

const HICCUPS = (out: string, n: number) => Array.from({ length: n }, () => ({ code: 30, output: out }));

test('a hiccup four times: the reason carries mq\'s own detail, not its trailing lock lines', async () => {
  const { job, calls } = await run({ land: HICCUPS(MQ_TRANSIENT, 4), fixRed: [] });
  assert.equal(job.state, 'failed');
  assert.match(job.reason ?? '', /machine hiccup 4 times\. mq: proof visi/);
  assert.equal(calls.filter((c) => c === 'sleep 60000').length, 2, 'from the second hiccup on the machine is let calm down');
});

test('two hiccups are no longer a stop: the job tries again and lands', async () => {
  const { job } = await run({ ancestor: [false, false, false, false, false, true], land: [...HICCUPS(MQ_TRANSIENT, 2), { code: 0 }], fixRed: [] });
  assert.equal(job.state, 'merged');
});

test('a worker-timeout hiccup that NAMES files is still a hiccup: twice is a failure, never a fixer run', async () => {
  const withFiles = "\nINTEGRACIJA PADA (proof) -- 'feat/x' NIJE spojena.\n  proof.ps1 failed (exit 4) -- typecheck or tests red on the merged tree (transient: vitest worker timeout dvaput, 0 palih testova) | palo: src/a.test.ts" + TAIL;
  const { job, calls } = await run({ land: HICCUPS(withFiles, 4), fixRed: [] });
  assert.equal(job.state, 'failed');
  assert.ok(!calls.some((c) => c.startsWith('fixRed')), calls.join(' / '));
});

test('mq\'s ALARM (merge reported, not provable, lock kept) goes to the owner as that', async () => {
  const alarm = "\nALARM: merge je prijavio uspeh, ali dokaz PADA.\n  Lock ZADRZAN.";
  const { job, calls } = await run({ land: [{ code: 30, output: alarm }], fixRed: [] });
  assert.equal(job.state, 'needs-owner');
  assert.match(job.reason ?? '', /holds the merge lock/);
  assert.ok(!calls.some((c) => c.startsWith('fixRed')));
});

test('a build that crashed on machine load is retried, never sent to a fixer', async () => {
  const { job, calls } = await run({ ancestor: [false, false, false, true], land: [{ code: 30, output: MQ_BUILD_AV }, { code: 0 }], fixRed: [] });
  assert.equal(job.state, 'merged');
  assert.ok(!calls.some((c) => c.startsWith('fixRed')));
});

test('a conflict-resolved copy that lands red is fixed ON that copy, and the copy goes only after', async () => {
  const { job, calls } = await run({
    clean: [false],
    ancestor: [false, false, false, true],
    land: [{ code: 30, output: MQ_RED }, { code: 0 }],
    fixRed: [],
  });
  assert.equal(job.state, 'merged', JSON.stringify(job));
  assert.ok(calls.includes('fixRed-from feat/x--resolved-1'), calls.join(' / '));
  assert.ok(calls.indexOf('cleanup 1') > calls.indexOf('fixRed-from feat/x--resolved-1'), 'the resolved copy outlives the start of the fix');
  assert.ok(calls.includes('land feat/x--fixed-11'));
});

test('red merged code is fixed on a copy, the copy lands, and the owner is never asked', async () => {
  const { job, calls } = await run({ ancestor: [false, false, false, true], land: [{ code: 30, output: MQ_RED }, { code: 0 }], fixRed: [] });
  assert.equal(job.state, 'merged', JSON.stringify(job));
  assert.ok(calls.includes('fixRed 11 code src/a.test.ts,src/b.test.tsx'), calls.join(' / '));
  assert.ok(calls.includes('land feat/x--fixed-11'), 'the fixed copy is what lands');
  assert.ok(calls.indexOf('cleanup 11') > calls.indexOf('land feat/x--fixed-11'), 'the copy folder goes after it landed');
});

test('a machine hiccup (transient) is tried once more with no fixer and no owner', async () => {
  const { job, calls } = await run({ ancestor: [false, false, false, true], land: [{ code: 30, output: MQ_TRANSIENT }, { code: 0 }], fixRed: [] });
  assert.equal(job.state, 'merged');
  assert.ok(!calls.some((c) => c.startsWith('fixRed')), 'a hiccup is not code to fix');
  assert.equal(calls.filter((c) => c === 'land feat/x').length, 2);
});

test('a busy lock file (exit 50) is tried again, twice at most', async () => {
  const BUSY = { code: 50, output: "INTERNA GRESKA: The process cannot access the file 'x\\owner.json' because it is being used by another process." };
  const ok = await run({ ancestor: [false, false, false, true], land: [BUSY, { code: 0 }], fixRed: [] });
  assert.equal(ok.job.state, 'merged');
  const bad = await run({ land: [BUSY, BUSY, BUSY], fixRed: [] });
  assert.equal(bad.job.state, 'failed');
  assert.equal(bad.calls.filter((c) => c === 'land feat/x').length, 3);
});

test('hiccups that never stop are a failure (the machine), not the owner\'s decision', async () => {
  const { job } = await run({ land: HICCUPS(MQ_TRANSIENT, 4), fixRed: [] });
  assert.equal(job.state, 'failed');
});

test('a fixed copy that is still red gets one more fix; after two the owner hears which tests fail', async () => {
  const { job, calls } = await run({
    land: [{ code: 30, output: MQ_RED }, { code: 30, output: MQ_RED }, { code: 30, output: MQ_RED }],
    fixRed: [],
  });
  assert.equal(job.state, 'needs-owner');
  assert.ok(calls.includes('fixRed 11 code src/a.test.ts,src/b.test.tsx') && calls.includes('fixRed 12 code src/a.test.ts,src/b.test.tsx'), calls.join(' / '));
  assert.ok(!calls.some((c) => c.startsWith('fixRed 13')), 'never a third round');
  assert.match(job.reason ?? '', /src\/a\.test\.ts/);
  assert.match(job.reason ?? '', /2 automatic fix attempt/);
});

test('the fixer saying the checks would undo the branch reaches the owner; a fixer outage is a failure', async () => {
  const owner = await run({ land: [{ code: 30, output: MQ_RED }], fixRed: [{ ok: false, infra: false, why: 'passing would mean dropping the new export', cleanup: async () => null }] });
  assert.equal(owner.job.state, 'needs-owner');
  assert.equal(owner.job.reason, 'passing would mean dropping the new export');
  const outage = await run({
    land: [{ code: 30, output: MQ_RED }],
    fixRed: [{
      ok: false,
      infra: true,
      why: 'the model did not change any file',
      cleanup: async () => null,
      fixerDiagnostics: { report: 'nothing to change', checksTail: 'FAIL src/a.test.ts' },
    }],
  });
  assert.equal(outage.job.state, 'failed');
  assert.equal(outage.job.reason, 'the model did not change any file');
  const saved = (await outage.store.all()).jobs.find((job) => job.id === outage.job.id);
  assert.deepEqual(saved?.fixerDiagnostics, { report: 'nothing to change', checksTail: 'FAIL src/a.test.ts' });
});

test('without a fixer on this machine, red code still reaches the owner as one plain sentence', async () => {
  const { job } = await run({ land: [{ code: 30, output: MQ_CACHED }] });
  assert.equal(job.state, 'needs-owner');
  assert.match(job.reason ?? '', /fails its proof \(src\/a\.test\.ts\); no automatic fixer/);
  assert.match(job.reason ?? '', /mq: proof\.ps1 failed \(exit 4\)/, 'mq\'s own reason is on the row');
});

test('a failed install (provision) is a failure, never sent to a fixer', async () => {
  const { job, calls } = await run({ land: [{ code: 30, output: MQ_PROVISION }], fixRed: [] });
  assert.equal(job.state, 'failed');
  assert.ok(!calls.some((c) => c.startsWith('fixRed')));
});

test('exit 30 for a merge that DID land (git says so) is merged, never "fixed"', async () => {
  const { job, calls } = await run({ ancestor: [false, true, true], land: [{ code: 30, output: MQ_RED }], fixRed: [] });
  assert.equal(job.state, 'merged');
  assert.ok(!calls.some((c) => c.startsWith('fixRed')));
});

// Job 22affe7b, 2026-10-11: ship/plan-handoff -> main went red on a flaky test,
// a fixer built ship/plan-handoff--resolved-22affe7b-11, and mq refused it with
// exit 40 -- a copy is never in development, so it can never go to main.
test('a promotion that goes red is run once more, and lands when the second run is green', async () => {
  const { job, calls } = await run({
    promotion: true,
    ancestor: [false, false, false, true],
    land: [{ code: 30, output: MQ_RED }, { code: 0 }],
    fixRed: [],
  });
  assert.equal(job.state, 'merged', JSON.stringify(job));
  assert.equal(job.landedAs, undefined, 'nothing landed under another name');
  // Forced: unforced, mq repeats its kept red verdict without running anything.
  assert.deepEqual(calls.filter((c) => c.startsWith('land ')), ['land feat/x', 'land feat/x force']);
  assert.ok(!calls.some((c) => c.startsWith('fixRed')), calls.join(' / '));
});

test('a promotion red twice stops for the owner, names the way through the integration branch, and never makes a copy', async () => {
  const { job, calls } = await run({
    promotion: true,
    ancestor: [false, false, false, false],
    land: [{ code: 30, output: MQ_RED }, { code: 30, output: MQ_RED }],
    fixRed: [],
  });
  assert.equal(job.state, 'needs-owner');
  assert.equal(job.landedAs, undefined);
  assert.deepEqual(job.files, ['src/a.test.ts', 'src/b.test.tsx']);
  assert.match(job.reason ?? '', /twice; it is not fixed on a copy -- main takes only what the integration branch already holds/);
  assert.match(job.reason ?? '', /mq: proof\.ps1 failed/);
  assert.deepEqual(calls.filter((c) => c.startsWith('land ')), ['land feat/x', 'land feat/x force'], 'the second red is a real second run');
  assert.ok(!calls.some((c) => c.startsWith('fixRed') || c.startsWith('resolve')), calls.join(' / '));
});

test('a promotion conflict goes back to its author session, not to the owner, when that session exists', async () => {
  const { job, calls } = await run({ promotion: true, ancestor: [false], clean: [false], returnToSession: [true] });
  assert.equal(job.state, 'failed');
  assert.match(job.reason ?? '', /^returned to the author session: .*conflicts with main/);
  assert.ok(calls.some((c) => c.startsWith('returnToSession ') && c.includes('submit_merge')), calls.join(' / '));
});

test('a promotion that would conflict stops for the owner instead of resolving on a copy', async () => {
  const { job, calls } = await run({ promotion: true, ancestor: [false], clean: [false] });
  assert.equal(job.state, 'needs-owner');
  assert.deepEqual(job.files, ['src/state.ts']);
  assert.match(job.reason ?? '', /conflicts with main in 1 file\(s\) \(src\/state\.ts\); a promotion is not resolved on a copy/);
  assert.ok(!calls.some((c) => c.startsWith('resolve') || c.startsWith('land ')), calls.join(' / '));
});

// 2026-11-07..08: 15 ship-its stopped on storyboard/outline.md, a copy main got
// from "ship only this" that development never got back.
test('a promotion blocked only by integration lagging production: production is merged back, then it ships once more', async () => {
  const seen: string[] = [];
  const { job, calls } = await run({
    promotion: true,
    ancestor: [false, true],
    clean: [false, true],
    heal: async () => ({ branch: 'ship/development-newtip1', tip: 'newtip1' }),
  }, (j) => seen.push(j.words));
  assert.equal(job.state, 'merged', JSON.stringify(job));
  assert.equal(job.landedAs, 'ship/development-newtip1');
  assert.deepEqual(calls, ['promotion', 'isAncestor abc', 'preCheck', 'heal', 'preCheck', 'land ship/development-newtip1', 'isAncestor abc', 'after']);
  assert.ok(seen.some((w) => /merging main back first, then shipping again/.test(w)), seen.join(' / '));
});

test('the backmerge runs inline, in the queue\'s own turn, before the ship lands -- and its later turn does nothing', async () => {
  const store = new MergeJobStore(await mkdtemp(join(tmpdir(), 'senka-mj-')));
  let q!: MergeQueue;
  let backmerge: MergeJob | undefined;
  const { deps, calls } = fakes({
    promotion: true,
    // ship: not in; backmerge: not in, then landed; ship: landed.
    ancestor: [false, false, true, true],
    clean: [false, true, true],
    heal: async (j, runNow) => {
      const bm = await q.enqueue({ ...REQ, branch: 'backmerge/main-0011aabb', target: 'development', title: `backmerge: ${j.target} → development` });
      backmerge = await runNow(bm.id);
      return backmerge?.state === 'merged' ? { branch: 'ship/development-newtip1', tip: 'newtip1' } : { why: 'no' };
    },
  });
  // The backmerge is not a promotion; the ship is.
  deps.promotion = async (j) => (calls.push('promotion'), j.target === 'main');
  q = new MergeQueue(store, deps);
  const ship = await q.enqueue(REQ);
  await q.idle('r');
  assert.equal(backmerge?.state, 'merged');
  assert.equal(q.get(ship.id)?.state, 'merged', JSON.stringify(q.get(ship.id)));
  const lands = calls.filter((c) => c.startsWith('land '));
  assert.deepEqual(lands, ['land backmerge/main-0011aabb', 'land ship/development-newtip1'], calls.join(' / '));
});

test('a promotion conflict that is real content stops as before, and the heal is asked once', async () => {
  const { job, calls } = await run({ promotion: true, ancestor: [false], clean: [false], heal: async () => null });
  assert.equal(job.state, 'needs-owner');
  assert.match(job.reason ?? '', /a promotion is not resolved on a copy/);
  assert.equal(calls.filter((c) => c === 'heal').length, 1);
  assert.ok(!calls.some((c) => c.startsWith('land ') || c.startsWith('resolve')), calls.join(' / '));
});

test('a promotion that still conflicts after the backmerge, or whose backmerge failed, stops and says so', async () => {
  const still = await run({ promotion: true, ancestor: [false], clean: [false, false], heal: async () => ({ branch: 'ship/development-newtip1', tip: 'newtip1' }) });
  assert.equal(still.job.state, 'needs-owner');
  assert.match(still.job.reason ?? '', /still conflicts after main was merged back into the integration branch/);
  assert.ok(!still.calls.some((c) => c.startsWith('land ')), still.calls.join(' / '));
  const failed = await run({ promotion: true, ancestor: [false], clean: [false], heal: async () => ({ why: 'the backmerge (job 1234) did not land: proof red' }) });
  assert.equal(failed.job.state, 'needs-owner');
  assert.match(failed.job.reason ?? '', /merging main back first did not work: the backmerge \(job 1234\) did not land: proof red/);
  const threw = await run({ promotion: true, ancestor: [false], clean: [false], heal: async () => Promise.reject(new Error('git gone')) });
  assert.equal(threw.job.state, 'needs-owner');
  assert.match(threw.job.reason ?? '', /the backmerge could not run: git gone/);
});

test('when git cannot say whether it is a promotion, it is treated as one: no copy is made', async () => {
  const { job, calls } = await run({ promotion: 'throws', ancestor: [false], clean: [false] });
  assert.equal(job.state, 'needs-owner');
  assert.match(job.reason ?? '', /stopped instead of fixing automatically, because whether main is the integration branch could not be read \(git did not answer\)/);
  assert.doesNotMatch(job.reason ?? '', /takes only what the integration branch already holds/, 'no way through the integration branch is claimed when it was never established');
  assert.ok(!calls.some((c) => c.startsWith('resolve')), calls.join(' / '));
});

test('a merge into the integration branch still goes to the fixer when red', async () => {
  const { job, calls } = await run({
    promotion: false,
    ancestor: [false, false, false, true],
    land: [{ code: 30, output: MQ_RED }, { code: 0 }],
    fixRed: [],
  });
  assert.equal(job.state, 'merged');
  assert.ok(calls.some((c) => c.startsWith('fixRed 11')), calls.join(' / '));
  assert.ok(!calls.some((c) => c.endsWith(' force')), 'only a promotion rerun forces');
});

test('a job that ran into problems and still landed keeps them, and its note says they were handled', async () => {
  const { job } = await run({ clean: [false], ancestor: [false, true] });
  assert.equal(job.state, 'merged');
  assert.ok((job.repairs ?? []).some((w) => /combining overlapping changes/.test(w)), String(job.repairs));
  assert.match(repairsSaid(job), /^ On the way: .*combining overlapping changes.* handled by Senka/);
  assert.equal(repairsSaid({}), '');
});

test('the repairs of a landed job end in the day log, not only in the session', async () => {
  const { writeJournal } = await import('./journal.ts');
  const { readFile: read } = await import('node:fs/promises');
  assert.equal(landedJournalEntry({ branch: 'b', target: 'development' }), null, 'nothing repaired, nothing logged');
  const entry = landedJournalEntry({ branch: 'wip/x', target: 'development', repairs: ['combining overlapping changes in 1 file'] });
  assert.ok(entry !== null);
  const vault = await mkdtemp(join(tmpdir(), 'repairs-vault-'));
  try {
    const now = new Date(2026, 10, 16, 12);
    const file = await writeJournal(entry, { vaultDir: vault, repoDir: null, branch: 'wip/x', sha: null, sessionId: 's-rep', turnId: 't-rep', measured: null, now });
    const text = await read(file, 'utf8');
    assert.match(text, /combining overlapping changes in 1 file/);
    assert.match(text, /wip\/x stigla u development/);
  } finally {
    await rm(vault, { recursive: true, force: true });
  }
});

test('the two-hour fuse names an undelivered ship once, and never a landed or ordinary merge', () => {
  const at = '2026-11-16T10:00:00.000Z';
  const base = { id: 's1', repo: 'r', root: 'r', where: 'r', sessionId: 'x', title: 't', tip: 'a', words: '', at, updatedAt: at, attempt: 0 } as const;
  const ship = { ...base, branch: 'ship/wip-x-abc', target: 'main', state: 'failed' as const };
  const landed = { ...ship, id: 's2', state: 'merged' as const };
  const dev = { ...base, id: 's3', branch: 'wip/x', target: 'development', state: 'failed' as const };
  const now = Date.parse(at) + SHIP_FUSE_MS;
  assert.deepEqual(overdueShips([ship, landed, dev], now, new Set()).map((j) => j.id), ['s1']);
  assert.deepEqual(overdueShips([ship], now - 1, new Set()), [], 'not before two hours');
  assert.deepEqual(overdueShips([ship], now, new Set(['s1'])), [], 'told once');
  assert.deepEqual(overdueShips([ship], now + 60 * 60_000, new Set()), [], 'an old ship read again after a restart is not rung');
});

test('the same stop in two sessions is a repeat; one session or a different cause is not', () => {
  const at = '2026-11-16T10:00:00.000Z';
  const base = { repo: 'r', root: 'r', where: 'r', title: 't', tip: 'a', words: '', at, updatedAt: at, attempt: 0, target: 'development', state: 'failed' as const };
  const a = { ...base, id: 'a', sessionId: 's1', branch: 'wip/one', reason: 'wip/one: proof timed out after 900 s' };
  const b = { ...base, id: 'b', sessionId: 's2', branch: 'wip/two', reason: 'wip/two: proof timed out after 900 s' };
  const sameSession = { ...b, id: 'c', sessionId: 's1' };
  const other = { ...b, id: 'd', reason: 'wip/two: conflict in src/x.ts' };
  assert.equal(repeatedStop([a, b], b)?.id, 'a');
  assert.equal(repeatedStop([a, sameSession], sameSession), null, 'one session stopping twice is its own work');
  assert.equal(repeatedStop([a, other], other), null);
  assert.equal(repeatedStop([a, { ...b, state: 'merged' as const }], { ...b, state: 'merged' as const }), null);
});

// Jobs b3459eb1 (Senka, 2026-11-21, dismissed the next morning) and c61d9529
// (Cellos, 2026-12-10) were read as "one cause in Senka's code": the only thing
// they shared was the generic sentence, 19 days and two repositories apart.
test('a stop the owner already dismissed, or one from weeks ago, is not a twin', () => {
  const base = { repo: 'r', root: 'r', where: 'r', title: 't', tip: 'a', words: '', attempt: 0, target: 'development', state: 'failed' as const };
  const why = 'returned to the author session: the merged code still fails its proof after two fix rounds';
  const old = { ...base, id: 'b3459eb1', sessionId: 's1', branch: 'feat/panel-polish', reason: why, at: '2026-11-21T23:36:39.972Z', updatedAt: '2026-11-22T00:51:24.915Z' };
  const now = { ...base, id: 'c61d9529', sessionId: 's2', branch: 'wip/session-104a8563', reason: why, at: '2026-12-10T14:36:48.296Z', updatedAt: '2026-12-10T15:13:46.419Z' };
  assert.equal(repeatedStop([old, now], now), null, 'nineteen days apart is not one cause');
  const recent = { ...old, updatedAt: '2026-12-10T09:00:00.000Z' };
  assert.equal(repeatedStop([recent, now], now)?.id, 'b3459eb1', 'the same stop the same week is still a repeat');
  assert.equal(repeatedStop([{ ...recent, dismissed: '2026-12-10T10:00:00.000Z' }, now], now), null, 'a stop the owner dismissed is closed');
});

test('a merge job rings the phone only when it lands; a repeated stop opens its permanent fix with no click', () => {
  const at = '2026-11-16T10:00:00.000Z';
  const base = { repo: 'r', root: 'r', where: 'r', title: 't', tip: 'a', words: '', at, updatedAt: at, attempt: 0, target: 'development' };
  const a = { ...base, id: 'a', sessionId: 's1', branch: 'wip/one', state: 'failed' as const, reason: 'wip/one: proof timed out after 900 s' };
  const b = { ...base, id: 'b', sessionId: 's2', branch: 'wip/two', state: 'needs-owner' as const, reason: 'wip/two: proof timed out after 900 s' };
  const landed = { ...base, id: 'l', sessionId: 's3', branch: 'wip/three', state: 'merged' as const };
  const run = (jobs: MergeJob[], job: MergeJob, o: { fresh?: boolean; permanentFixes?: boolean; seen?: Set<string> } = {}) => {
    const rang: string[] = [];
    const fixes: string[] = [];
    reactToMergeJob(jobs, job, { fresh: o.fresh ?? true, permanentFixes: o.permanentFixes ?? true, seen: o.seen ?? new Set() }, {
      ringLanded: (j) => rang.push(j.id),
      ringNoRoom: (j) => rang.push(`room:${j.id}`),
      openFix: (j, twin) => fixes.push(`${j.id}<-${twin.id}`),
    });
    return { rang, fixes };
  };
  assert.deepEqual(run([a], a).rang, [], 'failed never rings: Senka retries it');
  assert.deepEqual(run([b], b).rang, [], 'needs-owner never rings either: the two-hour fuse speaks');
  assert.deepEqual(run([landed], landed).rang, ['l'], 'done rings');
  const full = (id: string, sessionId: string) => ({ ...base, id, sessionId, branch: 'wip/x', state: 'failed' as const, reason: `${NO_ROOM_STOP}, so nothing was checked` });
  assert.deepEqual(run([full('r1', 's4'), full('r2', 's5')], full('r2', 's5')), { rang: ['room:r2'], fixes: [] }, 'no room for the checks rings, and is never a fault to fix in code');
  assert.deepEqual(run([a, b], b).fixes, ['b<-a'], 'the same stop in two sessions opens the fix, no click');
  assert.deepEqual(run([a, b], b, { permanentFixes: false }).fixes, [], 'a daemon not told to opens nothing');
  assert.deepEqual(run([a, b], b, { fresh: false }), { rang: [], fixes: [] }, 'a restart re-reading old jobs does nothing');
  const seen = new Set<string>();
  run([a, b], b, { seen });
  assert.deepEqual(run([a, b], b, { seen }).fixes, [], 'once per job');
});
