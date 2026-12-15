/**
 * Each person's own organisation of this Senka: session tags and page
 * bookmarks (owner, 2026-11-13).
 *
 * PRIVATE by design: every member tags any session and bookmarks any page,
 * and sees only their own -- "tagovi drugih korisnika nemaju nikakvu funkciju".
 * So none of it lives in the session log or the shared status rows (those are
 * served to everyone); it lives in one file per person, and every route reads
 * the file of the CALLER (auth.ts's name for the request), never one named in
 * the request.
 *
 * On the daemon rather than in localStorage for the reason recent-repos.ts
 * gives: the desktop window, a browser tab and a phone are different storage
 * origins, and the owner uses all three.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isOwner, type Person } from './auth.ts';
import { renameWithRetry } from './owner-file.ts';
import { chromeSettings, type ChromeSettings } from './chrome-attach-policy.ts';

const FORMAT_VERSION = 1;
export const MAX_TAGS = 10;
export const MAX_BOOKMARKS = 200;

export interface Bookmark {
  readonly id: string;
  readonly url: string;
  readonly label: string;
  readonly addedAt: string;
}

/** How the rail list is set up (owner, 2026-11-21: the phone and the desktop show the same list). */
export interface RailView {
  readonly showDone: boolean;
  readonly repo: string;
  readonly word: string;
}

export const MAX_PARKED = 2000;

export interface SessionFolder {
  readonly id: string;
  readonly name: string;
}

export class FolderInputError extends Error {}

export interface Personal {
  readonly folders: readonly SessionFolder[];
  /** Main session id -> folder id. Children inherit their main session's folder. */
  readonly folderBySession: Readonly<Record<string, string>>;
  readonly bookmarks: readonly Bookmark[];
  /** Session id -> that person's tags on it. */
  readonly tags: Readonly<Record<string, readonly string[]>>;
  /** Sessions this person set aside in the rail's Parked section. */
  readonly parked: readonly string[];
  /** null until a device first stores it: that device's own values are then carried over once. */
  readonly rail: RailView | null;
  readonly chrome?: ChromeSettings;
}

/** A rail patch as stored: only the known fields, each of its type; a string says why it is refused. */
export function railPatch(raw: unknown): Partial<RailView> | string {
  if (raw === null || typeof raw !== 'object') return 'rail must be an object';
  const o = raw as Record<string, unknown>;
  const out: { showDone?: boolean; repo?: string; word?: string } = {};
  if (o['showDone'] !== undefined) {
    if (typeof o['showDone'] !== 'boolean') return 'showDone must be true or false';
    out.showDone = o['showDone'];
  }
  for (const k of ['repo', 'word'] as const) {
    if (o[k] === undefined) continue;
    const v = o[k];
    if (typeof v !== 'string' || v.length > 1000) return `${k} must be text of at most 1000 characters`;
    out[k] = v;
  }
  return out;
}

/** Session ids as stored; a string says why they are refused. */
export function sessionIds(raw: unknown): readonly string[] | string {
  if (!Array.isArray(raw) || raw.length > MAX_PARKED) return `sessions must be a list of at most ${MAX_PARKED} ids`;
  for (const id of raw) if (typeof id !== 'string' || id === '' || id.length > 100) return 'a session id must be 1-100 characters';
  return raw as string[];
}

/** Whose file a request reads: the owner is one person whichever token they used. */
export function personKey(actor: string, people: readonly Person[]): string {
  return isOwner(actor, people) ? 'owner' : actor;
}

/** One tag as stored: trimmed, lower case, inner spaces as '-', a leading '#' dropped; null when nothing usable is left. */
export function normalTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const t = raw.trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '-');
  return t === '' || t.length > 32 ? null : t;
}

/** A whole tag list, or a string saying why it is refused. */
export function normalTags(list: unknown): readonly string[] | string {
  if (!Array.isArray(list)) return 'tags must be a list of strings';
  const out: string[] = [];
  for (const raw of list) {
    const t = normalTag(raw);
    if (t === null) return `tag ${JSON.stringify(raw)} is not 1-32 characters of text`;
    if (!out.includes(t)) out.push(t);
  }
  return out.length > MAX_TAGS ? `at most ${MAX_TAGS} tags per session` : out;
}

/**
 * An address a bookmark may hold: http(s), or a path on this Senka. Never
 * javascript:, data: or file: -- the bar opens it in a frame.
 */
export function bookmarkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const u = raw.trim();
  if (u === '' || u.length > 2000) return null;
  if (u.startsWith('/') && !u.startsWith('//')) return u;
  try {
    const p = new URL(u);
    return p.protocol === 'http:' || p.protocol === 'https:' ? p.toString() : null;
  } catch {
    return null;
  }
}

export class PersonalStore {
  /** Writes per person, one after the other: two quick clicks must not lose the first. */
  private readonly chains = new Map<string, Promise<unknown>>();

  private readonly stateRoot: string;

  constructor(stateRoot: string) {
    this.stateRoot = stateRoot;
  }

  /** Hashed: a member's name is free text and never becomes a path. */
  private file(who: string): string {
    return join(this.stateRoot, 'personal', `${createHash('sha256').update(who).digest('hex').slice(0, 32)}.json`);
  }

