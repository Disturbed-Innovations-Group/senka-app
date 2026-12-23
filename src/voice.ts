/**
 * Voice input, through Gemini.
 *
 * The browser records; the daemon transcribes. The recording never reaches a
 * model provider chosen by a worker, and the API key never reaches the browser
 * -- the same rule as everywhere else here, applied to audio.
 *
 * Gemini rather than a dedicated speech service: the key is already in this
 * machine's vault (GOOGLE_AI_API_KEY), it is already the provider adapter used
 * for text, and a multimodal model handles accented and mixed-language speech --
 * which is what this owner actually dictates -- better than a transcriber tuned
 * for one language.
 */

import { keySourceFor, lookupKey, mayUseKey, redact } from './providers.ts';
import type { KeySource } from './providers.ts';
import { currentHubTarget, type HubTarget } from './hub-protocol.ts';
import { toLatin } from './latin.ts';
import { BudgetError, costFromUsage, googleBudget } from './google-budget.ts';

export interface TranscriptionResult {
  readonly text: string;
}

export class TranscriptionUnavailable extends Error {
  readonly reason: 'no-key' | 'policy' | 'rejected' | 'transport';

  constructor(reason: 'no-key' | 'policy' | 'rejected' | 'transport', message: string) {
    super(message);
    this.reason = reason;
    this.name = 'TranscriptionUnavailable';
  }
}

/**
 * The key names dictation looks for, in order.
 *
 * EXPORTED so the panel can offer a field for them. Dictation is not a
 * provider, so its name appeared on no provider card -- and Settings therefore
 * had no field for it anywhere, measured 2026-09-29 with the owner looking for
 * one. The names stay here, next to the code that reads them, and travel to the
 * browser through /api/status: a name typed into the panel drifts from the name
 * the daemon actually reads, which is the drift settings.test.ts forbids.
 */
export const TRANSCRIPTION_KEY_NAMES = ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'] as const;

const KEY_NAMES = TRANSCRIPTION_KEY_NAMES;

/**
 * Model used for speech, separate from the chat model.
 *
 * `gemini-3.5-transcribe` is purpose-built for this and was confirmed present on
 * this key 2026-09-18 by listing the live models -- which is also how the chat
 * model was caught pointing at a `gemini-3-pro` that does not exist.
 */
export const TRANSCRIPTION_MODEL = 'gemini-3.5-transcribe';
const MODEL = TRANSCRIPTION_MODEL;

/**
 * The key name transcription will use, or null.
 *
 * Goes through `lookupKey` rather than reading `process.env` directly, so a key
 * typed into Settings works here too. Without this, saving a Gemini key in the
 * UI would make chat work and leave dictation reporting "no transcription key"
 * -- the same key, two answers, and nothing on screen to explain it.
 */
export function transcriptionKeyName(): string | null {
  // Still ASKED, never assumed: transcription spends a key, so the permission
  // lives in the key policy (`voice`, providers.ts) rather than being compiled
  // in here. Off from 2026-09-24 to 2026-09-26 for exactly that reason; the
  // owner then asked for it back, so the allowance moved there and this stays a
  // question. Null hides the microphone rather than offering a button that fails.
  if (!mayUseKey('voice')) return null;
  for (const n of KEY_NAMES) {
    if (lookupKey(n) !== null) return n;
  }
  return null;
}

/**
 * Where the key dictation would use came from -- the credential store, the
 * environment, or nowhere.
 *
 * Answered WITHOUT the policy question on purpose, unlike `transcriptionKeyName`
 * above: the panel draws a field for this key, and a stored key must still read
 * as stored on the day the key rule is taken away again. Otherwise the operator
 * pastes a key, the card says "no key", and he pastes it a second time.
 */
export function transcriptionKeySource(): KeySource | null {
  for (const n of KEY_NAMES) {
    const src = keySourceFor(n);
    if (src !== null) return src;
  }
  return null;
}

/**
 * Why dictation is off, in the owner's terms -- shown by status and by the
 * transcribe route.
 *
 * Kept, with the policy branch that raises it, although `voice` is allowed a key
 * again (2026-09-26): the allowance is one entry in one set, and the day it is
 * taken away the operator must still be told the RULE rather than "no key" --
 * which would send him to add a key that changes nothing.
 */
