/**
 * What each model is shown of the pictures and videos in a conversation.
 *
 * ONE place decides it, around every `send` (providers.ts withMedia), from the
 * provider's measured capability (ProviderConfig.media). Every attachment ends
 * as exactly one of:
 *
 *   native   -- the bytes go to the model, through its own wire's converter;
 *   frames   -- a video becomes still frames (ffmpeg) for a model that sees
 *               images but not video, with a note saying what was NOT seen;
 *   describe -- a model that cannot see the media gets a description written
 *               by one that can (Kimi k3), LABELLED as second-hand;
 *   note     -- when even that fails, a note that something is there and could
 *               not be shown, and why.
 *
 * Never silence. Measured 2026-10-02: DeepSeek v4 Pro, sent an image the way it
 * had been for weeks, answered HTTP 200 and "NO IMAGE" -- the picture was
 * dropped by the vendor without a word, and a model that does not know a
 * picture exists cannot say it did not see it.
 */

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProvider, isVideo, KNOWN_PROVIDERS, type Attachment, type MediaCapability, type Message, type ProviderConfig } from './providers.ts';
import { MAX_IMAGE_BYTES, sniffImageMime, sniffVideoMime } from './copilot-bridge.ts';

/** How many stills a video becomes for an image-only model. */
export const FRAME_COUNT = 6;
/** Longest side of a still, in pixels: legible, and small next to the 5 MB per-image limits. */
const FRAME_MAX_SIDE = 1024;

export interface Frames {
  readonly frames: readonly Attachment[];
  /** Seconds into the clip, one per frame, same order. */
  readonly times: readonly number[];
  /** Length of the clip in seconds, as ffmpeg read it. */
  readonly duration: number;
}

/** What the adapter needs from the outside world; replaced in tests. */
export interface MediaDeps {
  describe(media: Attachment, signal?: AbortSignal): Promise<string>;
  frames(video: Attachment, signal?: AbortSignal): Promise<Frames>;
  /** A picture too large to show, made smaller; absent in a test that shows none. */
  shrink?(image: Attachment, signal?: AbortSignal): Promise<Attachment>;
}

const kindOf = (a: Attachment): 'image' | 'video' => (isVideo(a.mime) ? 'video' : 'image');
const nameOf = (a: Attachment, i: number): string => a.name ?? `${kindOf(a)} ${i + 1}`;
const secs = (t: number): string => (Math.round(t * 10) / 10).toString();

/** The literal texts a model reads. Exported so tests hold them to their wording. */
export const mediaNotes = {
  described: (a: Attachment, i: number, text: string): string =>
    kindOf(a) === 'video'
      ? `[video "${nameOf(a, i)}" attached. You cannot watch video; below is a DESCRIPTION of it written by another model (Kimi k3) that was given the video. Treat it as second-hand, not as having seen the video.]\n${text}`
      : `[image "${nameOf(a, i)}" attached. You cannot see images; below is a DESCRIPTION of it written by another model (Kimi k3) that was given the image. Treat it as second-hand, not as having seen the picture.]\n${text}`,
  unavailable: (a: Attachment, i: number, why: string): string =>
    kindOf(a) === 'video'
      ? `[video "${nameOf(a, i)}" attached, but you cannot watch video and no description could be made (${why}). Say so if it matters; never guess what it shows.]`
      : `[image "${nameOf(a, i)}" attached, but you cannot see images and no description could be made (${why}). Say so if it matters; never guess what it shows.]`,
  frames: (a: Attachment, i: number, f: Frames): string =>
    `[video "${nameOf(a, i)}" attached (${secs(f.duration)} s). You are shown ${f.frames.length} still frames from it, at t = ${f.times.map(secs).join(', ')} s, as the images that follow, in that order. Motion between them and any audio were NOT seen.]`,
};

/**
 * The conversation as this model can take it.
 *
 * Returns the SAME array when nothing needs changing, so the common case -- no
 * media, or a model that sees everything given -- costs one scan.
 */
