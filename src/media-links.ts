/**
 * The ONE place that finds, sorts and de-duplicates the addresses an answer shows
 * (owner 2026-11-22): every address goes in the answer's Media section, never in its
 * text; a picture the person pasted shows as a thumbnail the first time only; an address
 * already shown -- in this session, or in the session it was carried over from -- is not
 * shown again, except a page the turn offers: its button is there every time (owner,
 * 2026-11-29). Media holds pictures, video, files (PDF, audio, 3D), published pages and
 * plain web links.
 *
 * Nothing is remembered between turns: what was shown is read back from the session logs
 * on disk (each outcome's `media`), at the moment the turn ends.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Record_ } from './state.ts';
import { TURN_MEDIA_MAX, turnMedia } from './app-mirror.ts';

export type MediaKind = 'image' | 'video' | 'audio' | 'file' | 'model' | 'page' | 'link';
export const MEDIA_KINDS: readonly MediaKind[] = ['image', 'video', 'audio', 'file', 'model', 'page', 'link'];

export interface AnswerMedia {
  readonly url: string;
  readonly kind: MediaKind;
  /** A page's title, or a markdown link's label. */
  readonly title?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly poster?: string;
  /** A gallery page this session published: its session page draws the same pictures, so the answer offers that one page only. */
  readonly gallery?: true;
}

const EXT: readonly [MediaKind, RegExp][] = [
  ['image', /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i],
  ['video', /\.(mp4|webm|mov|m4v)$/i],
  ['audio', /\.(mp3|wav|ogg|oga|m4a|flac|aac|opus)$/i],
  ['model', /\.(glb|gltf|fbx|obj|blend|usdz|stl|c4d)$/i],
  ['file', /\.(pdf|docx?|xlsx?|pptx?|csv|txt|zip)$/i],
];

/** Prefer the path, then a signed response type. Leave ordinary web addresses alone. */
export function mediaKind(url: string): MediaKind {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'link';
  }
  const path = parsed.pathname;
  if (/^\/p\/[\w-]+\/?$/.test(path)) return 'page';
  const known = EXT.find(([, re]) => re.test(path))?.[0];
  if (known !== undefined) return known;
  const type = parsed.searchParams.get('response-content-type') ?? parsed.searchParams.get('content-type') ?? '';
  return /^image\//i.test(type) ? 'image' : /^video\//i.test(type) ? 'video' : 'link';
}

/**
 * The comparison key: host lower-cased, no fragment, no trailing slash, and no signing
 * parameters (X-Amz-*), so one file signed twice is one file. Other query parameters stay:
 * they can name a different thing.
 */
export function urlKey(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^x-amz-/i.test(k)) u.searchParams.delete(k);
    u.hash = '';
    return u.toString().replace(/\/(?=$|\?)/, '');
  } catch {
    return url;
  }
}

/** Closing punctuation after an address is the sentence's, not the address's. */
const trimTail = (u: string): string => u.replace(/[.,;:!?…]+$/, '');
/** Fenced blocks and inline code: literal text, left exactly as written. */
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;

type ReportLink = { url: string; title?: string; image?: true };

/**
 * The text with every address taken out, and the addresses in the order they stood. A
 * markdown link keeps its label in the text; a line that held only an address goes
 * whole. Code is code: an address inside a code block or inline code stays, unchanged,
 * and is not moved (a command or a snippet is not something to look at).
 */
export function moveLinks(text: string): { text: string; links: ReportLink[] } {
  const links: ReportLink[] = [];
  // A line the addresses emptied is marked, then dropped; a line without one stays exactly as it was.
  const GONE = '\u0000';
  const prose = (part: string): string =>
    part
      .split('\n')
      .map((line) => {
        let hit = false;
        const s = line
          .replace(/!?\[([^\]\n]*)\]\(\s*<?(https?:\/\/[^\s)>]+)>?\s*\)/g, (_m, label: string, url: string) => {
            hit = true;
            const title = label.trim() === url ? '' : label.trim();
            links.push({ url, ...(title ? { title } : {}), ...(_m.startsWith('![') ? { image: true as const } : {}) });
            return title;
          })
          .replace(/<?(https?:\/\/[^\s<>()[\]{}"'`]+)>?/g, (m, raw: string) => {
            hit = true;
            const url = trimTail(raw);
            links.push({ url });
            // What followed the address in the same token (a full stop) stays with the sentence.
            return m.slice(m.indexOf(raw) + url.length).replace(/^>/, '');
          });
        if (!hit) return line;
        const tidy = s.replace(/(\S)[ \t]{2,}/g, '$1 ').replace(/[ \t]+([.,;!?])/g, '$1').replace(/[:;]([.,;])/g, '$1').replace(/[ \t]+$/, '');
        return /^[\s\-*•:.,;>]*$/.test(tidy) ? GONE : tidy;
      })
      .join('\n');
  let out = '';
  let last = 0;
  for (const m of text.matchAll(CODE)) {
    out += prose(text.slice(last, m.index));
    out += m[0];
    last = (m.index ?? 0) + m[0].length;
  }
  out += prose(text.slice(last));
  if (links.length === 0) return { text, links };
  const kept = out.split('\n').filter((line) => line !== GONE).join('\n').split(GONE).join('');
  return { text: kept.replace(/\n{3,}/g, '\n\n').trim(), links };
}

