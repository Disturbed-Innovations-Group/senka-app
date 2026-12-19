/**
 * Research (Multi menu) as ONE bounded run (owner, 2026-12-19).
 *
 * Before this it was a "short report": fourteen steps at low effort, a search
 * tool that asked the same question five times with another word at the end,
 * and an answer whose plan and evidence the daemon dropped. The owner asked
 * for the opposite -- "kao kad bi imao sinopsis pa razradu i konacno konacni
 * scenario": a short conclusion, the reasoning under it, and a detailed plan
 * that rests on what was found.
 *
 * So the model splits the question into its OWN sub-questions, reads the
 * sources, and answers in three levels: the conclusion and the reasoning are
 * done's `report`, the detailed plan is done's `plan` (drawn under the report
 * and alone on the Plan page, with the Run plan button).
 *
 * The clock is the system's, not the model's. From `writeMs` the web tools
 * refuse and the run is told to write; at `limitMs` it is CUT OFF, and what it
 * gathered by then is handed over as a partial result that says it is one --
 * never silence, and never a half-read search passed off as a finished report.
 */

import { runAgentLoop, type LoopEvent, type LoopOptions, type LoopOutcome } from './agent-loop.ts';
import type { Message } from './providers.ts';

/** Research is cut off here, whatever it is doing (owner's decision, 2026-12-19: 15 minutes). */
export const RESEARCH_LIMIT_MS = 15 * 60_000;
/** From here its web tools refuse and it is told to write, so the last minutes go to the answer. */
export const RESEARCH_WRITE_MS = 12 * 60_000;
/** Steps, not time, are the loose bound: the clock above is the one that holds. */
export const RESEARCH_MAX_STEPS = 60;

export interface ResearchClock {
  readonly limitMs?: number;
  readonly writeMs?: number;
  readonly now?: () => number;
}

/** One look at the web the run took: what it asked, and what came back. */
export interface ResearchNote {
  readonly tool: 'web_search' | 'research' | 'fetch';
  readonly asked: string;
  readonly ok: boolean;
  /** The tool's whole answer; empty while the call was still running when the run ended. */
  readonly found: string;
}

export interface ResearchOutcome {
  readonly status: LoopOutcome['status'];
  /** Levels one and two: the conclusion and the reasoning. A partial result when `partial`. */
  readonly report: string;
  /** Level three: the detailed plan. Absent in a partial result. */
  readonly plan?: string;
  readonly evidence: string;
  /** The clock (or Stop, or the step bound) ended it before it answered: `report` was put together here from `notes`. */
  readonly partial: boolean;
  readonly reportWasStreamed: boolean;
  /** What each model run spent, for the ledger. */
  readonly usage: readonly NonNullable<LoopOutcome['usage']>[];
  readonly notes: readonly ResearchNote[];
  readonly ms: number;
}

const COUNTED =
  'idej\\p{L}*|predlog\\p{L}*|primer\\p{L}*|opcij\\p{L}*|varijant\\p{L}*|na[čc]in\\p{L}*|stavk\\p{L}*|tem(?:a|e|u|ama)|naslov\\p{L}*|koncep\\p{L}*|scenarij\\p{L}*|' +
  'ideas?|options?|examples?|suggestions?|proposals?|ways|items?|topics?|variants?|titles?|concepts?';
const ASKED_COUNT = new RegExp(`(?<![\\d.,:/-])(\\d{1,3})\\s+(?:[\\p{L}-]+\\s+){0,2}?(?:${COUNTED})(?![\\p{L}])`, 'iu');

/** "daj mi 20 ideja", "15 konkretnih primera", "10 options": how many things the person asked for, or null. */
export function askedCount(question: string): number | null {
  const n = Number(ASKED_COUNT.exec(question)?.[1]);
  return Number.isInteger(n) && n >= 2 ? n : null;
}

/** The sizes of the numbered lists in a text (1., 2., 3. -- also as headings or in bold), each level of indent on its own. */
export function listSizes(text: string): number[] {
  const open = new Map<string, number>();
  const sizes: number[] = [];
  const close = (key: string): void => {
    const n = open.get(key);
    if (n !== undefined) sizes.push(n);
    open.delete(key);
  };
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\s*)(#{1,6}\s+)?(?:\*\*)?(\d{1,3})[.)]\s+\S/.exec(line);
    if (m === null) continue;
    const key = m[2] !== undefined ? 'h' : String(m[1]!.length);
    const n = Number(m[3]);
    if (n === 1) {
      close(key);
      open.set(key, 1);
    } else if (open.get(key) === n - 1) {
      open.set(key, n);
    } else {
      close(key);
    }
  }
  for (const key of [...open.keys()]) close(key);
  return sizes;
}

const timeNote = (writeMs: number, limitMs: number): string =>
  `RESEARCH CLOCK: ${Math.round(writeMs / 60_000)} of your ${Math.round(limitMs / 60_000)} minutes are used. Searching and reading are over -- web_search and research now refuse. ` +
  'Call done NOW with the three levels from what you have, and mark plainly what you could not verify. At the limit the run is cut off and only your notes are handed over.';

