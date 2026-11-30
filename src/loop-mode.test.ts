/**
 * The Loop switch (owner, 2026-09-28): "when I give you a task, you run it,
 * test it, redo it, test it, until it is finished -- you do not report to me
 * in between. The only reason to stop is a question."
 *
 * Pinned here:
 *   - a run that keeps making progress is sent back past the ordinary budget;
 *   - a run that circles (sent back, changes nothing) is still let go, loudly;
 *   - a prose ending after edits gets a finish check, once per batch of work;
 *   - the proof runs even when the session's proof switch is off;
 *   - with Loop off, nothing of the above happens.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, MAX_PLAN_CONTINUES, LOOP_MAX_STALLS, type LoopEvent } from './agent-loop.ts';
import type { Provider, Turn, Message } from './providers.ts';
import { Store } from './state.ts';

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `${name}${Math.random().toString(36).slice(2, 7)}`, name, input }],
  stop: 'tools',
});
const prose = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const plan = (states: readonly string[]): Turn =>
  call('plan', { steps: states.map((s, i) => ({ text: `step ${i + 1}`, state: s })) });
const write = (path = 'a.txt'): Turn => call('write', { path, content: 'x' });

/** Plays the turns in order; the last one repeats. Records what it was sent. */
function scripted(turns: readonly Turn[], seen: Message[][] = []): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
}

async function repoWithProof(exitCode: number, prints = 'nothing'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-loop-'));
  await writeFile(join(dir, 'probe.js'), `console.log(${JSON.stringify(prints)});\nprocess.exit(${exitCode});\n`, 'utf8');
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'p', scripts: { proof: 'node probe.js' } }), 'utf8');
  return dir;
}

const pushes = (events: readonly LoopEvent[]): number => events.filter((e) => e.toolName === 'stop-check').length;

test('loop: a run that keeps finishing steps is sent back past the ordinary budget, to the end', async () => {
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([
      plan(['pending', 'pending', 'pending', 'pending']),
      prose('Počinjem.'),
      plan(['done', 'pending', 'pending', 'pending']),
      prose('Korak 1 gotov.'),
      plan(['done', 'done', 'pending', 'pending']),
      prose('Korak 2 gotov.'),
      plan(['done', 'done', 'done', 'pending']),
      prose('Korak 3 gotov.'),
      plan(['done', 'done', 'done', 'done']),
      prose('Sve gotovo.'),
    ]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    loop: true,
    maxSteps: 40,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.status, 'done');
  assert.equal(out.report, 'Sve gotovo.');
  assert.equal(out.openSteps, undefined, 'nothing left open');
  assert.ok(pushes(events) > MAX_PLAN_CONTINUES, `pushed ${pushes(events)} times, more than the ordinary ${MAX_PLAN_CONTINUES}`);
});

test('loop: a run that circles is still let go -- bounded, and said', async () => {
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([plan(['pending', 'pending']), prose('Stao sam.')]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    loop: true,
    maxSteps: 40,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.status, 'done');
  assert.deepEqual(out.openSteps, ['step 1', 'step 2'], 'what was left travels on the outcome');
  // The ordinary two, then one loop push, then LOOP_MAX_STALLS pushes with nothing new.
  assert.equal(pushes(events), MAX_PLAN_CONTINUES + 1 + LOOP_MAX_STALLS);
  assert.ok(events.some((e) => e.type === 'error' && /still open/.test(e.detail)), 'not quietly');
});

test('loop: a prose ending after edits is sent back once to check the work, then accepted', async () => {
  const dir = await repoWithProof(0);
  const seen: Message[][] = [];
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([write(), prose('Gotovo.'), prose('Provereno, sve radi.')], seen),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    loop: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.status, 'done');
  assert.equal(out.report, 'Provereno, sve radi.');
  assert.ok(seen.some((ms) => ms.some((m) => m.role === 'user' && m.content.startsWith('LOOP is on'))), 'the model was told to check against the task');
  assert.equal(events.filter((e) => /loop: stopped after changes/.test(e.detail)).length, 1, 'once for one batch of work');
  assert.equal(out.proof?.kind, 'pass', 'the proof ran although proveBeforeDone was not set');
});

