/**
 * The one preparation limit of a Copilot request that renders nothing (owner's plan,
 * 2026-11-23, item 2): a request the room never takes is withdrawn and said as final at
 * the limit; a request the room took but never answers ends at the same total limit; an answer inside it and a render are never cut.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { BLOCKER_PREFIX, knownBlocker } from './known-blocker.ts';

const THREAD = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const FOLDER = '7d0c3b1e-2a4f-4c6b-9e8d-1f2a3b4c5d6e';
const LIMIT = 400;

test('unanswered preparation (taken or not) ends at the limit with a final message; answers inside it and renders are not cut', async () => {
  // Per turn: when it was opened, and how its status goes (queued forever, or claimed then done).
  const turns = new Map<string, { opened: number; script: 'never' | 'slow' | 'stuck' }>();
  let n = 0;
  let script: 'never' | 'slow' | 'stuck' = 'never';
  const dispatches: Record<string, unknown>[] = [];
  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (body['action'] === 'heartbeat') return { ok: true };
    if (body['action'] === 'claim') return { turn: null };
    if (body['action'] === 'dispatch') {
      dispatches.push(body);
      const turnId = `e7ae1ab9-1111-4222-8333-${String(++n).padStart(12, '0')}`;
      turns.set(turnId, { opened: Date.now(), script });
      return { ok: true, turnId, threadId: THREAD, projectId: FOLDER, generator: 'video', decision: 'create' };
    }
    if (body['action'] === 'turn_status') {
      const t = turns.get(String(body['turnId']))!;
      if (t.script === 'never') return { ok: true, status: 'queued' };
      // Taken at once and never answered.
      if (t.script === 'stuck') return { ok: true, status: 'claimed' };
      // Answered at the first status read (reads are 1 s apart, longer than this test's limit).
      return { ok: true, status: 'done', result: { reply: 'kadar je spreman', actions: [] } };
    }
    return { ok: true };
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-prep-limit-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [],
    system: 't',
    judgeWaitMs: 0,
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: 'app' } },
    copilotPost: post,
    copilotPrepLimitMs: LIMIT,
  } as never);
  const { close } = await daemon.start();
  const direct = daemon as unknown as { dispatchToCopilot(s: string, t: string, i: Record<string, unknown>): Promise<{ text: string }> };
  try {
    // 1. Never taken: ends at about the limit, as a blocker the session stops on.
    let t0 = Date.now();
    const err = await direct.dispatchToCopilot('quiet', 'Quiet', { request: 'izvuci kadar', generator: 'image' }).then(() => null, (e: Error) => e);
    const waited = Date.now() - t0;
    assert.ok(err !== null, 'not waited for 15 minutes');
    assert.ok(err.message.startsWith(BLOCKER_PREFIX), err.message);
    assert.match(err.message, /did not take this request within 0 s of preparation.*withdrawn; nothing was started or spent/);
    assert.notEqual(knownBlocker(`ERROR: ${err.message}`, true), null, 'the session stops on it');
    assert.ok(waited >= LIMIT && waited < LIMIT + 2_500, `ended at the limit, not before and not long after: ${waited} ms`);
    console.log(`unanswered preparation: ended after ${waited} ms (limit ${LIMIT} ms): ${err.message}`);

    // 2. A retry for the same message does not start the clock again: refused at once, nothing sent.
    const before = dispatches.length;
    t0 = Date.now();
    await assert.rejects(direct.dispatchToCopilot('quiet', 'Quiet', { request: 'izvuci kadar ponovo', generator: 'image' }), /^Error: BLOCKED: App Copilot already waited the whole/);
    assert.equal(dispatches.length, before, 'not sent again');
    assert.ok(Date.now() - t0 < 300, 'said at once');

    // 3. Taken at once and answered inside the limit: answer unchanged.
    script = 'slow';
    t0 = Date.now();
    const answered = await direct.dispatchToCopilot('busy', 'Busy', { request: 'izvuci kadar', generator: 'image' });
    assert.match(answered.text, /kadar je spreman/);
    assert.ok(Date.now() - t0 < LIMIT, 'an answer inside the limit is not cut off');

    // 3b. Taken, renders nothing, never answers: ends at the same total limit, said as final.
    script = 'stuck';
    t0 = Date.now();
    const stuck = await direct.dispatchToCopilot('stuck', 'Stuck', { request: 'izvuci kadar', generator: 'image' }).then(() => null, (e: Error) => e);
    const stuckMs = Date.now() - t0;
    assert.ok(stuck !== null && stuck.message.startsWith(BLOCKER_PREFIX), String(stuck));
    assert.match(stuck.message, /took this request but gave no answer within 0 s of preparation/);
    assert.ok(stuckMs >= LIMIT && stuckMs < LIMIT + 2_500, `ended at the limit: ${stuckMs} ms`);
    console.log(`taken, no render, no answer: ended after ${stuckMs} ms (limit ${LIMIT} ms): ${stuck.message}`);

    // 4. A render is never on the preparation clock.
    script = 'never';
    const render = direct.dispatchToCopilot('render', 'Render', { request: 'generiši', generator: 'video', renders: true, targets: ['klip'], must: ['5 sekundi'], change: 'prvi put' });
    const outcome = await Promise.race([render.then(() => 'answered', () => 'failed'), new Promise((r) => setTimeout(() => r('still waiting'), LIMIT * 3))]);
    assert.equal(outcome, 'still waiting', 'a render waits past the preparation limit');
    console.log(`normal flow: taken request answered inside the limit, render still waited for after ${LIMIT * 3} ms`);
    (daemon as unknown as { cancelled: Set<string> }).cancelled.add('render');
    await render.catch(() => undefined);
  } finally {
    await close();
  }
});
