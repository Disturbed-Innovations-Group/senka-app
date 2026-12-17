/**
 * Voice OUT, the other half of voice.ts.
 *
 * voice.ts turns the owner's speech into text (the browser records, Gemini
 * transcribes). This turns Senka's ANSWER into speech, so a phone held to an
 * ear can carry the whole conversation without a screen. Two backends, tried
 * in order:
 *
 *   ElevenLabs   preferred for Serbian: a purpose-built TTS vendor, and the
 *                owner dictates in Serbian constantly. `eleven_v4` is the
 *                model verified 2026-09-29 to LIST `sr` among its supported
 *                languages (`GET /v1/models`) -- `eleven_multilingual_v2`,
 *                the older default most examples use, does not.
 *   Gemini TTS   `gemini-3.8-flash-tts`, verified live 2026-09-29 against
 *                this key's own `GET /v1beta/models` listing (the model
 *                catalogue changes under a fixed id -- `gemini-3-pro` was
 *                already found not to exist in voice.ts's own history, which
 *                is why this is checked here rather than assumed).
 *
 * Both keys are read by NAME through providers.ts's lookup, exactly like
 * voice.ts: the store wins over the environment, and a key typed into
 * Settings works here without a restart.
 *
 * Neither backend is a WORKER in providers.ts's sense (KEY_FUNDED) -- this is
 * not routing a turn to a model, it is one short render of text Senka already
 * decided to say. The same reasoning that got dictation its own allowance
 * (`KEY_ALLOWED_NOT_WORK` in providers.ts) applies here, so speech is gated by
 * the SAME 'voice' permission rather than a new one: a key that may transcribe
 * the owner's voice may also speak Senka's.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, readdir, stat, rm, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { lookupKey, mayUseKey, redact } from './providers.ts';
import { BudgetError, costFromUsage, googleBudget } from './google-budget.ts';

export interface SynthResult {
  readonly audio: Buffer;
  readonly mime: string;
  /** Which backend actually spoke, for the UI and for tests. */
  readonly backend: 'elevenlabs' | 'gemini';
  /** True when this came back from the on-disk cache rather than a fresh call. */
  readonly cached: boolean;
}

export class SpeechUnavailable extends Error {
  readonly reason: 'no-key' | 'policy' | 'rejected' | 'transport';

  constructor(reason: 'no-key' | 'policy' | 'rejected' | 'transport', message: string) {
    super(message);
    this.reason = reason;
    this.name = 'SpeechUnavailable';
  }
}

const ELEVEN_KEY = 'ELEVENLABS_API_KEY';
const GEMINI_KEY_NAMES = ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'] as const;

/**
 * Verified live 2026-09-29 (see file header). `eleven_v4` over
 * `eleven_multilingual_v2`, `eleven_turbo_v2_5` and `eleven_flash_v2_5`
 * specifically because those three's `GET /v1/models` language lists do NOT
 * include `sr` -- only `eleven_v4`, `eleven_v4_turbo`, `eleven_v3` and
 * `eleven_v3_conversational` do, and v4 is ElevenLabs's current main line.
 */
const ELEVEN_MODEL = 'eleven_v4';

/** A neutral, clearly-spoken default voice. Any voice id on the account works. */
const ELEVEN_DEFAULT_VOICE = 'EXAVITQu4vr4xnSDxMaL'; // "Sarah"

/**
 * Verified live 2026-09-29 against this key's own model listing -- NOT copied
 * from documentation, which is exactly the mistake voice.ts's own history
 * warns about (a `gemini-3-pro` chat model that does not exist). The
 * `-preview` siblings (`gemini-3.1-flash-tts-preview`) are older previews of
 * the same line; this is the current non-preview id.
 */
const GEMINI_MODEL = 'gemini-3.8-flash-tts';

/** A default Gemini prebuilt voice. Any of the documented prebuilt names works. */
const GEMINI_DEFAULT_VOICE = 'Kore';

export interface SpeakOptions {
  readonly voice?: string;
  readonly lang?: string;
}

/** Which backends this process could actually use, for /api/status. */
export interface VoiceOutStatus {
  readonly elevenlabs: boolean;
  readonly gemini: boolean;
  /**
   * A backend whose key is PRESENT but whose last real call failed, with when
   * and why -- so the owner can tell "ElevenLabs is configured and working"
   * apart from "ElevenLabs is configured and has been silently failing every
   * call for three days while Gemini quietly covers for it" (found by
   * silent-failure-hunter, 2026-09-29: `voiceOutStatus` reported a backend as
   * available purely because its key existed, with no way to learn it had
   * been rejecting every request). Cleared on the backend's next success.
   */
  readonly degraded: { readonly [backend: string]: { readonly at: number; readonly reason: string } };
}

