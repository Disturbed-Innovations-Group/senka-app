/**
 * How much of the hub's subscriptions each person has used, and the owner's
 * limits on it (owner, 2026-10-28).
 *
 * A subscription has no fixed amount of tokens or money -- only a 5-hour and a
 * weekly window, each "X% full" with a reset time (plan-usage.ts). So a
 * member's budget is a share of that percentage (hub_policies.budget_week_pct /
 * budget_5h_pct): 20 = this member may use 20 points of the weekly limit. One
 * logic, two windows: nothing below is written per window.
 *
 * Measured here, on the hub, never by the member's computer (it could report
 * less): each reading of a subscription (Claude's rate_limit_event, Codex's
 * account/rateLimits/read after a run, Kimi's /usages after a call) is
 * compared with the previous one, and the growth is charged to the person
 * whose run brought the reading. A new window (another reset time) starts
 * everyone at 0.
 *
 * shortcut: the growth between two readings is charged to whoever's run brought
 * the second -- runs of two people at the same moment, or use of the same
 * account outside the hub, land on that person. Upgrade to a split by tokens
 * per run if the owner sees members charged for others.
 *
 * Decided BEFORE a run or call starts, never during it (owner: "pusti da
 * zavrsi, pa blokira"): a run that started under the limit finishes.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { HubPolicy } from './hub-access.ts';

// gemini: read and shown only (agy on the hub); budgetPool never names it, so no budget blocks it.
export type BudgetPool = 'claude' | 'codex' | 'kimi' | 'gemini';
export type BudgetWindow = 'five_hour' | 'seven_day';
export const BUDGET_WINDOWS: readonly BudgetWindow[] = ['five_hour', 'seven_day'];
/** Warned from this share of a budget on (owner's warning before the block). */
export const BUDGET_WARN_AT = 0.8;

const POOL_NAMES: Readonly<Record<BudgetPool, string>> = { claude: 'Claude', codex: 'Codex (ChatGPT)', kimi: 'Kimi', gemini: 'Gemini' };
const WINDOW_NAMES: Readonly<Record<BudgetWindow, string>> = { five_hour: '5-hour', seven_day: 'weekly' };
/** Two readings whose reset times differ by less are one window (a reset time can move by seconds). */
const SAME_WINDOW_S = 600;

/** The pool a CLI or a forwarded provider draws from; null = not a subscription (DeepSeek, dictation: a tick only). */
export function budgetPool(provider: string): BudgetPool | null {
  return provider === 'claude' || provider === 'codex' || provider === 'kimi' ? provider : null;
}

export interface Reading {
  /** 0..100: of the whole subscription (a total), or points of it used by one person. */
  readonly usedPercent: number;
  /** Unix seconds when the window resets. */
  readonly resetsAt: number;
}
/** By window key: the two budget windows, and any other the subscription reports (Claude's `seven_day_overage_included`, its Fable weekly). */
export type Windows = { [key: string]: Reading };

interface Stored {
  totals: Partial<Record<BudgetPool, Windows>>;
  people: Partial<Record<BudgetPool, Record<string, Windows>>>;
  /** Unix ms of each subscription's last reading: how old the figure a member is shown is. */
  readAt: Partial<Record<BudgetPool, number>>;
}

const round1 = (n: number): number => Math.round(n * 10) / 10;
const nowS = (): number => Date.now() / 1000;

export class BudgetLedger {
  private state: Stored = { totals: {}, people: {}, readAt: {} };
  private readonly file: string | null;
  private readonly log: (line: string) => void;

  /** `file`: where the ledger survives a restart (null = memory only). */
  constructor(file: string | null, log: (line: string) => void = () => undefined, shared = false) {
    this.file = file;
    this.log = log;
    this.shared = shared && file !== null;
    this.load();
  }

  private readonly shared: boolean;

  private load(): void {
    const file = this.file;
    const log = this.log;
    if (file === null) return;
    try {
      const j = JSON.parse(readFileSync(file, 'utf8')) as Partial<Stored>;
      if (j !== null && typeof j === 'object') this.state = { totals: j.totals ?? {}, people: j.people ?? {}, readAt: j.readAt ?? {} };
    } catch (e) {
      // Missing (first start): an empty ledger. Unreadable: also empty -- everyone's count restarts -- and said.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`hub: the budget ledger ${file} could not be read (${e instanceof Error ? e.message : String(e)}); counting starts again from 0`);
    }
  }

  /**
   * A new reading of a subscription, brought by `who`'s run: the growth since
   * the last one is theirs. `who` null: the hub read it on its own (hub.ts
   * pollUsage) -- the figure moves, nobody is charged for the growth.
   */
  observe(pool: BudgetPool, who: string | null, w: Readonly<Record<string, Reading>>, at: number = Date.now()): void {
    if (!this.shared || this.file === null) return this.record(pool, who, w, at);
    // Two workers can finish at once. A SQLite writer lock covers the entire
    // read/modify/rename and is released by the OS even on a container crash.
    const lock = new DatabaseSync(this.file + '.lock');
    try {
      lock.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
      this.load();
      this.record(pool, who, w, at);
    } finally {
      lock.close();
    }
  }

