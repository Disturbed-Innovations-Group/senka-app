/**
 * Item 1: Senka does not stop half way.
 *   - a run that stops with plan steps open is sent back to the plan (twice at most, then said out loud);
 *   - a shell command that changed the folder counts as work, so the prose-ending gate sees it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runAgentLoop, MAX_PLAN_CONTINUES, type LoopEvent } from './agent-loop.ts';
import { workFingerprint } from './work-probe.ts';
import type { Provider, Turn, Message } from './providers.ts';

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `${name}${Math.random().toString(36).slice(2, 7)}`, name, input }],
  stop: 'tools',
});
const prose = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const plan = (states: readonly string[]): Turn =>
  call('plan', { steps: states.map((s, i) => ({ text: `step ${i + 1}`, state: s })) });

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

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-keep-'));
  const git = (...a: string[]): void => void execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(dir, 'a.txt'), 'x', 'utf8');
  git('add', 'a.txt');
  git('commit', '-q', '-m', 'init');
  return dir;
}

test('stopping with plan steps open is sent back to the plan, then ends LOUDLY after the cap', async () => {
  const events: LoopEvent[] = [];
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted([plan(['done', 'pending', 'pending']), prose('Korak 1 gotov. Sledeće je korak 2.')], seen),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    maxSteps: 20,
    onEvent: (e) => events.push(e),
  });

  assert.equal(out.status, 'done');
  assert.deepEqual(out.openSteps, ['step 2', 'step 3'], 'the outcome carries what was left, so "done" does not read as finished');
  const sentBack = events.filter((e) => e.toolName === 'stop-check' && /sent back to the plan/.test(e.detail));
  assert.equal(sentBack.length, MAX_PLAN_CONTINUES, 'sent back exactly up to the cap');
  assert.ok(events.some((e) => e.type === 'error' && /2 plan step\(s\) still open/.test(e.detail)), 'and then said, not swallowed');
  assert.ok(seen.some((ms) => ms.some((m) => m.role === 'user' && /Do the next open step NOW/.test(m.content))), 'the model was told what to do');
});

test('a finished plan ends normally -- nothing is pushed', async () => {
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([plan(['done', 'done']), prose('Sve gotovo.')]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.status, 'done');
  assert.equal(out.steps, 2);
  assert.equal(events.filter((e) => e.toolName === 'stop-check').length, 0);
});

test('`done` with steps open is sent back too', async () => {
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted([plan(['pending']), call('done', { report: 'done!' }), plan(['done']), call('done', { report: 'really done' })], seen),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
  });
  assert.equal(out.status, 'done');
  assert.equal(out.report, 'really done');
  assert.ok(seen.some((ms) => ms.some((m) => m.role === 'tool' && /^NOT DONE\./.test(m.content))));
});

test('plan mode: open steps ARE the proposal, and are never pushed', async () => {
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([plan(['pending', 'pending']), prose('Predlog: korak 1 pa korak 2.')]),
    ctx: { workDir: tmpdir(), scope: [], planOnly: true },
    system: 's',
    task: 'isplaniraj',
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.steps, 2);
  assert.equal(out.openSteps, undefined);
  assert.equal(events.filter((e) => e.toolName === 'stop-check' || e.type === 'error').length, 0);
});

test('the kill switch turns it off', async () => {
  const out = await runAgentLoop({
    provider: scripted([plan(['pending', 'pending']), prose('stao sam')]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    autoContinue: false,
  });
  assert.equal(out.status, 'done');
  assert.equal(out.steps, 2);
});

test('a shell command that CHANGES the folder counts as work: the promise check fires (TODO -151)', async () => {
  const dir = await repo();
  const events: LoopEvent[] = [];
  await runAgentLoop({
    provider: scripted([call('bash', { command: 'echo changed > a.txt' }), prose('Faza 1 gotova, javiću kad prođe.'), prose('Gotovo, provereno.')]),
    ctx: { workDir: dir, scope: [], autoApprove: true, commitGate: false },
    system: 's',
    task: 'do it',
    onEvent: (e) => events.push(e),
  });
  assert.ok(events.some((e) => e.toolName === 'stop-check' && /promised later work/.test(e.detail)), 'shell-only work is held to the gate');
});

test('a shell command that only LOOKS does not count: a question stays a question', async () => {
  const dir = await repo();
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([call('bash', { command: 'git status --short' }), prose('Sve je čisto; javiću ako nešto zatreba.')]),
    ctx: { workDir: dir, scope: [], autoApprove: true, commitGate: false },
    system: 's',
    task: 'kakvo je stanje?',
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.status, 'done');
  assert.equal(out.steps, 2);
  assert.equal(events.filter((e) => e.toolName === 'stop-check').length, 0);
});

test('a QUESTION with plan steps open is routed once, never pushed past (TODO -186)', async () => {
  // Before: "Do the next open step NOW" twice, so the worker went on past
  // its own question and decided for the owner.
  const events: LoopEvent[] = [];
  const seen: Message[][] = [];
  const q = 'Korak 1 gotov. Da li brišem staru tabelu ili je ostavljam?';
  const out = await runAgentLoop({
    provider: scripted([plan(['done', 'pending']), prose(q), prose(q)], seen),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    maxSteps: 20,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.report, q, 'the second time, the question reaches the owner');
  assert.equal(events.filter((e) => /sent back to the plan/.test(e.detail)).length, 0, 'no plain push past the question');
  assert.equal(events.filter((e) => /ended on a question with 1 plan step\(s\) open/.test(e.detail)).length, 1, 'routed exactly once');
  assert.ok(seen.some((ms) => ms.some((m) => m.role === 'user' && /call `ask_owner`/.test(m.content))), 'told to use the question card');
  assert.deepEqual(out.openSteps, ['step 2'], 'and the outcome says what is still open');
});

test('a plain stop with steps open is still pushed as before', async () => {
  const events: LoopEvent[] = [];
  await runAgentLoop({
    provider: scripted([plan(['pending', 'pending']), prose('Stao sam.')]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    maxSteps: 20,
    onEvent: (e) => events.push(e),
  });
  assert.equal(events.filter((e) => /sent back to the plan/.test(e.detail)).length, MAX_PLAN_CONTINUES);
  assert.equal(events.filter((e) => /ended on a question/.test(e.detail)).length, 0);
});

test('a step-capped answer is not pushed back to a plan it inherited and did not advance (session 7424775f)', async () => {
  // 2026-11-22: Loop carried an open plan (a blocked test run) into the owner's
  // light question "why can't you run it?". The worker answered at step 10; the
  // send-back pushed it to the blocked step three times and the 20-step cap
  // ended the turn "exhausted", the answer lost.
  const events: LoopEvent[] = [];
  const answer = 'Proba je stala jer Stvorio nije primio početni kadar.';
  const cycle: Turn[] = [
    call('plan', { steps: [{ id: 's1', text: 'pick frame', state: 'done' }, { id: 's2', text: 'run test', state: 'running' }] }),
    call('list', { path: '.' }),
    call('plan', { steps: [{ id: 's1', text: 'pick frame', state: 'done' }, { id: 's2', text: 'run test', state: 'pending', note: 'blocked' }] }),
    prose(answer),
  ];
  let i = 0;
  const out = await runAgentLoop({
    provider: { id: 'scripted', capabilities: ['shell', 'write'], send: async () => cycle[i++ % cycle.length]! },
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'zašto ne možeš da pokreneš probu?',
    loop: true,
    stepBudget: { limit: 20, used: 0 },
    inheritedPlan: { at: '2026-11-22T00:00:00Z', steps: [{ id: 's1', text: 'pick frame', state: 'done' }, { id: 's2', text: 'run test', state: 'pending' }] },
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.status, 'done', out.report);
  assert.equal(out.report, answer, 'the answer reaches the owner');
  assert.deepEqual(out.openSteps, ['run test'], 'and the outcome still says what is open');
  assert.equal(events.filter((e) => /sent back to the plan/.test(e.detail)).length, 0);
});

test('a step-capped turn that advanced its inherited plan is still sent back to it', async () => {
  const events: LoopEvent[] = [];
  await runAgentLoop({
    provider: scripted([call('plan', { steps: [{ id: 's1', text: 'a', state: 'done' }, { id: 's2', text: 'b', state: 'pending' }] }), prose('Stao sam.')]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'nastavi',
    stepBudget: { limit: 20, used: 0 },
    inheritedPlan: { at: '2026-11-22T00:00:00Z', steps: [{ id: 's1', text: 'a', state: 'pending' }, { id: 's2', text: 'b', state: 'pending' }] },
    onEvent: (e) => events.push(e),
  });
  assert.equal(events.filter((e) => /sent back to the plan/.test(e.detail)).length, MAX_PLAN_CONTINUES);
});

test('a last-step report with an open plan is kept and remains resumable (session 7f542762)', async () => {
  // The open plan sent a report at step 59 of 60 back to work and the report was lost.
  const events: LoopEvent[] = [];
  const answer = 'Nisam stigla: pregledala sam kod, izmena nije počela.';
  const out = await runAgentLoop({
    provider: scripted([plan(['running', 'pending']), call('list', { path: '.' }), call('done', { report: answer, evidence: 'working tree clean' })]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'uvedi sklapanje pod-sesija',
    stepBudget: { limit: 4, used: 0 },
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.report, answer, 'the answer reaches the owner');
  assert.equal(out.evidence, 'working tree clean');
  assert.equal(out.status, 'exhausted', 'the owner can resume in the next class');
  assert.equal(out.steps, 3, 'the report is kept as soon as it arrives');
  assert.deepEqual(out.openSteps, ['step 1', 'step 2'], 'and the outcome still says what is open');
  assert.equal(events.some((e) => e.type === 'done'), false);
  assert.equal(events.filter((e) => /sent back to the plan/.test(e.detail)).length, 0);
});

test('a done with budget to spare is still sent back to an open plan', async () => {
  const events: LoopEvent[] = [];
  await runAgentLoop({
    provider: scripted([plan(['running', 'pending']), call('done', { report: 'r' })]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 't',
    stepBudget: { limit: 20, used: 0 },
    onEvent: (e) => events.push(e),
  });
  assert.ok(events.some((e) => /sent back to the plan/.test(e.detail)));
});

test('the fingerprint sees an edit of an already-dirty file, and ignores nothing-changed', async () => {
  const dir = await repo();
  await writeFile(join(dir, 'a.txt'), 'first edit', 'utf8');
  const a = await workFingerprint(dir);
  assert.equal(await workFingerprint(dir), a, 'stable when nothing changed');
  await writeFile(join(dir, 'a.txt'), 'second edit, longer', 'utf8');
  assert.notEqual(await workFingerprint(dir), a, 'an already-dirty file edited again is still a change');
  assert.equal(await workFingerprint(await mkdtemp(join(tmpdir(), 'senka-norepo-'))), null, 'outside a repo: unknown, not "unchanged"');
});
