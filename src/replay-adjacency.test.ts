/**
 * A replayed tool call is followed IMMEDIATELY by its result.
 *
 * Measured 2026-09-30 on session 308dfd16: every message the owner sent came
 * back "kimi (picked by you) is unavailable: HTTP 400 ... The following
 * tool_call_ids did not have response messages: bash:80". Kimi was fine. The
 * history Senka rebuilt was not: the daemon files its own `stop-check` (and
 * other callId-less notes) as `tool` records, and one landed between a call
 * and its result. Replayed as a prose note, it sat between the assistant's
 * tool_calls and the matching `tool` message -- which the OpenAI dialect
 * rejects outright. The records never change, so every retry rebuilt the same
 * history and failed the same way: a session that could never be resumed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toMessages, type SessionSnapshot } from './state.ts';
import { toOpenAI } from './providers.ts';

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

const at = '2026-09-30T00:00:00.000Z';

/** Every assistant tool_calls turn must be followed by a tool message for each id, before anything else. */
function unanswered(wire: readonly Record<string, unknown>[]): string[] {
  const bad: string[] = [];
  wire.forEach((m, i) => {
    const calls = m.tool_calls as { id: string }[] | undefined;
    if (m.role !== 'assistant' || calls === undefined) return;
    const ids = new Set(calls.map((c) => c.id));
    for (const n of wire.slice(i + 1)) {
      if (n.role !== 'tool') break;
      ids.delete(n.tool_call_id as string);
    }
    bad.push(...ids);
  });
  return bad;
}

test('a daemon note filed between a call and its result does not split the pair', () => {
  // The exact order in the poisoned transcript: done -> stop-check -> done's result.
  const msgs = toMessages(
    snap([
      { t: 'user', at, text: 'fix it' },
      { t: 'tool', at, provider: 'kimi', name: 'done', callId: 'c1', input: { report: 'done' } },
      { t: 'tool', at, provider: 'kimi', name: 'stop-check', input: 'stopped with 5 plan step(s) open' },
      { t: 'result', at, callId: 'c1', ok: false, detail: 'NOT DONE' },
      { t: 'user', at, text: 'try again' },
    ]),
    'kimi',
  );
  const wire = toOpenAI(msgs, 'sys') as Record<string, unknown>[];
  assert.deepEqual(unanswered(wire), []);

  // The note is still replayed -- moved after the pair, not dropped.
  const noteAt = wire.findIndex((m) => typeof m.content === 'string' && m.content.includes('stop-check'));
  const toolAt = wire.findIndex((m) => m.role === 'tool');
  assert.ok(noteAt > toolAt, 'the note follows the result');
});

test('a structured call with its result still replays as a plain adjacent pair', () => {
  const msgs = toMessages(
    snap([
      { t: 'user', at, text: 'go' },
      { t: 'tool', at, provider: 'kimi', name: 'bash', callId: 'c1', input: { command: 'ls' } },
      { t: 'result', at, callId: 'c1', ok: true, detail: 'a b' },
      { t: 'assistant', at, provider: 'kimi', text: 'ok' },
    ]),
    'kimi',
  );
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'assistant']);
});
