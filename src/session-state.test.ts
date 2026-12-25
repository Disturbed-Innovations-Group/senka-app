import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionState, endsWithQuestion, awaitsOwner, stopKind, isTurnNote } from './session-state.ts';
import { Store } from './state.ts';

const out = (status: string, report = 'ok') => ({ status, report });

test('running beats everything the log says', () => {
  assert.deepEqual(sessionState({ running: true, heldProposal: true, last: out('failed') }), { state: 'running' });
});

test('a held proposal wants attention, as a review', () => {
  assert.deepEqual(sessionState({ running: false, heldProposal: true, last: out('review') }), {
    state: 'attention',
    why: 'review',
  });
});

test('a finished session whose merge stopped wants attention, not "done"', () => {
  // Measured 2026-10-10: "Klikabilni planovi" read done while its merge had failed twice.
  assert.deepEqual(sessionState({ running: false, heldProposal: false, last: out('merge-failed') }), { state: 'attention', why: 'merge' });
  assert.deepEqual(sessionState({ running: false, heldProposal: false, last: out('merge-landed') }), { state: 'done' });
});

test('a review whose proposal is gone waits on nobody', () => {
  assert.deepEqual(sessionState({ running: false, heldProposal: false, last: out('review') }), { state: 'idle' });
});

test('blocked and failed want attention, and say which', () => {
  assert.deepEqual(sessionState({ running: false, heldProposal: false, last: out('blocked') }), {
    state: 'attention',
    why: 'approval',
  });
  assert.deepEqual(sessionState({ running: false, heldProposal: false, last: out('failed') }), {
    state: 'attention',
    why: 'failed',
  });
  assert.deepEqual(sessionState({ running: false, heldProposal: false, last: out('production-unconfirmed') }), {
    state: 'attention',
    why: 'failed',
  });
});

test('work the supervisor would not accept wants attention, and says why', () => {
  assert.deepEqual(sessionState({ running: false, heldProposal: false, last: out('rejected') }), {
    state: 'attention',
    why: 'supervisor',
  });
});

test('stopped and interrupted are paused; exhausted is its own state', () => {
  for (const s of ['stopped', 'interrupted']) {
    assert.equal(sessionState({ running: false, heldProposal: false, last: out(s) }).state, 'paused', s);
  }
  assert.equal(sessionState({ running: false, heldProposal: false, last: out('exhausted') }).state, 'exhausted');
});

test('done with a closing question is a question; plain done is done; no turn is idle', () => {
  assert.equal(sessionState({ running: false, heldProposal: false, last: out('done', 'Da nastavim?') }).state, 'question');
  assert.equal(sessionState({ running: false, heldProposal: false, last: out('done', 'Gotovo.') }).state, 'done');
  assert.equal(sessionState({ running: false, heldProposal: false, last: null }).state, 'idle');
});

test('done with open plan steps is done-open, even without a closing question', () => {
  const last = { status: 'done', report: 'Gotovo.', openSteps: ['step 2'] };
  assert.equal(sessionState({ running: false, heldProposal: false, last }).state, 'done-open');
});

test('a closing question wins over open plan steps -- the owner is asked first', () => {
  const last = { status: 'done', report: 'Da nastavim?', openSteps: ['step 2'] };
  assert.equal(sessionState({ running: false, heldProposal: false, last }).state, 'question');
});

test('endsWithQuestion reads only the last line, past markdown and the compass', () => {
  assert.equal(endsWithQuestion('**Da nastavim?**'), true);
  assert.equal(endsWithQuestion('Which one do you want? \n'), true);
  assert.equal(endsWithQuestion('Should I? I did it anyway.\nDone.'), false);
  assert.equal(
    endsWithQuestion('Hoćeš li da merge-ujem?\n\n📍 GDE SI: grana x\n➡️ SLEDEĆE: merge\n🔓 OTVORENO: ništa\n👥 RADILI: Claude (sve)'),
    true,
  );
  assert.equal(endsWithQuestion(''), false);
});

