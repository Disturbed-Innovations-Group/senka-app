/**
 * Laya in SHADOW mode: ask the local decision model how demanding a request
 * is, write down what it said next to what the keyword classifier said, and
 * change nothing.
 *
 * Laya (laya-serve, Apache-2.0, run locally by scripts/laya-start.ps1) is a
 * small model that answers typed questions with probabilities. The plan
 * (docs/laya.md) is to find out whether it routes better than `classify.ts`
 * BEFORE letting it route anything. Measured 2026-09-24, its own server warns
 * that the checkpoint's confidence is uncalibrated, and seven sample requests
 * came back with confidence 0.03-0.18 -- so enforcing it now would be a
 * decision with no measurement behind it. This module is the measurement.
 *
 * Three guarantees, each tested in laya-shadow.test.ts:
 *
 *   - It never changes a turn. The daemon calls `record` and does not await
 *     it; `record` itself never throws and never rejects, whatever Laya, the
 *     network or the disk does.
 *   - It never stays silent about failing. A stopped server, a timeout or a
 *     malformed answer is written as a record with `error` set -- throttled to
 *     one per five minutes so an unstarted Laya does not fill the disk, with
 *     the number of calls skipped in between carried on the next record.
 *   - It never logs what was asked. Length and a short hash only: enough to
 *     count and de-duplicate, not enough to read. The words are already in the
 *     session log, which is where they belong.
 *
 * Off switch: SENKA_LAYA_SHADOW=0 (see daemon.ts main()).
 */

import { createHash } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { TaskClass } from './classify.ts';

/** What the daemon knows at the moment it has picked a worker. */
export interface ShadowInput {
  readonly sessionId: string;
  readonly text: string;
  /** 'auto' when the classifier chose; 'explicit' when the person named a model. */
  readonly source: 'auto' | 'explicit';
  /** The keyword classifier's answer -- computed on BOTH paths, so they compare. */
  readonly keywordKlass: TaskClass;
  /** Who actually got the turn, or null when nothing was available. */
  readonly provider: string | null;
  /** The class the turn actually ran at, after Laya's say. */
  readonly finalKlass?: TaskClass;
  /** True when Laya's answer is what moved the class up. */
  readonly raised?: boolean;
  /** True when Laya's answer is what moved the class down (classify.ts layaDecide). */
  readonly lowered?: boolean;
  /** True when the answer came after the turn stopped waiting and routed without it. */
  readonly missedWait?: boolean;
}

/** Laya's answer to one request, or why there is none. */
export type LayaAnswer =
  | { layaKlass: TaskClass; layaP: Partial<Record<TaskClass, number>>; layaConfidence: number; checkpoint?: string }
  | { error: string };

/** One line of laya-shadow.jsonl. */
export interface ShadowRecord {
  readonly ts: string;
  /** Which question, in which option order -- see SCHEMA. */
  readonly schema: string;
  readonly sessionId: string;
  readonly source: 'auto' | 'explicit';
  readonly textLen: number;
  readonly textHash: string;
  readonly keywordKlass: TaskClass;
  readonly provider: string | null;
  readonly finalKlass?: TaskClass;
  readonly raised?: boolean;
  readonly lowered?: boolean;
  readonly missedWait?: boolean;
  readonly layaKlass?: TaskClass;
  readonly layaP?: Readonly<Partial<Record<TaskClass, number>>>;
  readonly layaConfidence?: number;
  /** Which Laya checkpoint answered, e.g. 'english' or 'multilingual'. */
  readonly checkpoint?: string;
  readonly latencyMs: number;
  readonly error?: string;
  /**
   * Failed calls NOT written since the last record (throttle). Carried on the
   * next record of ANY kind, so a recovery reports the outage it ended.
   */
  readonly suppressed?: number;
  /** Lines the disk refused since the last line that made it. */
  readonly lostBefore?: number;
}

/**
 * What the daemon holds. `decide` asks without writing; `record` writes, and
 * reuses an answer already asked for rather than asking a second time.
 */
