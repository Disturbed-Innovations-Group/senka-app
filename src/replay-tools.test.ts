/**
 * What a resumed session hands back to a model.
 *
 * Until 2026-09-19 a replayed tool call was PROSE -- "[called write with {...}]"
 * -- never a real tool_use/tool_result pair. Three consequences, all invisible
 * until a session got long enough to be resumed:
 *
 *   - Gemini 3.x refuses a functionCall whose thought_signature is missing. A
 *     resumed Gemini session therefore died on its second tool step, which is
 *     the exact failure measured live on 2026-09-18.
 *   - Anthropic pairs tool_use with tool_result by id. Prose satisfies neither
 *     side, so the model saw a description of its own work rather than its work.
 *   - A model reading a summary of its own call sometimes just makes it again.
 *
 * The replay is now structured for the provider that MADE the call and prose
 * for anyone else -- crossing vendors is what prose was always for, and that
 * part must keep working.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, toMessages } from './state.ts';

async function store(): Promise<Store> {
  return new Store(await mkdtemp(join(tmpdir(), 'senka-replay-')));
}

/** A complete call/result pair, as the daemon now records one. */
async function withPair(s: Store, provider = 'claude'): Promise<string> {
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'write the file' });
  await s.append(id, {
    t: 'tool',
    at: '2',
    provider,
    name: 'write',
    input: { path: 'a.ts', content: 'x' },
    callId: 'call-1',
    signature: 'sig-abc',
  });
  await s.append(id, { t: 'result', at: '3', ok: true, detail: 'wrote a.ts', callId: 'call-1' });
  return id;
}

test('the provider that made the call gets it back as a real tool call', async () => {
  const s = await store();
  const snap = await s.load(await withPair(s));
  const msgs = toMessages(snap!, 'claude');

  const call = msgs.find((m) => m.toolCalls !== undefined);
  assert.notEqual(call, undefined, 'a structured call is present');
  assert.equal(call?.toolCalls?.[0]?.name, 'write');
  assert.deepEqual(call?.toolCalls?.[0]?.input, { path: 'a.ts', content: 'x' }, 'the FULL input, not a truncation');

  const result = msgs.find((m) => m.role === 'tool');
  assert.equal(result?.toolCallId, 'call-1', 'the result is paired by id');
  assert.equal(result?.content, 'wrote a.ts');
});

test('a replayed tool result does not promise an image resume cannot deliver', async () => {
  // Live, a tool that returns a picture writes "[image returned below]" and the
  // pixels follow. The transcript keeps the text, never the bytes, so on resume
  // that line would promise an image that never comes -- the silent-lie class
  // this feature exists to kill, one layer down. The replay path must rewrite
  // the promise to the truth.
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, {
    t: 'tool',
    at: '2',
    provider: 'claude',
    name: 'mcp__x__shot',
    input: {},
    callId: 'call-9',
  });
  await s.append(id, { t: 'result', at: '3', ok: true, detail: 'screen\n[image returned below]', callId: 'call-9' });

  const result = toMessages((await s.load(id))!, 'claude').find((m) => m.role === 'tool');
  assert.notEqual(result, undefined, 'the result is still paired');
  assert.ok(!result?.content.includes('returned below'), 'the false promise is gone');
  assert.match(result!.content, /not available in resumed context/, 'and the truth is stated');
  assert.match(result!.content, /screen/, 'the rest of the result text is kept');
});

test("the vendor's opaque signature survives the round trip", async () => {
  // This is the field whose loss killed every resumed Gemini session.
  const s = await store();
  const snap = await s.load(await withPair(s, 'gemini'));
  const msgs = toMessages(snap!, 'gemini');

  assert.equal(msgs.find((m) => m.toolCalls !== undefined)?.toolCalls?.[0]?.signature, 'sig-abc');
});

test('a DIFFERENT provider gets prose, never the other vendor structure', async () => {
  // Ids and signatures mean nothing across vendors; some reject them outright.
  // Prose crossing vendors is the property that makes failover work at all.
  const s = await store();
  const snap = await s.load(await withPair(s, 'claude'));
  const msgs = toMessages(snap!, 'deepseek');

  assert.equal(msgs.filter((m) => m.toolCalls !== undefined).length, 0, 'no structured calls');
  assert.equal(msgs.filter((m) => m.role === 'tool').length, 0, 'no tool-role messages');
  // Named, not formatted: the prose wording changed on 2026-09-22 (it used to
  // read `[called write with ...]` as an ASSISTANT turn, which Gemini echoed
  // back as its own words). What must hold is that the call is still described.
  assert.ok(msgs.some((m) => m.content.includes('write')), 'the call is still described in prose');
});