test('Store.list carries the last outcome, and drops it once a newer turn began', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-state-'));
  try {
    await mkdir(join(root, 'sessions'), { recursive: true });
    const head = { t: 'session', at: '2026-09-24T10:00:00.000Z', id: 'a', title: 'A', workDir: '.', scope: [] };
    const lines = (recs: object[]) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
    await writeFile(
      join(root, 'sessions', 'a.jsonl'),
      lines([
        head,
        { t: 'user', at: '2026-09-24T10:00:01.000Z', text: 'hi' },
        { t: 'outcome', at: '2026-09-24T10:00:02.000Z', provider: 'x', status: 'done', report: 'Which?' },
      ]),
    );
    await writeFile(
      join(root, 'sessions', 'b.jsonl'),
      lines([
        { ...head, id: 'b', at: '2026-09-24T09:00:00.000Z' },
        { t: 'user', at: '2026-09-24T10:00:01.000Z', text: 'hi' },
        { t: 'outcome', at: '2026-09-24T10:00:02.000Z', provider: 'x', status: 'failed', report: 'no' },
        { t: 'user', at: '2026-09-24T10:00:03.000Z', text: 'again' },
      ]),
    );
    const list = await new Store(root).list();
    assert.deepEqual(list.find((r) => r.id === 'a')?.lastOutcome, { status: 'done', report: 'Which?', at: '2026-09-24T10:00:02.000Z' });
    assert.equal(list.find((r) => r.id === 'b')?.lastOutcome, undefined);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a note written after the turn never replaces how the turn ended (the approval the rail lost)', async () => {
  // Measured 2026-11-19 on the live log: 86 of 261 turns stopped for approval were
  // followed by `auto-commit-skipped`, which read as the state -- an idle ring, no Approve.
  const root = await mkdtemp(join(tmpdir(), 'senka-state-'));
  try {
    await mkdir(join(root, 'sessions'), { recursive: true });
    const at = '2026-11-19T10:00:00.000Z';
    const lines = (recs: object[]) => recs.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const session = (id: string, tail: object[]) =>
      writeFile(join(root, 'sessions', `${id}.jsonl`), lines([{ t: 'session', at, id, title: id, workDir: '.', scope: [] }, { t: 'user', at, text: 'go' }, ...tail]));
    const outcome = (status: string, more: object = {}) => ({ t: 'outcome', at, provider: 'x', status, report: 'r', ...more });
    await session('blocked', [outcome('blocked'), outcome('auto-commit-skipped')]);
    await session('failed', [outcome('failed'), outcome('auto-commit-skipped'), outcome('auto-merge-skipped')]);
    await session('unfixed', [outcome('done'), outcome('fix-skipped')]);
    await session('plan', [{ t: 'mode', at, planOnly: true }, outcome('done', { plan: '1. step' })]);
    await session('planned', [{ t: 'mode', at, planOnly: true }, outcome('done', { plan: '1. step' }), { t: 'mode', at, planOnly: false }]);
    const list = await new Store(root).list();
    const read = (id: string) => {
      const last = list.find((r) => r.id === id)?.lastOutcome ?? null;
      const st = sessionState({ running: false, heldProposal: false, last });
      return { ...st, stop: stopKind(st, last) };
    };
    assert.deepEqual(read('blocked'), { state: 'attention', why: 'approval', stop: 'approval' });
    assert.deepEqual(read('failed'), { state: 'attention', why: 'failed', stop: 'failed' });
    assert.deepEqual(read('unfixed'), { state: 'attention', why: 'fix-skipped', stop: 'fix-skipped' }, 'fix-skipped is an ending of its own, not a note');
    assert.deepEqual(read('plan'), { state: 'done', stop: 'plan' }, 'a plan in plan mode waits for the OK');
    assert.deepEqual(read('planned'), { state: 'done', stop: undefined }, 'plan mode left: nothing waits');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('every way work stops has one word, and work that goes on has none', () => {
  const stop = (status: string | null, running = false) => {
    const last = status === null ? null : out(status, 'Gotovo.');
    const st = sessionState({ running, heldProposal: false, last });
    return stopKind(st, last);
  };
  assert.deepEqual(
    ['blocked', 'failed', 'all_unavailable', 'no_eligible_worker', 'rejected', 'fix-skipped', 'merge-failed', 'production-unconfirmed', 'exhausted', 'stopped', 'interrupted'].map((s) => stop(s)),
    ['approval', 'failed', 'no-worker', 'no-worker', 'supervisor', 'fix-skipped', 'merge', 'production', 'exhausted', 'stopped', 'interrupted'],
  );
  assert.equal(stopKind(sessionState({ running: false, heldProposal: true, last: out('review') }), out('review')), 'review');
  assert.equal(stopKind(sessionState({ running: false, heldProposal: false, last: out('done', 'Da nastavim?') }), out('done', 'Da nastavim?')), 'question');
  // Nothing waits: finished, landed, never started -- and a turn that runs again clears any stop.
  for (const s of ['done', 'merge-landed', null]) assert.equal(stop(s), undefined, String(s));
  for (const s of ['blocked', 'failed', 'all_unavailable']) assert.equal(stop(s, true), undefined, `${s}, running again`);
  assert.equal(isTurnNote('auto-commit-skipped') && isTurnNote('auto-merge-skipped') && !isTurnNote('fix-skipped') && !isTurnNote('blocked'), true);
});

test('a last line that says it waits for the owner counts as waiting, without a question mark', () => {
  assert.equal(awaitsOwner('Lista je gore.\n\nČekam tvoju odluku: reci go i krećem redom.'), true);
  assert.equal(awaitsOwner('Gotovo, sve je spojeno.'), false);
});
