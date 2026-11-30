/**
 * tts.ts: markdown stripping, the length cap, the WAV header (byte-exact),
 * cache round-trip, and which backend gets picked.
 *
 * The live vendor calls themselves are NOT mocked-and-asserted-on here --
 * `voice.test.ts`'s own header explains why: a test that matches the SHAPE of
 * a fetch call cannot tell you the real vendor still accepts it. That is
 * proven instead by a real call, reported in the swarm final report. What
 * belongs in a unit test is everything pure: text transforms, byte layout,
 * and the cache/selection logic around the network call.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  stripForSpeech,
  capForSpeech,
  wrapPcmAsWav,
  fromGeminiInline,
  synthesize,
  speakUnavailableWhy,
  voiceOutStatus,
  evictIfOversize,
  SpeechUnavailable,
  SPEECH_MAX_CHARS,
} from './tts.ts';
import { permitKeysForTests } from './providers.ts';

// ------------------------------------------------------------- stripForSpeech

test('strips a fenced code block to a spoken placeholder', () => {
  const out = stripForSpeech('Here is the fix:\n```ts\nconst x = 1;\n```\nDone.');
  assert.match(out, /code block omitted/);
  assert.doesNotMatch(out, /const x = 1/);
});

test('an unterminated fence at the end of a truncated stream is still omitted', () => {
  const out = stripForSpeech('answer so far\n```js\nfunction f() {');
  assert.match(out, /code block omitted/);
  assert.doesNotMatch(out, /function f/);
});

test('inline code keeps its content, drops the backticks', () => {
  assert.equal(stripForSpeech('run `npm test` now'), 'run npm test now');
});

test('headings, bullets, numbered lists and blockquotes lose their markers', () => {
  const out = stripForSpeech('# Title\n\n- one\n- two\n\n1. first\n2. second\n\n> a quote');
  assert.doesNotMatch(out, /[#\->]/);
  assert.match(out, /Title/);
  assert.match(out, /one/);
  assert.match(out, /first/);
  assert.match(out, /a quote/);
});

test('bold, italic and strikethrough read as plain words', () => {
  assert.equal(stripForSpeech('**bold** and *italic* and ~~gone~~'), 'bold and italic and gone');
});

test('a link reads as its label, an image as its alt text or "image"', () => {
  assert.equal(stripForSpeech('see [the docs](https://example.com)'), 'see the docs');
  assert.equal(stripForSpeech('![a diagram](x.png)'), 'a diagram');
  assert.equal(stripForSpeech('![](x.png)'), 'image');
});

test('table pipes become a pause rather than being read as characters', () => {
  assert.doesNotMatch(stripForSpeech('| a | b |'), /\|/);
});

// ---------------------------------------------------------------- capForSpeech

test('text under the cap is returned unchanged', () => {
  const text = 'a short answer';
  assert.equal(capForSpeech(text), text);
});

test('text over the cap is cut at a word boundary and says the rest is on screen', () => {
  const text = 'word '.repeat(2000).trim();
  const out = capForSpeech(text);
  assert.ok(out.length < text.length);
  assert.match(out, /rest is on screen/);
  // No word was sliced in half by the cut.
  assert.doesNotMatch(out.replace('... the rest is on screen.', ''), /\bwor\b|\bord\b/);
});

test('the default cap matches the documented ~1500 characters', () => {
  assert.equal(SPEECH_MAX_CHARS, 1500);
});

// ----------------------------------------------------------------- WAV header

test('wrapPcmAsWav produces a byte-exact 44-byte canonical header', () => {
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]); // 4 samples, 16-bit mono
  const wav = wrapPcmAsWav(pcm, 24000, 1, 16);

  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length);
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE');
  assert.equal(wav.subarray(12, 16).toString('ascii'), 'fmt ');
  assert.equal(wav.readUInt32LE(16), 16); // fmt chunk size
  assert.equal(wav.readUInt16LE(20), 1); // PCM
  assert.equal(wav.readUInt16LE(22), 1); // mono
  assert.equal(wav.readUInt32LE(24), 24000); // sample rate
  assert.equal(wav.readUInt32LE(28), 24000 * 1 * 2); // byte rate
  assert.equal(wav.readUInt16LE(32), 2); // block align
  assert.equal(wav.readUInt16LE(34), 16); // bits per sample
  assert.equal(wav.subarray(36, 40).toString('ascii'), 'data');
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});

test('fromGeminiInline passes an already-RIFF-wrapped response through untouched', () => {
  // The shape measured live 2026-09-29: Gemini's own inline audio was already
  // a complete WAV file, contradicting the "raw PCM" documentation this
  // module was first written against.
  const already = wrapPcmAsWav(Buffer.from([9, 9, 9, 9]), 24000, 1, 16);
  const out = fromGeminiInline(already.toString('base64'), 'audio/wav');
  assert.deepEqual(out, already);
});

test('fromGeminiInline wraps genuinely raw PCM using the rate in the mime type', () => {
  const pcm = Buffer.from([1, 2, 3, 4]);
  const out = fromGeminiInline(pcm.toString('base64'), 'audio/L16;rate=16000');
  assert.equal(out.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(out.readUInt32LE(24), 16000);
  assert.deepEqual(out.subarray(44), pcm);
});

test('fromGeminiInline defaults to 24000 Hz when the mime carries no rate', () => {
  const pcm = Buffer.from([1, 2]);
  const out = fromGeminiInline(pcm.toString('base64'), 'audio/L16');
  assert.equal(out.readUInt32LE(24), 24000);
});

// --------------------------------------------------------------- availability

test('speakUnavailableWhy names the key rule when no key may be spent', () => {
  // No test opt-in here on purpose -- this measures the REAL policy, same as
  // voice.test.ts's own first test does for dictation.
  const why = speakUnavailableWhy();
  if (why !== null) assert.match(why, /DeepSeek and Kimi|no speech key/);
});

test('voiceOutStatus reports both backends independently', async () => {
  const restore = permitKeysForTests(['voice']);
  const savedEleven = process.env['ELEVENLABS_API_KEY'];
  const savedGoogle = process.env['GOOGLE_AI_API_KEY'];
  delete process.env['ELEVENLABS_API_KEY'];
  delete process.env['GOOGLE_AI_API_KEY'];
  try {
    const status = voiceOutStatus();
    assert.equal(status.elevenlabs, false);
    assert.equal(status.gemini, false);
  } finally {
    restore();
    if (savedEleven !== undefined) process.env['ELEVENLABS_API_KEY'] = savedEleven;
    if (savedGoogle !== undefined) process.env['GOOGLE_AI_API_KEY'] = savedGoogle;
  }
});

// -------------------------------------------------------------- synthesize()

async function withTempState<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-tts-test-'));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('synthesize refuses with a named reason when no key is present', async () => {
  const savedEleven = process.env['ELEVENLABS_API_KEY'];
  const savedGoogle = process.env['GOOGLE_AI_API_KEY'];
  const savedGemini = process.env['GEMINI_API_KEY'];
  delete process.env['ELEVENLABS_API_KEY'];
  delete process.env['GOOGLE_AI_API_KEY'];
  delete process.env['GEMINI_API_KEY'];
  try {
    await withTempState(async (dir) => {
      await assert.rejects(
        () => synthesize(dir, 'hello'),
        (e: unknown) => e instanceof SpeechUnavailable && (e.reason === 'no-key' || e.reason === 'policy'),
      );
    });
  } finally {
    if (savedEleven !== undefined) process.env['ELEVENLABS_API_KEY'] = savedEleven;
    if (savedGoogle !== undefined) process.env['GOOGLE_AI_API_KEY'] = savedGoogle;
    if (savedGemini !== undefined) process.env['GEMINI_API_KEY'] = savedGemini;
  }
});

test('synthesize refuses text that strips to nothing, without calling any backend', async () => {
  process.env['ELEVENLABS_API_KEY'] = 'test-key';
  const real = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    throw new Error('should not be called');
  }) as typeof fetch;
  try {
    await withTempState(async (dir) => {
      // Pure markdown punctuation, nothing a listener would hear as words --
      // strips to the empty string, unlike a code block (which becomes the
      // spoken placeholder "code block omitted" and is correctly non-empty).
      await assert.rejects(
        () => synthesize(dir, '# \n---\n> \n'),
        (e: unknown) => e instanceof SpeechUnavailable && e.reason === 'rejected',
      );
    });
    assert.equal(called, false);
  } finally {
    globalThis.fetch = real;
    delete process.env['ELEVENLABS_API_KEY'];
  }
});

test('synthesize caches on disk and the second call makes no network request', async () => {
  process.env['ELEVENLABS_API_KEY'] = 'test-key';
  let calls = 0;
  const real = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(Buffer.from([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  }) as typeof fetch;
  try {
    await withTempState(async (dir) => {
      const first = await synthesize(dir, 'a cacheable sentence');
      assert.equal(first.cached, false);
      assert.equal(calls, 1);

      const second = await synthesize(dir, 'a cacheable sentence');
      assert.equal(second.cached, true);
      assert.equal(calls, 1, 'no second network call for the same text/backend/voice');
      assert.deepEqual(second.audio, first.audio);
      assert.equal(second.mime, first.mime);
    });
  } finally {
    globalThis.fetch = real;
    delete process.env['ELEVENLABS_API_KEY'];
  }
});

test('synthesize falls back to Gemini when ElevenLabs rejects the call, and records ElevenLabs as degraded', async () => {
  process.env['ELEVENLABS_API_KEY'] = 'bad-key';
  process.env['GOOGLE_AI_API_KEY'] = 'test-key';
  const real = globalThis.fetch;
  const wav = wrapPcmAsWav(Buffer.from([5, 6, 7, 8]), 24000, 1, 16);
  globalThis.fetch = (async (url: string | URL) => {
    const s = String(url);
    if (s.includes('elevenlabs.io')) {
      return new Response('unauthorized', { status: 401 });
    }
    if (s.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }] } }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`unexpected url ${s}`);
  }) as typeof fetch;
  try {
    await withTempState(async (dir) => {
      const result = await synthesize(dir, 'fallback please');
      assert.equal(result.backend, 'gemini');
      assert.deepEqual(result.audio, wav);

      // The status endpoint's contract: a backend whose key exists but whose
      // last real call failed is DISTINGUISHABLE from one that is genuinely
      // fine -- otherwise "elevenlabs: true" would look identical whether it
      // is silently failing every call or actually working (silent-failure-
      // hunter finding, 2026-09-29).
      const status = voiceOutStatus();
      assert.equal(status.elevenlabs, true, 'the key is present, so it is still reported as configured');
      assert.ok(status.degraded['elevenlabs'], 'but its last failure is recorded');
      assert.match(status.degraded['elevenlabs'].reason, /401/);
    });
  } finally {
    globalThis.fetch = real;
    delete process.env['ELEVENLABS_API_KEY'];
    delete process.env['GOOGLE_AI_API_KEY'];
  }
});

test('a Gemini response with no audio part names the finishReason/blockReason, not just "no audio"', async () => {
  process.env['GOOGLE_AI_API_KEY'] = 'test-key';
  const real = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }],
        promptFeedback: { blockReason: 'SAFETY' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;
  try {
    await withTempState(async (dir) => {
      await assert.rejects(
        () => synthesize(dir, 'a sentence that trips a safety filter'),
        (e: unknown) => e instanceof SpeechUnavailable && /finishReason=SAFETY/.test(e.message) && /blockReason=SAFETY/.test(e.message),
      );
    });
  } finally {
    globalThis.fetch = real;
    delete process.env['GOOGLE_AI_API_KEY'];
  }
});

test('a backend that succeeds again is no longer reported as degraded', async () => {
  process.env['ELEVENLABS_API_KEY'] = 'test-key';
  const real = globalThis.fetch;
  let attempt = 0;
  globalThis.fetch = (async () => {
    attempt++;
    if (attempt === 1) return new Response('rate limited', { status: 429 });
    return new Response(Buffer.from([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  }) as typeof fetch;
  try {
    await withTempState(async (dir) => {
      await assert.rejects(() => synthesize(dir, 'first call fails'));
      assert.ok(voiceOutStatus().degraded['elevenlabs'], 'recorded after the failure');

      const result = await synthesize(dir, 'second call, different text, succeeds');
      assert.equal(result.backend, 'elevenlabs');
      assert.equal(voiceOutStatus().degraded['elevenlabs'], undefined, 'cleared after the next success');
    });
  } finally {
    globalThis.fetch = real;
    delete process.env['ELEVENLABS_API_KEY'];
  }
});

test('evictIfOversize removes the OLDEST entry first, and stops once under the cap', async () => {
  await withTempState(async (dir) => {
    const dirTts = join(dir, 'tts');
    await mkdir(dirTts, { recursive: true });
    const oldest = 'aaaa';
    const middle = 'bbbb';
    const newest = 'cccc';
    for (const [key, age] of [[oldest, 3], [middle, 2], [newest, 1]] as const) {
      await writeFile(join(dirTts, `${key}.bin`), Buffer.alloc(100, 1));
      await writeFile(join(dirTts, `${key}.json`), JSON.stringify({ mime: 'audio/mpeg', backend: 'elevenlabs' }));
      const { utimes } = await import('node:fs/promises');
      const at = new Date(Date.now() - age * 60_000);
      await utimes(join(dirTts, `${key}.bin`), at, at);
    }

    // Cap set to fit only ONE of the three 100-byte entries: the sweep must
    // remove the two oldest and leave exactly the newest.
    await evictIfOversize(dir, 150);

    assert.equal(await readFile(join(dirTts, `${oldest}.bin`)).catch(() => null), null, 'oldest removed');
    assert.equal(await readFile(join(dirTts, `${oldest}.json`)).catch(() => null), null, 'oldest sidecar removed too');
    assert.equal(await readFile(join(dirTts, `${middle}.bin`)).catch(() => null), null, 'second-oldest removed');
    assert.notEqual(await readFile(join(dirTts, `${newest}.bin`)).catch(() => null), null, 'newest kept');
  });
});

test('evictIfOversize does nothing while the directory is under the cap', async () => {
  await withTempState(async (dir) => {
    const dirTts = join(dir, 'tts');
    await mkdir(dirTts, { recursive: true });
    await writeFile(join(dirTts, 'x.bin'), Buffer.alloc(50, 1));
    await writeFile(join(dirTts, 'x.json'), JSON.stringify({ mime: 'audio/mpeg', backend: 'elevenlabs' }));
    await evictIfOversize(dir, 1000);
    assert.notEqual(await readFile(join(dirTts, 'x.bin')).catch(() => null), null);
  });
});
