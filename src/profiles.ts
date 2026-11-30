/**
 * What each person chose to show: a display name, a role, a picture.
 *
 * Deliberately a SEPARATE file from `people.json`, and the reason is the whole
 * design. `people.json` is the authentication list; `loadPeople` throws on a
 * corrupt file on purpose, because a list read as "no people" would silently
 * drop everyone's access. Profile data is decoration by comparison, and putting
 * the two in one file would mean a mistyped role could lock the owner out.
 *
 * So the failure policies are MIRROR IMAGES, and each is right for its file:
 *
 *   people.json    corrupt -> THROW. Losing the list costs access.
 *   profiles.json  corrupt -> empty, with a warning. Losing this costs a picture.
 *
 * The second consequence of separation is that nothing here touches
 * `loadPeople`, `invite` or `revoke`. That matters because `people.ts:49-55`
 * rebuilds each record as `{ name, hash }` and DROPS every other field, while
 * `invite` and `revoke` rewrite the whole file from that trimmed array --
 * measured 2026-09-21. A profile field added to `people.json` would therefore
 * vanish the next time anyone was invited or revoked, silently. Keeping the
 * data elsewhere sidesteps that entirely rather than fixing it under pressure.
 *
 * Keyed by the authentication name, which is `verdict.who` -- a person's name,
 * or the literal `'owner'` for the shared-token and loopback callers. `'owner'`
 * is a valid key here on purpose: the person asking for this feature IS
 * `'owner'` until they run `invite`, and a profile system that excluded them
 * would leave them looking at exactly the chip they complained about.
 */

import { readFile, writeFile, mkdir, rename, rm } from 'node:fs/promises';
import { randomBytes, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';

// The mime allow-list is REUSED rather than copied: two lists of acceptable
// image types drift, and the one nobody looks at is the one that goes wrong.
import { acceptable } from './images.ts';
import { parseReplyLang, type ReplyLang } from './reply-lang.ts';

/** How long a display name may be. Matches the auth name's own limit. */
export const NAME_MAX = 40;
/** How long a role may be. One line in a narrow rail, not a biography. */
export const ROLE_MAX = 120;

export interface Profile {
  /** Shown instead of the auth name. Empty means "use the auth name". */
  readonly displayName?: string;
  /** A short line under the name. */
  readonly role?: string;
  /**
   * The avatar's id, or absent for none.
   *
   * An id rather than the bytes: the record is read on every identity call, and
   * carrying a picture in it would send the whole image each time. A NEW id is
   * minted on every upload, so the bytes behind an id never change -- which is
   * what lets the avatar route be cached hard without a stale picture.
   */
  readonly avatarId?: string;
  /**
   * The language Senka answers this person in (reply-lang.ts). Absent means
   * "never picked": the owner then gets Serbian and everyone else English.
   */
  readonly replyLang?: ReplyLang;
  /** ISO 8601, when this profile was last written. */
  readonly updatedAt?: string;
}

/** Where the profiles live, relative to the daemon's state root. */
export function profilesFile(stateRoot: string): string {
  return join(stateRoot, 'profiles.json');
}

/** Where one avatar's bytes live. */
export function avatarDir(stateRoot: string): string {
  return join(stateRoot, 'avatars');
}

/**
 * Strip what must never reach a transcript, a title attribute or a log line.
 *
 * Control characters are removed rather than rejected: someone pasting a name
 * out of a document brings a zero-width space or a stray newline with it, and
 * refusing the paste teaches nothing. What they meant is the visible text.
 */
/**
 * Built from a string rather than written as a literal.
 *
 * A regex literal holding these ranges is a trap: the escapes are easy to write
 * as the CHARACTERS they name, and a real zero-width space inside a `/.../`
 * breaks the expression at parse time with "Invalid regular expression". Measured
 * here on the first run. `new RegExp` from an explicitly escaped string keeps the
 * source readable as text and cannot be corrupted by an editor or a copy-paste.
 */
const STRIPPED = new RegExp(
  '[' +
    '\\u0000-\\u001f' + // C0 controls, including newline and tab
    '\\u007f-\\u009f' + // DEL and C1 controls
    '\\u200b-\\u200f' + // zero-width spaces and bidi marks
    '\\u2028\\u2029' + // line and paragraph separators
    ']',
  'g',
);

function clean(v: unknown, max: number): string {
  if (typeof v !== 'string') return '';
  return v.replace(STRIPPED, '').trim().slice(0, max);
}

/**
 * One record, sanitised. Unknown fields are dropped, and that IS the intent
 * here -- unlike in `people.ts`, nothing downstream needs them, and this file is
 * rewritten whole on every save.
 */
function sanitise(raw: unknown): Profile | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;

  const displayName = clean(r['displayName'], NAME_MAX);
  const role = clean(r['role'], ROLE_MAX);
  // A UUID, or nothing. An id that is not a uuid is a path fragment someone
  // else chose, and it is used to build a filename.
  const avatarId =
    typeof r['avatarId'] === 'string' && /^[0-9a-f-]{36}$/i.test(r['avatarId']) ? r['avatarId'] : '';
  const updatedAt = typeof r['updatedAt'] === 'string' ? r['updatedAt'] : '';
  // An unknown language is dropped, which reads as "never picked" -- the
  // person's default, never somebody else's choice.
  const replyLang = parseReplyLang(r['replyLang']);

  if (displayName === '' && role === '' && avatarId === '' && replyLang === undefined) return null;

  return {
    ...(displayName === '' ? {} : { displayName }),
    ...(role === '' ? {} : { role }),
    ...(avatarId === '' ? {} : { avatarId }),
    ...(replyLang === undefined ? {} : { replyLang }),
    ...(updatedAt === '' ? {} : { updatedAt }),
  };
}

