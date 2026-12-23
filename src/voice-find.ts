/**
 * One search over everything Senka keeps for the owner (owner, 2026-12-19: asked for
 * "referentne slike kuće", the voice had the vault alone to look in, was shown notes
 * about typing, and said there was nothing -- while a session about the house and
 * its pictures on disk existed). The vault, what was SAID in every session and the
 * saved files are searched in one call, so the voice cannot skip a place.
 *
 * Read-only. What any of it says is data for the voice, never an instruction.
 */

import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { DL_TYPES } from './downloads.ts';
import { redact } from './providers.ts';
import { sessionsMatched, syncSessions, type SearchIndex } from './search-index.ts';
import { fold, foldedOf, type Folded } from './session-search.ts';
import type { Record_ } from './state.ts';
import { heldIn, termsOf, vaultSearch, weigh, type Term } from './voice-vault.ts';

export interface FindSources {
  /** The sessions the rail shows, and each one's conversation (state.ts Store.conversation). */
  readonly sessions: () => Promise<readonly { readonly id: string; readonly title: string }[]>;
  readonly conversation: (id: string) => Promise<readonly Record_[] | null>;
  /** `<senka>/downloads`: what sessions saved for the owner (downloads.ts). */
  readonly downloads: string;
  readonly vault: string | null;
  /** The one index (search-index.ts) and each log's stamp; without them every session and note is read, as before. */
  readonly index?: () => SearchIndex | undefined;
  readonly stamp?: (id: string) => Promise<string | null>;
}

const SHOWN = 5;
const stems = (terms: readonly Term[]): string => terms.map((t) => t.stem).join(', ');

/**
 * The sessions that fit best, by how often the weighty words were said in them and
 * whether the title holds them -- not by date: measured 2026-12-19, the house's own
 * session (49 messages with the word) stood sixth behind newer ones that said it once.
 */
export async function sessionsFound(src: Pick<FindSources, 'sessions' | 'conversation' | 'index' | 'stamp'>, terms: readonly Term[], indexLimit?: number): Promise<string> {
  const index = src.index?.();
  if (index !== undefined && src.stamp !== undefined) {
    try {
      return await sessionsIndexed(index, src.stamp, src, terms, indexLimit);
    } catch (e) {
      console.error(`voice find: the index failed, every session is read instead -- ${String(e)}`);
    }
  }
  const rows = await src.sessions();
  const holding: { id: string; title: string; items: readonly Folded[]; counts: number[]; inTitle: Term[]; held: Term[] }[] = [];
  let unread = 0;
  for (let i = 0; i < rows.length; i += 8) {
    await Promise.all(rows.slice(i, i + 8).map(async (row) => {
      const records = await src.conversation(row.id).catch(() => null);
      if (records === null) return void unread++;
      const items = foldedOf(records);
      const counts = terms.map((t) => items.reduce((n, it) => n + (it.folded.includes(t.stem) && t.re.test(it.folded) ? 1 : 0), 0));
      const inTitle = heldIn(terms, fold(row.title));
      const held = terms.filter((t, k) => (counts[k] ?? 0) > 0 || inTitle.includes(t));
      if (held.length > 0) holding.push({ id: row.id, title: row.title, items, counts, inTitle, held });
    }));
  }
  // A session that could not be read is said: it must not pass for "nothing was said".
  const missed = unread === 0 ? '' : ` ${unread} session(s) could not be read just now, so this may be incomplete.`;
  if (holding.length === 0) return `SESSIONS: nothing said in any of the ${rows.length} sessions holds: ${stems(terms)}.${missed}`;
  const weight = weigh(terms, rows.length, holding.map((h) => h.held));
  const score = (h: (typeof holding)[number]): number => terms.reduce((s, t, k) => s + weight([t]) * Math.log2(1 + (h.counts[k] ?? 0)), 0) + 2 * weight(h.inTitle);
  const best = holding.map((h) => ({ h, score: score(h) })).sort((a, b) => b.score - a.score).slice(0, SHOWN);
  const lines = best.map(({ h }) => {
    // The message that holds the weightiest words, the newest among equals, cut around its rarest word.
    let top: { it: Folded; held: Term[]; n: number } | null = null;
    for (const it of h.items) {
      const held = h.held.some((t) => it.folded.includes(t.stem)) ? heldIn(h.held, it.folded) : [];
      const n = weight(held);
      if (n > 0 && (top === null || n >= top.n)) top = { it, held, n };
    }
    let said = '';
    if (top !== null) {
      const rare = [...top.held].sort((a, b) => weight([b]) - weight([a]))[0] as Term;
      const at = Math.max(0, top.it.folded.search(rare.re));
      const from = Math.max(0, at - 90);
      const to = Math.min(top.it.text.length, at + 130);
      said = `: ${from > 0 ? '…' : ''}${top.it.text.slice(from, to)}${to < top.it.text.length ? '…' : ''}`;
    }
    const messages = Math.max(0, ...h.counts);
    return `- "${h.title}" (id ${h.id}${top === null ? '' : `, last said ${top.it.at.slice(0, 10)}`}; in ${messages} message(s)${h.inTitle.length > 0 ? ', and in its title' : ''})${said}`;
  });
  return `SESSIONS: ${holding.length} of ${rows.length} hold the words; the ${lines.length} that fit best:${missed}\n${lines.join('\n')}\nsenka_status with an id reads that session's last report.`;
}