test('naming no provider replays everything as prose', async () => {
  // The safe reading for an unknown recipient.
  const s = await store();
  const snap = await s.load(await withPair(s));

  assert.equal(toMessages(snap!).filter((m) => m.toolCalls !== undefined).length, 0);
});

test('a call whose result never arrived replays as prose', async () => {
  // The crash shape: the daemon died between the call and its result. A
  // dangling tool_use is rejected outright by Anthropic, so replaying it
  // structured would turn one crash into a session that can never resume.
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'go' });
  await s.append(id, { t: 'tool', at: '2', provider: 'claude', name: 'bash', input: { command: 'x' }, callId: 'orphan' });

  const msgs = toMessages((await s.load(id))!, 'claude');
  assert.equal(msgs.filter((m) => m.toolCalls !== undefined).length, 0, 'the unpaired call is not structured');
  assert.ok(msgs.some((m) => m.content.includes('bash')), 'it is still visible as prose');
});

test('a session recorded before call ids existed still replays', async () => {
  // Every session on disk before 2026-09-19 has neither callId nor signature.
  // Those must keep working exactly as they did, or this change silently breaks
  // every existing conversation.
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'go' });
  await s.append(id, { t: 'tool', at: '2', provider: 'claude', name: 'read', input: { path: 'a' } });
  await s.append(id, { t: 'result', at: '3', ok: true, detail: 'contents' });

  const msgs = toMessages((await s.load(id))!, 'claude');
  assert.equal(msgs.filter((m) => m.toolCalls !== undefined).length, 0);
  assert.ok(msgs.some((m) => m.content.includes('read')), 'the call is described');
  assert.ok(msgs.some((m) => m.content.includes('[tool result] contents')));
});

test('an error result is paired too, so the model sees what failed', async () => {
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'go' });
  await s.append(id, { t: 'tool', at: '2', provider: 'claude', name: 'bash', input: { command: 'x' }, callId: 'c9' });
  await s.append(id, { t: 'result', at: '3', ok: false, detail: 'ERROR: exit 1', callId: 'c9' });

  const msgs = toMessages((await s.load(id))!, 'claude');
  const result = msgs.find((m) => m.role === 'tool');
  assert.equal(result?.toolCallId, 'c9');
  assert.match(result?.content ?? '', /exit 1/);
});

test('the pairs stay in order, with the result after its call', async () => {
  // An out-of-order pair is a rejected request, not a degraded one.
  const s = await store();
  const msgs = toMessages((await s.load(await withPair(s)))!, 'claude');

  const callAt = msgs.findIndex((m) => m.toolCalls !== undefined);
  const resultAt = msgs.findIndex((m) => m.role === 'tool');
  assert.ok(callAt >= 0 && resultAt > callAt, 'the result follows its call');
});

test('a fan-out log replays per worker, not as one confused model', async () => {
  // Several providers wrote into ONE session. Each must see only its own calls
  // structured, or worker A resumes holding worker B's tool ids.
  const s = await store();
  const id = await s.create('t', process.cwd(), []);
  await s.append(id, { t: 'user', at: '1', text: 'go' });
  await s.append(id, { t: 'tool', at: '2', provider: 'claude', name: 'read', input: {}, callId: 'a1' });
  await s.append(id, { t: 'result', at: '3', ok: true, detail: 'A', callId: 'a1' });
  await s.append(id, { t: 'tool', at: '4', provider: 'gemini', name: 'read', input: {}, callId: 'b1' });
  await s.append(id, { t: 'result', at: '5', ok: true, detail: 'B', callId: 'b1' });

  const snap = (await s.load(id))!;

  const forClaude = toMessages(snap, 'claude');
  assert.deepEqual(
    forClaude.filter((m) => m.role === 'tool').map((m) => m.toolCallId),
    ['a1'],
    'claude sees only its own',
  );

  const forGemini = toMessages(snap, 'gemini');
  assert.deepEqual(forGemini.filter((m) => m.role === 'tool').map((m) => m.toolCallId), ['b1']);
});