  private record(pool: BudgetPool, who: string | null, w: Readonly<Record<string, Reading>>, at: number): void {
    const totals = (this.state.totals[pool] ??= {});
    const people = (this.state.people[pool] ??= {});
    let changed = false;
    for (const key of BUDGET_WINDOWS) {
      const now = w[key];
      if (now === undefined) continue;
      const prev = totals[key];
      // An older window arriving late: not a reading of now.
      if (prev !== undefined && now.resetsAt < prev.resetsAt - SAME_WINDOW_S) continue;
      const same = prev !== undefined && Math.abs(prev.resetsAt - now.resetsAt) <= SAME_WINDOW_S;
      // No earlier reading: a baseline, charged to nobody. A new window started at 0.
      const delta = prev === undefined ? 0 : same ? Math.max(0, now.usedPercent - prev.usedPercent) : now.usedPercent;
      if (who !== null) {
        const mine = (people[who] ??= {});
        const m = mine[key];
        const base = m !== undefined && Math.abs(m.resetsAt - now.resetsAt) <= SAME_WINDOW_S ? m.usedPercent : 0;
        mine[key] = { usedPercent: round1(base + delta), resetsAt: now.resetsAt };
      }
      totals[key] = { usedPercent: now.usedPercent, resetsAt: now.resetsAt };
      changed = true;
    }
    // Windows no budget is set on (Fable weekly): kept as the subscription's own figure, charged to nobody.
    for (const [key, now] of Object.entries(w)) {
      if ((BUDGET_WINDOWS as readonly string[]).includes(key) || key === '__proto__') continue;
      const prev = totals[key];
      if (prev !== undefined && now.resetsAt < prev.resetsAt - SAME_WINDOW_S) continue;
      totals[key] = { usedPercent: now.usedPercent, resetsAt: now.resetsAt };
      changed = true;
    }
    if (changed) {
      this.state.readAt[pool] = at;
      this.save();
    }
  }

  /** Points of `pool`'s window `who` used in the current window (0 once it reset). */
  used(pool: BudgetPool, who: string, key: BudgetWindow, at: number = nowS()): Reading | null {
    if (this.shared) this.load();
    const m = this.state.people[pool]?.[who]?.[key];
    return m !== undefined && m.resetsAt > at ? m : null;
  }

  /** The subscription's own reading, while its window lasts. */
  total(pool: BudgetPool, key: string, at: number = nowS()): Reading | null {
    if (this.shared) this.load();
    const t = this.state.totals[pool]?.[key];
    return t !== undefined && t.resetsAt > at ? t : null;
  }

  /** Unix ms of `pool`'s last reading, or null when it was never read. */
  readAt(pool: BudgetPool): number | null {
    if (this.shared) this.load();
    return this.state.readAt[pool] ?? null;
  }

  /** Windows the subscription reports beyond the two budget ones (Fable weekly), while they last. */
  extras(pool: BudgetPool, at: number = nowS()): Windows {
    const out: Windows = {};
    for (const key of Object.keys(this.state.totals[pool] ?? {})) {
      if ((BUDGET_WINDOWS as readonly string[]).includes(key)) continue;
      const t = this.total(pool, key, at);
      if (t !== null) out[key] = t;
    }
    return out;
  }

  /** Everything current, for the owner's overview: totals and each person's points. */
  snapshot(at: number = nowS()): Record<string, { total: Windows; people: Record<string, Windows> }> {
    if (this.shared) this.load();
    const out: Record<string, { total: Windows; people: Record<string, Windows> }> = {};
    for (const pool of ['claude', 'codex', 'kimi', 'gemini'] as const) {
      const total: Windows = { ...this.extras(pool, at) };
      const people: Record<string, Windows> = {};
      for (const key of BUDGET_WINDOWS) {
        const t = this.total(pool, key, at);
        if (t !== null) total[key] = t;
        for (const who of Object.keys(this.state.people[pool] ?? {})) {
          const u = this.used(pool, who, key, at);
          if (u !== null) (people[who] ??= {})[key] = u;
        }
      }
      out[pool] = { total, people };
    }
    return out;
  }