export interface Shadow {
  record(input: ShadowInput, answered?: { answer: LayaAnswer; latencyMs: number }): Promise<void>;
  decide?(text: string): Promise<{ answer: LayaAnswer; latencyMs: number }>;
  /** The same server's /health, for the header dot -- never a second, hard-coded address. */
  readonly healthUrl?: string;
}

export interface LayaShadowOptions {
  readonly file: string;
  readonly endpoint?: string;
  readonly timeoutMs?: number;
  /** Minimum gap between two failure records. */
  readonly failureGapMs?: number;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  /** Where the lines go. Defaults to appending to `file`. */
  readonly write?: (line: string) => Promise<void>;
}

const CLASSES: readonly TaskClass[] = ['light', 'standard', 'hard', 'frontier'];

/**
 * The question, worded from classify.ts's own class definitions so the two
 * answers are about the same thing. Changing this wording changes what the
 * log measures: records from before and after are not comparable.
 */
export const QUESTION = {
  klass: {
    type: 'choice',
    instructions: 'How demanding is this request for a coding assistant?',
    criteria: {
      light: 'Reading, listing, looking something up or answering a short question. No changes.',
      standard: 'An ordinary, well-scoped change or task with no special risk.',
      hard: 'Many files or a whole system; security, auth, data, billing, production or migrations; debugging an unknown cause; design and trade-offs.',
      frontier: 'Designing or re-architecting a whole system, or a high-stakes decision that is expensive to reverse.',
    },
  },
} as const;

/**
 * Stamped on every record. Laya's answer depends on the ORDER the options are
 * listed in (measured 2026-09-24: one request came back hard / standard / hard
 * across three orders), so records are only comparable within one schema.
 * Change the wording or the order of QUESTION -> change this string.
 *
 * v2 (2026-09-24): the fourth class, `frontier`.
 * v3 (2026-10-03): same question, answered by the checkpoint fine-tuned on the
 *     owner's requests (CHECKPOINT) -- a different model, so not comparable to v2.
 */
export const SCHEMA = 'klass-v3-senka:light>standard>hard>frontier';

/**
 * The `model` every request names. scripts/laya_serve_senka.py serves the
 * fine-tuned checkpoint under this name -- one of the three the Laya router
 * accepts, and one Senka never asked for before. Stock `laya-serve` would answer
 * it with its own typed-decisions checkpoint instead, so laya-start.ps1 runs the
 * wrapper, never `laya.serve` directly.
 */
export const CHECKPOINT = 'typed-decisions';

/** The server answers 413 above 50000 chars of state; 48000 leaves room for its measuring. */
const MAX_REQUEST_CHARS = 48_000;

export class LayaShadow implements Shadow {
  private readonly endpoint: string;
  private readonly timeoutMs: number;
  private readonly failureGapMs: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly write: (line: string) => Promise<void>;

  /** Writes one at a time, in the order records are handed over. */
  private queue: Promise<void> = Promise.resolve();
  /**
   * Last failure record written, PER KIND (unavailable / timeout / HTTP /
   * answer). Per kind so a steady "unavailable" cannot hide a schema change
   * behind it -- each new kind of failure is written the first time it happens.
   */
  private readonly lastFailureAt = new Map<string, number>();
  private suppressed = 0;
  /** Lines the disk refused, reported on the next line that is written. */
  private lost = 0;
  /** stderr about a failing disk: at most once an hour, not once per turn. */
  private lastWriteComplaint = Number.NEGATIVE_INFINITY;

  get healthUrl(): string {
    return new URL('/health', this.endpoint).toString();
  }

