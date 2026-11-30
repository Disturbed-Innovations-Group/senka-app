/**
 * Gemini's thought_signature, carried both ways.
 *
 * Measured live 2026-09-18: Gemini 3.1 attaches a thought_signature to every
 * functionCall and answers 400 on the NEXT request if history comes back
 * without it. The adapter read functionCall and dropped the signature, so
 * Gemini could do exactly one tool step and then failed -- which read as
 * "Gemini is broken at agentic work" rather than "we dropped a field".
 *
 * The error that revealed it was invisible until the same day's redaction fix
 * started including the vendor's response body: before that, the failure said
 * only "-> 400".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProvider, permitKeysForTests, type Message } from './providers.ts';
import { GEMINI_DIALECT } from './test-fixtures/gemini-dialect.ts';

const GEMINI = GEMINI_DIALECT;

// The daemon never calls Gemini with a key any more (2026-09-24: it runs on
// the Google AI Pro plan through agy). These tests are about the Gemini
// DIALECT, which stays for a key-funded vendor; they opt in explicitly.
permitKeysForTests(['gemini-dialect']);

/** Captures the request body instead of sending it. */
function capture(): { calls: Record<string, unknown>[]; fetch: typeof globalThis.fetch } {
  const calls: Record<string, unknown>[] = [];
  const fake = (async (_url: string, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch: fake };
}

/** One part of one candidate, as the API actually returns it. */
function replies(parts: unknown[]): typeof globalThis.fetch {
  return (async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof globalThis.fetch;
}

test('a signature on an incoming function call is kept', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = replies([
    { functionCall: { name: 'read', args: { path: 'x.ts' } }, thoughtSignature: 'sig-abc123' },
  ]);
  process.env['GOOGLE_AI_API_KEY'] ??= 'test-key';

  try {
    const turn = await createProvider(GEMINI).send([{ role: 'user', content: 'read it' }], [], 'sys');
    assert.equal(turn.toolCalls.length, 1);
    assert.equal(turn.toolCalls[0]?.signature, 'sig-abc123', 'the signature survives the read');
  } finally {
    globalThis.fetch = real;
  }
});

test('the signature goes back attached to the same call', async () => {
  // This is the request that used to be refused.
  const real = globalThis.fetch;
  const cap = capture();
  globalThis.fetch = cap.fetch;
  process.env['GOOGLE_AI_API_KEY'] ??= 'test-key';

  const history: Message[] = [
    { role: 'user', content: 'read it' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'read', name: 'read', input: { path: 'x.ts' }, signature: 'sig-abc123' }],
    },
    { role: 'tool', content: 'file contents', toolCallId: 'read' },
  ];

  try {
    await createProvider(GEMINI).send(history, [], 'sys');

    const contents = cap.calls[0]?.['contents'] as { role: string; parts: Record<string, unknown>[] }[];
    const modelTurn = contents.find((c) => c.role === 'model');
    const callPart = modelTurn?.parts.find((p) => p['functionCall'] !== undefined);

    assert.notEqual(callPart, undefined, 'the call is in the history');
    assert.equal(callPart?.['thoughtSignature'], 'sig-abc123', 'and it carries its signature');
  } finally {
    globalThis.fetch = real;
  }
});

test('a call with no signature sends no empty field', async () => {
  // Other vendors have no such concept; sending thoughtSignature: undefined
  // would be a field Gemini has to interpret rather than an absent one.
  const real = globalThis.fetch;
  const cap = capture();
  globalThis.fetch = cap.fetch;
  process.env['GOOGLE_AI_API_KEY'] ??= 'test-key';

  try {
    await createProvider(GEMINI).send(
      [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: '', toolCalls: [{ id: 'read', name: 'read', input: {} }] },
      ],
      [],
      'sys',
    );

    const contents = cap.calls[0]?.['contents'] as { role: string; parts: Record<string, unknown>[] }[];
    const callPart = contents.find((c) => c.role === 'model')?.parts.find((p) => p['functionCall'] !== undefined);

    assert.ok(callPart !== undefined);
    assert.ok(!('thoughtSignature' in callPart), 'the key is absent, not present and empty');
  } finally {
    globalThis.fetch = real;
  }
});
