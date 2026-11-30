// A step list survives the work moving to another worker -- ANY worker to ANY
// other, inside a turn (router.ts) or in the fix turn after it (fix-it.ts).
//
// Measured 2026-10-11: GPT planned six steps, marked four done and failed;
// Claude took over, committed and answered "done" without calling `plan`. The
// panel showed "4 of 6 done" beside a done answer, and the open-step check
// never fired, because the new worker's loop started with no plan at all.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Router } from './router.ts';
import { ProviderFailure, type Provider, type Turn, type Message } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import type { LoopEvent } from './agent-loop.ts';
import { FIX_MARK, openPlanOf, openPlanOfLastTurn, planFix } from './fix-it.ts';
import { Store, type Record_ as SessionRecord } from './state.ts';
import { Daemon } from './daemon.ts';

async function workspace(): Promise<PolicyContext> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-plan-handoff-'));
  return { workDir: dir, scope: [] };
}

let n = 0;
const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${++n}`, name, input }],
  stop: 'tools',
});

const STEPS = [
  { id: 'a', text: 'find the field', state: 'done' },
  { id: 'b', text: 'cap it at 8 lines', state: 'running' },
  { id: 'c', text: 'commit the three files', state: 'pending' },
];

/** Plans, then fails as a provider -- the shape that triggers a handover. */
function plansThenFails(id: string, steps: readonly Record<string, unknown>[] = STEPS): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      i += 1;
      if (i === 1) return call('plan', { steps });
      throw new ProviderFailure({ kind: 'fatal', message: 'fell over' }, `${id}: fell over`);
    },
  };
}

/** Takes over: tries `done` at once, then -- once sent back -- finishes the list. */
function takesOver(id: string, seen: { firstTask: string; doneRefused: boolean }): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(messages: readonly Message[]): Promise<Turn> {
      i += 1;
      if (i === 1) {
        seen.firstTask = String(messages[messages.length - 1]?.content ?? '');
        return call('done', { report: 'all finished' });
      }
      if (i === 2) {
        const last = String(messages[messages.length - 1]?.content ?? '');
        seen.doneRefused = last.startsWith('NOT DONE');
        return call('plan', { steps: STEPS.map((s) => ({ ...s, state: 'done' })) });
      }
      return call('done', { report: 'all finished' });
    },
  };
}

for (const [from, to] of [
  ['gpt', 'claude'],
  ['claude', 'gemini'],
  ['deepseek', 'kimi'],
] as const) {
  test(`a handover ${from} -> ${to} carries the open plan: the new worker sees it, the panel redraws it, done is sent back`, async () => {
    const ctx = await workspace();
    const seen = { firstTask: '', doneRefused: false };
    const events: LoopEvent[] = [];
    const r = await new Router([plansThenFails(from), takesOver(to, seen)]).run({
      system: 'test',
      task: 'do the thing',
      ctx,
      prefer: from,
      pin: true,
      onEvent: (e) => events.push(e),
    });

    assert.equal(r.kind, 'completed');
    assert.equal(r.kind === 'completed' && r.outcome.status, 'done');
    assert.match(seen.firstTask, /PLAN TAKEN OVER/);
    assert.match(seen.firstTask, /\[a\] ✓ done -- find the field/, 'done steps are shown too, with ids, so a resend keeps them');
    assert.match(seen.firstTask, /\[c\] · pending -- commit the three files/);
    assert.equal(seen.doneRefused, true, `${to}'s done was sent back while the inherited steps were open`);

    const plans = events.filter((e) => e.type === 'plan');
    const inherited = plans.find((e) => e.provider === to && e.callId === undefined);
    assert.ok(inherited, `the list is redrawn under ${to} the moment it takes over`);
    assert.deepEqual(inherited.steps?.map((s) => s.state), ['done', 'running', 'pending']);
    const last = plans[plans.length - 1]!;
    assert.equal(last.provider, to);
    assert.deepEqual(last.steps?.map((s) => s.state), ['done', 'done', 'done'], 'the panel ends on the finished list');
    assert.equal(r.kind === 'completed' ? r.outcome.openSteps : 'x', undefined);
  });
}

test('a worker that takes over and never touches the plan ends with the steps named open, not as clean done', async () => {
  const ctx = await workspace();
  const stubborn: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return call('done', { report: 'committed' });
    },
  };
  const r = await new Router([plansThenFails('gpt'), stubborn]).run({ system: 'test', task: 'do the thing', ctx, prefer: 'gpt', pin: true });
  assert.equal(r.kind, 'completed');
  assert.deepEqual(r.kind === 'completed' ? r.outcome.openSteps : null, ['cap it at 8 lines', 'commit the three files']);
});