  private save(): void {
    const file = this.file;
    if (file === null) return;
    try {
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state));
      renameSync(tmp, file);
    } catch (e) {
      // Kept in memory either way; only a restart would forget it.
      this.log(`hub: the budget ledger could not be saved to ${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

const budgetOf = (p: HubPolicy, key: BudgetWindow): number | null => (key === 'five_hour' ? p.budget5hPct : p.budgetWeekPct);
const when = (resetsAt: number): string => new Date(resetsAt * 1000).toISOString().replace(/:\d\d\.\d{3}Z$/, ' UTC').replace('T', ' ');

export type BudgetDecision = { readonly ok: true; readonly warning?: string } | { readonly ok: false; readonly error: string };

/**
 * May this person START one more run/call on `pool` now? Their own budget per
 * window, and -- for anyone but the owner -- the owner's reserve. Pure but for
 * the ledger read, so the hub and the tests judge alike.
 */
export function decideBudget(p: HubPolicy, ledger: BudgetLedger, pool: BudgetPool | null, at: number = nowS()): BudgetDecision {
  if (pool === null) return { ok: true };
  const name = POOL_NAMES[pool];
  const warnings: string[] = [];
  for (const key of BUDGET_WINDOWS) {
    const budget = budgetOf(p, key);
    if (budget !== null) {
      const u = ledger.used(pool, p.userId, key, at);
      const used = u?.usedPercent ?? 0;
      const renews = u ?? ledger.total(pool, key, at);
      if (used >= budget) {
        return {
          ok: false,
          error: `you used your ${WINDOW_NAMES[key]} share of ${name} on the server (${budget}% of the subscription)${renews !== null ? `; it renews ${when(renews.resetsAt)}` : ''} -- or sign in to your own account in Settings → Accounts`,
        };
      }
      if (used >= budget * BUDGET_WARN_AT) warnings.push(`${Math.round((used / budget) * 100)}% of your ${WINDOW_NAMES[key]} ${name} share is used`);
    }
    const reserve = p.reservePct;
    if (reserve !== null && p.role !== 'owner') {
      const t = ledger.total(pool, key, at);
      const open = 100 - reserve;
      if (t !== null && t.usedPercent >= open) {
        return { ok: false, error: `the rest of the ${WINDOW_NAMES[key]} ${name} limit is kept for the team owner; it renews ${when(t.resetsAt)} -- or sign in to your own account in Settings → Accounts` };
      }
      if (t !== null && t.usedPercent >= open * BUDGET_WARN_AT) warnings.push(`the ${WINDOW_NAMES[key]} ${name} limit is close to the part kept for the team owner`);
    }
  }
  return warnings.length > 0 ? { ok: true, warning: warnings.join('; ') } : { ok: true };
}

/**
 * A member's windows: how much of THEIR share is used (0..100) where they have
 * a budget; where they have none, the subscription's own percent -- the same
 * figure the owner sees (owner, 2026-12-01: "on bi morao da vidi kao što ja
 * vidim"). Percents only: no token or sign-in ever leaves the hub here.
 */
export function shareWindows(p: HubPolicy, ledger: BudgetLedger, pool: BudgetPool, at: number = nowS()): Windows {
  // No budget is ever set on these (Fable weekly): the subscription's own figure, as for a member without one.
  const out: Windows = { ...ledger.extras(pool, at) };
  for (const key of BUDGET_WINDOWS) {
    const budget = budgetOf(p, key);
    if (budget === null) {
      const t = ledger.total(pool, key, at);
      if (t !== null) out[key] = { usedPercent: t.usedPercent, resetsAt: t.resetsAt };
      continue;
    }
    const u = ledger.used(pool, p.userId, key, at);
    const resets = u ?? ledger.total(pool, key, at);
    if (resets === null) continue;
    out[key] = { usedPercent: Math.min(100, round1(((u?.usedPercent ?? 0) / budget) * 100)), resetsAt: resets.resetsAt };
  }
  return out;
}

/** A member's share as a Claude rate_limit_event line: what their Subscription block reads (plan-usage.ts parseClaudeEvents). `readAt`: when the hub read it (plan-usage refreshClaudeHub). */
export function claudeShareEvent(w: Windows, readAt?: number | null): string {
  const unifiedWindows: Record<string, { utilization: number; resetsAt: number }> = {};
  for (const [key, r] of Object.entries(w)) unifiedWindows[key] = { utilization: r.usedPercent / 100, resetsAt: r.resetsAt };
  return JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows }, ...(typeof readAt === 'number' ? { readAt } : {}) });
}

/** A member's share in Codex's account/rateLimits/read shape (plan-usage.ts parseCodexRateLimits), or null without a budget. */
export function codexShareText(w: Windows, readAt?: number | null): string | null {
  const slot = (key: BudgetWindow, mins: number) => (w[key] === undefined ? null : { usedPercent: w[key].usedPercent, windowDurationMins: mins, resetsAt: w[key].resetsAt });
  const primary = slot('five_hour', 300);
  const secondary = slot('seven_day', 10080);
  return primary === null && secondary === null ? null : JSON.stringify({ rateLimits: { primary, secondary }, ...(typeof readAt === 'number' ? { readAt } : {}) });
}
