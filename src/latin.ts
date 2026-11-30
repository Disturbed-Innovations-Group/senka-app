/**
 * Serbian in Latin script, whatever the model wrote.
 *
 * The owner reads latinica. Measured 2026-09-26 across state/sessions: GPT,
 * Gemini and Kimi answered in Cyrillic in three sessions (02898411, 6a1d07ec,
 * 76414b66); only Claude followed the rule in the prompt. A rule other vendors
 * ignore is a rule this daemon enforces itself -- deterministically, with a
 * one-to-one table, never by asking a model to rewrite.
 *
 * Applied to what the owner READS: the step's prose and the `done`, `ask_owner`
 * and `plan` arguments. Never to write/edit/bash arguments -- a Cyrillic string
 * inside a file is content, and changing it would be corrupting the work.
 *
 * SENKA_LATIN=0 turns it off.
 */

import type { Turn } from './providers.ts';
import type { ReplyLang } from './reply-lang.ts';

const MAP: Readonly<Record<string, string>> = {
  А: 'A', Б: 'B', В: 'V', Г: 'G', Д: 'D', Ђ: 'Đ', Е: 'E', Ж: 'Ž', З: 'Z', И: 'I', Ј: 'J', К: 'K', Л: 'L', Љ: 'Lj',
  М: 'M', Н: 'N', Њ: 'Nj', О: 'O', П: 'P', Р: 'R', С: 'S', Т: 'T', Ћ: 'Ć', У: 'U', Ф: 'F', Х: 'H', Ц: 'C', Ч: 'Č',
  Џ: 'Dž', Ш: 'Š',
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', ђ: 'đ', е: 'e', ж: 'ž', з: 'z', и: 'i', ј: 'j', к: 'k', л: 'l', љ: 'lj',
  м: 'm', н: 'n', њ: 'nj', о: 'o', п: 'p', р: 'r', с: 's', т: 't', ћ: 'ć', у: 'u', ф: 'f', х: 'h', ц: 'c', ч: 'č',
  џ: 'dž', ш: 'š',
};

/** The three letters that become two, in the all-caps spelling. */
const CAPS: Readonly<Record<string, string>> = { Љ: 'LJ', Њ: 'NJ', Џ: 'DŽ' };

const CYRILLIC = /[Ѐ-ӿ]/;

export function hasCyrillic(s: string): boolean {
  return CYRILLIC.test(s);
}

/**
 * Serbian Cyrillic to Latin. Text holding ANY Cyrillic letter outside the
 * Serbian alphabet (ы, я, щ, є...) is Russian, Ukrainian or Bulgarian and is
 * returned untouched -- half-converting it would produce neither language.
 */
export function toLatin(s: string): string {
  if (!CYRILLIC.test(s)) return s;
  for (const c of s) if (CYRILLIC.test(c) && MAP[c] === undefined) return s;
  const chars = [...s];
  return chars
    .map((c, i) => {
      const caps = CAPS[c];
      if (caps !== undefined) {
        // "ЉУБАВ" -> "LJUBAV", but "Љубав" -> "Ljubav": the neighbour decides.
        const next = chars[i + 1] ?? '';
        const prev = chars[i - 1] ?? '';
        const upper = (x: string) => x !== x.toLowerCase() && x === x.toUpperCase();
        if (upper(next) || (next === '' && upper(prev))) return caps;
      }
      return MAP[c] ?? c;
    })
    .join('');
}

/** Tools whose arguments are words for the owner rather than work on disk. */
const READ_BY_OWNER: ReadonlySet<string> = new Set(['done', 'ask_owner', 'plan']);

function deep(v: unknown): unknown {
  if (typeof v === 'string') return toLatin(v);
  if (Array.isArray(v)) return v.map(deep);
  if (typeof v === 'object' && v !== null) {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, deep(x)]));
  }
  return v;
}

/**
 * The turn with its owner-facing words in Latin script. A turn carrying the
 * vendor's own blocks for replay (`native`) is returned untouched: rewriting
 * text those blocks also hold would make the replay disagree with itself.
 *
 * `lang` is the reader's reply language (reply-lang.ts). Only a Serbian reader
 * gets the conversion: for an English one a Cyrillic string is a quote or
 * content, and transliterating it would change what they asked about. Absent
 * keeps the behaviour from before the setting -- convert.
 */
export function latinTurn(turn: Turn, env: NodeJS.ProcessEnv = process.env, lang?: ReplyLang): Turn {
  // Russian and Ukrainian readers read Cyrillic: only Serbian (or no language) is converted.
  if (lang !== undefined && lang !== 'sr') return turn;
  if (env['SENKA_LATIN'] === '0' || turn.native !== undefined) return turn;
  const touched = hasCyrillic(turn.text) || turn.toolCalls.some((c) => READ_BY_OWNER.has(c.name) && hasCyrillic(JSON.stringify(c.input)));
  if (!touched) return turn;
  return {
    ...turn,
    text: toLatin(turn.text),
    toolCalls: turn.toolCalls.map((c) => (READ_BY_OWNER.has(c.name) ? { ...c, input: deep(c.input) as typeof c.input } : c)),
  };
}
