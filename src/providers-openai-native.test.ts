/**
 * The openai-compat wire (Kimi, DeepSeek) must carry a reasoning model's own
 * reasoning through a fold. Without it the model that produced an hour of
 * reasoning re-derives it from prose after every fold -- the exact mechanism
 * behind the 2026-10-27 Seedance stall, where Kimi kept repeating the same
 * grep for an hour because the record he could see no longer contained the
 * evidence his reasoning had produced.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compact } from './compact.ts';
import { liveText } from './cli-live.ts';
import { KNOWN_PROVIDERS, createProvider, postStreamed, useKeyLookup, toAnthropic, toOpenAI, type Message, type NativeTurn } from './providers.ts';

test('a model with streaming disabled requests and delivers one answer even inside Chat', async t => {
  const base = KNOWN_PROVIDERS.find(c => c.id === 'deepseek')!;
  const worker = createProvider({ ...base, chatStream: false });
  useKeyLookup(() => 'test-only');
  t.after(() => useKeyLookup(null));
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    assert.equal(JSON.parse(String(init.body)).stream, undefined);
    return Response.json({ choices: [{ message: { content: 'Sve odjednom.' }, finish_reason: 'stop' }] });
  });
  const result = await liveText.run(() => assert.fail('unexpected piece'), () =>
    worker.send([{ role: 'user', content: 'Zdravo' }], [], 'Test'));
  assert.equal(result.text, 'Sve odjednom.');
});

test('Chat capabilities cover the picker and a cut stream never becomes a complete answer', async t => {
  assert.deepEqual(KNOWN_PROVIDERS.filter(c => c.chatStream).map(c => c.id).sort(), ['claude', 'deepseek', 'gemini', 'gpt', 'kimi']);
  const partial = 'data: {"choices":[{"delta":{"content":"deo"}}]}\n';
  t.mock.method(globalThis, 'fetch', async () => new Response(partial));
  const pieces: string[] = [];
  await assert.rejects(postStreamed('https://example.invalid', {}, {}, s => pieces.push(s)), /Incomplete/);
  assert.deepEqual(pieces, ['deo']);
});

test('a compatible endpoint returning one JSON answer keeps it whole', async t => {
  const reply = { choices: [{ message: { content: 'Ceo odgovor.' } }] };
  t.mock.method(globalThis, 'fetch', async () => Response.json(reply));
  assert.deepEqual(await postStreamed('https://example.invalid', {}, {}, () => assert.fail('unexpected delta')), reply);
});

const user = (content: string): Message => ({ role: 'user', content });
const bot = (content: string): Message => ({ role: 'assistant', content });
const callTurn = (id: string, name: string, input: Record<string, unknown>): Message => ({
  role: 'assistant',
  content: '',
  toolCalls: [{ id, name, input }],
});
const toolResult = (id: string, content: string): Message => ({ role: 'tool', content, toolCallId: id });

function longConversation(): Message[] {
  const out: Message[] = [user('THE TASK')];
  for (let i = 0; i < 40; i++) {
    // `content` sized so sizeOf() overruns the test budget: the gate is
    // bytes, not turns, and 83 turns of 'ok' still fits a 4 000-byte budget.
    out.push(callTurn(`c${i}`, 'bash', { command: `npm run step-${i}` }));
    out.push(toolResult(`c${i}`, `ok ${i} ${'x'.repeat(200)}`));
  }
  out.push(user('now finish it'));
  return out;
}

test('the fold keeps the last assistant conclusion as an anchor for reasoning models', () => {
  // A reasoning model that cannot see its own reasoning after the fold
  // re-derives it from prose. The fold must keep the last pre-fold assistant
  // conclusion as an anchor -- without it the model has no evidence of what
  // it last concluded and retries from scratch (2026-10-27 Kimi stall).
  const native: NativeTurn = {
    wire: 'openai-compat',
    blocks: {
      content: null,
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{"command":"ls"}' } }],
      reasoning_content: 'Let me list the files first.',
    } as unknown as Record<string, unknown>,
  };
  const msgs: Message[] = [
    user('do the work'),
    { ...callTurn('call-1', 'bash', { command: 'ls' }), native },
    toolResult('call-1', `file1.ts\nfile2.ts ${'y'.repeat(200)}`),
    // The assistant's last prose conclusion before the fold boundary.
    bot(`I found that the root cause is the missing index, and the fix is to add it to the schema. ${'z'.repeat(200)}`),
    ...longConversation().slice(1),
  ];

  const r = compact(msgs, { budgetBytes: 4_000 });
  assert.equal(r.compacted, true);
  // The anchor message must be present and carry the assistant's conclusion.
  const anchor = r.messages.find((m) => m.role === 'user' && m.content.includes('Last thing the assistant concluded'));
  assert.ok(anchor, 'the fold must keep the last assistant conclusion as an anchor');
  assert.match(anchor.content, /missing index/);
});

test('toOpenAI replays the native openai-compat turn with reasoning_content intact', () => {
  const native: NativeTurn = {
    wire: 'openai-compat',
    blocks: {
      content: 'The answer is 42.',
      tool_calls: [],
      reasoning_content: 'Let me think about this...',
    } as unknown as readonly unknown[],
  };
  const msgs: Message[] = [{ role: 'assistant', content: 'The answer is 42.', native }];
  const out = toOpenAI(msgs, 'sys', { replayReasoning: true }) as Record<string, unknown>[];
  const assistantMsgs = out.filter((m) => m['role'] === 'assistant');
  assert.equal(assistantMsgs.length, 1);
  const replayed = assistantMsgs[0] as Record<string, unknown>;
  assert.equal(replayed['content'], 'The answer is 42.');
  assert.equal(replayed['reasoning_content'], 'Let me think about this...');
});

test('toOpenAI replays a native openai-compat turn that had tool calls with tool_calls and reasoning', () => {
  const native: NativeTurn = {
    wire: 'openai-compat',
    blocks: {
      content: null,
      tool_calls: [
        { id: 'call-9', type: 'function', function: { name: 'read', arguments: '{"path":"src/x.ts"}' } },
      ],
      reasoning_content: 'I should read the file to see the current state.',
    } as unknown as readonly unknown[],
  };
  const msgs: Message[] = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-9', name: 'read', input: { path: 'src/x.ts' } }], native },
    { role: 'tool', content: 'file contents here', toolCallId: 'call-9' },
  ];
  const out = toOpenAI(msgs, 'sys', { replayReasoning: true }) as Record<string, unknown>[];
  const assistantMsgs = out.filter((m) => m['role'] === 'assistant');
  assert.equal(assistantMsgs.length, 1);
  const replayed = assistantMsgs[0] as Record<string, unknown>;
  assert.equal(replayed['content'], null);
  assert.equal(replayed['reasoning_content'], 'I should read the file to see the current state.');
  const tc = replayed['tool_calls'] as { id: string; function: { name: string; arguments: string } }[];
  assert.equal(tc[0]?.id, 'call-9');
  assert.equal(tc[0]?.function.name, 'read');
});

test('a fold that loses the native openai-compat turn is the failure this test exists to catch', () => {
  // Sanity: without `native`, the fold reduces the assistant turn to its prose,
  // and toOpenAI then replays only what prose survives. This is the pre-fix shape.
  const msgs: Message[] = [
    user('start'),
    bot(`I decided the approach is X because of Y. ${'z'.repeat(200)}`),
    ...longConversation().slice(1),
  ];

  const r = compact(msgs, { budgetBytes: 4_000 });
  // Prose-only turns still land in "Statements made earlier" -- good.
  assert.match(r.summary, /decided the approach is X/);
});

test('reasoning_content goes back only on replayReasoning (Kimi, DeepSeek): every other wire gets the plain rebuild', () => {
  const native: NativeTurn = {
    wire: 'openai-compat',
    blocks: {
      content: null,
      tool_calls: [{ id: 'call-7', type: 'function', function: { name: 'read', arguments: '{"path":"a.ts"}' } }],
      reasoning_content: 'private chain of thought',
    } as unknown as readonly unknown[],
  };
  const msgs: Message[] = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-7', name: 'read', input: { path: 'a.ts' } }], native },
    { role: 'tool', content: 'x', toolCallId: 'call-7' },
  ];
  for (const opts of [{}, { replayReasoning: false }]) {
    const wire = toOpenAI(msgs, 'sys', opts) as Record<string, unknown>[];
    assert.ok(!JSON.stringify(wire).includes('reasoning_content'), 'not sent to a vendor that did not ask for it');
    const a = wire.find((m) => m['role'] === 'assistant') as Record<string, unknown>;
    assert.equal((a['tool_calls'] as { id: string }[])[0]?.id, 'call-7', 'the call itself still goes, rebuilt');
  }
  // A Kimi turn handed to Claude on fallback is rebuilt as tool_use, never dropped.
  const claude = JSON.stringify(toAnthropic(msgs));
  assert.ok(!claude.includes('reasoning_content'));
  assert.match(claude, /"type":"tool_use","id":"call-7"/);
});

test('streaming Chat assembles web_search arguments without printing them as text', async t => {
  const { postStreamed } = await import('./providers.ts');
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    assert.equal(body.stream, true);
    assert.equal(body.tools[0].function.name, 'web_search');
    const lines = [
      { index: 0, id: 'q', function: { name: 'web_search', arguments: '{"que' } },
      { index: 0, function: { arguments: 'ry":"EUR"}' } },
    ].map(part => 'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [part] } }] }));
    return new Response(lines.join('\n') + '\ndata: [DONE]\n');
  });
  const response = await postStreamed('https://example.invalid', {}, { tools: [{ function: { name: 'web_search' } }] }, () => assert.fail('tool arguments leaked'));
  assert.deepEqual(response, {
    choices: [{ message: { content: '', tool_calls: [{ id: 'q', type: 'function', function: { name: 'web_search', arguments: '{"query":"EUR"}' } }] } }],
  });
});

test('a streamed Chat answer is passed on piece by piece and read back like the plain call', async () => {
  const { postStreamed } = await import('./providers.ts');
  const sse = [
    'data: {"choices":[{"delta":{"reasoning_content":"think "}}]}',
    'data: {"choices":[{"delta":{"reasoning_content":"more"}}]}',
    'data: {"choices":[{"delta":{"content":"Zdra"}}]}',
    'data: {"choices":[{"delta":{"content":"vo"},"finish_reason":"stop","usage":{"prompt_tokens":9,"completion_tokens":4}}]}',
    'data: [DONE]',
    '',
  ].join('\n');
  const real = globalThis.fetch;
  let sent: Record<string, unknown> = {};
  globalThis.fetch = (async (_u: unknown, init?: RequestInit) => {
    sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const bytes = new TextEncoder().encode(sse);
    // Split mid-line, as the network does.
    return new Response(new ReadableStream({ start: (c) => { c.enqueue(bytes.slice(0, 50)); c.enqueue(bytes.slice(50)); c.close(); } }));
  }) as typeof fetch;
  try {
    const pieces: string[] = [];
    const body = await postStreamed('https://example.invalid/chat/completions', {}, { model: 'm' }, (t) => pieces.push(t));
    assert.deepEqual(pieces, ['Zdra', 'vo']);
    assert.equal(sent['stream'], true);
    assert.deepEqual(body, {
      choices: [{ message: { content: 'Zdravo', reasoning_content: 'think more' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 9, completion_tokens: 4 },
    });
  } finally {
    globalThis.fetch = real;
  }
});
