/**
 * Five sentences above the three buttons when the reviewer says "no" for the
 * last time.
 *
 * Owner, 2026-10-18: the card read only "Recenzent je odbio rad. Ispod su tri
 * načina da nastavite." over a folded wall of the reviewer's raw items, and
 * three English buttons. To choose among Accept / Do what it asks / Implement
 * he had to open the detail and read the reviewer's whole answer himself. He
 * asked for four or five sentences: what was done, what EXACTLY the problem
 * is, why it was rejected, a proposed way on -- and the question how to go
 * on. Finding the core of the problem is Senka's job, not his.
 *
 * So the daemon asks one cheap model (the judges' vendors, the same roster
 * that names sessions) to read the TASK, the worker's report and the
 * reviewer's items, and to answer in five labelled lines. Rules, each tested
 * in reject-brief.test.ts:
 *
 *   - Built from the real rejection, never invented. The prompt forbids any
 *     fact that is not in the material, and when the reviewer named no
 *     concrete reason the WHY line has to say so instead of guessing one.
 *   - Read strictly. Exactly one line per label, each one sentence of at most
 *     BRIEF_LINE_MAX characters; anything else is no brief. A wall of text
 *     cut short is still a wall, and a half answer is worse than the plain
 *     fallback below.
 *   - Serbian in Latin script for the owner (latin.ts): a Cyrillic answer is
 *     transliterated, deterministically, never re-asked.
 *   - Never rejects and never blocks the choice. No vendor, a timeout or an
 *     unreadable answer gives `fallbackBrief`: built from the same items with
 *     no model at all, plainer but still the reviewer's own first item.
 *
 * Off switch: SENKA_REJECT_BRIEF=0 (the fallback is still written).
 */

import type { SupervisorPick } from './supervisor.ts';
import type { Usage } from './cost.ts';
import { replyLanguageName, type ReplyLang } from './reply-lang.ts';
import { hasCyrillic, toLatin } from './latin.ts';

/** One sentence, not a paragraph. */
export const BRIEF_LINE_MAX = 260;

/** Per vendor. The choice is already waiting; a slow vendor yields to the next. */
export const BRIEF_WAIT_MS = 20000;

/** Vendors asked before the fallback is used: two, so the buttons wait 40 s at worst. */
export const BRIEF_VENDORS = 2;

/** The five lines, in the order the card shows them. */
export interface RejectBrief {
  /** What the worker did. */
  readonly done: string;
  /** The core of what is wrong: the file or the behaviour. */
  readonly problem: string;
  /** Why the reviewer would not accept it -- or that it named no concrete reason. */
  readonly why: string;
  /** Senka's proposed way on. */
  readonly proposal: string;
  /** The question back to the owner. */
  readonly question: string;
  /** 'model' when a model wrote it, 'fallback' when it was built without one. */
  readonly source: 'model' | 'fallback';
  /** Which vendor/model wrote it, when a model did. */
  readonly by?: string;
}

/** What the brief is made from: the rejection as the daemon holds it. */
export interface RejectInput {
  /** The owner's own words. */
  readonly task: string;
  /** The worker's last report. */
  readonly report: string;
  /** The reviewer's items (or the failing independent test's command and output). */
  readonly items: string;
  /** 'review' -- the supervisor said FIX; 'verify' -- an independent test kept failing. */
  readonly kind: 'review' | 'verify';
  /** Fix rounds already spent. */
  readonly rounds: number;
}

const LABELS = ['DONE', 'PROBLEM', 'WHY', 'PROPOSAL', 'QUESTION'] as const;
type Label = (typeof LABELS)[number];
const FIELD: Readonly<Record<Label, keyof Omit<RejectBrief, 'source' | 'by'>>> = {
  DONE: 'done',
  PROBLEM: 'problem',
  WHY: 'why',
  PROPOSAL: 'proposal',
  QUESTION: 'question',
};

const SYSTEM =
  'You summarise a code reviewer\'s rejection for a person who is not a programmer. You use only facts that are in the material you are given. Reply in the exact format asked and nothing else.';

