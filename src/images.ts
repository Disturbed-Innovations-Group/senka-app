/**
 * Images a human pasted into a message.
 *
 * Kept as FILES, not in the transcript. A screenshot is commonly a megabyte;
 * base64 makes it a third larger again, and the JSONL is read start to finish
 * on every session open and rewritten by compaction. A handful of pastes would
 * turn a log that loads instantly into one that does not, and the transcript
 * would stop being readable by eye -- which is the property it was built for.
 *
 * The record keeps an id; the bytes live beside it under `images/`. That also
 * means deleting a session deletes its pictures with it, rather than leaving
 * them somewhere nothing points at.
 *
 * DELETION IS NEVER AUTOMATIC here. There is no reaper and no size cap that
 * removes anything: an image is data, and the rule this project runs on is
 * that deleting data stops for a human every time. The size is reported so
 * the human can decide; nothing decides for them.
 */

import { readFile, writeFile, mkdir, readdir, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import type { Attachment } from './providers.ts';

/**
 * What the daemon will accept. Images every vendor reads; videos only the
 * models that watch them do (Kimi, Gemini) -- the rest get frames or a
 * description (media.ts), so a video is never sent where it would be ignored.
 */
const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const ALLOWED_VIDEO = new Set(['video/mp4', 'video/webm', 'video/quicktime']);

/**
 * Per image, before encoding.
 *
 * Not a guess: Anthropic rejects anything over 5 MB per image, and base64
 * inflates by about a third, so this sits under that with room to spare. A
 * larger file is refused at paste time, where the human can do something about
 * it, rather than at send time by a vendor in a message they will not see.
 */
export const MAX_BYTES = 3_500_000;

/**
 * Per video. Measured 2026-10-02: Kimi k3 watched a 26 MB mp4 sent as a data
 * URL, and Gemini through agy the same file opened from disk. 25 MB keeps
 * every stored clip under what both were seen to take.
 */
export const MAX_VIDEO_BYTES = 25_000_000;

const base = (mime: string): string => mime.toLowerCase().split(';')[0]?.trim() ?? '';

/**
 * The image type from its first bytes -- never from a header or a label.
 * Measured sources lie both ways: object stores serve `binary/octet-stream`
 * for a real PNG, and a page can label a JPEG `image/png`, which the model
 * vendor then refuses as a media-type mismatch and the whole turn fails.
 */
export function sniffImageMime(b: Buffer): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** Is this a video type Senka stores? */
export function acceptableVideo(mime: string): boolean {
  return ALLOWED_VIDEO.has(base(mime));
}

/** Is this anything Senka stores as an attachment -- an image or a video? */
export function acceptableMedia(mime: string): boolean {
  return acceptable(mime) || acceptableVideo(mime);
}

/** The size limit for this type. */
export function maxBytesFor(mime: string): number {
  return acceptableVideo(mime) ? MAX_VIDEO_BYTES : MAX_BYTES;
}

export interface StoredImage {
  readonly id: string;
  readonly mime: string;
  readonly bytes: number;
  readonly name?: string;
}

const dirFor = (stateRoot: string, sessionId: string): string =>
  join(stateRoot, 'images', sessionId);
const toolDirFor = (stateRoot: string, sessionId: string): string =>
  join(dirFor(stateRoot, sessionId), 'tool');

/** Where one stored attachment's bytes are: a tool that takes a path (put_file) is pointed here. */
export const pathOf = (stateRoot: string, sessionId: string, id: string): string => join(dirFor(stateRoot, sessionId), id);

/**
 * A stable, path-safe id for one remote attachment inside ONE session. The
 * address itself is never written to disk. A different session gets a
 * different folder, so references do not leak or couple conversations.
 *
 * Keyed by the address alone, so a file REPLACED at the same address would
 * be served from the cache. Accepted because the app files every upload and
 * render under a fresh name (date, time and a random suffix), so a changed
 * picture arrives at a new address; a Recreate appends a new sheet rather
 * than overwriting one.
 */
function cachedId(key: string): string {
  const h = createHash('sha256').update(key, 'utf8').digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export interface CachedImage {
  readonly stored: StoredImage;
  readonly data: Buffer;
}

/** A remote attachment already cached for this session, or null on any incomplete entry. */
export async function loadCached(stateRoot: string, sessionId: string, key: string): Promise<CachedImage | null> {
  const id = cachedId(key);
  const dir = dirFor(stateRoot, sessionId);
  const data = await readFile(join(dir, id)).catch(() => null);
  if (data === null) return null;
  const mime = (await readFile(join(dir, `${id}.type`), 'utf8').catch(() => null))?.trim();
  if (mime === undefined || !acceptableMedia(mime) || data.length > maxBytesFor(mime)) return null;
  return { stored: { id, mime, bytes: data.length }, data };
}

/** Is this something all three vendors can read? */
export function acceptable(mime: string): boolean {
  return ALLOWED.has(base(mime));
}

/**
 * Save one image, returning what the record should carry.
 *
 * The id is random rather than a hash of the content: two identical pastes in
 * one session are two attachments the human made deliberately, and collapsing
 * them would make removing one remove both.
 */
async function storeAs(
  dir: string,
  id: string,
  image: { mime: string; bytes: Buffer; name?: string },
): Promise<StoredImage> {
  if (!acceptableMedia(image.mime)) {
    throw new Error(`${image.mime} is not an image or video type Senka can show a model`);
  }
  const limit = maxBytesFor(image.mime);
  if (image.bytes.length > limit) {
    throw new Error(
      `that ${acceptableVideo(image.mime) ? 'video' : 'image'} is ${Math.round(image.bytes.length / 100_000) / 10} MB; the limit is ` +
        `${limit / 1_000_000} MB so it still fits once encoded`,
    );
  }

  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, id), image.bytes);

  // The mime travels in a sidecar rather than in the filename: a filename has
  // to survive a filesystem, and one derived from a vendor string is a way to
  // put a slash where a directory separator goes.
  await writeFile(join(dir, `${id}.type`), image.mime, 'utf8');

  return {
    id,
    mime: image.mime,
    bytes: image.bytes.length,
    ...(image.name !== undefined ? { name: image.name } : {}),
  };
}