/** The last failure per backend, kept only long enough to report it. See VoiceOutStatus.degraded. */
const lastFailure = new Map<'elevenlabs' | 'gemini', { at: number; reason: string }>();

/** May a key be spent on speech at all -- the same rule voice.ts answers for dictation. */
function speechAllowed(): boolean {
  return mayUseKey('voice');
}

function elevenKey(): string | null {
  if (!speechAllowed()) return null;
  return lookupKey(ELEVEN_KEY);
}

function geminiKey(): string | null {
  if (!speechAllowed()) return null;
  for (const n of GEMINI_KEY_NAMES) {
    const v = lookupKey(n);
    if (v !== null) return v;
  }
  return null;
}

/** Which backends are live right now, for the status endpoint. */
export function voiceOutStatus(): VoiceOutStatus {
  return {
    elevenlabs: elevenKey() !== null,
    gemini: geminiKey() !== null,
    degraded: Object.fromEntries([...lastFailure].map(([k, v]) => [k, v])),
  };
}

/** Why speech is unavailable, in the owner's terms, or null when at least one backend works. */
export function speakUnavailableWhy(): string | null {
  if (!speechAllowed()) {
    return 'speech is off: only DeepSeek and Kimi may use an API key for work, and dictation/speech is the one allowance outside that -- it is currently off';
  }
  if (elevenKey() === null && geminiKey() === null) {
    return `no speech key in this process: set ${ELEVEN_KEY} or ${GEMINI_KEY_NAMES.join('/')}, or save one in Settings`;
  }
  return null;
}

// ---------------------------------------------------------------- markdown

/**
 * Strip markdown and code so text-to-speech does not read out `**`, `#`, or
 * try to pronounce a diff. A code block becomes a short spoken placeholder --
 * dropping it silently would make an answer with a snippet in it skip
 * straight from "here is the fix" to nothing, which sounds like the
 * connection cut rather than like a deliberate omission.
 */
export function stripForSpeech(text: string): string {
  let out = text;

  // Fenced code blocks first, before any other rule can reach inside one and
  // mangle code that was never meant to be read as prose.
  out = out.replace(/```[\s\S]*?```/g, () => ' code block omitted. ');
  // An unterminated fence (a truncated stream) still reads as one block
  // rather than leaking a stray ``` into speech.
  out = out.replace(/```[\s\S]*$/g, () => ' code block omitted. ');

  out = out.replace(/`([^`]+)`/g, '$1'); // inline code: read the content, not the ticks
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => (alt ? String(alt) : 'image')); // images
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1'); // links: read the label
  out = out.replace(/^#{1,6}\s+/gm, ''); // headings
  out = out.replace(/^\s{0,3}>\s?/gm, ''); // blockquotes
  out = out.replace(/^\s*[-*+]\s+/gm, ''); // bullet markers
  out = out.replace(/^\s*\d+[.)]\s+/gm, ''); // numbered list markers
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1'); // bold
  out = out.replace(/\*([^*]+)\*/g, '$1'); // italics
  out = out.replace(/__([^_]+)__/g, '$1');
  out = out.replace(/_([^_]+)_/g, '$1');
  out = out.replace(/~~([^~]+)~~/g, '$1'); // strikethrough
  out = out.replace(/^\s*[-*_]{3,}\s*$/gm, ''); // horizontal rules
  out = out.replace(/\|/g, ' '); // table pipes: read as a pause, not the character
  // Any lines left blank by the stripping above collapse to one, so the
  // remaining text reads as continuous prose rather than counting pauses.
  out = out.replace(/\n{3,}/g, '\n\n');

  return out.trim();
}

/**
 * How much text one call is willing to speak. A long report is capped rather
 * than sent whole -- the owner is meant to glance at the screen for the rest,
 * and a multi-minute synthesis call is a bad way to find that out.
 */
export const SPEECH_MAX_CHARS = 1500;

/** Apply the length cap, saying so in words rather than just truncating silently. */
export function capForSpeech(text: string, max: number = SPEECH_MAX_CHARS): string {
  if (text.length <= max) return text;
  // Cut at the last sentence or word boundary before the limit, so the spoken
  // clip does not end mid-word.
  const slice = text.slice(0, max);
  const lastBreak = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('\n'), slice.lastIndexOf(' '));
  const cut = lastBreak > max * 0.5 ? slice.slice(0, lastBreak + 1) : slice;
  return `${cut.trim()} ... the rest is on screen.`;
}