export async function adaptMedia(
  messages: readonly Message[],
  media: MediaCapability,
  signal?: AbortSignal,
  deps: MediaDeps = defaultDeps,
): Promise<readonly Message[]> {
  const needs = (a: Attachment): boolean => (isVideo(a.mime) ? media.video !== 'native' : media.image !== 'native');
  if (!messages.some((m) => (m.images ?? []).some(needs))) return messages;

  const out: Message[] = [];
  for (const m of messages) {
    const list = m.images ?? [];
    if (!list.some(needs)) {
      out.push(m);
      continue;
    }
    const shown: Attachment[] = [];
    const notes: string[] = [];
    for (const [i, a] of list.entries()) {
      if (!needs(a)) {
        shown.push(a);
        continue;
      }
      if (isVideo(a.mime) && media.video === 'frames' && media.image === 'native') {
        try {
          const f = await deps.frames(a, signal);
          if (f.frames.length === 0) throw new Error('ffmpeg produced no frames');
          shown.push(...f.frames);
          notes.push(mediaNotes.frames(a, i, f));
          continue;
        } catch (e) {
          // Frames failed (no ffmpeg, an unreadable file): the next best thing
          // is a description, said as one -- never the video silently gone.
          console.error(`media: frames for ${nameOf(a, i)} failed, describing instead: ${String(e)}`);
        }
      }
      try {
        notes.push(mediaNotes.described(a, i, await deps.describe(a, signal)));
      } catch (e) {
        const why = String((e as Error)?.message ?? e).replace(/\s+/g, ' ').slice(0, 200);
        console.error(`media: description of ${nameOf(a, i)} failed: ${why}`);
        notes.push(mediaNotes.unavailable(a, i, why));
      }
    }
    const { images: _old, ...rest } = m;
    out.push({
      ...rest,
      content: m.content === '' ? notes.join('\n\n') : `${m.content}\n\n${notes.join('\n\n')}`,
      ...(shown.length > 0 ? { images: shown } : {}),
    });
  }
  return out;
}

// ------------------------------------------------------------------ caching

/**
 * Hashing a 26 MB video's base64 is ~100 ms, and the agent loop re-sends the
 * whole history every step: the hash is kept per Attachment object, and the
 * work per hash, so a description or a set of frames is made once.
 */
const hashes = new WeakMap<Attachment, string>();
function keyOf(a: Attachment): string {
  let h = hashes.get(a);
  if (h === undefined) {
    h = createHash('sha256').update(a.mime).update('\0').update(a.base64).digest('hex');
    hashes.set(a, h);
  }
  return h;
}

/** At most this many results kept; the oldest goes first. Memory only -- a restart makes them again. */
const CACHE_MAX = 200;
function cached<T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const p = make();
  cache.set(key, p);
  // A failure is not remembered: the next step tries again rather than
  // repeating a transient error for the rest of the session.
  p.catch(() => cache.delete(key));
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return p;
}

const descriptions = new Map<string, Promise<string>>();
const frameSets = new Map<string, Promise<Frames>>();

// ------------------------------------------------------------- describing

const DESCRIBE_SYSTEM =
  'You describe media for another AI model that cannot see it and must act on your words. Be literal and complete. Never guess beyond what is visible.';
const DESCRIBE_IMAGE =
  'Describe this image for a colleague who cannot see it. First transcribe ALL visible text exactly as written (code, error messages, labels, numbers, URLs). ' +
  'Then the layout, UI elements and their state, colours, and anything unusual or broken. No preamble.';
const DESCRIBE_VIDEO =
  'Describe this video for a colleague who cannot watch it. Give a timeline with approximate timestamps: what is on screen, what moves or changes, scene cuts. ' +
  'Transcribe ALL visible text exactly. Say whether you could perceive any audio. No preamble.';

/**
 * Which Kimi describes, as the daemon's EFFECTIVE registry has it -- set on
 * every provider rebuild. `null`: retired or without a key, so nothing of the
 * owner's is sent to it and the model gets the honest note instead. Unset
 * (a test, a script): the built-in entry.
 */
let describer: ProviderConfig | null | undefined;
export function setDescriber(cfg: ProviderConfig | null): void {
  describer = cfg;
}