const asked = (tool: string, input: unknown): string => {
  const i = (input ?? {}) as Record<string, unknown>;
  const v = tool === 'fetch' ? i['url'] : tool === 'research' ? i['question'] : i['query'];
  return typeof v === 'string' ? v : JSON.stringify(input ?? '');
};

/** The run's own log of what it searched and read: kept with the answer, whatever the model wrote about it. */
function logOf(notes: readonly ResearchNote[], sr: boolean): string {
  if (notes.length === 0) return sr ? 'Senka nije zabeležila nijednu pretragu ni pročitanu stranicu.' : 'Senka recorded no search and no page read.';
  const word = (n: ResearchNote): string =>
    n.tool === 'fetch' ? (sr ? 'pročitana stranica' : 'page read') : n.tool === 'research' ? (sr ? 'istraživanje' : 'research') : sr ? 'pretraga' : 'search';
  const state = (n: ResearchNote): string => (n.found === '' ? (sr ? 'prekinuto pre odgovora' : 'cut off before it answered') : n.ok ? 'ok' : sr ? 'nije uspelo' : 'failed');
  return [
    sr ? `Šta je pretraženo i pročitano (zabeležila Senka, ${notes.length}):` : `What was searched and read (recorded by Senka, ${notes.length}):`,
    ...notes.map((n, i) => `${i + 1}. ${word(n)}: ${n.asked} -- ${state(n)}`),
  ].join('\n');
}

/** What was gathered before the run ended without an answer, in the sources' own words. */
function partialReport(o: { readonly why: string; readonly notes: readonly ResearchNote[]; readonly said: string; readonly sr: boolean }): string {
  const { sr } = o;
  const found = o.notes.filter((n) => n.ok && n.found.trim() !== '');
  const cut = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max).trimEnd()}…` : s);
  return [
    `**${o.why} ${sr ? 'Ovo je DELIMIČAN rezultat: zaključak i plan nisu napisani.' : 'This is a PARTIAL result: no conclusion and no plan were written.'}**`,
    found.length === 0
      ? sr
        ? 'Do prekida nijedna pretraga nije vratila odgovor, pa nema nalaza za prikaz.'
        : 'No search had answered by then, so there is nothing found to show.'
      : `${sr ? `## Šta je do tada nađeno (${found.length})` : `## What was found by then (${found.length})`}\n\n` +
        found
          // A page's text is long and raw; a search answer already carries its sources.
          .map((n, i) => `### ${i + 1}. ${n.asked}\n\n${cut(n.found.trim(), n.tool === 'fetch' ? 600 : 1500)}`)
          .join('\n\n'),
    ...(o.said.trim() !== '' ? [`${sr ? '## Poslednje što je model napisao' : '## The last thing the model wrote'}\n\n${cut(o.said.trim(), 3000)}`] : []),
    sr
      ? 'Pošalji isto pitanje ponovo (uže postavljeno ide brže) ili nastavi u običnoj poruci od ovih nalaza.'
      : 'Send the question again (a narrower one goes faster) or go on from these findings in an ordinary message.',
  ].join('\n\n');
}

/**
 * Run a research turn inside its clock. `loop` is the run as the daemon set it
 * up (provider, gate, web tools, events); this adds the clock, the log of what
 * was looked at, one send-back when the answer misses a level, and the partial
 * result when the run ends without an answer.
 */