test('loop: a prose QUESTION after edits is routed once (ask_owner or carry on), never answered for the owner', async () => {
  const dir = await repoWithProof(0);
  const events: LoopEvent[] = [];
  const seen: Message[][] = [];
  const q = 'Faza 1 gotova. Da li da obrišem staru kolonu ili je ostavim?';
  const out = await runAgentLoop({
    // The question repeats (the last turn repeats): under a loaded machine
    // the proof after it may time out and push once more, which must not
    // change what reaches the owner.
    provider: scripted([write(), prose(q), prose(q)], seen),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    loop: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.report, q, 'the second time, the question reaches the owner');
  assert.equal(events.filter((e) => /ended on a question in prose/.test(e.detail)).length, 1, 'routed exactly once');
  assert.equal(events.filter((e) => /loop: stopped after changes/.test(e.detail)).length, 0, 'no finish check over a question');
  assert.ok(seen.some((ms) => ms.some((m) => m.role === 'user' && /call `ask_owner`/.test(m.content) && /Never answer it yourself/.test(m.content))));
});

test('loop: new work after the check earns another check', async () => {
  const dir = await repoWithProof(0);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([write('a.txt'), prose('Gotovo.'), write('b.txt'), prose('Dodao b.'), prose('Sad je stvarno gotovo.')]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    loop: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.report, 'Sad je stvarno gotovo.');
  assert.equal(events.filter((e) => /loop: stopped after changes/.test(e.detail)).length, 2);
});

test('loop: a failing proof keeps the run working instead of ending it', async () => {
  const dir = await repoWithProof(1, 'TypeError: boom');
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted([write(), prose('Gotovo.'), prose('Gotovo.')], seen),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    loop: true,
    maxSteps: 12,
  });
  assert.notEqual(out.status, 'done');
  assert.ok(seen.some((ms) => ms.some((m) => m.role === 'user' && m.content.includes('TypeError: boom'))), 'the failure reached the model');
});

test('loop off: the same run ends at the first prose, as before', async () => {
  const dir = await repoWithProof(0);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([write(), prose('Gotovo.'), prose('never reached')]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'do it',
    loop: false,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.report, 'Gotovo.');
  assert.equal(pushes(events), 0);
  assert.equal(out.proof, undefined, 'no proof without the switch');
});

test('the switch is ON for a new session, and the last record that carries it decides', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-loop-state-'));
  const store = new Store(root);
  const id = await store.create('x', tmpdir(), []);
  assert.equal((await store.load(id))?.loop, true, 'on by default');
  await store.append(id, { t: 'mode', at: new Date().toISOString(), loop: false });
  await store.append(id, { t: 'mode', at: new Date().toISOString(), autoCommit: false });
  assert.equal((await store.load(id))?.loop, false, 'a record about another switch does not turn it back on');
});

test('loop: a question answered through `done`, with nothing written, runs no proof', async () => {
  const dir = await repoWithProof(1, 'would fail');
  const out = await runAgentLoop({
    provider: scripted([call('done', { report: 'Odgovor na pitanje.' })]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    task: 'šta radi ova funkcija?',
    loop: true,
  });
  assert.equal(out.status, 'done');
  assert.equal(out.proof, undefined, 'a conversation does not pay for a test run');
});

test('auto-commit commits on the worker that did the work, read from the stored log', async () => {
  // Stored, so a daemon restart between the answer and the commit still knows.
  const { lastWorker } = await import('./daemon.ts');
  const at = new Date().toISOString();
  assert.equal(
    lastWorker([
      { t: 'user', at, text: 'q' },
      { t: 'outcome', at, provider: 'deepseek', status: 'done', report: 'a' },
      { t: 'outcome', at, provider: 'auto-commit', status: 'auto-commit-skipped', report: 'x' },
    ]),
    'deepseek',
  );
  assert.equal(lastWorker([{ t: 'outcome', at, provider: '-', status: 'all_unavailable', report: '' }]), undefined, 'nobody finished: auto-routed');
});

test('loop: plan mode is never pushed', async () => {
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([plan(['pending', 'pending']), prose('Predlog.')]),
    ctx: { workDir: tmpdir(), scope: [], planOnly: true },
    system: 's',
    task: 'isplaniraj',
    loop: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.steps, 2);
  assert.equal(pushes(events), 0);
});

test('loop: a phase that writes no file but moves the running step is progress; without Loop it is not', async () => {
  const phases = (): Turn[] => {
    const t: Turn[] = [];
    for (let i = 0; i < 6; i++) t.push(plan(i % 2 === 0 ? ['running', 'pending'] : ['pending', 'running']), prose('Faza gotova.'));
    return t;
  };
  const run = async (loop: boolean): Promise<number> => {
    const events: LoopEvent[] = [];
    await runAgentLoop({
      provider: scripted(phases()),
      ctx: { workDir: tmpdir(), scope: [] },
      system: 's',
      task: 'do it',
      loop,
      maxSteps: 60,
      onEvent: (e) => events.push(e),
    });
    return pushes(events);
  };
  // A circling run is let go after MAX_PLAN_CONTINUES + 1 + LOOP_MAX_STALLS pushes (see above).
  assert.ok((await run(true)) > MAX_PLAN_CONTINUES + 1 + LOOP_MAX_STALLS, 'moving the step kept it going');
  assert.equal(await run(false), MAX_PLAN_CONTINUES, 'without Loop the ordinary budget applies');
});