async function describeWithKimi(a: Attachment, signal?: AbortSignal): Promise<string> {
  const cfg = describer === undefined ? KNOWN_PROVIDERS.find((p) => p.id === 'kimi') : describer;
  if (cfg === undefined || cfg === null) throw new Error('Kimi, the model that describes media, is not enabled in Senka');
  const turn = await createProvider(cfg).send(
    [{ role: 'user', content: isVideo(a.mime) ? DESCRIBE_VIDEO : DESCRIBE_IMAGE, images: [a] }],
    [],
    DESCRIBE_SYSTEM,
    signal,
  );
  const text = turn.text.trim();
  if (text === '') throw new Error('Kimi returned an empty description');
  // Cut off at the token budget, or a refusal in prose: neither is a
  // description, and either one cached would be handed to the next model as
  // second-hand sight for the rest of the daemon's life.
  if (turn.stop === 'length') throw new Error('Kimi\'s description was cut off at its token limit');
  if (looksLikeRefusal(text)) throw new Error(`Kimi did not describe it: ${text.replace(/\s+/g, ' ').slice(0, 120)}`);
  return text;
}

/** "I can't see the image" and its kin, at the start of an answer -- not a description. */
export function looksLikeRefusal(text: string): boolean {
  return /^(?:sorry[,.]?\s*)?(?:i\s*(?:am|'m)\s*(?:unable|not able)|i\s*(?:can(?:no|')t|cannot|could\s*not|couldn't))\s*(?:to\s*)?(?:see|view|watch|access|open|process|read)\b/i.test(text.slice(0, 200));
}

// ---------------------------------------------------------------- frames

export function run(cmd: string, args: readonly string[], signal?: AbortSignal): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], ...(signal !== undefined ? { signal } : {}) });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      if (stderr.length < 64_000) stderr += d;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

export const ffmpeg = (): string => process.env['SENKA_FFMPEG'] ?? 'ffmpeg';

/** Seconds from ffmpeg's "Duration: 00:00:10.04" line, or null. */
export function durationOf(ffmpegStderr: string): number | null {
  const m = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(ffmpegStderr);
  if (m === null) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** Evenly spaced, each in the middle of its slice: never t=0 (often black) nor the very end (often past the last frame). */
export function frameTimes(duration: number, n: number = FRAME_COUNT): number[] {
  return Array.from({ length: n }, (_, i) => ((i + 0.5) * duration) / n);
}

async function framesWithFfmpeg(v: Attachment, signal?: AbortSignal): Promise<Frames> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-frames-'));
  try {
    const src = join(dir, 'clip');
    await writeFile(src, Buffer.from(v.base64, 'base64'));
    // `ffmpeg -i` with no output exits 1 by design; the Duration line is what it is run for.
    const probe = await run(ffmpeg(), ['-hide_banner', '-i', src], signal);
    const duration = durationOf(probe.stderr);
    if (duration === null || !(duration > 0)) throw new Error(`could not read the clip's length: ${probe.stderr.trim().slice(-200)}`);
    const times = frameTimes(duration);
    const frames: Attachment[] = [];
    const kept: number[] = [];
    for (const [i, t] of times.entries()) {
      const out = join(dir, `f${i}.jpg`);
      const r = await run(
        ffmpeg(),
        ['-hide_banner', '-loglevel', 'error', '-ss', t.toFixed(3), '-i', src, '-frames:v', '1',
          '-vf', `scale='min(${FRAME_MAX_SIDE},iw)':-2`, '-q:v', '4', '-y', out],
        signal,
      );
      const bytes = r.code === 0 ? await readFile(out).catch(() => null) : null;
      if (bytes === null || bytes.length === 0) continue;
      frames.push({ mime: 'image/jpeg', base64: bytes.toString('base64') });
      kept.push(t);
    }
    if (frames.length === 0) throw new Error('ffmpeg extracted no frames');
    return { frames, times: kept, duration };
  } finally {
    // A leftover here is a copy of the owner's video in %TEMP%: said, not swallowed.
    await rm(dir, { recursive: true, force: true }).catch((e: unknown) => console.error(`media: could not remove ${dir}: ${String(e)}`));
  }
}

/** Longest side of a picture made smaller to be shown: a 4K render stays legible and lands well under the limit. */
const SHRUNK_MAX_SIDE = 2048;