export async function store(
  stateRoot: string,
  sessionId: string,
  image: { mime: string; bytes: Buffer; name?: string },
): Promise<StoredImage> {
  return storeAs(dirFor(stateRoot, sessionId), randomUUID(), image);
}

export function toolImageData(image: Attachment): { mime: string; bytes: Buffer } {
  const mime = base(image.mime);
  if (!acceptable(mime)) throw new Error('unsupported tool image type');
  if (image.base64.length > 4 * Math.ceil(MAX_BYTES / 3)) throw new Error('tool image is too large');
  const bytes = Buffer.from(image.base64, 'base64');
  if (bytes.length > MAX_BYTES) throw new Error('tool image is too large');
  const encoded = bytes.toString('base64');
  if (image.base64 !== encoded && image.base64 !== encoded.replace(/=+$/, '')) {
    throw new Error('invalid tool image base64');
  }
  if (sniffImageMime(bytes) !== mime) throw new Error('tool image type does not match its bytes');
  return { mime, bytes };
}

export async function storeTool(stateRoot: string, sessionId: string, image: Attachment): Promise<StoredImage> {
  return storeAs(toolDirFor(stateRoot, sessionId), randomUUID(), toolImageData(image));
}

/**
 * Store a downloaded reference once per Copilot session. Reusing the same URL
 * returns the existing file but keeps the current turn's tag as its name.
 */
export async function storeCached(
  stateRoot: string,
  sessionId: string,
  key: string,
  image: { mime: string; bytes: Buffer; name?: string },
): Promise<StoredImage> {
  const existing = await loadCached(stateRoot, sessionId, key);
  if (existing !== null) {
    return { ...existing.stored, ...(image.name !== undefined ? { name: image.name } : {}) };
  }
  return storeAs(dirFor(stateRoot, sessionId), cachedId(key), image);
}

/**
 * Read images back for sending.
 *
 * A missing file is SKIPPED rather than failing the turn: an image the human
 * deleted from disk should not make the conversation unsendable months later.
 * The text of the message still carries what they asked.
 */
export async function load(
  stateRoot: string,
  sessionId: string,
  ids: readonly string[],
): Promise<ReadonlyMap<string, Attachment>> {
  return loadFrom(dirFor(stateRoot, sessionId), ids);
}

export interface ToolImageLoad {
  readonly images: ReadonlyMap<string, Attachment>;
  readonly skippedForBudget: ReadonlySet<string>;
}

interface ToolImageBudget {
  bytes: number;
  count: number;
  readonly skipped: Set<string>;
}