test('a finished plan is not handed on: there is nothing left to take over', async () => {
  const ctx = await workspace();
  let firstTask = '';
  const events: LoopEvent[] = [];
  const next: Provider = {
    id: 'gemini',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      firstTask = String(messages[messages.length - 1]?.content ?? '');
      return call('done', { report: 'ok' });
    },
  };
  const allDone = STEPS.map((s) => ({ ...s, state: 'done' }));
  const r = await new Router([plansThenFails('gpt', allDone), next]).run({
    system: 'test',
    task: 'do the thing',
    ctx,
    prefer: 'gpt',
    pin: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(r.kind === 'completed' && r.outcome.status, 'done');
  assert.doesNotMatch(firstTask, /PLAN TAKEN OVER/);
  assert.equal(events.filter((e) => e.type === 'plan' && e.provider === 'gemini').length, 0);
});

test('a plan handed in from before the turn (a fix) is the first worker\'s to finish', async () => {
  const ctx = await workspace();
  const seen = { firstTask: '', doneRefused: false };
  const r = await new Router([takesOver('claude', seen)]).run({
    system: 'test',
    task: 'fix brief',
    ctx,
    inheritedPlan: { steps: STEPS as never, at: '2026-10-11T00:00:00.000Z' },
  });
  assert.equal(r.kind === 'completed' && r.outcome.status, 'done');
  assert.match(seen.firstTask, /PLAN TAKEN OVER/);
  assert.equal(seen.doneRefused, true);
});

test('"Popravi ga" through a real daemon: the fixer takes over the failed turn\'s list and the log shows it finished under the fixer', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-plan-fix-'));
  let firstTask = '';
  let calls = 0;
  const gemini: Provider = {
    id: 'gemini',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new Error('gemini must not be asked: it is the one that failed');
    },
  };
  const claude: Provider = {
    id: 'claude',
    capabilities: [],
    async send(messages): Promise<Turn> {
      calls += 1;
      if (calls === 1) {
        firstTask = String(messages[messages.length - 1]?.content ?? '');
        return call('plan', { steps: STEPS.map((s) => ({ ...s, state: 'done' })) });
      }
      return { text: 'finished', toolCalls: [], stop: 'end' };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [gemini, claude], system: 'test system' });
  const { port, close } = await daemon.start();
  try {
    const store = new Store(stateRoot);
    // Outside any repository: a finished turn there starts no auto-commit.
    const id = await store.create('fix', await mkdtemp(join(tmpdir(), 'senka-plan-fix-work-')), []);
    await store.append(id, { t: 'user', at: at(1), text: 'cap the composer' });
    await store.append(id, { t: 'plan', at: at(2), provider: 'gemini', steps: STEPS } as never);
    await store.append(id, { t: 'outcome', at: at(3), provider: 'gemini', status: 'failed', report: 'Ended by the stall check: x' });

    const r = await fetch(`http://127.0.0.1:${port}/api/session/${id}/fix`, { method: 'POST', body: JSON.stringify({ prefer: 'claude', attempt: 1 }) });
    assert.equal(r.status, 200);
    assert.match(firstTask, /PLAN TAKEN OVER/, 'the fixer was handed the list');
    assert.match(firstTask, /\[c\] · pending -- commit the three files/);

    const plans = ((await store.load(id))?.records ?? []).filter((x) => x.t === 'plan') as unknown as { provider: string; steps: readonly { state: string }[] }[];
    assert.ok(plans.length >= 3, 'the original, the redraw under the fixer, and the fixer\'s own update');
    assert.equal(plans[1]!.provider, 'claude', 'redrawn under the fixer the moment it took over');
    assert.deepEqual(plans[1]!.steps.map((s) => s.state), ['done', 'running', 'pending']);
    assert.deepEqual(plans[plans.length - 1]!.steps.map((s) => s.state), ['done', 'done', 'done'], 'and the panel ends on the finished list');
  } finally {
    await close();
  }
});

// --- fix-it: which list a fix turn takes over ---

const at = (i: number): string => `2026-10-11T10:00:${String(i).padStart(2, '0')}.000Z`;
const planRec = (i: number, states: readonly string[]): SessionRecord =>
  ({ t: 'plan', at: at(i), provider: 'gpt', steps: states.map((state, k) => ({ id: `s${k + 1}`, text: `step ${k + 1}`, state })) }) as SessionRecord;
const user = (i: number, text: string): SessionRecord => ({ t: 'user', at: at(i), text }) as SessionRecord;
const failed = (i: number): SessionRecord => ({ t: 'outcome', at: at(i), provider: 'gpt', status: 'failed', report: 'fell over' }) as SessionRecord;

test('a fix takes over the failed turn\'s newest list when it has open steps', () => {
  const records = [user(1, 'task'), planRec(2, ['pending', 'pending']), planRec(3, ['done', 'running']), failed(4)];
  assert.deepEqual(openPlanOf(records, 3)?.steps.map((s) => s.state), ['done', 'running']);
  assert.deepEqual(openPlanOfLastTurn(records)?.steps.map((s) => s.state), ['done', 'running']);
  assert.equal(openPlanOfLastTurn([...records, user(5, 'next message')]), null, 'not once a newer message is under way');
});