// -------------------------------------------------------------------- WAV

/**
 * Wrap raw 16-bit PCM in a canonical 44-byte WAV header.
 *
 * Exported and pure so a test can check it BYTE FOR BYTE -- the shape a test
 * merely describing this function cannot catch. Not currently reached from
 * `synthesize`: the live Gemini TTS call (2026-09-29, see file header) already
 * returns a complete RIFF/WAV file with its own header, contradicting the
 * documentation this function was written against, which describes Gemini TTS
 * as raw PCM the caller must wrap. Kept, and used defensively in
 * `fromGeminiInline`, for the day a response comes back as bare PCM instead --
 * a `RIFF` sniff decides which case this is, rather than assuming either way.
 */
export function wrapPcmAsWav(pcm: Buffer, sampleRate: number, channels: number, bitsPerSample: number): Buffer {
  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * `mimeType` on Gemini's inline audio part looks like `audio/L16;rate=24000`
 * when it IS raw PCM, or plain `audio/wav` when the vendor already wrapped it
 * (measured live 2026-09-29 -- see file header). Sniffing the bytes for a
 * `RIFF` tag, rather than trusting the mime string alone, means a future
 * response that keeps the old mime but changes its actual shape (or vice
 * versa) is still handled by what the bytes ARE.
 */
export function fromGeminiInline(base64: string, mimeType: string): Buffer {
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'RIFF') return bytes;

  const rateMatch = /rate=(\d+)/.exec(mimeType);
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
  return wrapPcmAsWav(bytes, sampleRate, 1, 16);
}

// ----------------------------------------------------------------- backends

async function synthesizeElevenLabs(text: string, voice: string | undefined): Promise<SynthResult> {
  const key = elevenKey();
  if (key === null) throw new SpeechUnavailable('no-key', 'no ElevenLabs key in this process');

  const voiceId = voice ?? ELEVEN_DEFAULT_VOICE;
  let res: Response;
  try {
    res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
      method: 'POST',
      headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
      body: JSON.stringify({
        text,
        model_id: ELEVEN_MODEL,
        voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      }),
    });
  } catch (e) {
    throw new SpeechUnavailable('transport', redact((e as Error).message));
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new SpeechUnavailable('rejected', redact(`ElevenLabs HTTP ${res.status}: ${body.slice(0, 300)}`));
  }

  const audio = Buffer.from(await res.arrayBuffer());
  return { audio, mime: 'audio/mpeg', backend: 'elevenlabs', cached: false };
}

async function synthesizeGemini(text: string, voice: string | undefined): Promise<SynthResult> {
  const key = geminiKey();
  if (key === null) throw new SpeechUnavailable('no-key', 'no Google AI key in this process');

  // Taken before the call: the text, and speech at about 12 characters and 25 tokens a second.
  let reserved: number;
  try {
    reserved = googleBudget().reserve(GEMINI_MODEL, (text.length / 3 + (text.length / 12) * 25 * 18) / 1e6);
  } catch (e) {
    if (e instanceof BudgetError) throw new SpeechUnavailable('policy', e.message);
    throw e;
  }

  let res: Response;
  try {
    res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text }] }],
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice ?? GEMINI_DEFAULT_VOICE } } },
          },
        }),
      },
    );
  } catch (e) {
    throw new SpeechUnavailable('transport', redact((e as Error).message));
  }

  if (!res.ok) {
    googleBudget().settle(reserved, 0); // refused: not billed
    const body = await res.text().catch(() => '');
    throw new SpeechUnavailable('rejected', redact(`HTTP ${res.status}: ${body.slice(0, 300)}`));
  }

  type SpeechReply = {
    usageMetadata?: unknown;
    candidates?: { content?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] }; finishReason?: string }[];
    promptFeedback?: { blockReason?: string };
  };
  let json: SpeechReply;
  try {
    json = (await res.json()) as SpeechReply;
  } catch (e) {
    throw new SpeechUnavailable('rejected', redact(`the service answered ${res.status} with a body that is not JSON: ${(e as Error).message}`));
  }

  googleBudget().settle(reserved, costFromUsage(GEMINI_MODEL, json.usageMetadata));

  const part = json.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data !== undefined)?.inlineData;
  if (part?.data === undefined) {
    // A 200 with no audio part is most often a safety refusal or a blocked
    // prompt, NOT a missing feature -- Gemini reports those through
    // finishReason/promptFeedback rather than an HTTP error, and "the
    // service returned no audio" alone would read identically whether the
    // cause was a safety block or a schema change upstream (the same trap
    // documented elsewhere in this codebase: the error must name what
    // actually happened, not just that something didn't).
    const finishReason = json.candidates?.[0]?.finishReason;
    const blockReason = json.promptFeedback?.blockReason;
    const detail = finishReason !== undefined || blockReason !== undefined
      ? ` (finishReason=${finishReason ?? '?'}, blockReason=${blockReason ?? '?'})`
      : '';
    throw new SpeechUnavailable('rejected', `the service returned no audio${detail}`);
  }

  const audio = fromGeminiInline(part.data, part.mimeType ?? 'audio/wav');
  return { audio, mime: 'audio/wav', backend: 'gemini', cached: false };
}

