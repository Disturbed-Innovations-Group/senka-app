/**
 * How much of each subscription's plan limit is used: the 5-hour window and
 * the weekly one -- the numbers Claude Code and Codex show in their own UIs.
 *
 * Where the numbers come from, and why neither opens a credential file:
 *
 *   - Claude: every `claude -p --output-format stream-json` run emits a
 *     `rate_limit_event` whose `unifiedWindows` carry `utilization` (0..1) and
 *     `resetsAt` for `five_hour` and `seven_day` (measured 2026-10-10). Senka
 *     already reads that stream, so the last event seen IS the reading. It is
 *     only as fresh as the last Claude run, and says so (`seenAt`).
 *   - Codex: its rollout files under ~/.codex/sessions carry `token_count`
 *     events with `rate_limits.primary` (300 min) and `.secondary` (10080 min):
 *     `used_percent`, `resets_at`. Only the tail of the newest file is read, and
 *     only the numbers are kept. That is the fallback: the live figure is
 *     Codex's own `account/rateLimits/read` (refreshCodex), because Senka's
 *     runs are --ephemeral and write no rollout.
 *   - Gemini (Google AI Pro, through agy): `agy -p /usage` prints the remaining
 *     share of the 5-hour and weekly window (parseAgyUsage). agy reads its own
 *     sign-in; Senka sees only the printed lines, never the OAuth token.
 *
 * A window whose reset time has passed is reported as `expired`, not as the
 * old percentage: the limit has rolled over and the real figure is unknown
 * until the next run -- showing 90% for a window that reset hours ago is the
 * kind of figure that makes someone stop working for nothing.
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync, fstatSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface UsageWindow {
  /** `five_hour`, `seven_day`, ... */
  readonly key: string;
  readonly label: string;
  /** 0..100 */
  readonly usedPercent: number;
  /** Unix seconds when the window resets. */
  readonly resetsAt: number;
  /** True when `resetsAt` has passed: the percentage no longer applies. */
  readonly expired: boolean;
}

export interface PlanUsageRow {
  readonly provider: string;
  readonly label: string;
  readonly windows: readonly UsageWindow[];
  /** Unix ms of the reading; 0 when there is none. */
  readonly seenAt: number;
  /** Why `windows` is empty, in a few words; absent when there is a reading. */
  readonly note?: string;
  /** A figure the team's server read longer ago than it reads (HUB_STALE_MS): kept, but shown as old. */
  readonly stale?: true;
}

/** The team's server reads every 15 min (hub.ts HUB_USAGE_POLL_MS), Claude every 30: older than this, a read failed. */
export const HUB_STALE_MS = 45 * 60_000;