/** The addresses in a text, outside code, in order. */
export function linksIn(text: string): string[] {
  return moveLinks(text).links.map((l) => l.url);
}

/** Every address one session's answers already showed in their Media. */
export function shownIn(records: readonly Record_[], before = '￿'): Set<string> {
  const seen = new Set<string>();
  for (const r of records) if (r.t === 'outcome' && r.at < before) for (const m of r.media ?? []) seen.add(urlKey(m.url));
  return seen;
}

/**
 * Everything this turn shows in Media, newest TURN_MEDIA_MAX, once per address, without
 * what `seen` holds. Sources: the files the app made (turnMedia, with their prompt), the
 * addresses the person wrote in this turn, the pages published in it, and the addresses
 * taken out of the report.
 */
export function answerMedia(
  records: readonly Record_[],
  o: { readonly server: string; readonly since: string; readonly reportLinks: readonly ReportLink[]; readonly seen: ReadonlySet<string>; /** Files the session saved in its downloads folder this turn (downloads.ts). */ readonly files?: readonly AnswerMedia[]; /** Saved pictures the worker opened this turn to show: here every time, like a page. */ readonly opened?: readonly AnswerMedia[] },
): AnswerMedia[] {
  const out = new Map<string, AnswerMedia>();
  /** `offered`: a page published or named by this turn's answer is shown even when it was before. */
  const add = (m: AnswerMedia, offered = false): void => {
    const k = urlKey(m.url);
    if (!offered && o.seen.has(k)) return;
    const previous = out.get(k);
    if (!previous || (previous.kind === 'link' && (m.kind === 'image' || m.kind === 'video'))) out.set(k, m);
  };
  for (const m of turnMedia(records, o.server, o.since)) add(m);
  for (const m of o.files ?? []) add(m);
  for (const m of o.opened ?? []) add(m, true);
  const pageCalls = new Map<string, string | undefined>();
  for (const r of records) {
    if (r.at < o.since) continue;
    if (r.t === 'user') for (const url of linksIn(r.text)) add({ url, kind: mediaKind(url) });
    if (r.t === 'tool' && /(?:^|__)publish_page$/.test(r.name) && r.callId !== undefined) {
      const t = (r.input as Record<string, unknown> | null)?.['title'];
      pageCalls.set(r.callId, typeof t === 'string' && t.trim() !== '' ? t.trim() : undefined);
    }
    if (r.t === 'result' && r.ok && r.callId !== undefined && pageCalls.has(r.callId)) {
      const link = jsonLink(r.detail);
      const title = pageCalls.get(r.callId);
      if (link !== undefined) add({ url: link, kind: 'page', ...(title !== undefined ? { title } : {}) }, true);
    }
  }
  for (const l of o.reportLinks) {
    const detected = mediaKind(l.url);
    const kind = detected === 'link' && l.image && l.url.startsWith('https://') ? 'image' : detected;
    add({ url: l.url, kind, ...(l.title !== undefined ? { title: l.title } : {}) }, kind === 'page');
  }
  return [...out.values()].slice(-TURN_MEDIA_MAX);
}

/** The local files this turn opened with view_media, in order, each once. */
export function openedMedia(records: readonly Record_[], since: string): string[] {
  const asked = new Map<string, string>();
  const out = new Set<string>();
  for (const r of records) {
    if (r.at < since) continue;
    if (r.t === 'tool' && /(?:^|__)view_media$/.test(r.name) && r.callId !== undefined) {
      const p = (r.input as Record<string, unknown> | null)?.['path'];
      if (typeof p === 'string' && isAbsolute(p)) asked.set(r.callId, p);
    } else if (r.t === 'result' && r.ok && r.callId !== undefined && asked.has(r.callId)) out.add(asked.get(r.callId) as string);
  }
  return [...out];
}

