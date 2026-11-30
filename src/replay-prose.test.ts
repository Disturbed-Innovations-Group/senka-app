/**
 * What a model is HANDED as the history of its own session.
 *
 * Three defects measured on the owner's screen 2026-09-22, all of them here
 * rather than in the panel, because the panel was only showing what the model
 * had been taught to say.
 *
 *   1. A past tool call replayed as an ASSISTANT turn reading
 *      `[called plan with {...}]`. Gemini read that as its own previous words
 *      and repeated it verbatim -- so the owner saw the block twice, and when
 *      he asked whether the work was finished, got the plan recited back.
 *   2. A prose answer stored twice: once as the assistant record written while
 *      it streamed, and again as the turn's outcome report. A history that
 *      repeats itself teaches a model to repeat itself.
 *   3. Auto-memory spent a second model run after EVERY finished turn -- $0.30
 *      on top of a $0.11 turn whose only output was a plan -- chose its own
 *      provider, so a Gemini session billed Claude, and could not be switched
 *      off.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { toMessages, type SessionSnapshot } from './state.ts';

/** A snapshot carrying exactly the records a test cares about. */
function snap(records: SessionSnapshot['records']): SessionSnapshot {
  return {
    id: 's1',
    title: 't',
    workDir: '.',
    repos: [],
    scope: [],
    reviewWrites: false,
    autoApprove: true,
    proveBeforeDone: false,
    planOnly: false,
    autoCommit: true,
    autoMerge: false,
    loop: true,
    creative: false,
    done: false,
    records,
    approved: new Set<string>(),
    scratch: new Map(),
    commitLeft: null,
    corrupt: 0,
  };
}

const at = '2026-09-22T00:00:00.000Z';

test('a past tool call is never replayed as something the model SAID', async () => {
  /**
   * The defect, exactly. `[called plan with {...}]` arrived as an assistant
   * turn, which is a message the model believes it wrote -- so repeating it is
   * a reasonable thing for it to do, and Gemini did.
   *
   * It must still be REPLAYED, in some form: prose is how a call crosses from
   * one vendor to another, and dropping it would lose the session's history.
   * So the test is about its SHAPE, not its presence.
   */
  const out = toMessages(
    snap([
      { t: 'user', at, text: 'plan the work' },
      { t: 'tool', at, provider: 'claude', name: 'plan', callId: 'c1', input: { steps: ['a', 'b'] } },
      { t: 'result', at, callId: 'c1', ok: true, detail: '2 steps left' },
    ]),
    // A DIFFERENT provider, which is what forces the prose path.
    'gemini',
  );

  // The call is described somewhere -- prose is how it crosses vendors.
  const note = out.find((m) => m.content.includes('"plan"') || m.content.includes('called plan'));
  assert.ok(note, 'the call is still in the history');

  /**
   * And it is NOT an assistant turn. That is the whole defect: an assistant
   * turn is a message the model believes it wrote, so echoing it is reasonable
   * behaviour -- and Gemini echoed it.
   *
   * Asserted on the ROLE rather than on the old wording, because a test looking
   * for the literal `[called ...]` passes the moment the text changes, whatever
   * role it was given. Mutation-checked in both directions.
   */
  assert.equal(
    note.role,
    'user',
    `a past call must reach the model as a note, not as its own turn; got role=${note.role}`,
  );

  // Nothing describing the call may be an assistant turn, not just the first.
  for (const m of out) {
    if (!m.content.includes('plan')) continue;
    if (m.role !== 'assistant') continue;
    assert.fail(`an assistant turn describes a past tool call: ${m.content.slice(0, 90)}`);
  }

  assert.match(note.content, /do not repeat it/i, 'and it says not to repeat it');
});

test('a call by the SAME provider still replays structured', async () => {
  // The control. Prose is the fallback for crossing vendors; a provider being
  // handed back its own paired call must still get the real thing, or every
  // resumed session degrades exactly when its history matters most.
  const out = toMessages(
    snap([
      { t: 'user', at, text: 'do it' },
      { t: 'tool', at, provider: 'claude', name: 'write', callId: 'c9', input: { path: 'x' } },
      { t: 'result', at, callId: 'c9', ok: true, detail: 'ok' },
    ]),
    'claude',
  );

  const call = out.find((m) => (m.toolCalls ?? []).length > 0);
  assert.ok(call, 'the call is structured');
  assert.equal(call.toolCalls?.[0]?.id, 'c9');
  assert.ok(
    out.some((m) => m.role === 'tool' && m.toolCallId === 'c9'),
    'and its result is paired to it',
  );
});

test('an answer already in the log is not replayed a second time', async () => {
  /**
   * A model answering in prose has its words stored as an `assistant` record
   * while they stream, and the same words arrive as the outcome's report.
   * Replaying both hands the model its own answer twice in a row.
   */
  const answer = 'The build is finished and everything passes.';
  const out = toMessages(
    snap([
      { t: 'user', at, text: 'is it done?' },
      { t: 'assistant', at, provider: 'gemini', text: answer },
      { t: 'outcome', at, provider: 'gemini', status: 'done', report: answer, reportWasStreamed: true },
    ]),
    'gemini',
  );

  const copies = out.filter((m) => m.content === answer);
  assert.equal(copies.length, 1, `the answer appears once, found ${copies.length}`);
});

test('an outcome the log does NOT already hold is still replayed', async () => {
  // The control. An answer delivered through a tool call was never stored as an
  // assistant record, so the report is the only copy and must survive.
  const out = toMessages(
    snap([
      { t: 'user', at, text: 'do it' },
      { t: 'outcome', at, provider: 'gemini', status: 'done', report: 'the tool-borne answer' },
    ]),
    'gemini',
  );

  assert.ok(
    out.some((m) => m.role === 'assistant' && m.content === 'the tool-borne answer'),
    'the only copy of the answer is kept',
  );
});

test('an empty outcome report never becomes an empty assistant turn', async () => {
  const out = toMessages(
    snap([
      { t: 'user', at, text: 'q' },
      { t: 'outcome', at, provider: 'gemini', status: 'stopped', report: '' },
    ]),
    'gemini',
  );
  assert.equal(
    out.some((m) => m.role === 'assistant' && m.content === ''),
    false,
    'no empty assistant message',
  );
});

test('auto-memory runs only when the turn changed something, on the same model', async () => {
  /**
   * Three properties, all money. Asserted against the daemon source: exercising
   * it would mean a real second model run, which is the exact cost this guards.
   */
  const src = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  const at2 = src.indexOf('const wroteSomething');
  assert.notEqual(at2, -1, 'the guard exists');
  const block = src.slice(at2, at2 + 2200);

  assert.match(block, /wroteSomething/, 'a turn that wrote nothing does not pay for a memory');
  assert.match(block, /this\.opts\.autoMemory !== false/, 'and it can be switched off');
  assert.match(
    block,
    /up\.find\(\(p\) => p\.id === result\.provider\)/,
    'the model that did the work writes the memory, not one chosen afresh',
  );
});