export const VOICE_OFF_WHY =
  'dictation is off: it would bill the Gemini API per token, and only DeepSeek and Kimi may use a key (a key-free replacement is planned)';

/** Whether dictation is off by the key rule rather than for want of a key. */
export function voiceOffByPolicy(): boolean {
  return !mayUseKey('voice');
}

/** The team hub that transcribes with ITS key (hub.ts /hub/proxy/dictation), for a computer with no key of its own. */
function dictationHub(): HubTarget | null {
  return transcriptionKeyName() === null && mayUseKey('voice') ? currentHubTarget(lookupKey) : null;
}

/**
 * Why dictation is unavailable, in the owner's terms -- or null when it works.
 *
 * TWO answers, and telling them apart is the point: off by the key RULE sends
 * the operator nowhere, while a MISSING key names the variable to set.
 *
 * Measured 2026-09-26: with the rule lifted and the key absent from the
 * daemon's process, status said only `available: false`, the panel hid the
 * microphone on that, and the reason existed nowhere but one line in
 * daemon.log. A button that silently disappears is indistinguishable from one
 * that was never built.
 */
export function voiceUnavailableWhy(): string | null {
  if (voiceOffByPolicy()) return VOICE_OFF_WHY;
  if (transcriptionKeyName() === null && dictationHub() === null) {
    return `dictation needs a Google AI key in the daemon's own process: set ${KEY_NAMES.join(' or ')} (run-daemon.ps1 injects it by reference), or save one in Settings`;
  }
  return null;
}

/**
 * Transcribe recorded audio.
 *
 * `mimeType` is passed through from the browser rather than assumed:
 * MediaRecorder produces webm on Chrome and mp4 on Safari, and declaring the
 * wrong type makes the service reject a perfectly good recording with an error
 * that reads like a bad key.
 */
