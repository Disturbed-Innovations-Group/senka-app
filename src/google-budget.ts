/**
 * One daily limit on what this computer spends on Google with its own key:
 * live voice, dictation and Gemini read-aloud (owner, 2026-12-17: 2 USD a
 * day). Money is taken BEFORE the call and corrected after it; a ledger that
 * cannot be read, or a model with no known price, means Google is not called.
 *
 * Everything is synchronous on purpose: one daemon, one thread, so two calls
 * can never both read the same "money left".
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DEFAULT_LIMIT_USD = 2;
export const WARN_AT = 0.8;

type Rates = Readonly<Record<string, number>>;

/**
 * USD per 1M tokens, paid tier, read from ai.google.dev/gemini-api/docs/pricing
 * on 2026-12-17. The speech model doubles on 2027-01-01; the higher price is used.
 */
export const PRICES: Readonly<Record<string, { in: Rates; out: Rates }>> = {
  'gemini-3.8-live': { in: { TEXT: 0.75, AUDIO: 3, IMAGE: 1, VIDEO: 1 }, out: { TEXT: 4.5, AUDIO: 12 } },
  'gemini-3.5-transcribe': { in: { TEXT: 2, AUDIO: 2 }, out: { TEXT: 12 } },
  'gemini-3.8-flash-tts': { in: { TEXT: 1 }, out: { AUDIO: 18 } },
  // The judge of a voice screen job (voice-screen.ts), read 2026-12-18; doubles on 2027-01-01, the higher price is used.
  'gemini-3.8-flash': { in: { TEXT: 1.5 }, out: { TEXT: 7.5 } },
};

export class BudgetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetError';
  }
}

export const spentMessage = (limit: number): string =>
  `The daily limit of $${limit} for Google is used up. It works again from midnight, or raise it in Settings.`;

function ratesFor(model: string): { in: Rates; out: Rates } {
  const p = PRICES[model.replace(/^models\//, '')];
  if (p === undefined) throw new BudgetError(`no known price for ${model}, so Google was not called`);
  return p;
}

interface Detail { modality?: unknown; tokenCount?: unknown }
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

/** The cost of one reply's `usageMetadata`, or null when it reports nothing. */
export function costFromUsage(model: string, usage: unknown): number | null {
  const rates = ratesFor(model);
  if (usage === null || typeof usage !== 'object') return null;
  const u = usage as Record<string, unknown>;
  const side = (table: Rates, details: unknown, total: unknown): number => {
    const top = Math.max(...Object.values(table));
    if (Array.isArray(details) && details.length > 0) {
      return (details as Detail[]).reduce((sum, d) => sum + count(d.tokenCount) * (table[String(d.modality)] ?? top), 0);
    }
    return count(total) * top; // no split reported: the dearest rate
  };
  const usd =
    (side(rates.in, u['promptTokensDetails'], u['promptTokenCount']) +
      side(rates.out, u['responseTokensDetails'] ?? u['candidatesTokensDetails'], u['responseTokenCount'] ?? u['candidatesTokenCount']) +
      count(u['thoughtsTokenCount']) * (rates.out['TEXT'] ?? 0)) /
    1e6;
  return usd > 0 ? usd : null;
}

interface Day { day: string; spentUsd: number; limitUsd: number }

export interface BudgetState extends Day {
  readonly leftUsd: number;
}

const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export class GoogleBudget {
  private readonly file: string | null;
  private readonly now: () => Date;
  private cache: Day | null = null;

  /** `file` null keeps the count in memory only (tests). */
  constructor(file: string | null, now: () => Date = () => new Date()) {
    this.file = file;
    this.now = now;
  }

  private load(): Day {
    const today = localDay(this.now());
    if (this.cache === null) {
      let raw: string | null = null;
      if (this.file !== null) {
        try {
          raw = readFileSync(this.file, 'utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new BudgetError(`the spend counter cannot be read (${(e as Error).message}), so Google was not called`);
        }
      }
      if (raw === null) this.cache = { day: today, spentUsd: 0, limitUsd: DEFAULT_LIMIT_USD };
      else {
        let v: Partial<Day> = {};
        try {
          v = JSON.parse(raw) as Partial<Day>;
        } catch {
          /* refused just below */
        }
        if (typeof v.day !== 'string' || !(typeof v.spentUsd === 'number' && v.spentUsd >= 0) || !(typeof v.limitUsd === 'number' && v.limitUsd >= 0)) {
          throw new BudgetError(`the spend counter is broken (${this.file}), so Google was not called`);
        }
        this.cache = { day: v.day, spentUsd: v.spentUsd, limitUsd: v.limitUsd };
      }
    }
    if (this.cache.day !== today) this.cache = { day: today, spentUsd: 0, limitUsd: this.cache.limitUsd };
    return this.cache;
  }

  private save(next: Day): void {
    if (this.file !== null) {
      try {
        mkdirSync(dirname(this.file), { recursive: true });
        writeFileSync(`${this.file}.tmp`, JSON.stringify(next));
        renameSync(`${this.file}.tmp`, this.file);
      } catch (e) {
        throw new BudgetError(`the spend counter cannot be written (${(e as Error).message}), so Google was not called`);
      }
    }
    this.cache = next;
  }

  state(): BudgetState {
    const d = this.load();
    return { ...d, leftUsd: Math.max(0, d.limitUsd - d.spentUsd) };
  }

  /** Add what was used (negative corrects a reservation). `warn` is true on the call that crosses 80%. */
  add(usd: number): BudgetState & { readonly warn: boolean } {
    const d = this.load();
    const next = { ...d, spentUsd: Math.max(0, d.spentUsd + usd) };
    this.save(next);
    const line = next.limitUsd * WARN_AT;
    return { ...this.state(), warn: d.spentUsd < line && next.spentUsd >= line };
  }

  /** Take `usd` before a call, or refuse the call. */
  reserve(model: string, usd: number): number {
    ratesFor(model);
    const d = this.load();
    if (d.spentUsd + usd > d.limitUsd) throw new BudgetError(spentMessage(d.limitUsd));
    if (this.add(usd).warn) console.log(`google budget: 80% of today's ${d.limitUsd} USD is used`);
    return usd;
  }

  /** Replace a reservation with the real cost; unknown cost keeps the reservation. */
  settle(reserved: number, actual: number | null): void {
    if (actual === null) return;
    try {
      this.add(actual - reserved);
    } catch (e) {
      // The reservation is already written; the reply that was paid for is still delivered.
      console.error(`google budget: the real cost was not written -- ${(e as Error).message}`);
    }
  }

  setLimit(usd: number): BudgetState {
    if (!Number.isFinite(usd) || usd < 0 || usd > 100) throw new BudgetError('the limit must be a number from 0 to 100 dollars');
    this.save({ ...this.load(), limitUsd: usd });
    return this.state();
  }
}

let current = new GoogleBudget(null);

/** The daemon points the one ledger at its state folder. */
export function useGoogleBudget(stateRoot: string): void {
  current = new GoogleBudget(join(stateRoot, 'google-budget.json'));
}

export const googleBudget = (): GoogleBudget => current;