// -------------------------------------------------------------------- cache

/**
 * Cache directory, by content hash of exactly what would be sent to the
 * vendor (text + backend + voice) -- so the SAME answer read aloud twice (a
 * colleague reopening a session, or the "read again" the UI might offer)
 * costs one vendor call rather than one per press.
 */
function cacheKey(text: string, backend: string, voice: string): string {
  return createHash('sha256').update(`${backend}\u0000${voice}\u0000${text}`).digest('hex');
}

function cacheDir(stateRoot: string): string {
  return join(stateRoot, 'tts');
}

/**
 * Total bytes this cache may hold before the OLDEST files are evicted.
 * Generous on purpose -- an MP3 clip of an answer is tens of kilobytes, and
 * the point of the cap is to notice a runaway cache, not to churn it daily.
 */
export const CACHE_MAX_BYTES = 200_000_000;

async function readCache(stateRoot: string, key: string): Promise<SynthResult | null> {
  const dir = cacheDir(stateRoot);
  const meta = await readFile(join(dir, `${key}.json`), 'utf8').catch(() => null);
  if (meta === null) return null;
  let parsed: { mime: string; backend: 'elevenlabs' | 'gemini' };
  try {
    parsed = JSON.parse(meta) as { mime: string; backend: 'elevenlabs' | 'gemini' };
  } catch {
    return null;
  }
  const audio = await readFile(join(dir, `${key}.bin`)).catch(() => null);
  if (audio === null) return null;
  return { audio, mime: parsed.mime, backend: parsed.backend, cached: true };
}

async function writeCache(stateRoot: string, key: string, result: SynthResult): Promise<void> {
  const dir = cacheDir(stateRoot);
  await mkdir(dir, { recursive: true });
  // Written to a temp name and renamed into place, so a reader that lists the
  // directory mid-write never sees a half-written pair of files.
  const tmp = join(dir, `${key}.${process.pid}.tmp`);
  await writeFile(tmp, result.audio);
  await rename(tmp, join(dir, `${key}.bin`));
  await writeFile(join(dir, `${key}.json`), JSON.stringify({ mime: result.mime, backend: result.backend }), 'utf8');
  await evictIfOversize(stateRoot).catch((e: unknown) => {
    // Eviction is housekeeping, not correctness: a failed sweep leaves the
    // cache larger than it should be, which is recoverable, never a reason to
    // fail the speak request that just succeeded. Logged rather than fully
    // silent, though: a PERSISTENTLY failing sweep (a permissions problem, a
    // read-only mount) grows without bound with nothing on screen ever
    // saying so, which is worth one line in the server's own log even though
    // it must never fail the caller.
    console.warn('tts: cache eviction failed (the cache directory may grow unchecked until this is fixed)', e);
  });
}

/**
 * Delete the OLDEST cache entries until the directory is back under `cap`.
 *
 * `cap` is a parameter (defaulting to `CACHE_MAX_BYTES`) rather than a
 * hard-coded read of the constant, so a test can prove the SWEEP DIRECTION
 * (oldest first) without writing a 200 MB fixture to cross the real cap.
 */