function jsonLink(detail: string): string | undefined {
  try {
    const v = (JSON.parse(detail) as Record<string, unknown>)['link'];
    return typeof v === 'string' && /^https?:\/\//.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/** How many other sessions are searched for a carried address, newest first. */
export const CARRIED_SESSIONS = 100;

/**
 * The addresses among `urls` that another session already showed in its Media: the
 * session a link was carried over from (its parent, or wherever the person copied it
 * from). The parent is always read; then the newest CARRIED_SESSIONS logs.
 * shortcut: a log older than the newest 100 is not searched; widen when a carried link
 * from an older session is seen twice.
 */
export async function shownElsewhere(sessionsDir: string, self: string, parent: string | undefined, urls: readonly string[]): Promise<Set<string>> {
  const seen = new Set<string>();
  if (urls.length === 0) return seen;
  const names = await readdir(sessionsDir).catch(() => [] as string[]);
  const timed = await Promise.all(
    names
      .filter((n) => n.endsWith('.jsonl') && n !== `${self}.jsonl`)
      .map(async (n) => ({ n, t: (await stat(join(sessionsDir, n)).catch(() => null))?.mtimeMs ?? 0 })),
  );
  const pick = timed.sort((a, b) => b.t - a.t).slice(0, CARRIED_SESSIONS).map((x) => x.n);
  if (parent !== undefined && !pick.includes(`${parent}.jsonl`)) pick.unshift(`${parent}.jsonl`);
  const wanted = new Map(urls.map((u) => [urlKey(u), u]));
  for (const n of pick) {
    const text = await readFile(join(sessionsDir, n), 'utf8').catch(() => '');
    if (![...wanted.values()].some((u) => text.includes(u))) continue;
    for (const line of text.split('\n')) {
      if (!line.includes('"t":"outcome"') || !line.includes('"media"')) continue;
      let r: unknown;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      const media = (r as { media?: unknown }).media;
      if (!Array.isArray(media)) continue;
      for (const m of media) {
        const k = typeof (m as { url?: unknown })?.url === 'string' ? urlKey((m as { url: string }).url) : '';
        if (wanted.has(k)) seen.add(k);
      }
    }
  }
  return seen;
}

/** One file of the Media rail: what an answer showed, and the session that showed it. */
export interface RailMedia extends AnswerMedia {
  readonly session: string;
  readonly at: string;
}

/** Only things made to look at or listen to: files, pages and links stay in their own answer. */
const RAIL_KINDS: ReadonlySet<MediaKind> = new Set(['image', 'video', 'audio', 'model']);
export const RAIL_SESSIONS = 100;
export const RAIL_MAX = 400;
const railCache = new Map<string, { stamp: string; items: RailMedia[] }>();

/**
 * Every picture, video, sound and 3D model the answers of the newest RAIL_SESSIONS
 * sessions showed in Media, newest first, once per address (owner, 2026-12-22: the
 * Media rail, so made files are found without searching sessions). A log is parsed
 * again only when its size or time changed.
 * shortcut: older sessions than the newest 100 are left out; widen if the owner misses them.
 */
export async function railMedia(sessionsDir: string, visible?: (id: string) => boolean): Promise<RailMedia[]> {
  const names = (await readdir(sessionsDir).catch(() => [] as string[])).filter((n) => n.endsWith('.jsonl') && (visible?.(n.slice(0, -6)) ?? true));
  const timed = await Promise.all(names.map(async (n) => {
    const st = await stat(join(sessionsDir, n)).catch(() => null);
    return { n, t: st?.mtimeMs ?? 0, stamp: st === null ? '' : `${st.size}:${st.mtimeMs}` };
  }));
  const all: RailMedia[] = [];
  for (const { n, stamp } of timed.sort((a, b) => b.t - a.t).slice(0, RAIL_SESSIONS)) {
    const hit = railCache.get(n);
    if (hit !== undefined && hit.stamp === stamp) {
      all.push(...hit.items);
      continue;
    }
    const items: RailMedia[] = [];
    const text = await readFile(join(sessionsDir, n), 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line.includes('"t":"outcome"') || !line.includes('"media"')) continue;
      let r: { at?: unknown; media?: unknown };
      try {
        r = JSON.parse(line) as typeof r;
      } catch {
        continue;
      }
      if (!Array.isArray(r.media)) continue;
      for (const m of r.media as AnswerMedia[]) {
        if (typeof m?.url !== 'string' || !RAIL_KINDS.has(m.kind)) continue;
        items.push({ ...m, session: n.slice(0, -6), at: typeof r.at === 'string' ? r.at : '' });
      }
    }
    railCache.set(n, { stamp, items });
    all.push(...items);
  }
  const seen = new Set<string>();
  return all
    .sort((a, b) => b.at.localeCompare(a.at))
    .filter((m) => {
      const k = urlKey(m.url);
      return !seen.has(k) && seen.add(k) !== undefined;
    })
    .slice(0, RAIL_MAX);
}