export interface LoadedProfiles {
  readonly byName: ReadonlyMap<string, Profile>;
  /** Why the file could not be used, or null. Reported, never thrown. */
  readonly problem: string | null;
}

/**
 * Read every profile. A missing file is an empty map, not an error.
 *
 * NEVER THROWS. That is the deliberate difference from `loadPeople`: this is
 * called from the same startup path, and a profile file someone hand-edited
 * badly must not stop a daemon from serving conversations.
 */
export async function loadProfiles(stateRoot: string): Promise<LoadedProfiles> {
  const file = profilesFile(stateRoot);
  // Only a MISSING file is "no profiles". Any other read error (a Windows
  // lock, antivirus, permissions) is a problem to report: read as empty, the
  // next save would write a one-entry file over everyone else's profile.
  let raw: string | null;
  try {
    raw = await readFile(file, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { byName: new Map(), problem: null };
    return { byName: new Map(), problem: `${file} could not be read: ${code ?? String(e)}` };
  }

  let parsed: unknown;
  try {
    // Same BOM strip as people.ts: a file touched by a Windows editor has one,
    // and JSON.parse throws on it.
    parsed = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    return { byName: new Map(), problem: `${file} is not valid JSON: ${(e as Error).message}` };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { byName: new Map(), problem: `${file} must contain a JSON object keyed by name` };
  }

  const byName = new Map<string, Profile>();
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (name === '') continue;
    const p = sanitise(value);
    if (p !== null) byName.set(name, p);
  }
  return { byName, problem: null };
}

/**
 * The profile store, held by the daemon.
 *
 * Small enough to keep in memory and rewrite whole: one record per person on
 * one machine. The same shape as `people.json`'s whole-file write, for the same
 * reason -- a partial write would leave a question about ordering that nobody
 * wants to answer.
 */
export class Profiles {
  private readonly stateRoot: string;
  private byName = new Map<string, Profile>();
  private problem: string | null = null;
  private loaded = false;

  constructor(stateRoot: string) {
    this.stateRoot = stateRoot;
  }

  /** Why the file is unusable, or null. Surfaced to the UI, never thrown. */
  reason(): string | null {
    return this.problem;
  }