/** Bound automatic replay well below provider body and image-count limits. */
export async function loadTool(stateRoot: string, sessionId: string, ids: readonly string[], maxBytes = 4 * MAX_BYTES): Promise<ToolImageLoad> {
  const budget: ToolImageBudget = { bytes: maxBytes, count: 16, skipped: new Set() };
  const images = await loadFrom(toolDirFor(stateRoot, sessionId), ids, budget);
  return { images, skippedForBudget: budget.skipped };
}

async function loadFrom(dir: string, ids: readonly string[], budget?: ToolImageBudget): Promise<ReadonlyMap<string, Attachment>> {
  // Keyed by id rather than returned as a list. A list would be SHORTER than
  // the ids whenever one is missing, and a caller zipping the two together by
  // position would then hand every later message the wrong picture -- which
  // looks like the model misreading rather than like a lookup being wrong.
  const out = new Map<string, Attachment>();

  for (const id of ids) {
    // The id is used as a path component, so it must be one: a value from a
    // record is not automatically safe, and `..` here would read any file the
    // daemon can.
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) continue;

    const file = join(dir, id);
    if (budget !== undefined) {
      const info = await stat(file).catch(() => null);
      if (info === null || !info.isFile() || info.size > MAX_BYTES) continue;
      if (budget.count === 0 || info.size > budget.bytes) {
        budget.skipped.add(id);
        continue;
      }
    }
    const bytes = await readFile(file).catch(() => null);
    if (bytes === null) continue;

    const mime = (await readFile(join(dir, `${id}.type`), 'utf8').catch(() => null))?.trim();
    if (mime === undefined || !acceptableMedia(mime)) continue;
    if (budget !== undefined) {
      if (bytes.length > MAX_BYTES || sniffImageMime(bytes) !== mime) continue;
      if (bytes.length > budget.bytes) {
        budget.skipped.add(id);
        continue;
      }
      budget.bytes -= bytes.length;
      budget.count--;
    }

    out.set(id, { mime, base64: bytes.toString('base64') });
  }
  return out;
}

/**
 * The ids a NEW message names that this session does not hold.
 *
 * `load` skips a missing file on purpose -- for OLD messages, whose picture
 * may have been deleted since. A message being sent now is different: its ids
 * were uploaded seconds ago, and one that is not here was uploaded somewhere
 * else. Measured 2026-09-25: four pasted images went into four different
 * sessions, the message was sent on one of them, and the model saw one image
 * with nothing saying the other three were dropped. So a new message is
 * checked and refused whole, naming what is missing.
 */
export async function missing(stateRoot: string, sessionId: string, ids: readonly string[]): Promise<readonly string[]> {
  const dir = dirFor(stateRoot, sessionId);
  const out: string[] = [];
  for (const id of ids) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
      out.push(id);
      continue;
    }
    const absent = (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw e;
    };
    // Both halves `load` needs: the bytes AND a readable type. Checking only
    // the bytes would pass an image `load` then drops -- the same silence.
    const s = await stat(join(dir, id)).catch(absent);
    const mime = (await readFile(join(dir, `${id}.type`), 'utf8').catch(absent))?.trim();
    if (s === null || mime === undefined || !acceptableMedia(mime)) out.push(id);
  }
  return out;
}

/** One image, for serving back to the page that pasted it. */
export async function read(
  stateRoot: string,
  sessionId: string,
  id: string,
): Promise<{ bytes: Buffer; mime: string } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;

  const dir = dirFor(stateRoot, sessionId);
  const bytes = await readFile(join(dir, id)).catch(() => null);
  if (bytes === null) return null;

  const mime = (await readFile(join(dir, `${id}.type`), 'utf8').catch(() => null))?.trim();
  if (mime === undefined || !acceptableMedia(mime)) return null;

  return { bytes, mime };
}

/** How much a session's images take. Reported, never acted on. */
export async function sizeOf(stateRoot: string, sessionId: string): Promise<number> {
  let total = 0;
  for (const dir of [dirFor(stateRoot, sessionId), toolDirFor(stateRoot, sessionId)]) {
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      const info = await stat(join(dir, name)).catch(() => null);
      if (info?.isFile()) total += info.size;
    }
  }
  return total;
}

/**
 * Remove a session's images.
 *
 * Called only when that session itself is being deleted, so the pictures go
 * with the conversation they belong to rather than outliving it in a folder
 * nothing points at. Desktop screenshots also expire by age (screen-retention.ts).
 */
export async function removeFor(stateRoot: string, sessionId: string): Promise<void> {
  await rm(dirFor(stateRoot, sessionId), { recursive: true, force: true });
}

/** Stable fingerprint of some bytes, for tests that need one. */
export const digest = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
