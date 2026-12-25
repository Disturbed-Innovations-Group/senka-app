/**
 * What a turn did, in one or two sentences, for the compass.
 *
 * Owner, 2026-10-02: the compass said "samo je odgovorio — nijedan fajl nije
 * menjan" and nothing else, so finding out WHAT was answered meant scrolling
 * back through the answer. The compass row now carries a short summary of it.
 *
 * That summary is the WORKER's words, never a measurement, and the panel draws
 * it as a quote above the measured file facts so the two cannot be confused.
 *
 * Three sources, best first:
 *
 *   - `points`: the answer is written in the five points (ANSWER_POINTS);
 *     the summary is the text of point 2 and point 5, joined word for word.
 *   - `marker`: answers from before 2026-10-14, where the worker wrote "URAĐENO: <one or two sentences>" near the
 *     end of its answer (asked for in withIdentity, agent-loop.ts), in its
 *     prose or its report. The last such line of the turn wins -- an answer
 *     that quotes an older marker further up still ends on its own.
 *   - `derived`: no marker, so the first two sentences of the answer, after
 *     everything that is not prose about the work is dropped: code, tables,
 *     the worker's own compass block, ROUTE/SUPERVISOR/CONSENSUS lines.
 *
 * No LLM call: a summary that costs a request on every turn would cost more
 * than the turn on a short answer.
 */

export interface TurnSummary {
  readonly text: string;
  readonly source: 'points' | 'marker' | 'derived';
}

/**
 * The five points every answer after work is written in (owner, 2026-10-14:
 * "šta se dešava, šta je problem, zašto se desio, kako da ga rešiš, šta
 * predlažeš -- kratko, jasno, precizno"). One set of words, read by the
 * instruction that asks for them (agent-loop.ts answerShapeInstruction) and
 * by `pointsSummary` below, so the two can never drift apart.
 *
 * Points 4 and 5 have a second wording for work that CHANGED something:
 * "what I changed" and "what comes next" instead of "how it is solved" and
 * "what I propose".
 *
 * Point 6, `todo` (owner, 2026-12-18): no problem met on the way may go unsaid --
 * it is fixed, or it is on the to-do list. Not part of the summary.
 */
export const ANSWER_POINTS = {
  sr: {
    happened: 'Šta se desilo:',
    problem: 'Koji je problem:',
    why: 'Zašto se desio:',
    solve: 'Kako se rešava:',
    changed: 'Šta sam promenila:',
    propose: 'Šta predlažem dalje:',
    next: 'Šta sledi:',
    todo: 'Problemi i to-do lista:',
    evidence: 'Dokazi su na stranici sesije.',
  },
  en: {
    happened: 'What happened:',
    problem: 'What the problem is:',
    why: 'Why it happened:',
    solve: 'How it is solved:',
    changed: 'What I changed:',
    propose: 'What I propose next:',
    next: 'What comes next:',
    todo: 'Problems and to-do list:',
    evidence: 'The evidence is on the session page.',
  },
} as const;

type PointKey = Exclude<keyof (typeof ANSWER_POINTS)['sr'], 'evidence'>;

const POINT_LABELS: readonly { readonly key: PointKey; readonly label: string }[] = (['sr', 'en'] as const).flatMap((lang) =>
  (Object.keys(ANSWER_POINTS[lang]) as (keyof (typeof ANSWER_POINTS)['sr'])[])
    .filter((k): k is PointKey => k !== 'evidence')
    .map((key) => ({ key, label: ANSWER_POINTS[lang][key].toLowerCase() })),
);
const EVIDENCE_LINES = new Set([ANSWER_POINTS.sr.evidence, ANSWER_POINTS.en.evidence].map((s) => s.toLowerCase()));

/**
 * The summary of an answer written in the five points: the text of point 2
 * (the problem) and point 5 (the proposal, or what comes next), joined word
 * for word -- nothing added, nothing reworded (owner, 2026-10-14: "URAĐENO
 * samo spoji tačke 2 i 5, bez novog sadržaja"). Markdown emphasis and code
 * ticks are dropped, the words are not. Null when either point is missing.
 */
