/**
 * What the Laya shadow log says so far -- and whether it justifies letting
 * Laya route anything yet.
 *
 *   node --experimental-strip-types src/laya-report.ts [path/to/laya-shadow.jsonl]
 *
 * Defaults to state/laya-shadow.jsonl. Reads only; changes nothing.
 *
 * The one comparison that matters for going further is against the person's
 * own choices: a turn where they NAMED a model is a label, a turn the keyword
 * classifier routed is only another guess. Laya agreeing with the keyword
 * classifier proves nothing about either.
 *
 * The label is weak and the report says so: an explicitly chosen PROVIDER is
 * mapped to the class it leads in classify.ts's preference order (claude/gpt
 * lead "hard", gemini/kimi "standard", deepseek "light"). Someone who picks
 * Claude for a quick question is not saying the question was hard.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { CLASS_ORDER, type TaskClass } from './classify.ts';
import type { ShadowRecord } from './laya-shadow.ts';

const CLASSES: readonly TaskClass[] = CLASS_ORDER;

/** The class a provider leads in classify.ts PREFERENCE. Unknown -> no label. */
export const PROVIDER_CLASS: Readonly<Record<string, TaskClass>> = {
  claude: 'hard',
  gpt: 'hard',
  gemini: 'standard',
  kimi: 'standard',
  deepseek: 'light',
};

/** Thresholds a later enforce step would have to clear. Written down, not tuned. */
export const GATE = { minLabelled: 50, minLeadPoints: 10, maxErrorRate: 0.05 } as const;

export interface Summary {
  readonly total: number;
  /** Records per question schema. More than one -> numbers mix incomparable answers. */
  readonly schemas: Readonly<Record<string, number>>;
  readonly bySource: Readonly<Record<string, number>>;
  readonly answered: number;
  readonly errors: number;
  /** Failed calls the throttle did not write, summed from `suppressed`. */
  readonly suppressed: number;
  readonly errorKinds: Readonly<Record<string, number>>;
  readonly latencyP50: number | null;
  readonly latencyP95: number | null;
  readonly checkpoints: Readonly<Record<string, number>>;
  /** Laya vs keyword classifier, over answered records. */
  readonly layaVsKeyword: { readonly n: number; readonly agree: number };
  /** 3x3, rows = keyword class, columns = Laya class. */
  readonly confusion: Readonly<Record<TaskClass, Readonly<Record<TaskClass, number>>>>;
  /** Over answered EXPLICIT records whose provider maps to a class. */
  readonly labelled: {
    readonly n: number;
    readonly layaAgree: number;
    readonly keywordAgree: number;
  };
  readonly byConfidence: readonly { readonly min: number; readonly n: number; readonly agreeKeyword: number }[];
  readonly malformedLines: number;
  /** Turns whose class Laya actually moved up (since it may route, 2026-09-24). */
  readonly raised: number;
  /** Turns whose class Laya actually moved down (since the fine-tune, 2026-10-03). */
  readonly lowered: number;
  /** Auto turns that stopped waiting and routed without Laya's answer. */
  readonly missedWait: number;
}

export function parseLog(raw: string): { records: ShadowRecord[]; malformed: number } {
  const records: ShadowRecord[] = [];
  let malformed = 0;
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      records.push(JSON.parse(line) as ShadowRecord);
    } catch {
      malformed++;
    }
  }
  return { records, malformed };
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)]!;
}

export function summarize(records: readonly ShadowRecord[], malformedLines = 0): Summary {
  const bySource: Record<string, number> = {};
  const errorKinds: Record<string, number> = {};
  const checkpoints: Record<string, number> = {};
  const confusion = Object.fromEntries(
    CLASSES.map((k) => [k, Object.fromEntries(CLASSES.map((l) => [l, 0]))]),
  ) as Record<TaskClass, Record<TaskClass, number>>;

  let errors = 0;
  let suppressed = 0;
  const latencies: number[] = [];
  let lvkN = 0;
  let lvkAgree = 0;
  let labN = 0;
  let labLaya = 0;
  let labKeyword = 0;
  const thresholds = [0.3, 0.5, 0.7];
  const conf = thresholds.map((min) => ({ min, n: 0, agreeKeyword: 0 }));

  const schemas: Record<string, number> = {};
  let raised = 0;
  let lowered = 0;
  let missedWait = 0;
  for (const r of records) {
    if (r.raised === true) raised++;
    if (r.lowered === true) lowered++;
    if (r.missedWait === true) missedWait++;
    const sch = r.schema ?? '(none)';
    schemas[sch] = (schemas[sch] ?? 0) + 1;
    bySource[r.source] = (bySource[r.source] ?? 0) + 1;
    suppressed += r.suppressed ?? 0;
    if (r.error !== undefined || r.layaKlass === undefined) {
      errors++;
      const kind = (r.error ?? 'no answer').split(':')[0]!.replace(/ after \d+ ms$/, '');
      errorKinds[kind] = (errorKinds[kind] ?? 0) + 1;
      continue;
    }
    latencies.push(r.latencyMs);
    if (r.checkpoint !== undefined) checkpoints[r.checkpoint] = (checkpoints[r.checkpoint] ?? 0) + 1;

    lvkN++;
    if (r.layaKlass === r.keywordKlass) lvkAgree++;
    confusion[r.keywordKlass][r.layaKlass]++;

    for (const c of conf) {
      if ((r.layaConfidence ?? 0) >= c.min) {
        c.n++;
        if (r.layaKlass === r.keywordKlass) c.agreeKeyword++;
      }
    }

    const label = r.source === 'explicit' && r.provider !== null ? PROVIDER_CLASS[r.provider] : undefined;
    if (label !== undefined) {
      labN++;
      if (r.layaKlass === label) labLaya++;
      if (r.keywordKlass === label) labKeyword++;
    }
  }

  latencies.sort((a, b) => a - b);
  return {
    total: records.length,
    schemas,
    bySource,
    answered: records.length - errors,
    errors,
    suppressed,
    errorKinds,
    latencyP50: percentile(latencies, 50),
    latencyP95: percentile(latencies, 95),
    checkpoints,
    layaVsKeyword: { n: lvkN, agree: lvkAgree },
    confusion,
    labelled: { n: labN, layaAgree: labLaya, keywordAgree: labKeyword },
    byConfidence: conf,
    malformedLines,
    raised,
    lowered,
    missedWait,
  };
}