export async function evictIfOversize(stateRoot: string, cap: number = CACHE_MAX_BYTES): Promise<void> {
  const dir = cacheDir(stateRoot);
  const names = await readdir(dir).catch(() => [] as string[]);
  const bins = names.filter((n) => n.endsWith('.bin'));
  const entries: { name: string; size: number; mtime: number }[] = [];
  let total = 0;
  for (const n of bins) {
    const s = await stat(join(dir, n)).catch(() => null);
    if (s === null) continue;
    entries.push({ name: n, size: s.size, mtime: s.mtimeMs });
    total += s.size;
  }
  if (total <= cap) return;
  entries.sort((a, b) => a.mtime - b.mtime);
  for (const e of entries) {
    if (total <= cap) break;
    const key = e.name.slice(0, -'.bin'.length);
    await rm(join(dir, e.name), { force: true });
    await rm(join(dir, `${key}.json`), { force: true });
    total -= e.size;
  }
}

// ------------------------------------------------------------------- entry

/**
 * Speak `text`: strip markdown, cap length, try the preferred backend, fall
 * back to the other, cache the result.
 *
 * `stateRoot` is the daemon's own state directory (same root `images.ts`
 * takes) -- never a path a caller not already trusted with the filesystem
 * supplies, which is why this takes it as a parameter rather than reading an
 * env var itself: the route below owns that decision, exactly as it owns
 * `sessionId` for images.
 */
export async function synthesize(
  stateRoot: string,
  text: string,
  opts: SpeakOptions = {},
): Promise<SynthResult> {
  if (!speechAllowed()) {
    throw new SpeechUnavailable('policy', speakUnavailableWhy() ?? 'speech is off');
  }
  const spoken = capForSpeech(stripForSpeech(text));
  if (spoken === '') {
    throw new SpeechUnavailable('rejected', 'nothing left to say after stripping markdown/code');
  }

  const haveEleven = elevenKey() !== null;
  const haveGemini = geminiKey() !== null;
  if (!haveEleven && !haveGemini) {
    throw new SpeechUnavailable('no-key', speakUnavailableWhy() ?? 'no speech key in this process');
  }

  // ElevenLabs preferred for Serbian quality (see file header); Gemini is the
  // fallback so a missing or exhausted ElevenLabs key does not silence
  // speech entirely when a Google key is present.
  const order: readonly ('elevenlabs' | 'gemini')[] = haveEleven ? ['elevenlabs', 'gemini'] : ['gemini'];

  const voiceName = opts.voice ?? (haveEleven ? ELEVEN_DEFAULT_VOICE : GEMINI_DEFAULT_VOICE);
  const key = cacheKey(spoken, order[0] ?? 'gemini', voiceName);
  const cached = await readCache(stateRoot, key).catch(() => null);
  if (cached !== null) return cached;

  let lastError: unknown = null;
  for (const backend of order) {
    try {
      const result =
        backend === 'elevenlabs'
          ? await synthesizeElevenLabs(spoken, opts.voice)
          : await synthesizeGemini(spoken, opts.voice);
      // A backend that just worked is no longer degraded -- cleared on every
      // success, not just set on every failure, so a transient blip does not
      // pin a "degraded" flag forever once the vendor recovers.
      lastFailure.delete(backend);
      await writeCache(stateRoot, key, result).catch((e: unknown) => {
        // Caching is best-effort: the owner still hears the answer even if
        // the write fails (a full disk, a permissions problem). Logged, not
        // silent, for the same reason as evictIfOversize's catch above -- a
        // persistently broken cache directory means every future answer pays
        // a fresh vendor call forever, which is a real cost with otherwise no
        // visible trace.
        console.warn('tts: cache write failed (every answer will re-synthesize until this is fixed)', e);
      });
      return result;
    } catch (e) {
      // Recorded so /api/status can say WHICH backend Senka is actually
      // getting when the preferred one is silently failing every call (a bad
      // key, an exhausted quota, a region block) -- otherwise the owner only
      // learns this from an HTTP response header (`x-speech-backend`) nothing
      // in the UI reads, and `voiceOutStatus()` would keep reporting the
      // failing backend as available for as long as its key merely exists.
      lastFailure.set(backend, { at: Date.now(), reason: e instanceof Error ? e.message : String(e) });
      lastError = e;
      // Only a rejection or a transport failure falls through to the other
      // backend -- 'no-key' already means this backend was skipped above,
      // and 'policy' never reaches here at all.
    }
  }

  if (lastError instanceof SpeechUnavailable) throw lastError;
  throw new SpeechUnavailable('transport', redact(String(lastError)));
}