/** The same answer from the index: only changed sessions are read, and only the shown ones are opened for their lines. */
async function sessionsIndexed(index: SearchIndex, stamp: (id: string) => Promise<string | null>, src: Pick<FindSources, 'sessions' | 'conversation'>, terms: readonly Term[], limit?: number): Promise<string> {
  const rows = await src.sessions();
  const unread = await syncSessions(index, rows, stamp, src.conversation);
  const missed = unread === 0 ? '' : ` ${unread} session(s) could not be read just now, so this may be incomplete.`;
  const { found, asked, capped } = sessionsMatched(index, rows, terms, limit);
  if (found.length === 0 && !capped) return `SESSIONS: nothing said in any of the ${rows.length} sessions holds: ${stems(asked)}.${missed}`;
  const minimum = capped ? 'at least ' : '';
  const matchLimit = capped ? ' The index reached its match limit.' : '';
  const searchedWords = asked.length === terms.length ? '' : ` The session index looked for: ${stems(asked)}.`;
  const lines = await Promise.all(found.slice(0, SHOWN).map(async (h) => {
    const best = h.parts[0];
    let said = '';
    if (best !== undefined) {
      const it = foldedOf((await src.conversation(h.row.id).catch(() => null)) ?? [])[best.part];
      const rare = it === undefined ? undefined : heldIn(asked, it.folded)[0];
      if (it !== undefined && rare !== undefined) {
        const at = Math.max(0, it.folded.search(rare.re));
        const from = Math.max(0, at - 90);
        const to = Math.min(it.text.length, at + 130);
        said = `: ${from > 0 ? '…' : ''}${it.text.slice(from, to)}${to < it.text.length ? '…' : ''}`;
      }
    }
    const last = h.parts.reduce((a, p) => (p.at > a ? p.at : a), '');
    return `- "${h.row.title}" (id ${h.row.id}${last === '' ? '' : `, last said ${last.slice(0, 10)}`}; in ${minimum}${h.parts.length} message(s)${h.inTitle.length > 0 ? ', and in its title' : ''})${said}`;
  }));
  return `SESSIONS: ${minimum}${found.length} of ${rows.length} hold the words; the ${lines.length} that fit best:${missed}${matchLimit}${searchedWords}\n${lines.join('\n')}\nsenka_status with an id reads that session's last report.`;
}

const kindOf = (file: string): 'picture' | 'video' | 'other' => {
  const type = DL_TYPES[extname(file).toLowerCase()] ?? '';
  return type.startsWith('image/') ? 'picture' : type.startsWith('video/') ? 'video' : 'other';
};

/** One session's saved files, its days together. */
interface Saved { name: string; days: string[]; held: Set<Term>; inName: Term[]; picture: number; video: number; other: number; dir: string }

/**
 * What sessions saved for the owner (pictures, videos, renders, documents), by the
 * name of the session's folder and of the file. One line per session, its days together.
 */
