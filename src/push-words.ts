/**
 * The words of a phone notification, and what may appear on a lock screen.
 *
 * Owner, 2026-10-16 (docs/PLAN-notifikacije.md §0): the notification carries
 * the question or a short summary (<= 160 characters); the command, a diff, a
 * path or a hash never. The language is the one the owner already picked for
 * Senka's answers (reply-lang.ts) -- no second setting.
 */

import type { PanelLang } from './reply-lang.ts';

export const SUMMARY_MAX = 160;

/** The kinds of news the phone can be told, each with its own switch in Settings. */
export const PUSH_KINDS = ['done', 'landed', 'shipped', 'morning'] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
export type PushPrefs = Readonly<Record<PushKind, boolean>>;
export const DEFAULT_PUSH_PREFS: PushPrefs = { done: true, landed: true, shipped: true, morning: true };

/** A stored or submitted value, with every missing or foreign key at its default. */
export function parsePrefs(raw: unknown): PushPrefs {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  const pick = (k: PushKind): boolean => (typeof o[k] === 'boolean' ? (o[k] as boolean) : DEFAULT_PUSH_PREFS[k]);
  return { done: pick('done'), landed: pick('landed'), shipped: pick('shipped'), morning: pick('morning') };
}

export type PushWord =
  | 'approval'
  | 'question'
  | 'rejected'
  | 'stalled'
  | 'stall-stopped'
  | 'plan'
  | 'done'
  | 'landed'
  | 'shipped'
  | 'morning'
  | 'merge-stopped'
  | 'merge-failed'
  | 'unmeasured'
  | 'ship-late';

export const PUSH_WORDS: Readonly<Record<PanelLang, Readonly<Record<PushWord, string>>>> = {
  sr: {
    approval: 'Senka traži tvoje odobrenje',
    question: 'Senka ima pitanje',
    rejected: 'Senka traži tvoju odluku',
    stalled: 'Senka sesija možda stoji',
    'stall-stopped': 'Senka sesija je zaustavljena',
    plan: 'Senka: plan je spreman',
    done: 'Senka: posao je gotov',
    landed: 'Senka: spojeno u',
    shipped: 'Senka: ship it uspeo',
    morning: 'Senka: jutarnji pregled',
    'merge-stopped': 'Spajanje čeka tebe',
    'merge-failed': 'Spajanje nije uspelo',
    unmeasured: 'Senka ne može da izmeri produkciju',
    'ship-late': 'Ship it još nije isporučen posle 2 sata -- Senka nastavlja',
  },
  en: {
    approval: 'Senka needs your approval',
    question: 'Senka has a question',
    rejected: 'Senka needs your decision',
    stalled: 'Senka session may be stuck',
    'stall-stopped': 'Senka session was stopped',
    plan: 'Senka: the plan is ready',
    done: 'Senka: the work is done',
    landed: 'Senka: merged into',
    shipped: 'Senka: ship it succeeded',
    morning: 'Senka: morning brief',
    'merge-stopped': 'Merge is waiting for you',
    'merge-failed': 'Merge failed',
    unmeasured: 'Senka cannot measure production',
    'ship-late': 'Ship it not delivered after 2 hours -- Senka carries on',
  },
};

/** The deep link that opens one session in the app. */
export function sessionUrl(sessionId: string): string {
  return `/?session=${encodeURIComponent(sessionId)}`;
}

/** ONE card per session: every news of a session shares this tag, so it refreshes in place. */
export function sessionTag(sessionId: string): string {
  return `s-${sessionId.slice(0, 8)}`;
}

/**
 * A short, lock-screen-safe line from a reply: no code blocks, inline code,
 * diff or command lines, paths or hashes; markdown marks dropped; whitespace
 * folded; cut at SUMMARY_MAX with an ellipsis.
 */
export function pushSummary(text: string, max = SUMMARY_MAX): string {
  const kept = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .split(/\r?\n/)
    .filter((l) => !/^\s*(?:[$>#]\s|diff --git|index [0-9a-f]+\.\.|@@|[+-]{3}\s|[+-][^+\-\s]|(?:PS )?[A-Za-z]:\\.*>|\|)/.test(l) || /^\s*#{1,6}\s/.test(l))
    .map((l) => l.replace(/^\s*#{1,6}\s+/, '').replace(/^\s*[-*]\s+/, '').replace(/[*_~]+/g, ''))
    .join(' ');
  const clean = kept
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi, ' ')
    .replace(/(?:[A-Za-z]:)?[\\/](?:[\w.-]+[\\/])+[\w.-]+/g, ' ')
    // relative file paths (src/a.ts); the extension keeps plain "da/ne" alive
    .replace(/(?<![\w.-])(?:[\w.-]+\/)+[\w-]+(?:\.[\w-]+)+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^1\.\s+Šta se desilo:\s*/i, '');
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}
