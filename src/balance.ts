/**
 * How the owner wants work spread across providers, and how it actually went.
 *
 * The owner pays most providers by subscription, of very different sizes --
 * one at $200, four at $30 -- so "who answers in auto mode" should follow the
 * money they already committed rather than a fixed order that sends everything
 * to the first vendor that is up. They set a share per provider (summing to
 * 100) and the auto pick goes to whichever provider is furthest BELOW its share
 * of the tokens actually used over the last seven days.
 *
 * Tokens, because they are the one unit every model reports. They are not equal
 * in value across vendors -- Anthropic's input count includes cache reads, so
 * Claude's numbers run high -- and that skew is accepted rather than
 * normalised: the owner sets shares by looking at these same numbers.
 *
 * No shares set means no balancing: the pick behaves exactly as before.
 */

import { readFileSync } from 'node:fs';
import { copyFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';

/** How many days of usage the balance looks back over. */
export const WINDOW_DAYS = 7;

export interface Bucket {
  /** UTC day, YYYY-MM-DD. */
  readonly day: string;
  readonly tokens: Readonly<Record<string, number>>;
}

export interface BalanceFile {
  readonly shares: Readonly<Record<string, number>>;
  readonly buckets: readonly Bucket[];
}

const EMPTY: BalanceFile = { shares: {}, buckets: [] };

/**
 * The provider furthest below its share, among those that are up.
 *
 * Returns null when no shares are set, or when every provider with a share is
 * down -- the caller then falls back to the plain vendor order, so a turn never
 * dies for want of a candidate. A share of 0 means auto never picks that
 * provider while any provider with a share is up.
 *
 * Ties go to `order` (the vendor order), so with no history at all the largest
 * share wins and, among equal shares, the usual leader does.
 */
export function pickBalanced(
  available: readonly string[],
  shares: Readonly<Record<string, number>>,
  used: Readonly<Record<string, number>>,
  order: readonly string[],
): string | null {
  const candidates = available.filter((id) => (shares[id] ?? 0) > 0);
  if (candidates.length === 0) return null;

  // Actual share is measured over the providers that HAVE a share: tokens a
  // share-0 provider used (an explicit pick, a fanout) must not make every
  // balanced provider look over-used.
  const counted = Object.keys(shares).filter((id) => (shares[id] ?? 0) > 0);
  const total = counted.reduce((n, id) => n + tokensOf(used, id), 0);
  const shareTotal = counted.reduce((n, id) => n + (shares[id] ?? 0), 0);

  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i === -1 ? order.length : i;
  };
  let best: string | null = null;
  let bestDeficit = -Infinity;
  for (const id of [...candidates].sort((a, b) => rank(a) - rank(b))) {
    const target = (shares[id] ?? 0) / shareTotal;
    const actual = total === 0 ? 0 : tokensOf(used, id) / total;
    const deficit = target - actual;
    // Strictly greater: an equal deficit keeps the earlier vendor.
    if (deficit > bestDeficit + 1e-12) {
      best = id;
      bestDeficit = deficit;
    }
  }
  return best;
}

