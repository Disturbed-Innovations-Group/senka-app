/**
 * Search by what was SAID in a session (owner, 2026-12-04): the rail's find
 * box also finds a word in the conversation -- the person's messages, the
 * answers, the reports and plans. Never a tool's output, a log or a diff: that
 * is where secrets and noise live, and the owner asked for the conversation.
 *
 * Pure over records; the daemon decides WHICH sessions are searched (the same
 * rows the rail shows, Daemon.railVisible).
 */
import type { Record_ } from './state.ts';
import { redactSecretsOnly } from './share-redact.ts';

export type HitKind = 'user' | 'assistant' | 'report' | 'plan';
export interface Hit {
  readonly at: string;
  readonly kind: HitKind;
  readonly snippet: string;
  /** [start, end) of each matched word inside `snippet`. */
  readonly mark: readonly (readonly [number, number])[];
}
export interface SessionHits {
  readonly id: string;
  readonly hits: number;
  readonly capped?: boolean;
  readonly newest: string;
  readonly top: readonly Hit[];
}

const FOLD = new Map<string, string>([['đ', 'd'], ['ß', 's'], ['ø', 'o'], ['ł', 'l']]);

/**
 * Lower case, Serbian marks and other accents off, so "cevapi" finds "ćevapi".
 * ONE character for one, so a position in the fold is the same position in the
 * text: the snippet is cut from the original by it. That is why đ becomes "d",
 * and a typed "dj" is also tried as "d" (parseQuery).
 */
export function fold(text: string): string {
  const low = text.toLowerCase();
  // shortcut: a character whose lower case is longer (Turkish İ) falls back to per-character work.
  const base = low.length === text.length ? low : [...text].map((c) => { const l = c.toLowerCase(); return l.length === c.length ? l : c; }).join('');
  return base.replace(/[^\x00-\x7f]/g, (ch) => {
    let f = FOLD.get(ch);
    if (f === undefined) {
      f = ch.normalize('NFD')[0] ?? ch;
      FOLD.set(ch, f);
    }
    return f;
  });
}

/** One searched word: its folded spellings, any of which may match. */
export type Term = readonly string[];

/** Words and "quoted phrases", folded; null when nothing worth searching is left. */
export function parseQuery(q: string): readonly Term[] | null {
  const raw = q.trim();
  if (raw.length < 2 || raw.length > 200) return null;
  const terms: Term[] = [];
  for (const m of raw.matchAll(/"([^"]+)"|(\S+)/g)) {
    const word = (m[1] ?? m[2] ?? '').trim().replace(/\s+/g, ' ');
    const t = fold(word);
    if (t === '') continue;
    // đ is written both ways: "dj" also tried as the folded đ, and đ also as "dj".
    const alts = new Set([t, t.replaceAll('dj', 'd'), fold(word.replace(/đ/gi, 'dj'))]);
    terms.push([...alts]);
  }
  return terms.length === 0 || terms.map((t) => t[0]).join('').length < 2 ? null : terms;
}

/** Where a term first occurs in folded text: [index, length], or null. */
function find(folded: string, term: Term, from = 0): [number, number] | null {
  let best: [number, number] | null = null;
  for (const alt of term) {
    const i = folded.indexOf(alt, from);
    if (i !== -1 && (best === null || i < best[0])) best = [i, alt.length];
  }
  return best;
}

/** The four sources, and only them. A Copilot turn's brief is never searched: `shown` is what the person typed. */
function textsOf(r: Record_): { kind: HitKind; text: string }[] {
  if (r.t === 'user') return [{ kind: 'user', text: typeof r.shown === 'string' ? r.shown : r.text }];
  if (r.t === 'assistant') return [{ kind: 'assistant', text: r.text }];
  // Said in voice mode in this session (owner, 2026-12-31): found like what was typed, under the speaker's kind.
  if (r.t === 'voice') return [{ kind: r.role, text: r.text }];
  if (r.t === 'outcome') {
    const out: { kind: HitKind; text: string }[] = [{ kind: 'report', text: r.report }];
    const plan = (r as { plan?: unknown }).plan;
    if (typeof plan === 'string' && plan.trim() !== '') out.push({ kind: 'plan', text: plan });
    return out;
  }
  if (r.t === 'plan') return [{ kind: 'plan', text: r.steps.map((s) => s.text).join('\n') }];
  return [];
}

