/**
 * Items 4 and 5: `recall` reads memory bodies and skills mid-task; `ask_owner`
 * carries the "do not ask, finish" rule inside it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { runAgentLoop, type LoopEvent } from './agent-loop.ts';
import { findDoc, judgeQuestion, recallText, RECALL_MAX_CHARS, ASK_CARD_MARK, ASK_TOOL, SHIP_IT_NOTE } from './owner-tools.ts';
import { sessionState } from './session-state.ts';
import { StallGuard, failedRunKey, isProofCommand } from './stall-guard.ts';
import { delegate } from './delegate.ts';
import type { Provider, Turn, Message } from './providers.ts';

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `${name}${Math.random().toString(36).slice(2, 7)}`, name, input }],
  stop: 'tools',
});
const prose = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });

function scripted(turns: readonly Turn[], seen: Message[][] = [], offered: string[][] = []): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(messages, tools): Promise<Turn> {
      seen.push([...messages]);
      offered.push(tools.map((t) => t.name));
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
}

const recall = {
  memories: [
    { name: 'vite-200-is-not-proof', body: 'A 200 from the Vite dev server proves nothing: it compiles on request.' },
    { name: 'vite-dev-ports', body: 'ports' },
  ],
  skills: [{ name: 'ship-it', body: 'Show the list, the owner ticks, promote only ticked branches.' }],
};

test('recall hands the model a memory BODY, which no prompt carried before', async () => {
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted([call('recall', { kind: 'memory', name: 'vite-200-is-not-proof' }), prose('ok')], seen),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    recall,
  });
  assert.equal(out.status, 'done');
  assert.ok(seen[1]!.some((m) => m.role === 'tool' && m.content.includes('compiles on request')));
});

test('recall finds a skill by a unique partial name, and refuses an ambiguous one with the candidates', () => {
  assert.ok('doc' in findDoc(recall.skills, 'SHIP'));
  const amb = findDoc(recall.memories, 'vite');
  assert.ok('error' in amb && /matches 2 entries/.test(amb.error));
  assert.ok('error' in findDoc(recall.memories, 'nothing-like-this'));
  assert.match(recallText({ name: 'big', body: 'x'.repeat(RECALL_MAX_CHARS + 10) }), /cut at/);
});

test('recall is offered only when there is something to read', async () => {
  const offered: string[][] = [];
  await runAgentLoop({ provider: scripted([prose('ok')], [], offered), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x' });
  assert.equal(offered[0]!.includes('recall'), false);
  await runAgentLoop({ provider: scripted([prose('ok')], [], offered), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x', recall });
  assert.equal(offered[1]!.includes('recall'), true);
});

test('a delegate gets recall too -- reading is not an authority to withhold', async () => {
  const offered: string[][] = [];
  await delegate({ provider: scripted([call('done', { report: 'r' })], [], offered), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 't', recall });
  assert.ok(offered[0]!.includes('recall'));
});

test('ask_owner: "continue" is never delivered, the run goes on', async () => {
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider: scripted([call('ask_owner', { question: 'Da nastavim?', kind: 'continue' }), prose('Nastavio sam i završio.')]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    askOwner: true,
    onEvent: (e) => events.push(e),
  });
  assert.equal(out.report, 'Nastavio sam i završio.');
  assert.ok(events.some((e) => e.type === 'result' && e.ok === false && /NOT DELIVERED/.test(e.detail)));
});

test('ask_owner: a delete-data question ends the run ON the question, and the rail reads it as waiting', async () => {
  const out = await runAgentLoop({
    provider: scripted([call('ask_owner', { question: 'Brišem 41 asset iz PROD baze', kind: 'delete-data', options: ['Obriši', 'Ne diraj'] })]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    askOwner: true,
  });
  assert.equal(out.status, 'done');
  assert.match(out.report, /1\. Obriši\n2\. Ne diraj\n\n\*\*Question:\*\* Brišem 41 asset iz PROD baze\?$/);
  assert.ok(out.report.startsWith(ASK_CARD_MARK), 'marked, so the panel draws it as the question card');
  assert.equal(sessionState({ running: false, heldProposal: false, last: { status: out.status, report: out.report } }).state, 'question');
  // The tool_use was answered before the run ended: the next turn can resume.
  assert.equal(out.messages[out.messages.length - 1]?.role, 'tool');
  assert.equal(out.asked, true, 'marked as a question, so the daemon does not review unfinished work');
});

test('ask_owner: one card -- problem, options, what is expected, the question last', () => {
  // Owner, 2026-09-28: a question is ONE card with a short explanation of the
  // problem, clearly asked questions and the expected answer.
  const v = judgeQuestion(
    {
      problem: 'Migracija briše kolonu koju još čita stari klijent.',
      question: 'Da li brišem kolonu sada',
      kind: 'delete-data',
      options: ['Obriši sada', 'Ostavi do sledećeg deploya'],
      expected: 'odgovori 1 ili 2',
    },
    null,
  );
  assert.equal(v.deliver, true);
  if (!v.deliver) return;
  assert.equal(
    v.text,
    `${ASK_CARD_MARK}\n\n**Problem:** Migracija briše kolonu koju još čita stari klijent.\n\n1. Obriši sada\n2. Ostavi do sledećeg deploya\n\n**Expected answer:** odgovori 1 ili 2\n\n**Question:** Da li brišem kolonu sada?`,
  );
});

test('ask_owner beside another call in the same step leaves no unanswered tool_use', async () => {
  const both: Turn = {
    text: '',
    toolCalls: [
      { id: 'q1', name: 'ask_owner', input: { question: 'Brišem?', kind: 'delete-data' } },
      { id: 'r1', name: 'read', input: { path: 'x.txt' } },
    ],
    stop: 'tools',
  };
  const out = await runAgentLoop({ provider: scripted([both]), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x', askOwner: true });
  const calls = out.messages.flatMap((m) => m.toolCalls ?? []).map((c) => c.id);
  const answered = out.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId);
  assert.deepEqual(calls, ['q1']);
  assert.deepEqual(answered, ['q1']);
});

test('ask_owner: an "ambiguous" question is refused while plan steps are open, allowed after', () => {
  const open = { at: 'x', steps: [{ id: '1', text: 'migrate', state: 'pending' as const }] };
  const closed = { at: 'x', steps: [{ id: '1', text: 'migrate', state: 'done' as const }] };
  const q = { question: 'Koju varijantu?', kind: 'ambiguous-intent' };
  assert.equal(judgeQuestion(q, open).deliver, false);
  assert.equal(judgeQuestion(q, closed).deliver, true);
  assert.equal(judgeQuestion({ question: 'Na produkciju?', kind: 'production' }, open).deliver, true, 'production always reaches the owner');
  assert.equal(judgeQuestion({ question: 'x', kind: 'whatever' }, null).deliver, false);
});

test('ask_owner: a question about publishing says on its card that only Ship it publishes', () => {
  // 2026-12-22: "da" to "Da li da objavim Stvorio izmenu?" was taken as the order, and the queue refused it (exit 40).
  for (const question of ['Da li da objavim Stvorio izmenu koja beleži razlog?', 'Ship it for this branch?', 'Deploy the edge function now?', 'Pustiti ovo na produkciju?']) {
    const v = judgeQuestion({ question, kind: 'production', options: ['da', 'ne'] }, null);
    assert.equal(v.deliver, true, question);
    if (!v.deliver) continue;
    assert.ok(v.text.includes(SHIP_IT_NOTE), question);
    assert.match(v.text, /\?\s*$/, 'the card still ends on the question');
    assert.ok(v.text.indexOf(SHIP_IT_NOTE) < v.text.lastIndexOf('**Question:**'), 'read before the question');
  }
  // The problem text counts too; a production question about something else carries no such line.
  const fromProblem = judgeQuestion({ problem: 'Izmena je spremna za objavu.', question: 'Da nastavim?', kind: 'production' }, null);
  assert.ok(fromProblem.deliver && fromProblem.text.includes(SHIP_IT_NOTE));
  const other = judgeQuestion({ question: 'Da li da restartujem živu Senku sada?', kind: 'production' }, null);
  assert.ok(other.deliver && !other.text.includes(SHIP_IT_NOTE));
  const notProduction = judgeQuestion({ question: 'Koji tekst da objavim na stranici?', kind: 'ambiguous-intent' }, null);
  assert.ok(notProduction.deliver && !notProduction.text.includes(SHIP_IT_NOTE));
  assert.match(ASK_TOOL.description, /Never ask whether to publish or ship/);
});

test('ask_owner: "ambiguous" with open steps reaches the owner only once Senka MEASURED the run blocked', () => {
  // 2026-10-10: a proof failed twice on unrelated flaky tests, the question was
  // refused, the proof ran a third time, and the run sat 22 minutes unable to ask.
  const open = { at: 'x', steps: [{ id: '1', text: 'commit', state: 'pending' as const }] };
  const q = { problem: 'Proof pada na tuđim testovima.', question: 'Šta da radim', kind: 'ambiguous-intent' };
  const healthy = { failuresQuiet: 1, commandFailuresQuiet: 1, stepsQuiet: 6, quietMs: 4 * 60_000, notified: 0 };

  // (iv) the 88-asks guard: healthy progress + open steps is still refused,
  // and the refusal says when it would be delivered.
  const refused = judgeQuestion(q, open, healthy);
  assert.equal(refused.deliver, false);
  if (refused.deliver) return;
  assert.match(refused.reason, /^NOT DELIVERED: 1 plan step\(s\) are still open/);
  assert.match(refused.reason, /delivered once Senka has measured it: 2 failed command runs \(proof\/build\/test\)/);
  assert.equal(judgeQuestion(q, open).deliver, false, 'no measurement is not a measurement of being blocked');
  // Many failed calls, none of them a proof/build/test: fixable by the model, not a block.
  assert.equal(judgeQuestion(q, open, { ...healthy, failuresQuiet: 5, commandFailuresQuiet: 0 }).deliver, false);

  // Two failed command runs with no durable progress in between.
  const twice = judgeQuestion(q, open, { failuresQuiet: 3, commandFailuresQuiet: 2, stepsQuiet: 13, quietMs: 22 * 60_000, notified: 0 });
  assert.equal(twice.deliver, true);
  if (!twice.deliver) return;
  assert.equal(
    twice.text,
    `${ASK_CARD_MARK}\n\n**Problem:** Proof pada na tuđim testovima.\n\n` +
      '**Measured by Senka:** 2 failed command run(s), 22 min and 13 step(s) without durable progress; 1 plan step(s) still open.\n\n' +
      '**Question:** Šta da radim?',
  );

  // The stall check having told the owner the run may be stuck.
  assert.equal(judgeQuestion(q, open, { ...healthy, commandFailuresQuiet: 0, notified: 1 }).deliver, true);
  // "continue" stays refused however stuck the run is.
  assert.equal(judgeQuestion({ question: 'Da nastavim?', kind: 'continue' }, open, { ...healthy, commandFailuresQuiet: 9, notified: 2 }).deliver, false);
});

test('ask_owner in the loop: two failed proof runs open the door; failed reads, or one of each, do not', async () => {
  const plan = call('plan', { steps: [{ id: '1', text: 'commit', state: 'pending' }] });
  const ask = call('ask_owner', { problem: 'p', question: 'Šta da radim', kind: 'ambiguous-intent' });
  const missing = (n: number): Turn => call('read', { path: `no-such-file-${n}.txt` });
  // A proof that fails, as the shell sees it: a runner in command position plus a proof word.
  const proofFails = (): Turn => call('bash', { command: 'node -e "process.exit(3)" --test' });
  // Refused, the model finishes the step itself -- an open step left behind
  // would send the scripted model back to the plan forever.
  const finish = [call('plan', { steps: [{ id: '1', text: 'commit', state: 'done' }] }), prose('Izabrao sam razumno čitanje i završio.')];
  const run = (turns: Turn[], events: LoopEvent[] = []) =>
    runAgentLoop({ provider: scripted(turns), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x', askOwner: true, onEvent: (e) => events.push(e) });
  const refusedIn = (events: LoopEvent[]) => events.some((e) => e.type === 'result' && e.ok === false && /NOT DELIVERED: 1 plan step/.test(e.detail));

  // (b) the 2026-10-10 sequence: proof fails, proof fails, ask -> the owner.
  const blocked = await run([plan, proofFails(), proofFails(), ask, prose('should not get here')]);
  assert.equal(blocked.asked, true, 'measured blocked: the question reached the owner');
  assert.match(blocked.report, /\*\*Measured by Senka:\*\* 2 failed command run\(s\)/);

  // (a) two failed reads are the model's to fix, not a block.
  const readsEv: LoopEvent[] = [];
  const reads = await run([plan, missing(1), missing(2), ask, ...finish], readsEv);
  assert.notEqual(reads.asked, true);
  assert.ok(refusedIn(readsEv));

  // (c) one failed proof and one failed read: still one short.
  const mixedEv: LoopEvent[] = [];
  const mixed = await run([plan, proofFails(), missing(1), ask, ...finish], mixedEv);
  assert.notEqual(mixed.asked, true);
  assert.ok(refusedIn(mixedEv));

  // Control: healthy run, open step, ask -> refused.
  const healthyEv: LoopEvent[] = [];
  const healthy = await run([plan, ask, ...finish], healthyEv);
  assert.notEqual(healthy.asked, true);
  assert.ok(refusedIn(healthyEv));
});

test('isProofCommand: judged by the program in command position, so a search for "proof" is not a proof', () => {
  for (const command of [
    'powershell.exe -NoProfile -File scripts/proof.ps1',
    'npm test',
    'cd /c/x && node --test src/a.test.ts',
    'npx tsc --noEmit',
    'npm run build',
    'npm run typecheck',
    'pytest -q',
  ]) {
    assert.equal(isProofCommand(command), true, command);
  }
  for (const command of ['grep -rn proof scripts/', 'cat test/fixture.json', 'ls build/', 'git log --grep=test', 'git status --short']) {
    assert.equal(isProofCommand(command), false, command);
  }
});

test('failedRunKey: one background run counts once however often it is waited on; a wait that reached no process is none', () => {
  const failed = 'bg-1a2b: a FAILURE was printed; the process is still running.\n  ✖ x';
  assert.equal(failedRunKey('bg_wait', { id: 'bg-1a2b' }, false, failed, 'c1'), 'bg:bg-1a2b');
  assert.equal(failedRunKey('bg_wait', { id: 'bg-1a2b' }, false, 'bg-1a2b: the process ended: exited 1', 'c2'), 'bg:bg-1a2b', 'the re-wait is the same run');
  assert.equal(failedRunKey('bg_wait', { id: 'bg-9' }, false, 'no background process bg-9', 'c3'), undefined);
  assert.equal(failedRunKey('bg_wait', { id: 'bg-9' }, false, 'bg-9 is from before the last restart (exited)', 'c4'), undefined);
  assert.equal(failedRunKey('bg_wait', { id: 'bg-1a2b' }, true, failed, 'c5'), undefined, 'ok is never a failure');
  assert.equal(failedRunKey('bash', { command: 'npm test' }, false, 'exit 1', 'c6'), 'bash:c6');
  assert.equal(failedRunKey('bash', { command: 'grep -rn proof .' }, false, 'exit 1', 'c7'), undefined);
  assert.equal(failedRunKey('bg_start', { command: 'npm run proof' }, false, 'exited at once with code 1', 'c8'), 'bg_start:c8');
  assert.equal(failedRunKey('read', { path: 'proof.log' }, false, 'no such file', 'c9'), undefined);
});

test('failedRunKey: a red run read through bg_output counts too, under the same key as bg_wait (TODO -312)', () => {
  const red = 'bg-1a2b: the process ended: exited with code 1\nPROOF FAIL';
  assert.equal(failedRunKey('bg_output', { id: 'bg-1a2b' }, true, red, 'c1'), 'bg:bg-1a2b', 'ok (output was read), still a failed run');
  assert.equal(failedRunKey('bg_wait', { id: 'bg-1a2b' }, false, 'bg-1a2b: the process ended: exited with code 1', 'c2'), 'bg:bg-1a2b', 'read then waited: one run');
  assert.equal(failedRunKey('bg_output', { id: 'bg-1a2b' }, true, 'line 1\nline 2', 'c3'), undefined, 'running or green: no head, no failure');
  assert.equal(failedRunKey('bg_output', { id: 'bg-1a2b' }, true, 'x\nbg-1a2b: the process ended: exited with code 1', 'c4'), undefined, 'only the head counts, not a line inside the output');
  assert.equal(failedRunKey('bg_output', { id: 'bg-9' }, false, 'no background process bg-9', 'c5'), undefined);
});

test('StallGuard: distinct failed runs are counted once each, and durable progress clears them', () => {
  const g = new StallGuard(0);
  g.onRunFailed('bg:bg-1');
  g.onRunFailed('bg:bg-1');
  assert.equal(g.snapshot(0).commandFailuresQuiet, 1);
  g.onRunFailed('done:c1');
  assert.equal(g.snapshot(0).commandFailuresQuiet, 2);
  g.onDurable(1);
  assert.equal(g.snapshot(1).commandFailuresQuiet, 0);
});

test('ask_owner is not offered to a worker without it (a delegate)', async () => {
  const offered: string[][] = [];
  await runAgentLoop({ provider: scripted([prose('ok')], [], offered), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x' });
  assert.equal(offered[0]!.includes('ask_owner'), false);
});