function tokensOf(used: Readonly<Record<string, number>>, id: string): number {
  const v = used[id];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * May a provider Senka WISHED for a sub-session (senka_start's `provider`) be
 * used, given the owner's shares? Yes when balancing is off, or when that
 * provider is at or under its share; no when it has share 0 or is already
 * over it -- then the auto pick decides (owner, 2026-11-18: a wish, not an order).
 */
export function wishWithinShare(
  wish: string,
  shares: Readonly<Record<string, number>>,
  used: Readonly<Record<string, number>>,
): boolean {
  const counted = Object.keys(shares).filter((id) => (shares[id] ?? 0) > 0);
  if (counted.length === 0) return true;
  const share = shares[wish] ?? 0;
  if (share <= 0) return false;
  const total = counted.reduce((n, id) => n + tokensOf(used, id), 0);
  if (total === 0) return true;
  const shareTotal = counted.reduce((n, id) => n + (shares[id] ?? 0), 0);
  return tokensOf(used, wish) / total <= share / shareTotal + 1e-12;
}

/**
 * Shares as the owner may set them: whole percentages, each 0..100, summing to
 * exactly 100, for at least one provider. Anything else is refused with the
 * reason, never quietly rescaled -- a rescaled 70/30 that reads back as 64/27
 * is a setting nobody chose.
 *
 * An empty object is allowed: it switches balancing off.
 */
export function checkShares(v: unknown): Record<string, number> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('shares must be an object of provider -> percent');
  const out: Record<string, number> = {};
  let sum = 0;
  for (const [id, pct] of Object.entries(v as Record<string, unknown>)) {
    if (id === '' || id.length > 64 || id === '__proto__') throw new Error(`bad provider id "${id}"`);
    if (typeof pct !== 'number' || !Number.isInteger(pct) || pct < 0 || pct > 100) {
      throw new Error(`share for ${id} must be a whole number 0-100`);
    }
    out[id] = pct;
    sum += pct;
  }
  if (Object.keys(out).length > 0 && sum !== 100) throw new Error(`shares must add up to 100 (got ${sum})`);
  return out;
}

function dayOf(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Buckets newer than the window, oldest first. */
function prune(buckets: readonly Bucket[], now: Date): Bucket[] {
  const oldest = dayOf(new Date(now.getTime() - (WINDOW_DAYS - 1) * 86_400_000));
  return buckets.filter((b) => b.day >= oldest).sort((a, b) => (a.day < b.day ? -1 : 1));
}

/** Token counts from a file: only positive finite numbers survive. */
function cleanTokens(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return out;
  for (const [id, n] of Object.entries(v as Record<string, unknown>)) {
    if (id !== '__proto__' && typeof n === 'number' && Number.isFinite(n) && n > 0) out[id] = n;
  }
  return out;
}

/**
 * Read a balance file. Missing is empty and fine; anything else that cannot
 * be used is reported, and the shares and the usage are judged SEPARATELY --
 * a hand edit that makes the shares sum to 101 must not also throw away a
 * week of usage.
 */
function readBalance(file: string): { data: BalanceFile; problem: string | null } {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { data: EMPTY, problem: null };
    return { data: EMPTY, problem: `could not read ${file}: ${e instanceof Error ? e.message : String(e)}` };
  }
  let j: { shares?: unknown; buckets?: unknown };
  try {
    j = JSON.parse(raw) as { shares?: unknown; buckets?: unknown };
    if (j === null || typeof j !== 'object') throw new Error('not an object');
  } catch (e) {
    return { data: EMPTY, problem: `${file} is damaged (${e instanceof Error ? e.message : String(e)})` };
  }
  const buckets = Array.isArray(j.buckets)
    ? j.buckets
        .filter(
          (b): b is { day: string; tokens: unknown } =>
            b !== null && typeof b === 'object' && typeof b.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.day),
        )
        .map((b) => ({ day: b.day, tokens: cleanTokens(b.tokens) }))
    : [];
  try {
    return { data: { shares: j.shares === undefined ? {} : checkShares(j.shares), buckets }, problem: null };
  } catch (e) {
    return { data: { shares: {}, buckets }, problem: `${file} has shares that cannot be used (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * The shares and the last seven days of usage, kept in one small JSON file.
 *
 * Read once at start (the auto pick is synchronous and runs on every turn) and
 * written after every change. Writes are chained so two quick turns cannot
 * interleave, and each goes through a uniquely named temp file then a rename,
 * so a crash mid-write leaves the previous file rather than half a new one.
 *
 * A file that could not be used at start is NEVER overwritten by usage
 * counting: turns keep counting in memory, and only the owner saving shares
 * writes the file -- after copying the unusable one aside. Otherwise the first
 * turn after a restart would replace the owner's shares with nothing and clear
 * the warning before anyone opened the panel.
 */
export class BalanceStore {
  private shares: Record<string, number>;
  private buckets: Bucket[];
  private chain: Promise<void> = Promise.resolve();
  private readonly file: string;
  private readonly now: () => Date;
  /** Why the file on disk could not be used at start; cleared when the owner saves. */
  private loadProblem: string | null;
  /** The last write that failed, so the panel can say usage is not being kept. */
  private lastWriteError: string | null = null;
  /** Error codes already logged, so a broken disk is said once, not every turn. */
  private readonly reported = new Set<string>();

  constructor(file: string, now: () => Date = () => new Date()) {
    this.file = file;
    this.now = now;
    const { data, problem } = readBalance(file);
    this.loadProblem = problem;
    if (problem !== null) console.error(`balance: ${problem}`);
    this.shares = { ...data.shares };
    this.buckets = prune(data.buckets, now());
  }

  getShares(): Readonly<Record<string, number>> {
    return this.shares;
  }

  /** Tokens per provider over the window. */
  used(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const b of prune(this.buckets, this.now())) {
      for (const [id, n] of Object.entries(b.tokens)) {
        if (typeof n === 'number' && Number.isFinite(n) && n > 0) out[id] = (out[id] ?? 0) + n;
      }
    }
    return out;
  }

  /** Count tokens a provider used. Zero, negative or non-numbers are ignored. */
  record(provider: string, tokens: number): Promise<void> {
    if (!(typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) || provider === '') return this.chain;
    const day = dayOf(this.now());
    const kept = prune(this.buckets, this.now());
    const last = kept[kept.length - 1];
    if (last !== undefined && last.day === day) {
      const before = last.tokens[provider];
      const prev = typeof before === 'number' && Number.isFinite(before) && before > 0 ? before : 0;
      kept[kept.length - 1] = { day, tokens: { ...last.tokens, [provider]: prev + tokens } };
    } else {
      kept.push({ day, tokens: { [provider]: tokens } });
    }
    this.buckets = kept;
    // An unusable file stays on disk untouched until the owner saves shares.
    return this.loadProblem !== null ? this.chain : this.save(false);
  }

  /** Replace the shares. Throws (and changes nothing) when they are invalid. */
  setShares(v: unknown): Promise<void> {
    this.shares = checkShares(v);
    return this.save(this.loadProblem !== null);
  }

  /** What /api/balance returns. */
  snapshot(): {
    shares: Record<string, number>;
    used: Record<string, number>;
    windowDays: number;
    problem: string | null;
    problemKind: 'load' | 'write' | null;
  } {
    return {
      shares: { ...this.shares },
      used: this.used(),
      windowDays: WINDOW_DAYS,
      problem: this.lastWriteError ?? this.loadProblem,
      problemKind: this.lastWriteError !== null ? 'write' : this.loadProblem !== null ? 'load' : null,
    };
  }

  /** Resolves once everything queued so far is on disk. */
  flushed(): Promise<void> {
    return this.chain;
  }

  /**
   * Queue a write. `setAside` first copies the unusable file found at start to
   * `balance.json.damaged-<time>`, so the owner's previous shares can still be
   * read by hand after the save replaces them.
   */
  private save(setAside: boolean): Promise<void> {
    const write = async () => {
      let tmp: string | null = null;
      try {
        await mkdir(dirname(this.file), { recursive: true });
        if (setAside) {
          const aside = `${this.file}.damaged-${this.now().toISOString().replace(/[:.]/g, '-')}`;
          await copyFile(this.file, aside).catch((e: NodeJS.ErrnoException) => {
            if (e?.code !== 'ENOENT') throw e;
          });
        }
        const body = JSON.stringify({ shares: this.shares, buckets: this.buckets });
        tmp = `${this.file}.${randomBytes(4).toString('hex')}.tmp`;
        await writeFile(tmp, body, 'utf8');
        await rename(tmp, this.file);
        this.lastWriteError = null;
        this.loadProblem = null;
      } catch (e) {
        // Not thrown: a usage counter that cannot be saved must not fail the
        // turn that was just paid for. Logged once per error code and shown in
        // the panel, so a balance running on memory alone is visible. Keyed by
        // code, not message: the message names the random temp file and would
        // differ on every turn.
        if (tmp !== null) await unlink(tmp).catch(() => undefined);
        const code = (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.message : String(e));
        const why = `could not save ${this.file}: ${e instanceof Error ? e.message : String(e)}`;
        if (!this.reported.has(code)) {
          this.reported.add(code);
          console.error(`balance: ${why}`);
        }
        this.lastWriteError = why;
      }
    };
    // `write` cannot reject, but the chain is guarded anyway: one rejected
    // link would skip every later save for the life of the process.
    this.chain = this.chain.then(write).catch((e: unknown) => {
      this.lastWriteError = `balance write chain failed: ${String(e)}`;
      console.error(`balance: ${this.lastWriteError}`);
    });
    return this.chain;
  }
}