  /** Missing is empty; a file that exists and cannot be read THROWS, so it is never written over. */
  async read(who: string): Promise<Personal> {
    let text: string;
    try {
      text = await readFile(this.file(who), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { bookmarks: [], tags: {}, parked: [], rail: null, folders: [], folderBySession: {} };
      throw e;
    }
    const o = JSON.parse(text) as { version?: unknown; bookmarks?: unknown; tags?: unknown; parked?: unknown; rail?: unknown; folders?: unknown; folderBySession?: unknown; chrome?: unknown };
    if (o === null || typeof o !== 'object' || o.version !== FORMAT_VERSION) throw new Error(`${this.file(who)} has an unknown format`);
    const bookmarks = Array.isArray(o.bookmarks)
      ? o.bookmarks.filter((b): b is Bookmark => b !== null && typeof b === 'object' && typeof b.id === 'string' && bookmarkUrl(b.url) !== null && typeof b.label === 'string')
      : [];
    const tags: Record<string, string[]> = Object.create(null);
    if (o.tags !== null && typeof o.tags === 'object') {
      for (const [id, list] of Object.entries(o.tags as Record<string, unknown>)) {
        const t = normalTags(list);
        if (typeof t !== 'string' && t.length > 0) tags[id] = [...t];
      }
    }
    const parked = Array.isArray(o.parked) ? o.parked.filter((id): id is string => typeof id === 'string') : [];
    const r = o.rail === undefined || o.rail === null ? null : railPatch(o.rail);
    const rail = r === null || typeof r === 'string' ? null : { showDone: r.showDone ?? false, repo: r.repo ?? '', word: r.word ?? '' };
    const folders = o.folders ?? [];
    const folderBySession = o.folderBySession ?? {};
    if (!Array.isArray(folders) || !folders.every((f) => f && typeof f.id === 'string' && typeof f.name === 'string') ||
        typeof folderBySession !== 'object' || Array.isArray(folderBySession) ||
        Object.values(folderBySession).some((id) => typeof id !== 'string')) throw new Error('Invalid saved session folders');
    const chrome = who === 'owner' ? chromeSettings(o.chrome) : null;
    return { bookmarks, tags, parked, rail, folders, folderBySession: folderBySession as Record<string, string>,
      ...(chrome !== null && typeof chrome !== 'string' ? { chrome } : {}),
    };
  }

  private change(who: string, edit: (p: Personal) => Personal): Promise<Personal> {
    const run = (this.chains.get(who) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const next = edit(await this.read(who));
      const file = this.file(who);
      await mkdir(join(this.stateRoot, 'personal'), { recursive: true });
      const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: FORMAT_VERSION, ...next }, null, 2), 'utf8');
      await renameWithRetry(tmp, file);
      return next;
    });
    this.chains.set(who, run);
    return run;
  }

  setChrome(chrome: ChromeSettings | null): Promise<Personal> {
    return this.change('owner', ({ chrome: _previous, ...p }) => chrome === null ? p : { ...p, chrome });
  }

  changeFolder(who: string, action: 'create' | 'rename' | 'remove' | 'move', id: string, value: string): Promise<Personal> {
    return this.change(who, (p) => {
      if (action !== 'create' && !(action === 'move' && id === '') && !p.folders.some((f) => f.id === id))
        throw new FolderInputError('Folder no longer exists');
      if (action === 'move') {
        const folderBySession = { ...p.folderBySession };
        if (id) folderBySession[value] = id;
        else delete folderBySession[value];
        return { ...p, folderBySession };
      }
      if (action === 'remove') return {
        ...p, folders: p.folders.filter((f) => f.id !== id),
        folderBySession: Object.fromEntries(Object.entries(p.folderBySession).filter(([, folder]) => folder !== id)),
      };
      const name = value.trim();
      if (!name || name.length > 80) throw new FolderInputError('Enter a folder name of 1–80 characters');
      if (p.folders.some((f) => f.id !== id && f.name.toLowerCase() === name.toLowerCase()))
        throw new FolderInputError('A folder already has this name');
      const folders = action === 'create' ? [...p.folders, { id: randomUUID(), name }] :
        p.folders.map((f) => f.id === id ? { ...f, name } : f);
      return { ...p, folders };
    });
  }

  setTags(who: string, sessionId: string, tags: readonly string[]): Promise<Personal> {
    return this.change(who, (p) => {
      const all: Record<string, readonly string[]> = { ...p.tags };
      if (tags.length === 0) delete all[sessionId];
      else all[sessionId] = tags;
      return { ...p, tags: all };
    });
  }

  /** Parks or unparks these sessions only: a phone and a desktop changing different rows never undo each other. */
  setParked(who: string, ids: readonly string[], on: boolean): Promise<Personal> {
    return this.change(who, (p) => {
      const set = new Set(p.parked);
      for (const id of ids) if (on) set.add(id); else set.delete(id);
      if (set.size > MAX_PARKED) throw new Error(`at most ${MAX_PARKED} parked sessions`);
      return { ...p, parked: [...set] };
    });
  }

  /** Merges only the fields given, so two devices setting different fields keep both. */
  setRail(who: string, patch: Partial<RailView>): Promise<Personal> {
    return this.change(who, (p) => ({ ...p, rail: { showDone: false, repo: '', word: '', ...p.rail, ...patch } }));
  }

  /** Adds `url`, or renames it when it is already there: one bookmark per address. */
  addBookmark(who: string, url: string, label: string): Promise<Personal> {
    return this.change(who, (p) => {
      const name = label.trim().slice(0, 120) || url;
      if (p.bookmarks.some((b) => b.url === url)) {
        return { ...p, bookmarks: p.bookmarks.map((b) => (b.url === url ? { ...b, label: name } : b)) };
      }
      if (p.bookmarks.length >= MAX_BOOKMARKS) throw new Error(`at most ${MAX_BOOKMARKS} bookmarks`);
      return { ...p, bookmarks: [{ id: randomUUID(), url, label: name, addedAt: new Date().toISOString() }, ...p.bookmarks] };
    });
  }

  removeBookmark(who: string, id: string): Promise<Personal> {
    return this.change(who, (p) => ({ ...p, bookmarks: p.bookmarks.filter((b) => b.id !== id) }));
  }
}