  constructor(opts: LayaShadowOptions) {
    this.endpoint = opts.endpoint ?? 'http://127.0.0.1:8000/v1/systemone';
    this.timeoutMs = opts.timeoutMs ?? 3000;
    this.failureGapMs = opts.failureGapMs ?? 5 * 60_000;
    this.fetchFn = opts.fetch ?? fetch;
    this.now = opts.now ?? Date.now;
    const file = opts.file;
    this.write =
      opts.write ??
      (async (line) => {
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, line, 'utf8');
      });
  }

  /**
   * Ask, and write down the answer. Resolves when the line is written.
   *
   * Never rejects. Callers do not await it on the turn path; tests do.
   */
  async record(input: ShadowInput, answered?: { answer: LayaAnswer; latencyMs: number }): Promise<void> {
    try {
      const base = {
        ts: new Date(this.now()).toISOString(),
        schema: SCHEMA,
        sessionId: input.sessionId,
        source: input.source,
        textLen: input.text.length,
        textHash: createHash('sha256').update(input.text).digest('hex').slice(0, 12),
        keywordKlass: input.keywordKlass,
        provider: input.provider,
        ...(input.finalKlass !== undefined ? { finalKlass: input.finalKlass } : {}),
        ...(input.raised !== undefined ? { raised: input.raised } : {}),
        ...(input.lowered !== undefined ? { lowered: input.lowered } : {}),
        ...(input.missedWait === true ? { missedWait: true } : {}),
      };

      // The answer the turn already acted on, when there is one: asking again
      // would log a DIFFERENT answer from the one that routed the turn.
      const { answer, latencyMs } = answered ?? (await this.decide(input.text));

      if ('error' in answer) {
        // Throttled per kind, never dropped silently: the skipped calls are
        // counted and the next record written -- failure OR success -- carries
        // the count.
        const kind = answer.error.split(/[:\s]/)[0] ?? 'error';
        const at = this.now();
        if (at - (this.lastFailureAt.get(kind) ?? Number.NEGATIVE_INFINITY) < this.failureGapMs) {
          this.suppressed++;
          return;
        }
        this.lastFailureAt.set(kind, at);
        await this.append({ ...base, latencyMs, error: answer.error, ...this.takeSuppressed() });
        return;
      }

      // A success ends every outage: the next failure of any kind is news and
      // is written at once, and the calls skipped during this one are reported
      // here, on the record that shows it is over.
      this.lastFailureAt.clear();
      await this.append({ ...base, latencyMs, ...answer, ...this.takeSuppressed() });
    } catch (e) {
      // Only reachable through a bug in this file (hashing, clock). Said, not
      // swallowed -- but a bug here must still never reach the turn.
      console.error(`laya-shadow: record failed -- ${String(e)}`);
    }
  }

  /**
   * Ask, write nothing. Never rejects: a stopped server, a timeout or a
   * malformed answer comes back as `{ error }`, which the caller treats as
   * "no opinion" and routes on keywords alone.
   */
  async decide(text: string): Promise<{ answer: LayaAnswer; latencyMs: number }> {
    const started = this.now();
    let answer: LayaAnswer;
    try {
      answer = await this.ask(text);
    } catch (e) {
      answer = { error: `internal: ${String(e)}` };
    }
    return { answer, latencyMs: Math.max(0, Math.round(this.now() - started)) };
  }

  /** One HTTP round trip, reduced to either an answer or a reason. */
  private async ask(text: string): Promise<LayaAnswer> {
    let res: Response;
    try {
      res = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: CHECKPOINT, state: { request: text.slice(0, MAX_REQUEST_CHARS) }, questions: QUESTION }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // A DOMException is not reliably `instanceof Error`, so read the name.
      const name = (e as { name?: unknown } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') return { error: `timeout after ${this.timeoutMs} ms` };
      // fetch wraps the socket error; the cause is what says "refused".
      const cause = (e as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
      const detail =
        typeof cause?.code === 'string'
          ? cause.code
          : typeof cause?.message === 'string'
            ? cause.message
            : e instanceof Error
              ? e.message
              : String(e);
      return { error: `unavailable: ${detail}` };
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch (e) {
      // The timeout covers reading the body too; a stall there is a timeout,
      // not a malformed answer.
      const name = (e as { name?: unknown } | null)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') return { error: `timeout after ${this.timeoutMs} ms` };
      return { error: `HTTP ${res.status}, body is not JSON` };
    }
    if (!res.ok) return { error: `HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}` };

    // Shape first, then provenance: a malformed answer says what is malformed.
    const answer = parseAnswer(body);
    if ('error' in answer) return answer;
    const wrong = wrongCheckpoint(body);
    return wrong === null ? answer : { error: wrong };
  }

  private takeSuppressed(): { suppressed?: number } {
    const n = this.suppressed;
    this.suppressed = 0;
    return n > 0 ? { suppressed: n } : {};
  }

  /**
   * Queue one line. A refused write is counted, and the count rides on the
   * next line that does make it, so a gap in the file is always visible IN the
   * file -- stderr may be the same full disk.
   */
  private append(rec: ShadowRecord): Promise<void> {
    this.queue = this.queue.then(async () => {
      const lost = this.lost;
      const line = `${JSON.stringify(lost > 0 ? { ...rec, lostBefore: lost } : rec)}\n`;
      try {
        await this.write(line);
        this.lost -= lost;
      } catch (e) {
        this.lost++;
        const at = this.now();
        if (at - this.lastWriteComplaint >= 60 * 60_000) {
          this.lastWriteComplaint = at;
          console.error(`laya-shadow: cannot write the shadow log (${this.lost} line(s) lost so far) -- ${String(e)}`);
        }
      }
    });
    return this.queue;
  }
}

/**
 * Why an answer did NOT come from the fine-tuned checkpoint, or null when it did.
 *
 * Stock laya-serve accepts the name `typed-decisions` too and answers it with its
 * own near-chance model, with the same `routing.model` and a green /health --
 * and layaDecide lets that answer lower a turn. What differs is `routing.repo`:
 * the hub id (`convaiinnovations/laya/typed-decisions`) for stock, a local path
 * for scripts/laya_serve_senka.py. Measured 2026-10-03 on both servers. An
 * answer from the wrong model is no opinion, said on the route line as such.
 */
export function wrongCheckpoint(body: unknown): string | null {
  const repo = (body as { routing?: { repo?: unknown } } | null)?.routing?.repo;
  if (typeof repo !== 'string') return 'wrong checkpoint: answer names no routing.repo';
  if (/convaiinnovations\//i.test(repo.replace(/\\/g, '/'))) return `wrong checkpoint: ${repo} (stock laya-serve, not laya_serve_senka.py)`;
  return null;
}

/**
 * Read Laya's answer strictly. An answer missing a probability, or naming a
 * class that was not offered, is an error record -- not a record with holes
 * that the report would then average as if it were real.
 */
export function parseAnswer(body: unknown): LayaAnswer {
  const b = body as {
    answers?: { klass?: { choice?: unknown; probabilities?: Record<string, unknown>; confidence?: unknown } };
    routing?: { model?: unknown };
  };
  const a = b?.answers?.klass;
  if (a === undefined || a === null) return { error: 'answer has no "klass"' };
  if (typeof a.choice !== 'string' || !(CLASSES as readonly string[]).includes(a.choice)) {
    return { error: `unexpected choice ${JSON.stringify(a.choice)}` };
  }
  const p: Partial<Record<TaskClass, number>> = {};
  for (const c of CLASSES) {
    const v = a.probabilities?.[c];
    if (typeof v !== 'number' || !Number.isFinite(v)) return { error: `probability for "${c}" missing or not a number` };
    p[c] = v;
  }
  if (typeof a.confidence !== 'number' || !Number.isFinite(a.confidence)) {
    return { error: 'confidence missing or not a number' };
  }
  const checkpoint = typeof b.routing?.model === 'string' ? b.routing.model : undefined;
  return {
    layaKlass: a.choice as TaskClass,
    layaP: p,
    layaConfidence: a.confidence,
    ...(checkpoint !== undefined ? { checkpoint } : {}),
  };
}