export async function runResearch(loop: LoopOptions, clock: ResearchClock = {}): Promise<ResearchOutcome> {
  const now = clock.now ?? Date.now;
  const limit = clock.limitMs ?? RESEARCH_LIMIT_MS;
  const write = Math.min(clock.writeMs ?? RESEARCH_WRITE_MS, limit);
  const started = now();
  const spent = (): number => now() - started;
  const sr = loop.replyLang === 'sr';

  const notes: { tool: ResearchNote['tool']; asked: string; ok: boolean; found: string; callId: string | undefined }[] = [];
  const usage: NonNullable<LoopOutcome['usage']>[] = [];
  let told = false;
  let cut = false;

  const web = loop.webResearch;
  const late = (): Error => new Error(`research time is up (${Math.round(write / 60_000)} of ${Math.round(limit / 60_000)} minutes used): no more searching -- call done now with what you have`);
  const run = async (task: string, history: readonly Message[] | undefined, maxSteps: number): Promise<LoopOutcome> => {
    const outcome = await runAgentLoop({
      ...loop,
      task,
      ...(history !== undefined ? { history } : {}),
      maxSteps,
      ...(web !== undefined
        ? {
            webResearch: {
              search: async (query, max) => {
                if (spent() >= write) throw late();
                return web.search(query, max);
              },
              research: async (question, depth) => {
                if (spent() >= write) throw late();
                return web.research(question, depth);
              },
            },
          }
        : {}),
      // Polled between steps and while a call runs: at the limit the model's
      // answer in progress is abandoned and its request cancelled.
      shouldStop: () => {
        if (loop.shouldStop?.() === true) return true;
        if (spent() < limit) return false;
        cut = true;
        return true;
      },
      // The one way to say a thing to a running model between two steps.
      takeInbox: async () => {
        if (told || spent() < write) return [];
        told = true;
        return [{ role: 'user', content: timeNote(write, limit) }];
      },
      onEvent: (e: LoopEvent) => {
        if (e.type === 'tool' && (e.toolName === 'web_search' || e.toolName === 'research' || e.toolName === 'fetch')) {
          notes.push({ tool: e.toolName, asked: asked(e.toolName, e.input), ok: false, found: '', callId: e.callId });
        } else if (e.type === 'result' && e.callId !== undefined) {
          const note = notes.find((n) => n.callId === e.callId);
          if (note !== undefined) {
            note.ok = e.ok ?? !e.detail.startsWith('ERROR');
            note.found = e.full ?? e.detail;
          }
        }
        // The loop words every inbox message as the person's; this one is the clock's.
        loop.onEvent?.(e.type === 'tool' && e.toolName === 'inbox' ? { ...e, detail: 'research clock: the time for searching is over -- the model is told to write its answer now' } : e);
      },
    });
    if (outcome.usage !== undefined) usage.push(outcome.usage);
    return outcome;
  };

  let outcome = await run(loop.task, loop.history, loop.maxSteps ?? RESEARCH_MAX_STEPS);

  // One send-back when a finished answer misses a level or the count the
  // person asked for -- never more, and never past the clock.
  const want = askedCount(loop.task);
  const counted = (o: LoopOutcome): boolean => want === null || listSizes(`${o.report}\n${o.plan ?? ''}`).includes(want);
  const gaps = (o: LoopOutcome): string[] => [
    ...((o.plan ?? '').trim() === '' ? ['The DETAILED PLAN is missing: done\'s `plan` argument was empty. The plan built on your research is the third level, and the person asked for it.'] : []),
    ...(counted(o) ? [] : [`The person asked for ${want} items, and your answer has no numbered list of exactly ${want}. Deliver exactly ${want}, numbered 1 to ${want} -- or say plainly how many you found and why there are not more. Never pad.`]),
  ];
  if (outcome.status === 'done' && !cut && spent() < limit) {
    const open = gaps(outcome);
    if (open.length > 0) {
      const again = await run(
        `Your answer is not complete yet:\n- ${open.join('\n- ')}\n\nCall done again with ALL three levels in full: report (the conclusion, then the reasoning with its sources) and plan (the detailed plan). Search again only if a gap needs it.`,
        outcome.messages,
        6,
      );
      // A second try that did not finish does not take the first answer away.
      if (again.status === 'done') outcome = again;
    }
  }

  const log = logOf(notes, sr);
  const base = { usage, notes: notes.map(({ callId: _id, ...n }) => n), ms: spent(), reportWasStreamed: outcome.reportWasStreamed === true };

  if (outcome.status !== 'done') {
    const minutes = Math.max(1, Math.round(spent() / 60_000));
    const why = cut
      ? sr
        ? `Istraživanje je prekinuto na granici od ${Math.round(limit / 60_000)} minuta.`
        : `The research was cut off at its ${Math.round(limit / 60_000)}-minute limit.`
      : outcome.status === 'stopped'
        ? sr
          ? `Istraživanje je zaustavljeno posle oko ${minutes} min.`
          : `The research was stopped after about ${minutes} min.`
        : sr
          ? `Istraživanje se završilo bez odgovora (${outcome.status}): ${outcome.report.slice(0, 300)}`
          : `The research ended without an answer (${outcome.status}): ${outcome.report.slice(0, 300)}`;
    const said = [...outcome.messages].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim() !== '')?.content ?? '';
    return { ...base, status: outcome.status, report: partialReport({ why, notes, said, sr }), evidence: log, partial: true, reportWasStreamed: false };
  }

  // Measured, and said only when it does not hold: asked for 20, numbered 14.
  const sizes = listSizes(`${outcome.report}\n${outcome.plan ?? ''}`);
  const short = want !== null && !sizes.includes(want);
  const countNote = want === null
    ? ''
    : sr
      ? `Traženo stavki: ${want}. Numerisane liste u odgovoru: ${sizes.length > 0 ? sizes.join(', ') : 'nijedna'}.`
      : `Items asked for: ${want}. Numbered lists in the answer: ${sizes.length > 0 ? sizes.join(', ') : 'none'}.`;
  return {
    ...base,
    status: 'done',
    report: short
      ? `${outcome.report}\n\n${sr ? `**Napomena Senke:** traženo je ${want} stavki, a u odgovoru nema numerisane liste od tačno ${want} (izbrojano: ${sizes.length > 0 ? sizes.join(', ') : 'nijedna'}).` : `**Senka's note:** ${want} items were asked for, and the answer has no numbered list of exactly ${want} (counted: ${sizes.length > 0 ? sizes.join(', ') : 'none'}).`}`
      : outcome.report,
    ...((outcome.plan ?? '').trim() !== '' ? { plan: outcome.plan as string } : {}),
    evidence: [outcome.evidence, countNote, log].filter((s): s is string => s !== undefined && s.trim() !== '').join('\n\n'),
    partial: false,
  };
}
