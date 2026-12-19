/**
 * The planner of Split work: "uradi to-do 20" has to become subtasks, and
 * nothing that is not a task may become one. (Written for Scatter, which was
 * merged into Subtasks on 2026-12-19 -- what its planner knew moved with it.)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupTasks, lastAnswer, parseTasks, planSplit, SUBTASK_ASKED_SYSTEM, SUBTASK_SYSTEM } from './split-plan.ts';
import { MAX_SPLIT_ITEMS } from './subsessions.ts';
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

test('a list longer than one split is folded into the limit, in its own order, and no item is dropped', () => {
  // Scatter took up to 40 tasks; one split makes 10 (the owner's choice when the two modes were merged).
  const few = ['a', 'b', 'c'];
  assert.deepEqual(groupTasks(few), few, 'a list that fits is split as it stands');
  assert.deepEqual(groupTasks(Array.from({ length: MAX_SPLIT_ITEMS }, (_, i) => `t${i}`)).length, MAX_SPLIT_ITEMS);

  const many = Array.from({ length: 23 }, (_, i) => `task ${i + 1}`);
  const groups = groupTasks(many);
  assert.equal(groups.length, MAX_SPLIT_ITEMS);
  const found = groups.flatMap((g) => g.match(/task \d+/g) ?? []);
  assert.deepEqual(found, many, 'every item is in exactly one group, in the order it was given');
  assert.match(groups[0]!, /^Do each of these 2 items, in this order:\n1\. task 1\n2\. task 2$/);
  assert.ok(groups.every((g) => g.trim() !== ''), 'no group is empty');

  // Eleven is the smallest case that folds: nine alone and one pair.
  const eleven = groupTasks(Array.from({ length: 11 }, (_, i) => `t${i + 1}`));
  assert.equal(eleven.length, MAX_SPLIT_ITEMS);
  assert.equal(eleven.filter((g) => g.startsWith('Do each of these')).length, 1);
});

test('what the Scatter planner knew is in the one planner that is left: a typed list as it stands, and the TODO list', () => {
  for (const system of [SUBTASK_SYSTEM, SUBTASK_ASKED_SYSTEM]) {
    assert.match(system, /itself a list of tasks[\s\S]*those ARE the subtasks/);
    assert.match(system, /owner's TODO list[\s\S]*op "list"/);
    assert.match(system, /never invent one to reach the number/);
    assert.match(system, new RegExp(`At most ${MAX_SPLIT_ITEMS} subtasks`));
  }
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
  const r = await planSplit({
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
    todo: async (input: Readonly<Record<string, unknown>>) => {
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
  const r = await planSplit({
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
  const r = await planSplit({ instruction: 'kreni', context: 'Ponudila sam: 1. popravi a.ts 2. popravi b.ts', provider, ctx: { workDir: dir, scope: [] }, system: 's' });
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