export function pointsSummary(answer: string): string | null {
  const labelled = labelledSummary(answer);
  if (labelled !== null) return labelled;
  const p = numberedPoints(answer);
  return p === null || p[1] === '' || p[4] === '' ? null : `${p[1]} ${p[4]}`.replace(/\s+/g, ' ');
}

// ٠-٩: an Arabic answer may number its points in its own digits (as web/app.js renderPoints reads them).
const NUMBERED = /^ {0,3}([\d٠-٩]+)[.)]\s+(?:\*\*|__)[^*\n]+?(?:\*\*|__):?\s*(.*)$/;

/**
 * The points of an answer in a language whose labels this file does not hold
 * (the worker is told to translate them, TODO -777): read by position. Only the
 * exact shape the instruction asks for counts -- "N. **label**" for 1..5 or 1..6,
 * in order, the first one opening the answer, each ended by a blank line -- so
 * an ordinary numbered list is never read as the points.
 */
function numberedPoints(answer: string): string[] | null {
  const points: string[][] = [];
  let open = false;
  for (const raw of linesOf(answer)) {
    const m = NUMBERED.exec(raw);
    if (m !== null) {
      const n = Number(m[1]!.replace(/[٠-٩]/g, (c) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))));
      if (n !== points.length + 1) return null;
      points.push([clean(m[2]!)]);
      open = true;
    } else if (raw.trim() === '') open = false;
    else if (points.length === 0) return null;
    else if (open) points[points.length - 1]!.push(clean(raw));
  }
  return points.length === 5 || points.length === 6 ? points.map((p) => p.join(' ').trim()) : null;
}

function labelledSummary(answer: string): string | null {
  const text: Partial<Record<PointKey, string[]>> = {};
  let current: PointKey | null = null;
  let fenced = false;
  for (const raw of linesOf(answer)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      current = null;
      continue;
    }
    if (fenced) continue;
    const bare = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/\*\*|__/g, '')
      .trim();
    const lower = bare.toLowerCase();
    const hit = POINT_LABELS.find((p) => lower.startsWith(p.label));
    if (hit !== undefined) {
      current = hit.key;
      text[current] = [];
      const rest = clean(bare.slice(hit.label.length));
      if (rest !== '') text[current]!.push(rest);
      continue;
    }
    // The evidence line ends point 5 also when it is a link to the page.
    if (EVIDENCE_LINES.has(clean(bare).toLowerCase()) || MARKER.test(raw)) {
      current = null;
      continue;
    }
    if (current !== null && bare !== '') text[current]!.push(clean(raw));
  }
  const problem = (text.problem ?? []).join(' ').trim();
  const last = (text.propose ?? text.next ?? []).join(' ').trim();
  if (problem === '' || last === '') return null;
  return `${problem} ${last}`.replace(/\s+/g, ' ');
}

/**
 * Problems were found on the way and the person never heard where they went:
 * an answer in the points without point 6 is sent back once (agent-loop.ts).
 */
export function missesTodoPoint(answer: string): boolean {
  // Read by number: the sixth point is the to-do point, whatever its translated label says.
  if (labelledSummary(answer) === null) return pointsSummary(answer) !== null && numberedPoints(answer)!.length < 6;
  const labels = [ANSWER_POINTS.sr.todo, ANSWER_POINTS.en.todo].map((l) => l.toLowerCase());
  return !linesOf(answer).some((raw) => {
    const bare = raw.replace(/^\s*\d+[.)]\s+/, '').replace(/\*\*|__/g, '').trim().toLowerCase();
    return labels.some((l) => bare.startsWith(l));
  });
}

export function todoPointMessage(label: string): string {
  return (
    `NOT DONE. Your answer has no point 6, "**${label}**". Name every problem you met in this turn that still stands -- in the product, the code, the data or Senka itself, also one outside the request. ` +
    'Add each measured one to the to-do list with the `todo` tool NOW and give its number; say "none" only if you met none. Then give the whole answer again with point 6.'
  );
}

/** Long enough for two real sentences, short enough to stay one glance. */
const CAP = 240;