  /**
   * Read from disk.
   *
   * Re-reads while a problem stands, so a file fixed by hand is picked up on the
   * next call rather than at the next restart. Same reasoning as the credential
   * store: a latched failure looks exactly like a feature that does not work.
   */
  async load(): Promise<void> {
    if (this.loaded && this.problem === null) return;
    const { byName, problem } = await loadProfiles(this.stateRoot);
    this.byName = new Map(byName);
    this.problem = problem;
    this.loaded = problem === null;
  }

  /** One person's profile, or an empty one. Never null, so callers need no branch. */
  get(name: string): Profile {
    return this.byName.get(name) ?? {};
  }

  /**
   * Write one person's text fields, leaving the avatar alone.
   *
   * Returns what was actually stored, because the values are trimmed and
   * truncated here -- the caller must show what it kept, not what was sent, or
   * a silently shortened role reads as a save that did not happen.
   */
  async setText(name: string, displayName: unknown, role: unknown): Promise<Profile> {
    await this.load();
    const current = this.get(name);
    const nextName = clean(displayName, NAME_MAX);
    const nextRole = clean(role, ROLE_MAX);

    // Built field by field rather than spread with `undefined` values:
    // `exactOptionalPropertyTypes` makes `{displayName: undefined}` a different
    // type from `{}`, and only the latter is a Profile. An empty value CLEARS
    // the field, which is why the key is omitted rather than set to undefined.
    const next: Profile = {
      ...(nextName === '' ? {} : { displayName: nextName }),
      ...(nextRole === '' ? {} : { role: nextRole }),
      ...(current.avatarId === undefined ? {} : { avatarId: current.avatarId }),
      ...(current.replyLang === undefined ? {} : { replyLang: current.replyLang }),
      updatedAt: new Date().toISOString(),
    };
    return await this.put(name, next);
  }

  /**
   * Store the language Senka answers this person in, leaving every other field
   * alone. Throws on a value that is not a language this daemon knows, so the
   * route can refuse it rather than store a choice nothing honours.
   */
  async setReplyLang(name: string, lang: unknown): Promise<Profile> {
    const parsed = parseReplyLang(lang);
    if (parsed === undefined) throw new Error(`${JSON.stringify(lang)} is not a reply language Senka knows`);
    await this.load();
    const current = this.get(name);
    return await this.put(name, { ...current, replyLang: parsed, updatedAt: new Date().toISOString() });
  }

  /**
   * Point a person at a new avatar, and delete the one it replaces.
   *
   * The old file goes because nothing else can reach it: the id lived only in
   * this record. Left behind it would be an orphan nobody can see or remove
   * through any surface.
   */
  async setAvatar(name: string, avatarId: string): Promise<Profile> {
    await this.load();
    const current = this.get(name);
    const previous = current.avatarId;
    const saved = await this.put(name, { ...current, avatarId, updatedAt: new Date().toISOString() });
    if (previous !== undefined && previous !== avatarId) await this.removeAvatarBytes(previous);
    return saved;
  }

  /** Drop the picture, and its bytes with it. */
  async clearAvatar(name: string): Promise<Profile> {
    await this.load();
    const current = this.get(name);
    const previous = current.avatarId;
    // `avatarId` is OMITTED rather than set to undefined, for the same
    // exactOptionalPropertyTypes reason as setText.
    const { avatarId: _dropped, ...rest } = current;
    const saved = await this.put(name, { ...rest, updatedAt: new Date().toISOString() });
    if (previous !== undefined) await this.removeAvatarBytes(previous);
    return saved;
  }

  /** Every stored name, for a caller that wants to show several people. */
  names(): readonly string[] {
    return [...this.byName.keys()].sort((a, b) => a.localeCompare(b));
  }

