/**
 * Scatter's planner: "uradi to-do 20" has to become twenty tasks, and nothing
 * that is not a task may become one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lastAnswer, parseTasks, planScatter, MAX_SCATTER_TASKS } from './scatter-plan.ts';
import type { Record_ } from './state.ts';
import type { Provider, Turn, RequestedTool } from './providers.ts';

test('a bare JSON array is the task list', () => {
  assert.deepEqual(parseTasks('["fix the parser", "  add tests  "]'), { ok: true, tasks: ['fix the parser', 'add tests'] });
});

test('a ```json fence around the array is accepted', () => {
  const r = parseTasks('Here you go:\n```json\n["a", "b"]\n```\n');
  assert.deepEqual(r, { ok: true, tasks: ['a', 'b'] });
});

test('prose is refused, never read as tasks', () => {
  // The supervisor's point: "Here are the tasks:" read as a task is a full
  // agent run in a worktree for a sentence.
  const r = parseTasks('Here are the tasks:\n- fix the parser\n- add tests');
  assert.equal(r.ok, false);
});

test('broken JSON, non-strings and an empty list are each refused with a reason', () => {
  assert.match((parseTasks('["a", ') as { why: string }).why, /JSON array|not valid JSON/);
  assert.match((parseTasks('["a", 3]') as { why: string }).why, /task 2/);
  assert.match((parseTasks('[]') as { why: string }).why, /empty/);
  assert.match((parseTasks('["", "  "]') as { why: string }).why, /empty/);
});

test('more than the cap is refused, not trimmed', () => {
  const many = JSON.stringify(Array.from({ length: MAX_SCATTER_TASKS + 1 }, (_, i) => `t${i}`));
  const r = parseTasks(many);
  assert.equal(r.ok, false);
  assert.match((r as { why: string }).why, new RegExp(`${MAX_SCATTER_TASKS + 1} tasks`));
});

/** A planner double: scripted turns, recording what the loop hands back. */
function scripted(turns: Turn[], seen: string[] = []): Provider {
  let i = 0;
  return {
    id: 'planner',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') seen.push(last.content);
      const t = turns[i++];
      if (t === undefined) throw new Error('planner double ran out of turns');
      return t;
    },
  };
}

const call = (id: string, name: string, input: Record<string, unknown>): RequestedTool => ({ id, name, input });

test('the planner reads the TODO list and returns its tasks; it cannot change the list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-plan-'));
  const seen: string[] = [];
  const ops: unknown[] = [];
  const r = await planScatter({
    instruction: 'uradi to-do 2',
    provider: scripted(
      [
        { text: '', toolCalls: [call('1', 'todo', { op: 'close', number: 7 })], stop: 'tools' },
        { text: '', toolCalls: [call('2', 'todo', { op: 'list' })], stop: 'tools' },
        { text: '["-7. fix A in a.ts", "-9. fix B in b.ts"]', toolCalls: [], stop: 'end' },
      ],
      seen,
    ),
    ctx: { workDir: dir, scope: [] },
    system: 's',
    todo: async (input) => {
      ops.push(input['op']);
      return { ok: true, text: '2 open entries:\n- -7. fix A\n- -9. fix B' };
    },
  });

  assert.equal(r.ok, true);
  assert.deepEqual(r.ok ? r.tasks : [], ['-7. fix A in a.ts', '-9. fix B in b.ts']);
  assert.ok(r.usage !== undefined, 'what the planner spent comes back, for the ledger');
  assert.deepEqual(ops, ['list'], 'only the list reached the real tool');
  assert.ok(seen.some((s) => /only lists the TODO list/.test(s)), 'the close was refused out loud');
});

test('a planner that answers in prose fails the plan, it does not start workers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-plan2-'));
  const r = await planScatter({
    instruction: 'split this',
    provider: scripted([{ text: 'I would split it into three parts.', toolCalls: [], stop: 'end' }]),
    ctx: { workDir: dir, scope: [] },
    system: 's',
  });
  assert.equal(r.ok, false);
});

test('a bare "kreni" is planned with the answer before it: the planner sees what was offered', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-plan-ctx-'));
  let task = '';
  const provider: Provider = {
    id: 'planner',
    capabilities: [],
    async send(messages): Promise<Turn> {
      task = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
      return { text: '["CHANGE a FILES a.ts CHECK t", "CHANGE b FILES b.ts CHECK t"]', toolCalls: [], stop: 'end' };
    },
  };
  const r = await planScatter({ instruction: 'kreni', context: 'Ponudila sam: 1. popravi a.ts 2. popravi b.ts', provider, ctx: { workDir: dir, scope: [] }, system: 's' });
  assert.equal(r.ok, true);
  assert.match(task, /PREVIOUS ANSWER[\s\S]*popravi a\.ts[\s\S]*INSTRUCTION:\nkreni/);
});

test('lastAnswer: the newest done report with its plan, never one from before the last message', () => {
  const at = '2026-10-23T10:00:00.000Z';
  assert.equal(
    lastAnswer([
      { t: 'user', at, text: 'plan?' },
      { t: 'outcome', at, provider: 'p', status: 'done', report: 'Plan je ispod.', plan: '1. a\n2. b' },
    ] as Record_[]),
    'Plan je ispod.\n\n1. a\n2. b',
  );
  assert.equal(lastAnswer([{ t: 'outcome', at, provider: 'p', status: 'done', report: 'old' }, { t: 'user', at, text: 'x' }] as Record_[]), null);
});