const pct = (a: number, n: number): string => (n === 0 ? 'n/a' : `${Math.round((100 * a) / n)}%`);

/** The phase-4 verdict, as one sentence a person can act on. */
export function gateSentence(s: Summary): string {
  const calls = s.total + s.suppressed;
  const errRate = calls === 0 ? 0 : (s.errors + s.suppressed) / calls;
  const { n, layaAgree, keywordAgree } = s.labelled;
  const lead = n === 0 ? 0 : (100 * (layaAgree - keywordAgree)) / n;

  const why: string[] = [];
  if (n < GATE.minLabelled) why.push(`only ${n} of ${GATE.minLabelled} labelled (explicit-model) turns`);
  if (n > 0 && lead < GATE.minLeadPoints) {
    why.push(`Laya matches your own choices ${pct(layaAgree, n)} vs keywords ${pct(keywordAgree, n)} (needs +${GATE.minLeadPoints} points)`);
  }
  if (errRate > GATE.maxErrorRate) why.push(`${Math.round(errRate * 100)}% of calls failed (limit ${GATE.maxErrorRate * 100}%)`);

  return why.length === 0
    ? `ENFORCE JUSTIFIED by the numbers: Laya leads keywords by ${Math.round(lead)} points on ${n} labelled turns -- still start with low-risk routes only.`
    : `ENFORCE NOT YET JUSTIFIED: ${why.join('; ')}.`;
}

export function render(s: Summary): string {
  const out: string[] = [];
  out.push(`Laya shadow log: ${s.total} records (${Object.entries(s.bySource).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'})`);
  if (s.malformedLines > 0) out.push(`  ${s.malformedLines} unreadable line(s) skipped`);
  if (Object.keys(s.schemas).length > 1) {
    out.push(
      `  WARNING: ${Object.keys(s.schemas).length} question schemas mixed (${Object.entries(s.schemas).map(([k, v]) => `${k} ${v}`).join(', ')}) -- Laya's answer depends on option order, so these numbers blend incomparable runs`,
    );
  }
  out.push(`  answered ${s.answered}, failed ${s.errors}${s.suppressed > 0 ? ` (+${s.suppressed} more not written, throttled)` : ''}`);
  for (const [k, v] of Object.entries(s.errorKinds)) out.push(`    ${v} x ${k}`);
  out.push(
    `  latency p50 ${s.latencyP50 ?? 'n/a'} ms, p95 ${s.latencyP95 ?? 'n/a'} ms (asked at the top of the turn; auto turns wait for it up to 2000 ms at routing)`,
  );
  out.push(`  answered too late to route: ${s.missedWait} auto turn(s)`);
  out.push(`  checkpoint: ${Object.entries(s.checkpoints).map(([k, v]) => `${k} ${v}`).join(', ') || 'n/a'}`);
  out.push(`  Laya moved ${s.raised} turn(s) up and ${s.lowered} down (classify.ts layaDecide)`);
  out.push('');
  out.push(`Laya vs keyword classifier: agree ${pct(s.layaVsKeyword.agree, s.layaVsKeyword.n)} of ${s.layaVsKeyword.n}`);
  out.push('  rows = keyword, columns = Laya      light  standard  hard  frontier');
  for (const k of CLASSES) {
    const row = s.confusion[k];
    out.push(
      `  ${k.padEnd(34)} ${String(row.light).padStart(5)} ${String(row.standard).padStart(9)} ${String(row.hard).padStart(5)} ${String(row.frontier).padStart(9)}`,
    );
  }
  out.push('  by Laya confidence:');
  for (const c of s.byConfidence) {
    out.push(`    >= ${c.min}: ${c.n} records, agree with keywords ${pct(c.agreeKeyword, c.n)}`);
  }
  out.push('');
  const l = s.labelled;
  out.push(`Against YOUR choices (explicit model, provider mapped to the class it leads -- a weak label): ${l.n} turns`);
  out.push(`  Laya ${pct(l.layaAgree, l.n)}, keyword classifier ${pct(l.keywordAgree, l.n)}`);
  out.push('');
  out.push(gateSentence(s));
  return out.join('\n');
}

const HERE = dirname(fileURLToPath(import.meta.url));

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2] ?? join(HERE, '..', 'state', 'laya-shadow.jsonl');
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (e) {
    const code = (e as { code?: string }).code;
    console.log(
      code === 'ENOENT'
        ? `No shadow log yet at ${file}. It appears after the first turn of a daemon started with this code (SENKA_LAYA_SHADOW not 0).`
        : `Cannot read ${file}: ${String(e)}`,
    );
    process.exit(code === 'ENOENT' ? 0 : 1);
  }
  const { records, malformed } = parseLog(raw);
  console.log(render(summarize(records, malformed)));
}