/** `readAt` the hub put beside a figure (hub.ts claudeShareEvent / codexShareText): when IT read it. */
function hubReadAt(text: string): number | null {
  try {
    const v = (JSON.parse(text) as { readAt?: unknown }).readAt;
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}

/** A reading the team's server made, and when it made it (hub-client.ts hubKimiLimits / hubGeminiLimits). */
export interface HubWindows {
  readonly windows: Record<string, StoredWindow>;
  readonly readAt: number | null;
  /** The hub's reason its last read failed (hub.ts agyUsageWhy). */
  readonly why?: string;
}

// `seven_day_overage_included` arrives only on a Fable run (measured 2026-10-11:
// `claude -p --model fable` carries it, `--model haiku` does not).
const LABELS: Readonly<Record<string, string>> = {
  five_hour: '5 hours',
  seven_day: 'Weekly',
  // Owner, 2026-10-11: "to je fable slajder ... treba da piše fable weekly".
  // Read once as "label weekly" and shown as plain "Weekly" -- which put two
  // bars named "Weekly" with different numbers in one card, with no way to
  // tell them apart. The measurement above says whose limit it is.
  seven_day_overage_included: 'Fable weekly',
  seven_day_opus: 'Opus weekly',
  seven_day_sonnet: 'Sonnet weekly',
};

interface StoredWindow {
  readonly usedPercent: number;
  readonly resetsAt: number;
}
interface Stored {
  readonly seenAt: number;
  readonly windows: Readonly<Record<string, StoredWindow>>;
  /** Read by the team's server, `seenAt` its time: may be shown as stale. */
  readonly hub?: true;
}

function pct(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

/** Windows out of the last rate_limit_event in a Claude stream; null when there is none. */
export function parseClaudeEvents(stdout: string): Record<string, StoredWindow> | null {
  if (!stdout.includes('"rate_limit_event"')) return null;
  let found: Record<string, StoredWindow> | null = null;
  for (const line of stdout.split('\n')) {
    if (!line.includes('"rate_limit_event"')) continue;
    let e: { type?: string; rate_limit_info?: { unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown }> } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    if (e.type !== 'rate_limit_event') continue;
    const out: Record<string, StoredWindow> = {};
    for (const [key, w] of Object.entries(e.rate_limit_info?.unifiedWindows ?? {})) {
      const u = pct(w?.utilization);
      const r = pct(w?.resetsAt);
      if (u !== null && r !== null && key !== '__proto__') out[key] = { usedPercent: Math.min(100, Math.round(u * 1000) / 10), resetsAt: r };
    }
    // A later event can name only one window; keep what an earlier one said about the others.
    found = { ...(found ?? {}), ...out };
  }
  return found !== null && Object.keys(found).length > 0 ? found : null;
}

/** Windows out of a Codex rollout's text: the LAST rate_limits object. */
export function parseCodexRollout(text: string): Record<string, StoredWindow> | null {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"rate_limits"')) continue;
    let e: { payload?: { rate_limits?: Record<string, { used_percent?: unknown; resets_at?: unknown; window_minutes?: unknown } | null> } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue; // a line cut by the tail window
    }
    const rl = e.payload?.rate_limits;
    if (rl === undefined || rl === null) continue;
    const out: Record<string, StoredWindow> = {};
    for (const slot of ['primary', 'secondary'] as const) {
      const w = rl[slot];
      const u = pct(w?.used_percent);
      const r = pct(w?.resets_at);
      const mins = pct(w?.window_minutes);
      if (u === null || r === null) continue;
      // Named by length, not by slot: the primary is the 5 h window today, not by contract.
      const key = mins !== null && mins >= 6 * 24 * 60 ? 'seven_day' : 'five_hour';
      out[key] = { usedPercent: Math.min(100, u), resetsAt: r };
    }
    if (Object.keys(out).length > 0) return out;
  }
  return null;
}

/**
 * Windows out of Codex's own `account/rateLimits/read` answer (codex
 * app-server, measured 2026-10-21 on 0.153.4): `rateLimits.primary` /
 * `.secondary`, each `{ usedPercent, windowDurationMins, resetsAt }`. A live
 * read: `codex exec --json` carries no limits on stdout, and Senka's own runs
 * are --ephemeral, so the rollouts alone showed a reading three days old.
 */
export function parseCodexRateLimits(json: string): Record<string, StoredWindow> | null {
  let rl: Record<string, { usedPercent?: unknown; resetsAt?: unknown; windowDurationMins?: unknown } | null> | undefined;
  try {
    rl = (JSON.parse(json) as { rateLimits?: typeof rl } | null)?.rateLimits ?? undefined;
  } catch {
    return null;
  }
  if (rl === undefined || rl === null || typeof rl !== 'object') return null;
  const out: Record<string, StoredWindow> = {};
  for (const slot of ['primary', 'secondary'] as const) {
    const w = rl[slot];
    const u = pct(w?.usedPercent);
    const r = pct(w?.resetsAt);
    const mins = pct(w?.windowDurationMins);
    if (u === null || r === null) continue;
    out[mins !== null && mins >= 6 * 24 * 60 ? 'seven_day' : 'five_hour'] = { usedPercent: Math.min(100, u), resetsAt: r };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** How many rollout files, newest first, are read before Codex is said to have no reading. */
const CODEX_ROLLOUT_LOOKBACK = 40;
/** How many rollout files, newest by NAME, are stat'ed to find the newest by WRITE time. */
const CODEX_ROLLOUT_SCAN = 400;

/**
 * The newest Codex reading under a Codex home: the rollouts ordered by when
 * they were last WRITTEN, newest first, and the first one whose rate_limits
 * carry real windows.
 *
 * By write time, not by name: a resumed Codex session appends to its ORIGINAL
 * rollout, under the day it started (sessions/YYYY/MM/DD/rollout-*.jsonl), so
 * the newest name is not the newest reading (gpt's verification, 2026-10-16).
 * Only the last SCAN names are stat'ed: a session resumed after more than that
 * many newer ones is not seen -- that is the bound.
 *
 * "Holds the word rate_limits" is NOT a reading (measured 2026-10-16): a run on
 * a model without a personal limit writes `"rate_limits":{"limit_id":"premium",
 * "primary":null,"secondary":null}`. The old walk took that file as the newest
 * reading, parsed nothing out of it, and the whole OpenAI card vanished until
 * the next metered run -- the day before held 61% for the same plan.
 */
type CodexReading = { windows: Record<string, StoredWindow>; mtimeMs: number } | null;
/**
 * The last walk, keyed by the most recently WRITTEN rollout's path, size and
 * mtime: nothing new written within the scan, nothing re-read. It also
 * expires, so a missed change never outlives CODEX_MEMO_MS.
 */
interface CodexMemo { key: string; value: CodexReading; at: number }
const CODEX_MEMO_MS = 5 * 60_000;

function codexReading(codexHome: string, memo?: { last: CodexMemo | null }): CodexReading {
  const root = join(codexHome, 'sessions');
  if (!existsSync(root)) return null;
  // Folders only on the way down: a stray file beside YYYY must not end the walk.
  const dirs = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort().reverse();
  function* rollouts(): Generator<string> {
    for (const y of dirs(root))
      for (const m of dirs(join(root, y)))
        for (const d of dirs(join(root, y, m)))
          for (const f of readdirSync(join(root, y, m, d)).filter((n) => n.endsWith('.jsonl')).sort().reverse()) yield join(root, y, m, d, f);
  }
  const now = Date.now();
  try {
    const found: { path: string; size: number; mtimeMs: number }[] = [];
    for (const p of rollouts()) {
      if (found.length >= CODEX_ROLLOUT_SCAN) break;
      const st = statSync(p);
      found.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
    }
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const top = found[0];
    if (top === undefined) return null;
    // The most recently written file unchanged since the last walk: so is the
    // answer. A resumed session's append moves IT to the top, changing the key.
    const key = `${top.path}|${top.size}|${top.mtimeMs}`;
    if (memo?.last?.key === key && now - memo.last.at < CODEX_MEMO_MS) return memo.last.value;
    for (const f of found.slice(0, CODEX_ROLLOUT_LOOKBACK)) {
      const t = tailOf(f.path, 256 * 1024);
      const w = t === null ? null : parseCodexRollout(t);
      if (w !== null) {
        const value = { windows: w, mtimeMs: f.mtimeMs };
        if (memo) memo.last = { key, value, at: now };
        return value;
      }
    }
    if (memo) memo.last = { key, value: null, at: now };
  } catch (e) {
    // A failed walk is not "no reading": the last good one stays (its age
    // shows on hover), and nothing is remembered from the failure.
    console.error(`plan-usage: codex rollouts not read: ${e instanceof Error ? e.message : String(e)}`);
    return memo?.last?.value ?? null;
  }
  return null;
}

function tailOf(path: string, bytes: number): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Windows out of Kimi For Coding's `GET /coding/v1/usages` (measured 2026-10-11):
 * `usages.limit_5h` / `usages.limit_7d`, each `{ used_ratio (0..1), reset_time (ISO) }`.
 */
export function parseKimiUsages(body: unknown): Record<string, StoredWindow> | null {
  const u = (body as { usages?: Record<string, { used_ratio?: unknown; reset_time?: unknown } | null> } | null)?.usages;
  if (u === undefined || u === null || typeof u !== 'object') return null;
  const out: Record<string, StoredWindow> = {};
  for (const [src, key] of [['limit_5h', 'five_hour'], ['limit_7d', 'seven_day']] as const) {
    const w = u[src];
    const ratio = pct(w?.used_ratio);
    const t = typeof w?.reset_time === 'string' ? Date.parse(w.reset_time) : NaN;
    if (ratio === null || !Number.isFinite(t)) continue;
    out[key] = { usedPercent: Math.min(100, Math.round(ratio * 1000) / 10), resetsAt: Math.floor(t / 1000) };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Windows out of what `agy -p /usage` prints (measured 2026-10-11, agy on the
 * Google AI Pro plan): one tab-separated line per window,
 *
 *   Gemini Models<TAB>Five Hour Limit Remaining<TAB>58%<TAB>2026-10-11T21:44:16Z
 *   Gemini Models<TAB>Weekly Limit Remaining<TAB>73%<TAB>2026-10-17T19:34:13Z
 *   Claude and GPT models<TAB>...
 *
 * The figure is what REMAINS, so the used share is 100 minus it. Only the
 * "Gemini Models" group is kept: the Claude/GPT pool inside Antigravity is a
 * different limit Senka does not spend, and putting it under "Google Gemini"
 * would show two pairs of bars with the same names and different numbers.
 */
export function parseAgyUsage(text: string): Record<string, StoredWindow> | null {
  const out: Record<string, StoredWindow> = {};
  for (const raw of text.split('\n')) {
    const cols = raw.trim().split('\t').map((c) => c.trim());
    if (cols.length < 4 || !/^gemini/i.test(cols[0]!)) continue;
    const key = /five\s*hour|5\s*h/i.test(cols[1]!) ? 'five_hour' : /week/i.test(cols[1]!) ? 'seven_day' : null;
    const m = /^(\d+(?:\.\d+)?)\s*%$/.exec(cols[2]!);
    const t = Date.parse(cols[3]!);
    if (key === null || m === null || !Number.isFinite(t)) continue;
    // Out of range is a changed format, not a full window: refused, never clamped
    // into a fresh-looking 0% used.
    const remaining = Number(m[1]);
    if (!(remaining >= 0 && remaining <= 100)) continue;
    out[key] = { usedPercent: Math.round((100 - remaining) * 10) / 10, resetsAt: Math.floor(t / 1000) };
  }
  // Both or nothing: one window alone would replace a full reading with a card
  // that silently lost a bar while saying it was fresh.
  return out['five_hour'] !== undefined && out['seven_day'] !== undefined ? out : null;
}

const KIMI_USAGES_URL = 'https://api.kimi.com/coding/v1/usages';
const KIMI_REFRESH_MS = 55_000;
const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';

/** What DeepSeek's account holds: it is paid per token from a balance, so this is its "limit". */
export interface DeepSeekBalance {
  /** DeepSeek's own word on whether the balance covers a call. */
  readonly available: boolean;
  readonly currency: string;
  readonly total: number;
  readonly seenAt: number;
  readonly stale?: true;
}

/** `GET /user/balance` (api-docs.deepseek.com, 2026-12-22): { is_available, balance_infos: [{ currency, total_balance }] }. Null for any other shape. */
export function parseDeepSeekBalance(body: unknown, now: number): DeepSeekBalance | null {
  const b = body as { is_available?: unknown; balance_infos?: unknown } | null;
  if (b === null || typeof b !== 'object' || typeof b.is_available !== 'boolean') return null;
  const first = (Array.isArray(b.balance_infos) ? b.balance_infos : [])[0] as { currency?: unknown; total_balance?: unknown } | undefined;
  if (typeof first?.currency !== 'string' || first.currency === '' ||
      (typeof first.total_balance !== 'string' && typeof first.total_balance !== 'number') ||
      (typeof first.total_balance === 'string' && first.total_balance.trim() === '')) return null;
  const total = Number(first.total_balance);
  if (!Number.isFinite(total)) return null;
  return { available: b.is_available, currency: first.currency, total, seenAt: now };
}
// agy is a process start (~4 s measured), not an HTTP call: asked less often.
const GEMINI_REFRESH_MS = 120_000;
// codex app-server answered in ~0.8 s (measured 2026-10-21).
const CODEX_REFRESH_MS = 60_000;

export class PlanUsage {
  private claude: Stored | null = null;
  private kimi: Stored | null = null;
  private kimiAt = 0;
  private gemini: Stored | null = null;
  private geminiAt = 0;
  private codexLive: Stored | null = null;
  private codexAt = 0;
  private claudeHubAt = 0;
  /** Why Kimi / Gemini have no reading, shown on their row while they have none. */
  private kimiNote = 'not asked yet';
  private geminiNote = 'not asked yet';
  private file: string | null = null;
  private readonly codexHome: string;
  private readonly codexMemo: { last: CodexMemo | null } = { last: null };

  constructor(codexHome: string = process.env['CODEX_HOME'] ?? join(homedir(), '.codex')) {
    this.codexHome = codexHome;
  }

  /** Keep the last readings across restarts, so no row is blank while the first new read is pending. Numbers only. */
  load(file: string): void {
    this.file = file;
    try {
      const j = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Stored | null | undefined>;
      const ok = (c: Stored | null | undefined): Stored | null => (c != null && typeof c.seenAt === 'number' && c.windows !== null && typeof c.windows === 'object' ? c : null);
      this.claude = ok(j['claude']);
      this.kimi = ok(j['kimi']);
      this.gemini = ok(j['gemini']);
      this.codexLive = ok(j['codex']);
    } catch {
      // Missing or unreadable: no reading yet, which is the truth.
    }
  }

  /** Feed a Claude stream; whatever rate_limit_event it holds becomes the reading. */
  noteClaudeStream(stdout: string, now: number = Date.now(), hub = false): void {
    const w = parseClaudeEvents(stdout);
    if (w === null) return;
    // An earlier window is kept only while it still runs: since 2026-10-30 a verified
    // Ultra plan has no 5-hour window, and a stale one must not stay on the card as "5h -".
    const kept = Object.entries(this.claude?.windows ?? {}).filter(([, x]) => x.resetsAt * 1000 > now);
    this.claude = { seenAt: now, windows: { ...Object.fromEntries(kept), ...w }, ...(hub ? { hub } : {}) };
    this.save();
  }

  /**
   * Where Claude runs on the team's hub, ask the hub for its reading (hub.ts
   * /hub/claude-limits), so a member's row has numbers before their first run.
   * `run` returns a rate_limit_event line, or null (no hub / no reading yet).
   */
  async refreshClaudeHub(run: () => Promise<string | null>, now: number = Date.now()): Promise<void> {
    const age = now - this.claudeHubAt;
    if (age >= 0 && age < CODEX_REFRESH_MS) return;
    this.claudeHubAt = now;
    try {
      const line = await run();
      if (line === null) {
        this.claudeHubAt = 0;
        return;
      }
      const at = hubReadAt(line);
      this.noteClaudeStream(line, at ?? now, at !== null);
    } catch (e) {
      console.error(`plan-usage: the hub's Claude limits not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private save(): void {
    const file = this.file;
    if (file === null) return;
    const tmp = `${file}.${process.pid}.tmp`;
    void mkdir(dirname(file), { recursive: true })
      .then(() => writeFile(tmp, JSON.stringify({ claude: this.claude, kimi: this.kimi, gemini: this.gemini, codex: this.codexLive })))
      .then(() => rename(tmp, file))
      .catch((e: unknown) => console.error(`plan-usage: could not save ${file}: ${e instanceof Error ? e.message : String(e)}`));
  }

  private deepseek: DeepSeekBalance | null = null;
  private deepseekAt = 0;
  /** The last balance read, or null before the first (and without a key). */
  get deepseekBalance(): DeepSeekBalance | null {
    return this.deepseek;
  }

  /** Ask DeepSeek what the account holds; throttled like Kimi, and a failed read keeps the last good one. The key is only sent as a header. */
  async refreshDeepSeek(key: string | null, fetchFn: typeof fetch = fetch, now: number = Date.now()): Promise<void> {
    if (key === null || key === '' || now - this.deepseekAt < KIMI_REFRESH_MS) return;
    this.deepseekAt = now;
    try {
      const res = await fetchFn(DEEPSEEK_BALANCE_URL, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const b = parseDeepSeekBalance(await res.json(), now);
      if (b === null) throw new Error('unrecognised balance shape');
      this.deepseek = b;
    } catch (e) {
      if (this.deepseek !== null) this.deepseek = { ...this.deepseek, stale: true };
      console.error(`plan-usage: deepseek balance not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Ask Kimi how full its windows are. Unlike Claude and Codex this is a live
   * read, so it is throttled; a failed read keeps the last good one (its age
   * shows) rather than blanking the bar. The key is only sent as a header.
   */
  async refreshKimi(key: string | null, fetchFn: typeof fetch = fetch, now: number = Date.now()): Promise<void> {
    if (key === null || key === '') {
      this.kimiNote = 'no Kimi key on this machine';
      return;
    }
    if (now - this.kimiAt < KIMI_REFRESH_MS) return;
    this.kimiAt = now;
    try {
      const res = await fetchFn(KIMI_USAGES_URL, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const w = parseKimiUsages(await res.json());
      if (w === null) throw new Error('unrecognised usages shape');
      this.kimi = { seenAt: now, windows: w };
      this.save();
    } catch (e) {
      this.kimiNote = 'last read failed';
      console.error(`plan-usage: kimi usages not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** No Kimi key here but a team hub: Kimi calls go through it, so its reading comes from there (hub.ts /hub/kimi-limits). */
  async refreshKimiHub(run: () => Promise<HubWindows | null>, now: number = Date.now()): Promise<void> {
    if (now - this.kimiAt < KIMI_REFRESH_MS) return;
    this.kimiAt = now;
    try {
      const w = await run();
      if (w === null) {
        this.kimiNote = "the team's server has not read Kimi yet (it reads it every 15 minutes)";
        return;
      }
      this.kimi = { seenAt: w.readAt ?? now, windows: w.windows, hub: true };
      this.save();
    } catch (e) {
      this.kimiNote = "the team's server did not answer for Kimi";
      console.error(`plan-usage: the hub's Kimi limits not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** No usable agy here but a team hub: Gemini runs on it (agyRunsOnHub), so its reading comes from there (hub.ts /hub/gemini-limits). */
  async refreshGeminiHub(run: () => Promise<HubWindows | null>, now: number = Date.now()): Promise<void> {
    const age = now - this.geminiAt;
    if (age >= 0 && age < GEMINI_REFRESH_MS) return;
    this.geminiAt = now;
    try {
      const w = await run();
      if (w === null || Object.keys(w.windows).length === 0) {
        this.geminiNote = w?.why ?? "the team's server has not read Gemini yet (it reads it every 15 minutes)";
        this.geminiAt = 0;
        return;
      }
      this.gemini = { seenAt: w.readAt ?? now, windows: w.windows, hub: true };
      this.save();
    } catch (e) {
      this.geminiNote = "the team's server did not answer for Gemini";
      console.error(`plan-usage: the hub's Gemini limits not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Ask agy (Antigravity, the Google AI Pro sign-in) how full its Gemini
   * windows are. `run` returns what `agy -p /usage` printed, or null when agy
   * is not there; it is passed in so this file never starts a process or
   * touches agy's OAuth token itself. Throttled like Kimi; a failed read
   * keeps the last good one, whose age shows.
   */
  async refreshGemini(run: () => Promise<string | null>, now: number = Date.now()): Promise<void> {
    // A clock set back reads as a negative age: asked again, not throttled until time catches up.
    const age = now - this.geminiAt;
    if (age >= 0 && age < GEMINI_REFRESH_MS) return;
    this.geminiAt = now;
    try {
      const text = await run();
      if (text === null) {
        // agy not installed, or its first check not back yet after a restart:
        // the card says so -- and asking again costs nothing, so the next
        // poll asks rather than waiting out the throttle.
        this.geminiNote = 'agy not found or not checked yet (Senka just started?)';
        this.geminiAt = 0;
        return;
      }
      const w = parseAgyUsage(text);
      if (w === null) throw new Error(`unrecognised /usage output: ${JSON.stringify(text.slice(0, 160))}`);
      this.gemini = { seenAt: now, windows: w };
      this.save();
    } catch (e) {
      this.geminiNote = 'last read failed';
      console.error(`plan-usage: gemini usage not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Ask Codex itself (`account/rateLimits/read`) how full its windows are.
   * `run` returns that answer's JSON, or null when there is no local codex;
   * Codex reads its own sign-in, this file never does. Throttled; a failed
   * read keeps the last good one, and the rollouts stay the fallback.
   */
  async refreshCodex(run: () => Promise<string | null>, now: number = Date.now()): Promise<void> {
    const age = now - this.codexAt;
    if (age >= 0 && age < CODEX_REFRESH_MS) return;
    this.codexAt = now;
    try {
      const json = await run();
      if (json === null) {
        // No local codex (or its check not back yet after a restart): ask again next poll.
        this.codexAt = 0;
        return;
      }
      const w = parseCodexRateLimits(json);
      if (w === null) throw new Error(`unrecognised rateLimits answer: ${JSON.stringify(json.slice(0, 160))}`);
      const at = hubReadAt(json);
      this.codexLive = at === null ? { seenAt: now, windows: w } : { seenAt: at, windows: w, hub: true };
      this.save();
    } catch (e) {
      console.error(`plan-usage: codex rate limits not read: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Always the same four rows, in the same order (owner, 2026-10-16: "four
   * lines for four models"). A subscription with no reading keeps its row,
   * with no windows and a `note` saying why -- a card that comes and goes with
   * the data reads as "that plan is gone", which is how OpenAI went missing.
   */
  snapshot(now: number = Date.now()): { rows: PlanUsageRow[] } {
    const rows: PlanUsageRow[] = [];
    const shape = (provider: string, label: string, s: Stored | null, why: string): void => {
      const windows = Object.entries(s?.windows ?? {})
        .map(([key, w]) => ({ key, label: LABELS[key] ?? key, usedPercent: w.usedPercent, resetsAt: w.resetsAt, expired: w.resetsAt * 1000 <= now }))
        .sort((a, b) => a.resetsAt - b.resetsAt);
      if (s !== null && windows.length > 0) rows.push({ provider, label, windows, seenAt: s.seenAt, ...(s.hub === true && now - s.seenAt > HUB_STALE_MS ? { stale: true as const } : {}) });
      else rows.push({ provider, label, windows: [], seenAt: 0, note: why });
    };
    // Order: Claude, Kimi, OpenAI, Gemini (owner, 2026-10-25).
    shape('claude', 'Anthropic Claude Code', this.claude, 'no Claude run seen yet');
    shape('kimi', 'Kimi', this.kimi, this.kimiNote);
    const cx = codexReading(this.codexHome, this.codexMemo);
    const fromRollout = cx === null ? null : { seenAt: cx.mtimeMs, windows: cx.windows };
    // The fresher of the two: the live read, unless a rollout was written after it.
    const live = this.codexLive;
    shape(
      'codex',
      'OpenAI Codex',
      live !== null && (fromRollout === null || live.seenAt >= fromRollout.seenAt) ? live : fromRollout,
      existsSync(join(this.codexHome, 'sessions')) ? 'no limit in its recent runs' : 'Codex has not run on this machine',
    );
    shape('gemini', 'Google Gemini', this.gemini, this.geminiNote);
    return { rows };
  }
}

/** The one in this process; the daemon points it at a file and serves it. */
export const planUsage = new PlanUsage();
