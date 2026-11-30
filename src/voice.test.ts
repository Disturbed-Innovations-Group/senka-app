/**
 * The response shape is the whole risk here.
 *
 * Measured 2026-09-18: the dedicated speech model returns the transcript in
 * `parts[0].audioTranscription.text`, while the general models return it in
 * `parts[0].text`. Reading only `text` reported "no text (finishReason: STOP)"
 * over a perfect transcript that was sitting in the response -- a failure that
 * looked exactly like a broken microphone.
 *
 * These tests drive `transcribe` against a stubbed fetch carrying the REAL
 * response bodies, captured from the live API rather than invented.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcribe, transcriptionKeyName, TranscriptionUnavailable } from './voice.ts';
import { availability } from './providers.ts';

const AUDIO = Buffer.from([0x52, 0x49, 0x46, 0x46]);

test('dictation may spend its key (the owner asked for it back, 2026-09-26)', () => {
  // There is no test opt-in anywhere in this file, deliberately: what this
  // measures is the daemon's REAL behaviour, not a permission a test handed out.
  // From 2026-09-24 to 2026-09-26 it asserted the opposite -- null, microphone
  // hidden -- and the owner reversed it: dictation is one short call he starts by
  // hand, not a worker billing per token.
  const saved = process.env['GOOGLE_AI_API_KEY'];
  process.env['GOOGLE_AI_API_KEY'] = 'present-and-allowed';
  try {
    assert.equal(
      transcriptionKeyName(),
      'GOOGLE_AI_API_KEY',
      'the key is used, so the microphone is offered',
    );
  } finally {
    if (saved === undefined) delete process.env['GOOGLE_AI_API_KEY'];
    else process.env['GOOGLE_AI_API_KEY'] = saved;
  }
});

test('a provider that borrows the id "voice" is still refused a key', () => {
  // The allowance is for DICTATION, not for a worker that happens to carry its
  // name. Ids are not a closed set -- state/providers.json may name any id
  // matching /^[a-z0-9][a-z0-9-]*$/ -- and before the worker gate was split out,
  // such an entry passed availability() as a routable worker AND skipped host
  // pinning, which covers only the KEY_FUNDED ids. That is why dictation asks
  // `mayUseKey` and everything that routes a turn asks `mayWorkerUseKey`.
  const a = availability({
    id: 'voice',
    label: 'a worker borrowing the dictation id',
    wire: 'gemini',
    baseUrl: 'https://example.invalid/v1',
    model: 'anything',
    keyEnv: ['GOOGLE_AI_API_KEY'],
    maxTokens: 1024,
    capabilities: [],
  });
  assert.equal(a.ok, false);
  assert.match(a.ok === false ? a.why : '', /not called with an API key/);
});

/** Swap global fetch for one call, restoring it even when the test throws. */
async function withFetch<T>(body: unknown, status: number, fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

/** The key is read from the environment, so tests must provide one. */
async function withKey<T>(fn: () => Promise<T>): Promise<T> {
  const had = transcriptionKeyName() !== null;
  if (had) return fn();
  process.env['GOOGLE_AI_API_KEY'] = 'test-key';
  try {
    return await fn();
  } finally {
    delete process.env['GOOGLE_AI_API_KEY'];
  }
}

test('the speech model transcript is read from audioTranscription', async () => {
  // The exact shape the live gemini-3.5-transcribe returned.
  const body = {
    candidates: [
      {
        content: {
          parts: [{ audioTranscription: { text: 'Hello, this is a test of the transcription system.' } }],
        },
        finishReason: 'STOP',
      },
    ],
  };

  const r = await withKey(() => withFetch(body, 200, () => transcribe(AUDIO, 'audio/wav')));
  assert.equal(r.text, 'Hello, this is a test of the transcription system.');
});

test('a general model transcript is still read from text', async () => {
  const body = {
    candidates: [{ content: { parts: [{ text: 'plain text answer' }] }, finishReason: 'STOP' }],
  };
  const r = await withKey(() => withFetch(body, 200, () => transcribe(AUDIO, 'audio/wav')));
  assert.equal(r.text, 'plain text answer');
});

test('a genuinely empty response is a failure, not an empty string', async () => {
  // Silently inserting nothing into the composer looks like the microphone
  // failed, and the user cannot tell which of the two happened.
  const body = { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] };
  await withKey(() =>
    withFetch(body, 200, async () => {
      await assert.rejects(
        () => transcribe(AUDIO, 'audio/wav'),
        (e: unknown) => e instanceof TranscriptionUnavailable && e.reason === 'rejected',
      );
    }),
  );
});

test('an HTTP error is classified as rejected, carrying the service message', async () => {
  await withKey(() =>
    withFetch({ error: { message: 'model not found' } }, 404, async () => {
      await assert.rejects(
        () => transcribe(AUDIO, 'audio/wav'),
        (e: unknown) =>
          e instanceof TranscriptionUnavailable && e.reason === 'rejected' && /404/.test(e.message),
      );
    }),
  );
});

test('a 200 that is not JSON is rejected, not reported as a network failure', async () => {
  // A proxy or a captive portal answering for the service: `res.json()` threw a
  // bare SyntaxError from outside any catch, and the route relabelled it
  // 'transport' -- sending the operator to check a connection that worked.
  const real = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response('<html>captive portal</html>', {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })) as typeof fetch;
  try {
    await withKey(async () => {
      await assert.rejects(
        () => transcribe(AUDIO, 'audio/wav'),
        (e: unknown) =>
          e instanceof TranscriptionUnavailable && e.reason === 'rejected' && /not JSON/.test(e.message),
      );
    });
  } finally {
    globalThis.fetch = real;
  }
});

test('a missing key is distinguishable from a rejected recording', async () => {
  const saved = { a: process.env['GOOGLE_AI_API_KEY'], b: process.env['GEMINI_API_KEY'] };
  delete process.env['GOOGLE_AI_API_KEY'];
  delete process.env['GEMINI_API_KEY'];
  try {
    await assert.rejects(
      () => transcribe(AUDIO, 'audio/wav'),
      (e: unknown) => e instanceof TranscriptionUnavailable && e.reason === 'no-key',
    );
  } finally {
    if (saved.a !== undefined) process.env['GOOGLE_AI_API_KEY'] = saved.a;
    if (saved.b !== undefined) process.env['GEMINI_API_KEY'] = saved.b;
  }
});

test('the codec suffix is stripped from the mime type', async () => {
  // MediaRecorder reports `audio/webm;codecs=opus`; the API wants the bare type,
  // and declaring the wrong one makes it reject a perfectly good recording with
  // an error that reads like a bad key.
  let sent: string | null = null;
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const parsed = JSON.parse(String(init.body)) as {
      contents: { parts: { inlineData?: { mimeType: string } }[] }[];
    };
    sent = parsed.contents[0]?.parts.find((p) => p.inlineData !== undefined)?.inlineData?.mimeType ?? null;
    return new Response(
      JSON.stringify({ candidates: [{ content: { parts: [{ audioTranscription: { text: 'ok' } }] } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    await withKey(() => transcribe(AUDIO, 'audio/webm;codecs=opus'));
    assert.equal(sent, 'audio/webm');
  } finally {
    globalThis.fetch = real;
  }
});