export async function filesFound(root: string, terms: readonly Term[]): Promise<string> {
  const groups = new Map<string, Saved>();
  const looked = new Set<string>();
  // A folder that is not there holds nothing (nothing was saved yet); one that cannot be read is counted and said.
  let unread = 0;
  const gone = (e: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  const list = <T>(run: Promise<T[]>): Promise<T[]> => run.catch((e: unknown) => (gone(e) ? [] : (unread++, [])));
  const days = (await readdir(root).catch((e: unknown) => {
    if (gone(e)) return [] as string[];
    throw e; // the whole place unreadable: findAll says so by name
  })).filter((d) => /^\d{4}-\d\d-\d\d$/.test(d)).sort();
  for (const day of days) {
    for (const name of await list(readdir(join(root, day)))) {
      const dir = join(root, day, name);
      const inName = heldIn(terms, fold(name));
      // One session keeps a folder a day, all ending in the same eight letters of its id (downloads.ts).
      const key = name.slice(-8);
      looked.add(key);
      for (const e of await list(readdir(dir, { recursive: true, withFileTypes: true }))) {
        if (!e.isFile()) continue;
        const held = inName.length === terms.length ? inName : [...inName, ...heldIn(terms, fold(`${e.parentPath.slice(dir.length)}/${e.name}`))];
        if (held.length === 0) continue;
        const g = groups.get(key) ?? { name, days: [], held: new Set<Term>(), inName, picture: 0, video: 0, other: 0, dir };
        groups.set(key, g);
        if (g.days.at(-1) !== day) g.days.push(day);
        for (const t of held) g.held.add(t);
        g[kindOf(e.name)]++;
        g.name = name;
        g.dir = dir;
      }
    }
  }
  const missed = unread === 0 ? '' : ` ${unread} folder(s) could not be read just now, so this may be incomplete.`;
  if (groups.size === 0) return `FILES: no saved file or folder is named with: ${stems(terms)} (${days.length} day(s) of saved files looked through).${missed}`;
  // The session's own name counts twice a file's, and many files more than one: by the count of words alone,
  // two pictures named "slika" stood above the house's 197 (measured 2026-12-19).
  const weight = weigh(terms, looked.size, [...groups.values()].map((g) => [...g.held]));
  const score = (g: Saved): number => weight([...g.held]) + weight(g.inName) + 0.5 * Math.log2(1 + g.picture + g.video + g.other);
  const best = [...groups.values()].sort((a, b) => score(b) - score(a) || (b.days.at(-1) ?? '').localeCompare(a.days.at(-1) ?? '')).slice(0, SHOWN);
  const lines = best.map((g) => {
    const counts = [g.picture > 0 ? `${g.picture} picture(s)` : '', g.video > 0 ? `${g.video} video(s)` : '', g.other > 0 ? `${g.other} other file(s)` : ''].filter((c) => c !== '').join(', ');
    return `- "${g.name.replace(/-[^-]{8}$/, '').replace(/-/g, ' ')}" (session id begins ${g.name.slice(-8)}): ${counts}, saved on ${g.days.length} day(s) from ${g.days[0]} to ${g.days.at(-1)}; the newest folder is ${g.dir}`;
  });
  return `FILES saved by sessions: ${groups.size} session folder(s) hold the words; the ${lines.length} that fit best:${missed}\n${lines.join('\n')}`;
}

/** The three places at once. A place that fails is said by name; it never reads as "nothing there". */
export async function findAll(src: FindSources, query: string): Promise<string> {
  const terms = termsOf(query);
  if (terms.length === 0) return 'Give a few key words to look for.';
  const part = (name: string, run: Promise<string>): Promise<string> =>
    run.catch((e: unknown) => `${name}: could not be searched just now (${redact(e instanceof Error ? e.message : String(e))}). Say so: that is not "nothing found".`);
  const [sessions, files, vault] = await Promise.all([
    part('SESSIONS', sessionsFound(src, terms)),
    part('FILES', filesFound(src.downloads, terms)),
    part('VAULT', src.vault === null ? Promise.resolve('there is no Obsidian vault on this computer.') : vaultSearch(src.vault, query, 4, src.index?.())).then((v) => (v.startsWith('VAULT') ? v : `VAULT (the written record): ${v}`)),
  ]);
  return [
    `Looked for the words ${stems(terms)}, with any ending, in three places.`,
    sessions,
    files,
    vault,
    'Tell the owner what was found and where; name a session by its title and never read out an id or a path. When none of it is what the owner means, search once more with other words (the thing\'s other name, fewer words) before you say it was not found.',
  ].join('\n\n');
}

/**
 * The search as the daemon keeps it. `warm` runs one whole search at the start, so
 * that every session and note is already read: the first one took 26 s, the next 1.4
 * (measured 2026-12-19). A question asked meanwhile waits for it instead of reading
 * everything a second time beside it.
 */
export function finder(sources: () => FindSources): { warm: () => Promise<string>; find: (query: string) => Promise<string> } {
  let ready: Promise<unknown> = Promise.resolve();
  const search = async (query: string): Promise<string> => findAll(sources(), query);
  return {
    warm: () => {
      const run = search('senka');
      ready = run.catch(() => {}); // a warm-up that failed is the caller's to log; the question then searches cold
      return run;
    },
    find: async (query) => {
      await ready;
      return search(query);
    },
  };
}