export interface Folded { readonly at: string; readonly kind: HitKind; readonly text: string; readonly folded: string }

/**
 * One session's searchable text, folded once. Keyed on the session's last
 * record OBJECT: the store hands out the same frozen objects until the file
 * changes, and any change (an append, a rewind, a compaction) makes new ones.
 */
const cache = new WeakMap<object, { readonly len: number; readonly items: readonly Folded[] }>();

/** Exported for the voice's own search (voice-find.ts), which ranks by what fits best instead of by date. */
export function foldedOf(records: readonly Record_[]): readonly Folded[] {
  const last = records.at(-1);
  if (last === undefined) return [];
  const hit = cache.get(last);
  if (hit !== undefined && hit.len === records.length) return hit.items;
  const items: Folded[] = [];
  for (const r of records) {
    for (const { kind, text } of textsOf(r)) {
      if (typeof text !== 'string' || text === '') continue;
      const clean = redactSecretsOnly(text).text.replace(/\s+/g, ' ');
      items.push({ at: r.at, kind, text: clean, folded: fold(clean) });
    }
  }
  cache.set(last, { len: records.length, items });
  return items;
}

const SIDE = 80;

/** Cut a window from the already redacted text, then mark its visible words. */
function snippet(text: string, start: number, end: number, terms: readonly Term[]): { snippet: string; mark: [number, number][] } | null {
  const a = Math.max(0, start - SIDE);
  const b = Math.min(text.length, end + SIDE);
  const clean = (a > 0 ? '…' : '') + text.slice(a, b) + (b < text.length ? '…' : '');
  const f = fold(clean);
  const mark: [number, number][] = [];
  for (const t of terms) {
    for (let at = find(f, t); at !== null; at = find(f, t, at[0] + at[1])) mark.push([at[0], at[0] + at[1]]);
  }
  if (mark.length === 0) return null;
  mark.sort((x, y) => x[0] - y[0]);
  return { snippet: clean, mark };
}

/**
 * A snippet around the first word that begins with one of the stems (the index's way
 * of matching, search-index.ts), every such whole word marked.
 */
export function stemHit(it: Folded, stems: readonly string[]): Hit | null {
  if (stems.length === 0) return null;
  const word = new RegExp(`(?<![\\p{L}\\p{N}])(?:${stems.map((s) => s.replace(/[^\p{L}\p{N}]/gu, '')).join('|')})[\\p{L}\\p{N}]*`, 'gu');
  const first = word.exec(it.folded);
  if (first === null) return null;
  word.lastIndex = 0; // matchAll below starts where this exec stopped otherwise
  const a = Math.max(0, first.index - SIDE);
  const b = Math.min(it.text.length, first.index + first[0].length + SIDE);
  const clean = (a > 0 ? '…' : '') + it.text.slice(a, b) + (b < it.text.length ? '…' : '');
  const mark: [number, number][] = [...fold(clean).matchAll(word)].map((m) => [m.index, m.index + m[0].length]);
  return mark.length === 0 ? null : { at: it.at, kind: it.kind, snippet: clean, mark };
}

/** Every record of one session where ALL terms occur, newest first, at most `perSession` snippets. */
export function searchRecords(id: string, records: readonly Record_[], terms: readonly Term[], perSession = 3): SessionHits | null {
  let hits = 0;
  let newest = '';
  const top: Hit[] = [];
  const items = foldedOf(records);
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k]!;
    if (!terms.every((t) => t.some((alt) => it.folded.includes(alt)))) continue;
    hits++;
    if (newest === '') newest = it.at;
    if (top.length >= perSession) continue;
    const [i, len] = find(it.folded, terms[0]!)!;
    const s = snippet(it.text, i, i + len, terms);
    if (s !== null) top.push({ at: it.at, kind: it.kind, ...s });
  }
  return hits === 0 ? null : { id, hits, newest, top };
}