/** One JPEG that fits the box, from a picture of any size (TODO -644: a 7 MB 4K render was refused instead of shown). */
async function shrinkWithFfmpeg(image: Attachment, signal?: AbortSignal): Promise<Attachment> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-shrink-'));
  try {
    const src = join(dir, 'picture');
    const out = join(dir, 'small.jpg');
    await writeFile(src, Buffer.from(image.base64, 'base64'));
    const r = await run(
      ffmpeg(),
      ['-hide_banner', '-loglevel', 'error', '-i', src, '-frames:v', '1',
        '-vf', `scale='min(${SHRUNK_MAX_SIDE},iw)':'min(${SHRUNK_MAX_SIDE},ih)':force_original_aspect_ratio=decrease`, '-q:v', '3', '-y', out],
      signal,
    );
    const bytes = r.code === 0 ? await readFile(out).catch(() => null) : null;
    if (bytes === null || bytes.length === 0) throw new Error(r.stderr.trim().slice(-200) || 'ffmpeg wrote no picture');
    return { mime: 'image/jpeg', base64: bytes.toString('base64'), ...(image.name !== undefined ? { name: image.name } : {}) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch((e: unknown) => console.error(`media: could not remove ${dir}: ${String(e)}`));
  }
}

/**
 * The cached job runs on NO caller's signal: it is shared by every session
 * waiting on the same bytes, and the first one's Stop would otherwise tell
 * all of them "no description could be made". Each caller stops waiting on
 * its own signal; the job finishes for the rest.
 */
function untilAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return p;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', stop, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', stop);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', stop);
        reject(e);
      },
    );
  });
}

/**
 * `view_media`: a picture or a clip from disk or a URL, as the model sees it --
 * a picture as itself, a clip as the same labelled stills a pasted video
 * becomes. Measured 2026-11-12 (session 35bd0507): a Copilot turn found the
 * owner's MP4 in Downloads and could not look at it; only a drag into the chat did.
 */
export async function viewMedia(
  bytes: Buffer,
  name: string,
  deps: MediaDeps = defaultDeps,
  signal?: AbortSignal,
): Promise<{ ok: true; content: string; images: Attachment[] } | { ok: false; error: string }> {
  const video = sniffVideoMime(bytes);
  if (video !== null) {
    const a: Attachment = { mime: video, base64: bytes.toString('base64'), name };
    try {
      const f = await deps.frames(a, signal);
      if (f.frames.length === 0) return { ok: false, error: `no frames could be taken from ${name}` };
      return { ok: true, content: mediaNotes.frames(a, 0, f), images: [...f.frames] };
    } catch (e) {
      return { ok: false, error: `could not take frames from ${name}: ${(e as Error).message}` };
    }
  }
  const image = sniffImageMime(bytes);
  if (image === null) return { ok: false, error: `${name} is not a PNG, JPEG, WebP, GIF, MP4, QuickTime or WebM file` };
  if (bytes.length > MAX_IMAGE_BYTES) {
    const tooLarge = `${name} is ${bytes.length} bytes; a picture may be at most ${MAX_IMAGE_BYTES}`;
    if (deps.shrink === undefined) return { ok: false, error: tooLarge };
    // Shown smaller rather than refused; the note says so, since fine detail is judged on the original.
    try {
      const small = await deps.shrink({ mime: image, base64: bytes.toString('base64'), name }, signal);
      if (Buffer.byteLength(small.base64, 'base64') > MAX_IMAGE_BYTES) return { ok: false, error: `${tooLarge}, and it is still larger after being made smaller` };
      return { ok: true, content: `[image "${name}" shown below, made smaller to be shown: the file itself is ${bytes.length} bytes]`, images: [small] };
    } catch (e) {
      return { ok: false, error: `${tooLarge}, and it could not be made smaller: ${(e as Error).message}` };
    }
  }
  return { ok: true, content: `[image "${name}" shown below]`, images: [{ mime: image, base64: bytes.toString('base64'), name }] };
}

export const defaultDeps: MediaDeps = {
  describe: (a, signal) => untilAborted(cached(descriptions, keyOf(a), () => describeWithKimi(a)), signal),
  frames: (v, signal) => untilAborted(cached(frameSets, keyOf(v), () => framesWithFfmpeg(v)), signal),
  shrink: shrinkWithFfmpeg,
};
