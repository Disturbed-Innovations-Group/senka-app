/**
 * The language Senka answers each person in.
 *
 * Owner, 2026-10-11: colleagues are not Serbian, so everything they see is
 * English; only the owner keeps Serbian as the language Senka answers HIM in,
 * and each person picks their own in Settings -> Profile. English is the
 * default.
 *
 * Two things this deliberately does NOT cover:
 *
 *   - Most of the interface. UI copy is English; only the panel's own words
 *     that used to be Serbian (buttons, failure and stop cards, the branch
 *     line) follow this choice, through /api/status `lang` (owner, 2026-10-27).
 *   - What a person writes. Serbian INPUT keeps being understood everywhere
 *     (classify.ts, knowledge.ts diacritic folding, stop-promise.ts): the owner
 *     dictates in Serbian, and a colleague who answers in English must not make
 *     that stop working.
 *
 * Stored in `profiles.json` (profiles.ts), not `people.json`, for the reason
 * profiles.ts gives: a decoration field in the authentication list vanishes on
 * the next invite/revoke and a typo in it could cost access.
 */

import { isOwner, type Person } from './auth.ts';

/**
 * Every language a person can pick: its id, its own name (what the Profile
 * setting lists) and its English name (what a prompt calls it). Adding a
 * language is one line here: the model writes it, and the panel's own words
 * fall back to English (panelLang) -- they exist only in English and Serbian.
 */
const LANGS = [
  { id: 'en', label: 'English', name: 'English' },
  { id: 'sr', label: 'Srpski (latinica)', name: 'Serbian latinica (Latin script, never Cyrillic)' },
  { id: 'de', label: 'Deutsch', name: 'German' },
  { id: 'fr', label: 'Français', name: 'French' },
  { id: 'es', label: 'Español', name: 'Spanish' },
  { id: 'it', label: 'Italiano', name: 'Italian' },
  { id: 'pt', label: 'Português', name: 'Portuguese' },
  { id: 'nl', label: 'Nederlands', name: 'Dutch' },
  { id: 'pl', label: 'Polski', name: 'Polish' },
  { id: 'tr', label: 'Türkçe', name: 'Turkish' },
  { id: 'ru', label: 'Русский', name: 'Russian' },
  { id: 'uk', label: 'Українська', name: 'Ukrainian' },
  { id: 'ar', label: 'العربية', name: 'Arabic' },
] as const;

export type ReplyLang = (typeof LANGS)[number]['id'];
export const REPLY_LANGS: readonly ReplyLang[] = LANGS.map((l) => l.id);

/** What the Profile setting lists, in each language's own name. */
export const REPLY_LANG_OPTIONS: ReadonlyArray<{ readonly id: ReplyLang; readonly label: string }> = LANGS.map(({ id, label }) => ({ id, label }));

/** The languages the panel's own words and Senka's fixed messages are written in. */
export type PanelLang = 'en' | 'sr';

/** The panel's language for a reply language: Serbian stays Serbian, every other one reads English. */
export function panelLang(lang: ReplyLang): PanelLang {
  return lang === 'sr' ? 'sr' : 'en';
}

/** A stored or submitted value, or undefined when it is not one of ours. */
export function parseReplyLang(v: unknown): ReplyLang | undefined {
  return typeof v === 'string' && (REPLY_LANGS as readonly string[]).includes(v) ? (v as ReplyLang) : undefined;
}

/**
 * The language when the person never picked one: English, for everyone --
 * the owner of a fresh install included (owner, 2026-11-04: an install must
 * start in English). A stored pick always wins over it.
 */
export function defaultReplyLang(): ReplyLang {
  return 'en';
}

/**
 * The language for one person.
 *
 * `who` undefined (a turn nobody identifiable started, a system turn with no
 * human before it) gets English: the default, and never a language chosen on
 * somebody else's behalf.
 */
export function replyLangFor(
  who: string | undefined,
  people: readonly Person[],
  stored: (key: string) => ReplyLang | undefined,
): ReplyLang {
  if (who === undefined || who === '') return 'en';
  return stored(replyLangKey(who, people)) ?? defaultReplyLang();
}

/**
 * The profile slot a person's language is kept under.
 *
 * The owner arrives under two names: `'owner'` on loopback and the shared
 * token, his own name on his personal token (auth.ts). One language for both,
 * kept under `'owner'` -- otherwise a choice made on the phone would not reach
 * the desktop, and the owner's-files tools (which ask for `'owner'`) would
 * never see it.
 */
export function replyLangKey(who: string, people: readonly Person[]): string {
  return isOwner(who, people) ? 'owner' : who;
}

/**
 * The instruction a model is given about the reply language.
 *
 * Appended LAST to a system prompt, because the rules files injected before it
 * (the owner's CLAUDE.md files) say "respond in Serbian" -- written for the
 * owner. For a colleague this line must win, so it says that it overrides them.
 */
export function replyLanguageInstruction(lang: ReplyLang): string {
  if (lang === 'sr') {
    return 'REPLY LANGUAGE: Serbian, in Latin script (latinica) -- never Cyrillic. Technical terms, code and identifiers stay in English. Every answer, question, plan and report you write for this person is in Serbian latinica. This overrides any other language rule above.';
  }
  const name = replyLanguageName(lang);
  return `REPLY LANGUAGE: ${name}. Every answer, question, plan and report you write for this person is in ${name}, even when they write in another language and even where the rules above say to answer in Serbian -- those rules were written for someone else. Code and identifiers stay as they are. This overrides any other language rule above.`;
}

/** `system` with the reply-language instruction as its last word. */
export function withReplyLanguage(system: string, lang: ReplyLang): string {
  return `${system}\n\n${replyLanguageInstruction(lang)}`;
}

/** The language's name, in English, for prompts that name it inline. */
export function replyLanguageName(lang: ReplyLang): string {
  return LANGS.find((l) => l.id === lang)?.name ?? 'English';
}