export async function transcribe(audio: Buffer, mimeType: string, signal?: AbortSignal): Promise<TranscriptionResult> {
  // Its own reason, not "no key": adding a Gemini key would not help, and a
  // message telling the owner there is none sends him to fix the wrong thing.
  if (!mayUseKey('voice')) {
    throw new TranscriptionUnavailable('policy', VOICE_OFF_WHY);
  }
  const keyName = transcriptionKeyName();
  const hub = dictationHub();
  if (keyName === null && hub === null) {
    throw new TranscriptionUnavailable(
      'no-key',
      `no transcription key in this process (looked for ${KEY_NAMES.join(', ')})`,
    );
  }

  // Strip any codec suffix: `audio/webm;codecs=opus` is what MediaRecorder
  // reports, and the API wants the bare type.
  const mime = (mimeType.split(';')[0] ?? 'audio/webm').trim();

  // The VALUE is read once here and checked, rather than cast at the point of
  // use. `lookupKey` is consulted a second time for the URL, and a key removed
  // in Settings between the two reads used to be cast to a string -- putting
  // the literal `?key=null` on the wire and coming back as a vendor rejection,
  // which reads like a bad recording rather than a key that is gone (found
  // 2026-09-26 reviewing this change).
  let url: string;
  let auth: Record<string, string> = {};
  if (keyName !== null) {
    const key = lookupKey(keyName);
    if (key === null) {
      throw new TranscriptionUnavailable(
        'no-key',
        `${keyName} was there when dictation was offered and gone when it was used`,
      );
    }
    url = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent?key=${encodeURIComponent(key)}`;
  } else {
    // shortcut: one token per recording and no renew-on-401 (hub-client's request() does that for runs); a recording is seconds long.
    const token = hub!.fresh !== undefined ? await hub!.fresh() : hub!.token;
    if (token === null) throw new TranscriptionUnavailable('no-key', 'the Senka Cloud sign-in expired; sign in again to dictate through the team server');
    url = `${hub!.url}/hub/proxy/dictation`;
    auth = { authorization: `Bearer ${token}` };
  }

  // Only the own key is counted (the team's server pays with its own). The most
  // it can cost is taken first: a low-bitrate recording and a full answer.
  signal?.throwIfAborted();
  let reserved = 0;
  if (keyName !== null) {
    try {
      reserved = googleBudget().reserve(MODEL, (audio.length / 2000 / 60) * 0.003 + (2048 * 12) / 1e6);
    } catch (e) {
      if (e instanceof BudgetError) throw new TranscriptionUnavailable('policy', e.message);
      throw e;
    }
  }

  let res: Response;
  try {
    res = await fetch(
      url,
      {
        method: 'POST',
        ...(signal ? { signal } : {}),
        headers: { 'content-type': 'application/json', ...auth },
        body: JSON.stringify({
          contents: [
            {
              role: 'user',
              parts: [
                // A short instruction, not an elaborate one. The dedicated speech
                // model transcribes regardless of what is asked -- measured: an
                // identical transcript came back with a strict prompt, a plain
                // one, and no prompt at all. The text is kept only so a general
                // model, used as a fallback, knows to write the speech down
                // rather than answer the question it heard.
                { text: 'Transcribe this audio verbatim, in its original language.' },
                { inlineData: { mimeType: mime, data: audio.toString('base64') } },
              ],
            },
          ],
          generationConfig: { temperature: 0, maxOutputTokens: 2048 },
        }),
      },
    );
  } catch (e) {
    // Redacted: Gemini carries its key in the query string, and a network-level
    // failure from fetch can quote the URL it was given. Measured on the chat
    // path, where a 400 put a live key into the session log on disk.
    throw new TranscriptionUnavailable('transport', redact((e as Error).message));
  }

  if (!res.ok) {
    googleBudget().settle(reserved, 0); // refused: not billed
    const body = await res.text().catch(() => '');
    // Redacted the way the chat path does it: some vendors echo the request
    // back inside the error body, key included, and this string goes BOTH to
    // the browser and to the session log on disk. The fetch catch above already
    // redacted; this branch -- the only one that quotes a vendor verbatim --
    // did not (found 2026-09-26, reviewing this change).
    throw new TranscriptionUnavailable('rejected', redact(`HTTP ${res.status}: ${body.slice(0, 300)}`));
  }

  type SpeechReply = {
    usageMetadata?: unknown;
    candidates?: {
      content?: { parts?: { text?: string; audioTranscription?: { text?: string } }[] };
      finishReason?: string;
    }[];
  };

  // A 200 carrying something that is not JSON -- a proxy or a captive portal
  // answering for the service -- threw a bare SyntaxError from here, which the
  // route then relabelled 'transport'. A parsing failure reported as a network
  // problem sends the operator to check a connection that worked.
  let json: SpeechReply;
  try {
    json = (await res.json()) as SpeechReply;
  } catch (e) {
    throw new TranscriptionUnavailable(
      'rejected',
      redact(`the service answered ${res.status} with a body that is not JSON: ${(e as Error).message}`),
    );
  }

  if (reserved > 0) googleBudget().settle(reserved, costFromUsage(MODEL, json.usageMetadata));

  // The dedicated speech model answers in `audioTranscription.text`, NOT in
  // `text` -- measured 2026-09-18, where reading only `text` reported "no text
  // (finishReason: STOP)" over a perfect transcript that was sitting in the
  // response. The general models do use `text`, so both are read.
  const text = (json.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.audioTranscription?.text ?? p.text ?? '')
    .join('')
    .trim();

  // An empty transcript is reported as a failure rather than returned as success:
  // silently inserting nothing into the composer looks like the microphone broke,
  // and the user cannot tell which of the two happened.
  if (text === '') {
    const why = json.candidates?.[0]?.finishReason;
    throw new TranscriptionUnavailable(
      'rejected',
      // Redacted like every other message on this path, although a finishReason
      // is a vendor enum: the rule is that nothing formatted here reaches a log
      // unscrubbed, and an exception to it is what the next vendor field will
      // be measured against.
      redact(why === undefined ? 'the recording produced no text' : `no text (finishReason: ${why})`),
    );
  }

  // The speech model writes Serbian in Cyrillic (measured 2026-10-13 on the
  // live daemon: "причам... Тестови су прошли"), while the owner writes and
  // reads Latin -- the same rule daemon.ts applies to every answer
  // (SENKA_LATIN), applied to what goes INTO the composer as well.
  return { text: process.env['SENKA_LATIN'] === '0' ? text : toLatin(text) };
}