export function briefPrompt(r: RejectInput, lang: ReplyLang): string {
  const who = r.kind === 'verify' ? 'an independent test written by another model' : 'the reviewer';
  return [
    `A coding assistant finished a task. ${who === 'the reviewer' ? 'A reviewer (another model)' : 'An independent test written by another model'} still does not accept the work after ${r.rounds} fix rounds, and the person must now choose how to go on.`,
    'Their three choices: accept the work as it is; do only what the reviewer asks; or carry the work through to code.',
    '',
    'TASK (the person\'s own words):',
    '"""',
    r.task.slice(0, 3000),
    '"""',
    '',
    'WHAT THE ASSISTANT REPORTED:',
    '"""',
    r.report.slice(0, 3000),
    '"""',
    '',
    r.kind === 'verify' ? 'THE FAILING TEST (command and output):' : 'WHAT THE REVIEWER STILL ASKS FOR:',
    '"""',
    r.items.slice(0, 4000),
    '"""',
    '',
    'Write five lines, ONE plain sentence each, at most 200 characters per line:',
    'DONE: what the assistant did, in everyday words.',
    `PROBLEM: the CORE of what ${who} objects to -- the one thing that matters most, naming the file or the behaviour when the material names it. Do not list every item and do not paraphrase the whole answer.`,
    `WHY: why ${who} will not accept it. If the material gives no concrete reason, write exactly that no concrete reason was given -- never invent one.`,
    'PROPOSAL: the way on you recommend, from the three choices above or a sharper version of one of them, and what it would fix. If what is asked goes beyond the TASK, say so.',
    'QUESTION: one short question asking the person how to continue.',
    '',
    'Rules: use only what is written above; no file, number, test or reason that is not in it. No markdown, no lists, no quotes, no code.',
    'Every line is about the TASK -- the person\'s own request and problem. An objection that only asks the assistant to show or prove how it worked (commits, diffs, file counts, that nothing changed) is not a problem with the TASK: leave it out; if it is the only objection, say in PROBLEM and WHY that the request itself is met. Never write "the reviewer asks"; say what is unresolved in the request.',
    `Write every line in ${replyLanguageName(lang)}. Keep the labels DONE, PROBLEM, WHY, PROPOSAL, QUESTION in English.`,
    '',
    'Answer with exactly these five lines and nothing else:',
    'DONE: <sentence>',
    'PROBLEM: <sentence>',
    'WHY: <sentence>',
    'PROPOSAL: <sentence>',
    'QUESTION: <sentence>',
  ].join('\n');
}