const MARKER = /^[\s*_>#-]*URA(?:Đ|DJ|D)ENO\s*[*_]*\s*:\s*[*_]*\s*(.+?)\s*$/i;

/**
 * Lines that are about the process or the session, not about what was done.
 * A worker running under the injected Claude Code rules opens with "ROUTE:"
 * and closes with a four-line compass; the first two sentences of such an
 * answer would otherwise be "ROUTE: routine -> Sonnet. SUPERVISOR(gate): ...".
 */
const NOT_PROSE = [
  // Not WARN or VERDICT: those are about this turn's RESULT, and dropping
  // them would leave only the good news.
  /^(?:ROUTE|SUPERVISOR|CONSENSUS|CLASS)\b/i,
  /^(?:📍|➡️|➡|🔓|👥|📦|🧭)/u,
  /^(?:GDE SI|SLEDEĆE|SLEDECE|OTVORENO|RADILI|ISPORUKA)\s*:/i,
  /^\|/,
  /^[-=_*]{3,}$/,
  // A heading names a section; it is not a sentence about the work.
  /^#{1,6}\s/,
];

function clean(line: string): string {
  return line
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/, '')
    .replace(/\*\*|__/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .trim();
}

function cap(s: string): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= CAP ? t : `${t.slice(0, CAP - 1).trimEnd()}…`;
}

/** Senka's question mark (ASK_MARK, `<!-- senka:ask -->` in app.js), any other HTML comment, and control characters. */
function linesOf(text: string): string[] {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').split(/\r?\n/);
}

/**
 * `said` is everything the worker wrote during the turn, in order, before
 * its report. Measured 2026-10-02 on a real Claude turn: the URAĐENO line was
 * in the prose answer, and the turn then ended through the `done` tool with a
 * report that had none -- so a search of the report alone never found it.
 */
export function deriveTurnSummary(report: unknown, said: readonly string[] = []): TurnSummary | null {
  const all = [...said, typeof report === 'string' ? report : ''].filter((t) => typeof t === 'string' && t.trim() !== '');
  if (all.length === 0) return null;
  // An answer in the five points carries its own summary: points 2 and 5,
  // joined as written. Not capped -- a cut would add an ellipsis the worker
  // never wrote. The report first, then the prose from the latest back.
  for (let i = all.length - 1; i >= 0; i--) {
    const joined = pointsSummary(all[i]!);
    if (joined !== null) return { text: joined, source: 'points' };
  }
  const allLines = all.flatMap(linesOf);
  for (let i = allLines.length - 1; i >= 0; i--) {
    const m = MARKER.exec(allLines[i] ?? '');
    if (m !== null) {
      const text = cap(clean(m[1] ?? ''));
      if (text !== '') return { text, source: 'marker' };
    }
  }

  if (typeof report !== 'string' || report.trim() === '') return null;
  const lines = linesOf(report);

  const prose: string[] = [];
  let fenced = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || line === '') continue;
    if (NOT_PROSE.some((re) => re.test(line))) continue;
    const c = clean(line);
    if (c !== '') prose.push(c);
  }
  const text = prose.join(' ');
  if (text === '') return null;
  // Two sentences. One ends at . ! ? … followed by a space and a capital, a
  // digit or a quote -- so "e.g. this" or "v2.1 je" does not end it. A script
  // without capitals (Arabic) starts a sentence with any of its letters (\p{Lo}).
  const sentences = text.split(/(?<=[.!?…؟])\s+(?=["„“(\p{Lu}\p{Lo}\d])/u);
  // "Gotovo." opens a third of the answers measured 2026-10-02 and says
  // nothing the ISHOD row does not; it would spend one of the two sentences.
  // Only those words: a short opener can also be "Testovi padaju." -- the
  // one sentence that must never be dropped.
  while (sentences.length > 1 && /^(?:gotovo|urađeno|uradjeno|done|ok|okej|evo)[.!…]*$/i.test((sentences[0] ?? '').trim())) sentences.shift();
  const out = cap(sentences.slice(0, 2).join(' '));
  return out === '' ? null : { text: out, source: 'derived' };
}