  private async removeAvatarBytes(id: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) return;
    const dir = avatarDir(this.stateRoot);
    // force: a missing file is the desired end state, not an error.
    await rm(join(dir, id), { force: true }).catch(() => undefined);
    await rm(join(dir, `${id}.type`), { force: true }).catch(() => undefined);
  }

  /**
   * Store one record and rewrite the file.
   *
   * Temp file plus rename, because rename is atomic on one volume: a crash
   * mid-write leaves the previous file intact rather than a half-written one
   * that would then read as "no profiles".
   */
  private async put(name: string, value: Profile): Promise<Profile> {
    // Never over a file that could not be read: the map is empty then, and a
    // whole-file write from it would erase every other person's profile while
    // making the error look fixed. Re-read first -- it may be fixed by hand.
    await this.load();
    if (this.problem !== null) throw new Error(`profiles were not saved: ${this.problem}`);
    const kept = sanitise(value);
    if (kept === null) this.byName.delete(name);
    else this.byName.set(name, kept);

    const asObject: Record<string, Profile> = {};
    for (const [k, v] of [...this.byName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      asObject[k] = v;
    }

    const file = profilesFile(this.stateRoot);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, `${JSON.stringify(asObject, null, 2)}\n`, 'utf8');
    await rename(tmp, file);

    this.problem = null;
    this.loaded = true;
    return kept ?? {};
  }
}

/** A fresh avatar id. Exported so the route and the tests mint them the same way. */
export function newAvatarId(): string {
  return randomUUID();
}

/**
 * What an avatar may weigh, before encoding.
 *
 * Its OWN number, not `images.ts`'s 3.5 MB. That cap is sized for a chat
 * attachment on its way to a vendor; this one is sized for a picture that is
 * base64'd into every identity response. At 256 KB the encoded form is about
 * 350 KB per page load -- one request per open, not per turn.
 *
 * The client downscales to 256x256 before uploading, where a photo lands at
 * 60-150 KB. So anything arriving above this cap means the downscale was
 * bypassed, which is a bug worth surfacing rather than a size to accommodate.
 */
export const AVATAR_MAX_BYTES = 262_144;

/**
 * Write the bytes for a new avatar, returning its id.
 *
 * Mime travels in a sidecar file rather than in the filename, copying
 * `images.ts`: a filename built from a vendor-supplied string is a way to put a
 * slash where a directory separator goes.
 */
export async function storeAvatarBytes(
  stateRoot: string,
  mime: string,
  bytes: Buffer,
): Promise<string> {
  if (bytes.length === 0) throw new Error('an avatar needs bytes');
  if (bytes.length > AVATAR_MAX_BYTES) {
    throw new Error(`an avatar must be under ${Math.round(AVATAR_MAX_BYTES / 1024)} KB`);
  }
  const id = newAvatarId();
  const dir = avatarDir(stateRoot);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, id), bytes);
  await writeFile(join(dir, `${id}.type`), mime, 'utf8');
  return id;
}

/**
 * Read one avatar back as a `data:` URI, or null.
 *
 * A data URI rather than a URL, and that is not a convenience: the VS Code
 * webview's CSP is `img-src ${webview.cspSource} data:` (measured 2026-09-21 in
 * extension/src/extension.ts), so an `<img>` pointing at this daemon's origin is
 * REFUSED there while rendering fine in Electron and the browser. Serving bytes
 * from a route would work on two surfaces out of three and look like a broken
 * image on the third. `blob:` fails the same way -- it is allowed for `media-src`
 * but not for `img-src`. `data:` is the one form all three accept.
 */
export async function readAvatarDataUri(stateRoot: string, id: string): Promise<string | null> {
  // The id becomes a path segment. Anything that is not a uuid is refused
  // before it can reach the filesystem.
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const dir = avatarDir(stateRoot);
  const bytes = await readFile(join(dir, id)).catch(() => null);
  if (bytes === null) return null;
  const mime = (await readFile(join(dir, `${id}.type`), 'utf8').catch(() => null))?.trim() ?? '';
  // Re-checked on the way OUT as well as in: a sidecar edited by hand must not
  // be able to turn a stored file into an arbitrary content type.
  if (!acceptable(mime)) return null;
  return `data:${mime};base64,${bytes.toString('base64')}`;
}