const strip = (s: string): string => s.replace(/^[\s*_"'`“”„]+|[\s*_"'`“”„]+$/g, '').replace(/\s+/g, ' ');

/**
 * The brief, read strictly, or which rule refused it. One line per label; each
 * line non-empty, not the template, at most BRIEF_LINE_MAX characters.
 */
export function readBrief(
  text: string,
  lang: ReplyLang,
): ({ readonly ok: true } & Omit<RejectBrief, 'source' | 'by'>) | { readonly ok: false; readonly why: string } {
  const out: Partial<Record<keyof Omit<RejectBrief, 'source' | 'by'>, string>> = {};
  for (const label of LABELS) {
    const re = new RegExp(`^[ \\t]*\\**[ \\t]*${label}[ \\t]*\\**[ \\t]*:(.*)$`, 'gim');
    const found = [...text.matchAll(re)].map((m) => strip(m[1] ?? ''));
    if (found.length !== 1) return { ok: false, why: `${found.length} ${label} lines` };
    let line = found[0]!;
    if (line === '' || line === '<sentence>') return { ok: false, why: `empty or template ${label}` };
    if (lang === 'sr' && hasCyrillic(line)) line = toLatin(line);
    if (line.length > BRIEF_LINE_MAX) return { ok: false, why: `${label} is ${line.length} characters (max ${BRIEF_LINE_MAX})` };
    out[FIELD[label]] = line;
  }
  return { ok: true, done: out.done!, problem: out.problem!, why: out.why!, proposal: out.proposal!, question: out.question! };
}

/** The reviewer's first item, without its number, cut to one sentence's length. */
export function firstItem(items: string): string {
  const lines = items
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '' && !/^VERDICT\s*:/i.test(l));
  const numbered = lines.find((l) => /^(\d+[.)]|[-*•])\s+/.test(l));
  const whole = (numbered ?? lines[0] ?? '').replace(/^(\d+[.)]|[-*•])\s+/, '').replace(/\*\*/g, '');
  // One sentence: the item's first, when it is short enough to stand alone.
  const sentence = whole.split(/(?<=[.!?])\s+/)[0] ?? whole;
  const pick = sentence.length <= 200 ? sentence : whole;
  if (pick.length <= 200) return pick;
  const cut = pick.slice(0, 200);
  const space = cut.lastIndexOf(' ');
  return `${(space > 120 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** How many numbered items the reviewer listed (at least one: it said FIX). */
export function itemCount(items: string): number {
  const n = items.split('\n').filter((l) => /^\s*\d+[.)]\s+/.test(l)).length;
  return Math.max(1, n);
}

const end = (s: string): string => (/[.!?…]$/.test(s) ? s : `${s}.`);

/**
 * No model: the same five lines from the rejection itself. Plainer, but the
 * PROBLEM is still the reviewer's own first item, not a template sentence.
 */
export function fallbackBrief(r: RejectInput, lang: ReplyLang): RejectBrief {
  const first = firstItem(r.items);
  const n = itemCount(r.items);
  if (lang === 'sr') {
    const sr = (s: string): string => (hasCyrillic(s) ? toLatin(s) : s);
    return {
      done: `Radnik je završio posao, a ${r.kind === 'verify' ? 'nezavisni test drugog modela ga je proverio' : 'recenzent ga je pregledao'} posle ${r.rounds} runde popravki.`,
      problem: first === '' ? 'Recenzent nije naveo konkretan problem.' : end(`Glavna primedba: ${sr(first)}`),
      why:
        r.kind === 'verify'
          ? 'Test koji je napisao drugi model i dalje pada, pa rad nije prihvaćen.'
          : `Recenzent i dalje traži ${n === 1 ? 'jednu izmenu' : `${n} izmene`}, pa rad nije prihvaćen.`,
      proposal: first === '' ? 'Radnik i drugi radnik nisu uspeli da zatvore primedbu.' : end(`Radnik, pa drugi radnik, nisu zatvorili ovo: ${sr(first)}`),
      question: first === '' ? 'Da li prihvatamo rad kakav jeste?' : 'Da li prihvatamo rad kakav jeste, ili da se ova stavka ipak uradi (i ko je radi)?',
      source: 'fallback',
    };
  }
  return {
    done: `The worker finished, and ${r.kind === 'verify' ? 'an independent test by another model checked it' : 'the reviewer checked it'} after ${r.rounds} fix rounds.`,
    problem: first === '' ? 'The reviewer named no concrete problem.' : end(`Main objection: ${first}`),
    why:
      r.kind === 'verify'
        ? 'The test another model wrote still fails, so the work is not accepted.'
        : `The reviewer still asks for ${n === 1 ? 'one change' : `${n} changes`}, so the work is not accepted.`,
    proposal: first === '' ? 'The worker and a second worker did not close the objection.' : end(`The worker, then a second worker, did not close this: ${first}`),
    question: first === '' ? 'Do we accept the work as it is?' : 'Do we accept the work as it is, or should this item still be done (and by whom)?',
    source: 'fallback',
  };
}

export type BriefAnswer = { readonly brief: RejectBrief; readonly usage?: Usage; readonly tried: string };

/**
 * Ask the vendors IN ORDER until one gives a readable brief; otherwise the
 * fallback. Never rejects. `tried` says what went wrong, for the log.
 */
export async function askBrief(
  picks: readonly SupervisorPick[],
  input: RejectInput,
  opts: { readonly lang: ReplyLang; readonly timeoutMs?: number; readonly env?: NodeJS.ProcessEnv },
): Promise<BriefAnswer> {
  const env = opts.env ?? process.env;
  if (env['SENKA_REJECT_BRIEF'] === '0') return { brief: fallbackBrief(input, opts.lang), tried: 'off (SENKA_REJECT_BRIEF=0)' };
  if (picks.length === 0) return { brief: fallbackBrief(input, opts.lang), tried: 'no vendor available' };
  const timeoutMs = opts.timeoutMs ?? BRIEF_WAIT_MS;
  const prompt = briefPrompt(input, opts.lang);
  const why: string[] = [];
  // At most BRIEF_VENDORS asks: the choice waits for the brief, and a third
  // slow vendor would hold the buttons back for a minute.
  for (const p of picks.slice(0, BRIEF_VENDORS)) {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const turn = await Promise.race([
        p.provider.send([{ role: 'user', content: prompt }], [], SYSTEM, ctl.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            ctl.abort();
            reject(new Error(`no answer within ${timeoutMs} ms`));
          }, timeoutMs);
          timer.unref?.();
        }),
      ]);
      const text = typeof turn.text === 'string' ? turn.text : '';
      const r = readBrief(text, opts.lang);
      if (r.ok) {
        const { ok: _ok, ...lines } = r;
        return {
          brief: { ...lines, source: 'model', by: `${p.provider.id}/${turn.model ?? p.tuning.model}` },
          ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
          tried: why.join('; '),
        };
      }
      why.push(`${p.provider.id}: ${r.why} (${text.length} chars)`);
    } catch (e) {
      why.push(`${p.provider.id}: ${String((e as Error)?.message ?? e).slice(0, 120)}`);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  return { brief: fallbackBrief(input, opts.lang), tried: why.join('; ') };
}

/** The five lines as the chat shows them: one sentence each, in order. */
export function briefText(b: RejectBrief): string {
  return [b.done, b.problem, b.why, b.proposal, b.question].map(end).join('\n');
}