test('a message typed while the turn ran does not hide its list from the fix', () => {
  const midTurn = { t: 'user', at: at(3), text: 'jel radiš?', midTurn: true } as SessionRecord;
  const records = [user(1, 'task'), planRec(2, ['done', 'running']), midTurn, failed(4)];
  assert.deepEqual(openPlanOf(records, 3)?.steps.map((s) => s.state), ['done', 'running']);
});

test('a fix that failed before any worker ran does not lose the list for the next fix', () => {
  const records = [user(1, 'task'), planRec(2, ['done', 'pending']), failed(3), user(4, `${FIX_MARK} · attempt 1/2]\nbrief`), failed(5)];
  assert.deepEqual(openPlanOf(records, 4)?.steps.map((s) => s.state), ['done', 'pending']);
});

test('a truncated plan record is passed over, never thrown out of the fix button', () => {
  const broken = { t: 'plan', at: at(3), provider: 'gpt' } as unknown as SessionRecord;
  const nulls = { t: 'plan', at: at(4), provider: 'gpt', steps: [null] } as unknown as SessionRecord;
  const records = [user(1, 'task'), planRec(2, ['done', 'pending']), broken, nulls, failed(5)];
  assert.deepEqual(openPlanOf(records, 4)?.steps.map((s) => s.state), ['done', 'pending']);
  assert.doesNotThrow(() => planFix(records, ['claude']));
});

test('a worker that resends the taken-over list without some of its steps is refused', async () => {
  const ctx = await workspace();
  let refusal = '';
  let i = 0;
  const shortens: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      i += 1;
      if (i === 1) return call('plan', { steps: [{ id: 'c', text: 'commit the three files', state: 'done' }] });
      if (i === 2) {
        refusal = String(messages[messages.length - 1]?.content ?? '');
        return call('plan', { steps: STEPS.map((s) => ({ ...s, state: 'done' })) });
      }
      return call('done', { report: 'ok' });
    },
  };
  const events: LoopEvent[] = [];
  await new Router([shortens]).run({
    system: 'test',
    task: 'fix brief',
    ctx,
    inheritedPlan: { steps: STEPS as never, at: at(0) },
    onEvent: (e) => events.push(e),
  });
  assert.match(refusal, /leaves out: \[a\] find the field; \[b\] cap it at 8 lines/);
  assert.equal(events.some((e) => e.type === 'plan' && e.steps?.length === 1), false, 'the short list never reached the panel');
});

test('plan mode takes no list over: its steps are a proposal, not work to finish', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-plan-handoff-'));
  let firstTask = '';
  const p: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      firstTask = String(messages[messages.length - 1]?.content ?? '');
      return { text: 'the plan', toolCalls: [], stop: 'end' };
    },
  };
  await new Router([p]).run({ system: 'test', task: 'plan it', ctx: { workDir: dir, scope: [], planOnly: true }, inheritedPlan: { steps: STEPS as never, at: at(0) } });
  assert.doesNotMatch(firstTask, /PLAN TAKEN OVER/);
});

test('a fix never takes a list from an EARLIER turn, nor a finished one', () => {
  const earlier = [user(1, 'old task'), planRec(2, ['pending']), user(3, 'new task'), failed(4)];
  assert.equal(openPlanOf(earlier, 3), null);
  assert.equal(openPlanOfLastTurn(earlier), null);
  const finished = [user(1, 'task'), planRec(2, ['done', 'done']), failed(3)];
  assert.equal(openPlanOf(finished, 2), null);
});

// --- an open list carries into the owner's next message only while Loop is on ---

for (const loop of [true, false]) {
  test(`a plain "nastavi" ${loop ? 'takes the last open list over (Loop on)' : 'starts without it (Loop off)'}`, async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-plan-next-'));
    let firstTask = '';
    const claude: Provider = {
      id: 'claude',
      capabilities: [],
      async send(messages): Promise<Turn> {
        firstTask ||= String(messages[messages.length - 1]?.content ?? '');
        return { text: 'finished', toolCalls: [], stop: 'end' };
      },
    };
    const daemon = new Daemon({ port: 0, stateRoot, providers: [claude], system: 'test system' });
    const { close } = await daemon.start();
    try {
      const store = new Store(stateRoot);
      const id = await store.create('next', await mkdtemp(join(tmpdir(), 'senka-plan-next-work-')), []);
      if (!loop) await store.append(id, { t: 'mode', at: at(0), loop: false });
      await store.append(id, { t: 'user', at: at(1), text: 'phase 1' });
      await store.append(id, { t: 'plan', at: at(2), provider: 'claude', steps: STEPS } as never);
      await store.append(id, { t: 'outcome', at: at(3), provider: 'claude', status: 'done', report: 'phase 1 done' });
      await daemon.send(id, 'nastavi');
      assert.equal(/PLAN TAKEN OVER/.test(firstTask), loop);
    } finally {
      await close();
    }
  });
}
