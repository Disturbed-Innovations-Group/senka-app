/**
 * A scheduler for Senka. Until now there was none, on purpose (see plan.ts's
 * own note: "Deliberately not a scheduler" -- that module tracks steps WITHIN
 * a turn, and never starts one on its own). The owner asked for the other
 * half: "every morning at 8 review TODO", "every Friday make a changelog
 * cut", "in 2 hours check the build" -- work that starts with nobody asking.
 *
 * Two halves, kept apart on purpose:
 *
 *   - This file: PURE spec parsing (`nextRun`) and PERSISTENCE (`Schedules`).
 *     No timer, no HTTP, no session. Testable without a clock or a daemon.
 *   - daemon.ts: the tick that reads this file's due list and actually fires
 *     a turn, because firing means creating a session and calling the same
 *     `send()` every other turn goes through -- logic this file must not
 *     duplicate.
 *
 * Claim-before-fire is the one safety property worth naming up front: a
 * schedule's `lastRunAt`/`nextRunAt` are persisted BEFORE the turn starts, not
 * after it ends. A crash mid-turn then does not double-fire on restart -- the
 * claim already moved `nextRunAt` forward, so a missed tick while the daemon
 * was down fires exactly ONCE when it comes back, not once per tick that was
 * skipped.
 */

import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { randomUUID, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { watchTargetError } from './schedule-watch.ts';
import { validateSkillName } from './skills.ts';
import { redactSecretsOnly } from './share-redact.ts';

// --------------------------------------------------------------- spec

export type Spec =
  | { readonly kind: 'cron'; readonly min: CronField; readonly hour: CronField; readonly dom: CronField; readonly mon: CronField; readonly dow: CronField; readonly raw: string }
  | { readonly kind: 'every'; readonly ms: number; readonly raw: string }
  | { readonly kind: 'at'; readonly at: number; readonly raw: string; readonly oneShot: true }
  | { readonly kind: 'in'; readonly ms: number; readonly raw: string; readonly oneShot: true };

/** One cron field: any ("*"), a list ("1,15"), a range ("1-5"), or a stepped range (e.g. "1-10" stepped by 2). Minutes/hours/day-of-month/month/day-of-week each parse the same way. */
export type CronField = { readonly any: true } | { readonly values: ReadonlySet<number> };

export class SpecError extends Error {}

function parseField(raw: string, min: number, max: number, name: string): CronField {
  if (raw === '*') return { any: true };

  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const stepMatch = /^(\*|\d+-\d+|\d+)(?:\/(\d+))?$/.exec(part.trim());
    if (stepMatch === null) throw new SpecError(`bad ${name} field "${part}" in cron spec`);
    const [, base, stepRaw] = stepMatch;
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    if (step <= 0) throw new SpecError(`step must be positive in "${part}"`);

    let lo: number;
    let hi: number;
    if (base === '*') {
      lo = min;
      hi = max;
    } else if (base!.includes('-')) {
      const [a, b] = base!.split('-').map(Number);
      lo = a!;
      hi = b!;
      if (lo > hi) throw new SpecError(`range "${base}" is backwards in ${name} field`);
    } else {
      lo = hi = Number(base);
    }
    if (lo < min || hi > max) throw new SpecError(`${name} field "${part}" out of range ${min}-${max}`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  if (values.size === 0) throw new SpecError(`${name} field "${raw}" matched nothing`);
  return { values };
}

function fieldMatches(f: CronField, v: number): boolean {
  return 'any' in f ? true : f.values.has(v);
}

const DURATION = /^(\d+)\s*(m|h)$/i;

/**
 * Parse a schedule spec, as the owner would type it: a 5-field cron line
 * (`min hour dom mon dow`), `every <n>m|h`, `at <ISO time>`, or `in <n>m|h`.
 * `from` anchors a relative `in`/`at` at parse time so the persisted spec
 * survives being re-parsed identically on every reload (`in 2h` parsed twice
 * an hour apart must not mean two different times -- so `in`/`at` are
 * normalised to an absolute instant immediately and never reinterpreted).
 */
export function parseSpec(raw: string, from: Date = new Date()): Spec {
  const text = raw.trim();
  if (text === '') throw new SpecError('a schedule needs a spec');

  const everyMatch = /^every\s+(\d+)\s*(m|h)$/i.exec(text);
  if (everyMatch !== null) {
    const n = Number(everyMatch[1]);
    if (n <= 0) throw new SpecError('every needs a positive number');
    const ms = n * (everyMatch[2]!.toLowerCase() === 'h' ? 3_600_000 : 60_000);
    return { kind: 'every', ms, raw: text };
  }

  const inMatch = /^in\s+(\d+)\s*(m|h)$/i.exec(text);
  if (inMatch !== null) {
    const n = Number(inMatch[1]);
    if (n <= 0) throw new SpecError('in needs a positive number');
    const ms = n * (inMatch[2]!.toLowerCase() === 'h' ? 3_600_000 : 60_000);
    return { kind: 'in', ms, raw: text, oneShot: true };
  }

  const atMatch = /^at\s+(.+)$/i.exec(text);
  if (atMatch !== null) {
    const parsed = new Date(atMatch[1]!.trim());
    if (Number.isNaN(parsed.getTime())) throw new SpecError(`"${atMatch[1]}" is not a date/time "at" understands`);
    return { kind: 'at', at: parsed.getTime(), raw: text, oneShot: true };
  }

  // Cron: exactly five whitespace-separated fields.
  const fields = text.split(/\s+/);
  if (fields.length === 5) {
    const [minR, hourR, domR, monR, dowR] = fields as [string, string, string, string, string];
    return {
      kind: 'cron',
      min: parseField(minR, 0, 59, 'minute'),
      hour: parseField(hourR, 0, 23, 'hour'),
      dom: parseField(domR, 1, 31, 'day-of-month'),
      mon: parseField(monR, 1, 12, 'month'),
      dow: parseField(dowR, 0, 6, 'day-of-week (0=Sunday)'),
      raw: text,
    };
  }

  throw new SpecError(
    `"${raw}" is not a spec this understands. Use a 5-field cron ("0 8 * * *"), "every 2h", "at 2026-10-01T09:00", or "in 30m".`,
  );
}

/** So a caller can validate without needing DURATION exported. */
export function isDurationWord(word: string): boolean {
  return DURATION.test(word);
}

const MAX_CRON_SEARCH_MINUTES = 366 * 24 * 60;

/**
 * The next time (epoch ms, strictly AFTER `from`) this spec fires, in LOCAL
 * time -- the owner types "every morning at 8" meaning their own clock, not
 * UTC. A one-shot spec (`at`/`in`) whose time has already passed still
 * returns that past instant: the CALLER decides whether a past due time means
 * "fire now" (a tick) or "already run" (disabled) -- this function only
 * answers what the spec says, never guesses intent.
 */
export function nextRun(spec: Spec, from: Date = new Date()): Date {
  if (spec.kind === 'every') return new Date(from.getTime() + spec.ms);
  if (spec.kind === 'in') return new Date(from.getTime() + spec.ms);
  if (spec.kind === 'at') return new Date(spec.at);

  // Cron: walk forward minute by minute from the next whole minute after
  // `from`, checking all five fields against LOCAL calendar values. A linear
  // scan rather than a closed-form solve -- five independent fields with
  // steps and ranges have no simple next-value formula, and a year of
  // minutes (525,600) is well within budget for something that runs once a
  // tick, not once a millisecond.
  let t = new Date(from.getTime());
  t.setSeconds(0, 0);
  t = new Date(t.getTime() + 60_000);

  for (let i = 0; i < MAX_CRON_SEARCH_MINUTES; i++) {
    if (
      fieldMatches(spec.min, t.getMinutes()) &&
      fieldMatches(spec.hour, t.getHours()) &&
      fieldMatches(spec.dom, t.getDate()) &&
      fieldMatches(spec.mon, t.getMonth() + 1) &&
      fieldMatches(spec.dow, t.getDay())
    ) {
      return t;
    }
    t = new Date(t.getTime() + 60_000);
  }
  // Every field validated to have at least one legal value at parse time, so
  // this is unreachable in practice; thrown rather than returning a wrong
  // answer if a future change to parseField ever lets it happen.
  throw new SpecError(`no run time found for "${spec.raw}" within a year -- the spec may be contradictory (e.g. Feb 30)`);
}

// ------------------------------------------------------------ schedule

export type Outcome =
  | { readonly kind: 'done'; readonly report: string }
  | { readonly kind: 'needs-approval'; readonly reason: string }
  | { readonly kind: 'question'; readonly text: string }
  | { readonly kind: 'failed'; readonly error: string }
  | { readonly kind: 'skipped'; readonly why: string };

export interface Schedule {
  readonly id: string;
  readonly name: string;
  /** As typed, kept verbatim so editing shows the owner's own words back. */
  readonly spec: string;
  readonly prompt: string;
  /** The working directory a fired session opens in. */
  readonly repo: string;
  /** Pins a worker; absent lets the router choose, like an ordinary turn. */
  readonly provider?: string;
  readonly enabled: boolean;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly lastRunAt?: string;
  readonly nextRunAt: string;
  readonly lastSessionId?: string;
  readonly lastOutcome?: Outcome;
  /**
   * Set when this schedule was moved to the cloud (cloud-schedules.ts): the
   * cloud copy's id. While set, resuming it here is refused -- it would run in
   * both places. Cleared when the cloud copy is removed.
   */
  readonly cloudId?: string;
  /**
   * The cloud account (user id) that was signed in when it moved. The cloud
   * list only shows that account's rows, so under another sign-in "no copy
   * in the cloud" proves nothing: resume and release are refused until the
   * same account is back (TODO -273).
   */
  readonly cloudUserId?: string;
  /** A routine: the skill whose instructions every run follows (docs: rutina iz posla urađenog jednom). */
  readonly skill?: string;
  /** A routine's Playbook (folder, brief, form); it must pin `skill`. */
  readonly playbookId?: string;
  /** The Playbook form's values, filled once when the routine was made -- nobody fills a form at 8 a.m. */
  readonly params?: Readonly<Record<string, string>>;
  /** What the owner approved: content hashes. A run whose skill or Playbook hashes differ does not start. */
  readonly pin?: RoutinePin;
  /** Failed runs in a row; at MAX_FAIL_STREAK the schedule pauses itself. */
  readonly failStreak?: number;
  /** Why it paused itself, when it did. */
  readonly pausedReason?: 'failures' | 'changed';
  /** The last RUNS_KEPT runs, oldest first. */
  readonly runs?: readonly RunRecord[];
  /** When set, each due tick first takes a snapshot of this source and wakes a model only on a change (schedule-watch.ts). */
  readonly watch?: ScheduleWatch;
  /** The last snapshot seen; absent until the first tick writes it without waking anyone. Persisted, so a restart neither loses nor fakes a change. */
  readonly baseline?: WatchBaseline;
}

export type WatchKind = 'file' | 'url' | 'command';

export interface ScheduleWatch {
  readonly kind: WatchKind;
  /** A file path (relative to the repo or absolute), an http(s) address, or a read-only command line. */
  readonly target: string;
}

export interface WatchBaseline {
  /** sha256 of the WHOLE snapshot: a change past the stored sample still counts. */
  readonly hash: string;
  /** The start of the snapshot, for the prompt of the next change. */
  readonly sample: string;
  readonly at: string;
}

export interface RoutinePin {
  readonly skillSha: string;
  readonly playbookSha?: string;
}

export interface RunRecord {
  readonly at: string;
  readonly sessionId: string;
  readonly outcome: Outcome;
  /** Started by the owner's Test (run now), not by the clock. */
  readonly test?: true;
}

/** Over the cap: refused, never queued. */
export class ScheduleLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleLimitError';
  }
}

/** The owner's limits (2026-12-05): every run spends model usage nobody is watching. */
export const MIN_INTERVAL_MS = 15 * 60_000;
export const MAX_SCHEDULES = 20;
export const MAX_FIRES_PER_HOUR = 30;
export const MAX_FAIL_STREAK = 3;
export const RUNS_KEPT = 20;
const HOUR_MS = 3_600_000;

/** Resuming a schedule whose cloud copy still runs. */
export class MovedToCloudError extends Error {
  constructor(name: string, extra?: string) {
    super(`"${name}" runs in the cloud; remove it there first to run it on this PC (resuming here would run it in both places)${extra ? ` -- ${extra}` : ''}`);
    this.name = 'MovedToCloudError';
  }
}

/**
 * Resuming or releasing a schedule that was moved under a DIFFERENT cloud
 * account than the one signed in now. That account's rows are invisible to
 * this sign-in, so nothing here can tell whether the copy still runs.
 */
export class MovedUnderOtherAccountError extends MovedToCloudError {
  constructor(name: string) {
    super(name);
    this.name = 'MovedUnderOtherAccountError';
    this.message = `"${name}" was moved to the cloud under another cloud account, which this sign-in cannot see; sign in as that account to resume it here or to release the mark`;
  }
}

export interface NewSchedule {
  readonly name: string;
  readonly spec: string;
  readonly prompt: string;
  readonly repo: string;
  readonly provider?: string;
  readonly createdBy: string;
  readonly watch?: ScheduleWatch;
  readonly skill?: string;
  readonly playbookId?: string;
  /** Set by the daemon from the Playbook form, never taken from a request as-is. */
  readonly params?: Readonly<Record<string, string>>;
  /** Set by the daemon from the files on disk, never taken from a request. */
  readonly pin?: RoutinePin;
}

const MAX_NAME = 80;
const MAX_WATCH_TARGET = 1000;
const MAX_PROMPT = 4000;
/** An `at` this far in the past is still accepted: "at <now>" typed a few seconds late means "now", and fires on the next tick. */
const AT_PAST_GRACE_MS = 60_000;

/** Field checks shared by add/validate, so the HTTP route and the model tool refuse the same inputs the same way. */
export function validateNew(
  input: Partial<Record<keyof NewSchedule, unknown>>,
  now: Date = new Date(),
): { ok: true; value: NewSchedule } | { ok: false; error: string } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const spec = typeof input.spec === 'string' ? input.spec.trim() : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const repo = typeof input.repo === 'string' ? input.repo.trim() : '';
  const createdBy = typeof input.createdBy === 'string' ? input.createdBy : 'owner';
  const provider = typeof input.provider === 'string' && input.provider.trim() !== '' ? input.provider.trim() : undefined;

  if (name === '') return { ok: false, error: 'a name is needed' };
  if (name.length > MAX_NAME) return { ok: false, error: `name is too long (${MAX_NAME} max)` };
  if (prompt === '') return { ok: false, error: 'a prompt is needed -- what should the session be told to do?' };
  if (prompt.length > MAX_PROMPT) return { ok: false, error: `prompt is too long (${MAX_PROMPT} max)` };
  if (repo === '') return { ok: false, error: 'a repo (working directory) is needed' };
  if (redactSecretsOnly(prompt).redactedCount > 0) {
    return { ok: false, error: 'the prompt carries a secret value; name it by reference (e.g. the env variable name), never the value' };
  }
  let skill: string | undefined;
  if (typeof input.skill === 'string' && input.skill.trim() !== '') {
    const v = validateSkillName(input.skill);
    if (!v.ok) return { ok: false, error: v.error };
    skill = v.name;
  }
  const playbookId = typeof input.playbookId === 'string' && input.playbookId.trim() !== '' ? input.playbookId.trim() : undefined;
  if (playbookId !== undefined && skill === undefined) return { ok: false, error: 'a routine with a Playbook needs the skill that Playbook pins' };
  let parsed: Spec;
  try {
    parsed = parseSpec(spec, now);
  } catch (e) {
    return { ok: false, error: e instanceof SpecError ? e.message : String(e) };
  }
  if (parsed.kind === 'at') {
    // Checked here, at creation, and not in parseSpec: claim() re-parses the
    // spec when it fires, and a one-shot is by then legitimately in the past.
    // `new Date()` reads almost anything as SOME date -- "foo 1" is 2001 in
    // V8 -- so a year before this one is garbage, not an intent.
    const at = new Date(parsed.at);
    if (at.getFullYear() < now.getFullYear()) {
      return { ok: false, error: `"${spec}" reads as ${at.toISOString()} -- not a date "at" understands; use e.g. "at 2026-10-01T09:00"` };
    }
    if (parsed.at < now.getTime() - AT_PAST_GRACE_MS) {
      return { ok: false, error: `"${spec}" is in the past (${at.toISOString()}); a one-shot must be in the future` };
    }
  }
  let watch: ScheduleWatch | undefined;
  if (input.watch !== undefined && input.watch !== null) {
    const w = input.watch as Partial<Record<keyof ScheduleWatch, unknown>>;
    const kind = w.kind;
    const target = typeof w.target === 'string' ? w.target.trim() : '';
    if (kind !== 'file' && kind !== 'url' && kind !== 'command') return { ok: false, error: 'watch.kind must be "file", "url" or "command"' };
    if (target === '') return { ok: false, error: 'watch.target is needed: the file, the address or the command to check' };
    if (target.length > MAX_WATCH_TARGET) return { ok: false, error: `watch.target is too long (${MAX_WATCH_TARGET} max)` };
    // A one-shot would only ever write its baseline and never compare anything.
    if (parsed.kind === 'at' || parsed.kind === 'in') return { ok: false, error: 'a watch needs a repeating spec (cron or "every"), not a one-shot' };
    if (parsed.kind === 'every' && parsed.ms < 2 * 60_000) return { ok: false, error: 'a watch checks at most every 2 minutes ("every 2m" or more)' };
    const bad = watchTargetError({ kind, target });
    if (bad !== null) return { ok: false, error: bad };
    watch = { kind, target };
  }
  return {
    ok: true,
    value: {
      name, spec, prompt, repo, createdBy,
      ...(provider !== undefined ? { provider } : {}),
      ...(skill !== undefined ? { skill } : {}),
      ...(playbookId !== undefined ? { playbookId } : {}),
      ...(watch !== undefined ? { watch } : {}),
    },
  };
}

/**
 * Why this spec runs too often for the owner's 15-minute floor, or null.
 * A cron line is checked over a year of its own minutes (the same scan
 * nextRun does), so "0,5 8 * * *" or a crowd in one month is caught too.
 */
export function intervalError(spec: Spec, from: Date = new Date()): string | null {
  const msg = `"${spec.raw}" runs more often than every ${MIN_INTERVAL_MS / 60_000} minutes; widen it`;
  if (spec.kind === 'at' || spec.kind === 'in') return null;
  if (spec.kind === 'every') return spec.ms < MIN_INTERVAL_MS ? msg : null;
  const t = new Date(from.getTime());
  t.setSeconds(0, 0);
  let prev = -Infinity;
  for (let i = 0; i < MAX_CRON_SEARCH_MINUTES; i++) {
    if (
      fieldMatches(spec.min, t.getMinutes()) &&
      fieldMatches(spec.hour, t.getHours()) &&
      fieldMatches(spec.dom, t.getDate()) &&
      fieldMatches(spec.mon, t.getMonth() + 1) &&
      fieldMatches(spec.dow, t.getDay())
    ) {
      if (t.getTime() - prev < MIN_INTERVAL_MS) return msg;
      prev = t.getTime();
    }
    t.setTime(t.getTime() + 60_000);
  }
  return null;
}

/** Running again, or a throw that leaves it as it was. */
function resumed(s: Schedule, now: Date): Schedule {
  // Every path that resumes (the panel, the route, the model's tool) ends
  // here, so this is where a moved schedule is kept from running twice.
  if (s.cloudId !== undefined) throw new MovedToCloudError(s.name);
  // Re-anchored from now, not left at whatever went stale while paused --
  // otherwise a schedule paused for a week wakes up believing it missed a
  // week of runs.
  const spec = parseSpec(s.spec, now);
  const tooOften = s.watch === undefined ? intervalError(spec, now) : null;
  if (tooOften !== null) throw new ScheduleLimitError(tooOften);
  const { pausedReason: _why, ...rest } = s;
  return { ...rest, enabled: true, failStreak: 0, nextRunAt: nextRun(spec, now).toISOString() };
}

interface FileShape {
  readonly schedules: readonly Schedule[];
  /** When runs started in the last hour (MAX_FIRES_PER_HOUR); on disk so a restart does not reset it. */
  readonly fires?: readonly string[];
}

/**
 * Windows transiently refuses a rename onto an existing file (EPERM/EACCES/
 * EBUSY) when an indexer, antivirus or another handle brushes past it for a
 * moment -- measured live on this machine: the daemon's own `readAll` a few
 * calls earlier had a handle on this exact file. `owner-file.ts` hit the same
 * thing and retries with backoff; the same fix applies here rather than
 * inventing a second one.
 */
const LOCKED_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!LOCKED_CODES.has(code) || i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 50 * (i + 1)));
    }
  }
}

/**
 * Persisted schedules, one file per daemon: `<stateDir>/schedules.json`.
 *
 * Every write goes through `writeAtomic` (temp file + rename), the same
 * pattern push.ts uses for its own state -- a crash mid-write leaves either
 * the old file or the new one, never a half-written JSON a restart cannot
 * parse. And every read-modify-write is CHAINED through `locked`, the same
 * device push.ts uses for its subscriptions list: two calls racing (the HTTP
 * route and the tick both touching `nextRunAt`) must not have the later
 * finisher overwrite the earlier one's change.
 */
export class Schedules {
  private readonly dir: string;
  private chain: Promise<unknown> = Promise.resolve();
  /** Ids already reported by due() for an unreadable nextRunAt, so the log says it once. */
  private readonly badNextRun = new Set<string>();

  constructor(stateDir: string) {
    this.dir = stateDir;
  }

  private file(): string {
    return join(this.dir, 'schedules.json');
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async readAll(): Promise<Schedule[]> {
    return (await this.readShape()).schedules;
  }

  private async readShape(): Promise<{ schedules: Schedule[]; fires: string[] }> {
    let text: string;
    try {
      text = await readFile(this.file(), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { schedules: [], fires: [] };
      throw new Error(`schedules.json unreadable: ${String(e)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('schedules.json is not valid JSON');
    }
    // Wrong shape throws like bad JSON does: read as empty, the next add()
    // would write a one-item list over every schedule still in the file.
    const shape = parsed as Partial<FileShape> | null;
    if (shape === null || typeof shape !== 'object' || !Array.isArray(shape.schedules)) {
      throw new Error('schedules.json has no "schedules" array');
    }
    const fires = Array.isArray(shape.fires) ? shape.fires.filter((f): f is string => typeof f === 'string') : [];
    return { schedules: [...shape.schedules], fires };
  }

  /** `fires` is passed every time: a write that dropped it would reset the hourly cap. */
  private async writeAll(list: readonly Schedule[], fires: readonly string[]): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = join(this.dir, `schedules.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const body: FileShape = { schedules: list, ...(fires.length > 0 ? { fires } : {}) };
    await writeFile(tmp, JSON.stringify(body, null, 2), 'utf8');
    await renameWithRetry(tmp, this.file());
  }

  async list(): Promise<Schedule[]> {
    return this.readAll();
  }

  /** How many runs started in the hour before `now` (what claim() counts against MAX_FIRES_PER_HOUR). */
  async firesInLastHour(now: Date = new Date()): Promise<number> {
    return (await this.readShape()).fires.filter((f) => now.getTime() - new Date(f).getTime() < HOUR_MS).length;
  }

  async get(id: string): Promise<Schedule | null> {
    return (await this.readAll()).find((s) => s.id === id) ?? null;
  }

  async add(input: NewSchedule, now: Date = new Date()): Promise<Schedule> {
    const spec = parseSpec(input.spec, now);
    // A watch's check wakes no model unless the source changed; its own 2-minute floor is in validateNew.
    const tooOften = input.watch === undefined ? intervalError(spec, now) : null;
    if (tooOften !== null) throw new ScheduleLimitError(tooOften);
    const sched: Schedule = {
      id: randomUUID(),
      name: input.name,
      spec: input.spec,
      prompt: input.prompt,
      repo: input.repo,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      ...(input.watch !== undefined ? { watch: input.watch } : {}),
      ...(input.skill !== undefined ? { skill: input.skill } : {}),
      ...(input.playbookId !== undefined ? { playbookId: input.playbookId } : {}),
      ...(input.params !== undefined ? { params: input.params } : {}),
      ...(input.pin !== undefined ? { pin: input.pin } : {}),
      enabled: true,
      createdBy: input.createdBy,
      createdAt: now.toISOString(),
      nextRunAt: nextRun(spec, now).toISOString(),
    };
    return this.locked(async () => {
      const { schedules: list, fires } = await this.readShape();
      if (list.length >= MAX_SCHEDULES) throw new ScheduleLimitError(`at most ${MAX_SCHEDULES} schedules; remove one first`);
      list.push(sched);
      await this.writeAll(list, fires);
      return sched;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.locked(async () => {
      const { schedules: list, fires } = await this.readShape();
      const next = list.filter((s) => s.id !== id);
      if (next.length === list.length) return false;
      await this.writeAll(next, fires);
      return true;
    });
  }

  /** `fn` may throw to refuse: nothing is written then. `fires` is the hourly list, changed in place. */
  private async patch(id: string, fn: (s: Schedule, fires: string[]) => Schedule): Promise<Schedule | null> {
    return this.locked(async () => {
      const { schedules: list, fires } = await this.readShape();
      const i = list.findIndex((s) => s.id === id);
      if (i < 0) return null;
      const updated = fn(list[i]!, fires);
      list[i] = updated;
      await this.writeAll(list, fires);
      return updated;
    });
  }

  async pause(id: string): Promise<Schedule | null> {
    return this.patch(id, (s) => ({ ...s, enabled: false }));
  }

  async resume(id: string, now: Date = new Date()): Promise<Schedule | null> {
    return this.patch(id, (s) => resumed(s, now));
  }

  /** Paused by Senka itself (a changed skill/Playbook), with the reason the panel shows. */
  async pauseFor(id: string, reason: 'failures' | 'changed'): Promise<Schedule | null> {
    return this.patch(id, (s) => ({ ...s, enabled: false, pausedReason: reason }));
  }

  /** The owner approved the routine's current skill/Playbook: the new pin, and it runs again. */
  async approve(id: string, pin: RoutinePin, now: Date = new Date()): Promise<Schedule | null> {
    return this.patch(id, (s) => resumed({ ...s, pin }, now));
  }

  /**
   * Record the cloud copy of a moved schedule (it stays paused here), and
   * under which cloud account it was made when the caller knows it. An
   * unknown account keeps whatever was recorded before.
   */
  async markMoved(id: string, cloudId: string, cloudUserId?: string): Promise<Schedule | null> {
    return this.patch(id, (s) => ({ ...s, enabled: false, cloudId, ...(cloudUserId !== undefined ? { cloudUserId } : {}) }));
  }

  /** The cloud copy is gone: this schedule may be resumed here again (it stays paused until then). */
  async clearMoved(id: string): Promise<Schedule | null> {
    return this.patch(id, (s) => {
      const { cloudId: _gone, cloudUserId: _who, ...rest } = s;
      return rest;
    });
  }

  /**
   * Claim this schedule's due run BEFORE the turn starts: `lastRunAt` moves to
   * now and `nextRunAt` moves to the spec's next occurrence (or, for a
   * one-shot, the schedule is disabled). Returns the updated record so the
   * caller can read `nextRunAt`/`enabled` without a second load, and null if
   * the id no longer exists (deleted between the tick's list and its fire).
   *
   * This is the crash-safety property: persisted BEFORE the model is ever
   * called, so a daemon that dies mid-turn comes back with `nextRunAt`
   * already in the future (or the schedule already disabled) -- never
   * re-firing the same due tick twice.
   *
   * It also takes one of the hour's MAX_FIRES_PER_HOUR places (a Test run
   * too: it does the same work). Throws ScheduleLimitError, writing nothing,
   * when the hour is full.
   */
  async claim(id: string, now: Date = new Date()): Promise<Schedule | null> {
    return this.patch(id, (s, fires) => {
      const recent = fires.filter((f) => now.getTime() - new Date(f).getTime() < HOUR_MS);
      if (recent.length >= MAX_FIRES_PER_HOUR) throw new ScheduleLimitError(`${MAX_FIRES_PER_HOUR} runs in the last hour already; this one did not start`);
      fires.splice(0, fires.length, ...recent, now.toISOString());
      const spec = parseSpec(s.spec, now);
      const oneShot = spec.kind === 'at' || spec.kind === 'in';
      return {
        ...s,
        lastRunAt: now.toISOString(),
        enabled: oneShot ? false : s.enabled,
        nextRunAt: oneShot ? s.nextRunAt : nextRun(spec, now).toISOString(),
      };
    });
  }

  /**
   * A due run that will NOT fire (its previous run is still busy): move
   * `nextRunAt` to the next slot, as claim() would, and record why -- in one
   * write. Without the advance the record stayed due, so every 30 s tick
   * rewrote the same 'skipped' and the run fired late, whenever the busy
   * one happened to end, instead of waiting for its own next slot.
   * `lastRunAt` is left alone: nothing ran. A one-shot has no next slot, so
   * a skipped one is disabled -- the caller says so to the owner.
   */
  async skip(id: string, why: string, now: Date = new Date()): Promise<Schedule | null> {
    return this.patch(id, (s) => {
      const spec = parseSpec(s.spec, now);
      const oneShot = spec.kind === 'at' || spec.kind === 'in';
      return {
        ...s,
        enabled: oneShot ? false : s.enabled,
        nextRunAt: oneShot ? s.nextRunAt : nextRun(spec, now).toISOString(),
        lastOutcome: { kind: 'skipped', why },
      };
    });
  }

  /**
   * A watch tick that wakes nobody: move `nextRunAt` to the next slot, and
   * write the first baseline or a failed check's reason. A failed check never
   * touches `baseline` -- an unreachable address is not "the page changed".
   */
  async recordCheck(id: string, o: { baseline?: WatchBaseline; failed?: string }, now: Date = new Date()): Promise<Schedule | null> {
    return this.patch(id, (s) => ({
      ...s,
      nextRunAt: nextRun(parseSpec(s.spec, now), now).toISOString(),
      ...(o.baseline !== undefined ? { baseline: o.baseline } : {}),
      ...(o.failed !== undefined ? { lastOutcome: { kind: 'skipped', why: `watch check failed: ${o.failed}` } satisfies Outcome } : {}),
    }));
  }

  /**
   * A change woke a model and its session is open: the new snapshot becomes
   * the baseline, and the session is recorded at once so the busy check skips
   * ticks while that turn still runs (recordOutcome comes only at its end).
   */
  async setBaseline(id: string, baseline: WatchBaseline, sessionId: string): Promise<Schedule | null> {
    return this.patch(id, (s) => ({ ...s, baseline, lastSessionId: sessionId }));
  }

  /**
   * Record what a fired run produced, once the turn has ended: the run list
   * (last RUNS_KEPT) and the failure streak. The MAX_FAIL_STREAK-th failure in
   * a row pauses the schedule; `justPaused` is true only on that transition,
   * so the caller pushes it to the owner once, not on every later write.
   */
  async recordOutcome(
    id: string,
    sessionId: string,
    outcome: Outcome,
    opts: { readonly test?: boolean; readonly now?: Date } = {},
  ): Promise<{ readonly schedule: Schedule; readonly justPaused: boolean } | null> {
    let justPaused = false;
    const schedule = await this.patch(id, (s) => {
      const run: RunRecord = { at: (opts.now ?? new Date()).toISOString(), sessionId, outcome, ...(opts.test === true ? { test: true as const } : {}) };
      const runs = [...(s.runs ?? []), run].slice(-RUNS_KEPT);
      const failStreak = outcome.kind === 'failed' ? (s.failStreak ?? 0) + 1 : outcome.kind === 'done' ? 0 : (s.failStreak ?? 0);
      const pause = s.enabled && failStreak >= MAX_FAIL_STREAK;
      justPaused = pause;
      return {
        ...s,
        lastSessionId: sessionId,
        lastOutcome: outcome,
        runs,
        failStreak,
        ...(pause ? { enabled: false, pausedReason: 'failures' as const } : {}),
      };
    });
    return schedule === null ? null : { schedule, justPaused };
  }

  /**
   * Every schedule whose `nextRunAt` is due, as of `now`. Used both by the
   * live tick (called every ~30s) and by the boot-time catch-up sweep: a
   * schedule that was due while the daemon was down is due exactly once here,
   * because `claim()` is what moves `nextRunAt` forward -- the file on disk
   * still shows the SAME due time until a fire actually claims it, however
   * many ticks were missed in between.
   */
  async due(now: Date = new Date()): Promise<Schedule[]> {
    const list = await this.readAll();
    return list.filter((s) => {
      if (!s.enabled) return false;
      const at = new Date(s.nextRunAt).getTime();
      if (Number.isNaN(at)) {
        // `NaN <= now` is false, so this record would simply never fire, with
        // nothing anywhere saying so. Said once per process, not every tick.
        if (!this.badNextRun.has(s.id)) {
          this.badNextRun.add(s.id);
          console.error(`schedule "${s.name}" (${s.id}): nextRunAt ${JSON.stringify(s.nextRunAt)} is not a time -- it will not fire; pause and resume it to re-anchor`);
        }
        return false;
      }
      return at <= now.getTime();
    });
  }
}

// ------------------------------------------------------------- the tool

/**
 * What the model may ask for. A separate type from `ToolDefinition` (tools.ts)
 * is avoided on purpose -- imported instead, so this file and agent-loop.ts
 * describe the same shape rather than two that could drift.
 */
export interface ScheduleToolDef {
  readonly name: 'schedule';
  readonly description: string;
  readonly parameters: Readonly<Record<string, unknown>>;
}

/**
 * Offered only to the top-level worker of an OWNER session (see
 * AgentLoopOptions.schedule): a delegate runs without the callback, so it
 * cannot create unattended work a level down where nobody is watching for it.
 */
export const SCHEDULE_TOOL: ScheduleToolDef = {
  name: 'schedule',
  description:
    'Create, list, pause, resume or remove a SCHEDULED or one-shot future turn -- work that starts without being ' +
    'asked again, e.g. "every morning at 8 review the TODO list", "every Friday make a changelog cut", "in 2 hours ' +
    'check the build". Firing runs as an ordinary new session, under the SAME approval rules as any other turn -- ' +
    'creating the schedule is the only unattended part. op "list" reads the current schedules and needs nothing else. ' +
    'op "add" needs name, spec, prompt (and optionally provider). spec is one of: a 5-field cron line ' +
    '("0 8 * * *" = every day at 08:00, "0 9 * * 5" = every Friday at 09:00), "every <n>m" / "every <n>h", ' +
    '"at <ISO time>" (fires once), or "in <n>m" / "in <n>h" (fires once). prompt is exactly what the fired session ' +
    'will be told to do -- write it as a complete instruction, not a reminder to yourself. op "pause"/"resume"/' +
    '"remove" need id (from list). ' +
    'Optional watch {kind, target} on add makes it fire only on a CHANGE: each due tick takes a snapshot of a file ' +
    '(kind "file"), an http(s) page (kind "url") or the output of a read-only git/gh command (kind "command", e.g. ' +
    '"git rev-parse origin/main"); the first tick only records it, and a later difference opens a new session whose ' +
    'prompt carries the previous and the new snapshot. A watch runs on this PC only (never in the cloud). ' +
    'A ROUTINE (repeating work that was done once and worked): first save the method ' +
    'with create_skill, then op "add" with skill = that skill\'s name, and optionally playbookId (a Playbook that pins ' +
    'that skill) and params (its form\'s values). Every run reads the skill first; a run whose skill or Playbook changed ' +
    'after it was set up does not start until the owner approves the change. Limits: at least 15 minutes between runs (a watch checks every 2 or more), ' +
    'at most 20 schedules, 30 runs an hour in all; 3 failed runs in a row pause it.',
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['list', 'add', 'pause', 'resume', 'remove'] },
      id: { type: 'string', description: 'Required for pause/resume/remove.' },
      name: { type: 'string', description: 'Short label, e.g. "Morning TODO review". Required for add.' },
      spec: { type: 'string', description: 'Cron line, "every Nm/h", "at <ISO time>", or "in Nm/h". Required for add.' },
      prompt: { type: 'string', description: 'The full instruction the fired session will receive. Required for add.' },
      provider: { type: 'string', description: 'Pin a specific worker; omit to let the router choose.' },
      watch: {
        type: 'object',
        description: 'Fire only when this source changes (add only). Needs a repeating spec of 2 minutes or more.',
        properties: {
          kind: { type: 'string', enum: ['file', 'url', 'command'] },
          target: { type: 'string', description: 'File path, http(s) address, or a read-only git/gh command line.' },
        },
        required: ['kind', 'target'],
      },
      skill: { type: 'string', description: 'A routine: the skill (kebab-case name) every run follows.' },
      playbookId: { type: 'string', description: 'A routine: the Playbook id to open each run from; it must pin the skill.' },
      params: { type: 'object', description: 'A routine: the Playbook form values, filled once here.' },
    },
    required: ['op'],
  },
};

/** One line per schedule, for the model's own view of what it has set up. */
export function describeSchedule(s: Schedule): string {
  const paused = s.pausedReason === 'failures' ? `paused after ${MAX_FAIL_STREAK} failed runs` : s.pausedReason === 'changed' ? 'paused: skill or Playbook changed, waits for the owner\'s approval' : 'paused';
  const state = s.enabled ? 'enabled' : (s.lastOutcome !== undefined && parseOneShotSpecSafely(s.spec)) ? 'fired (one-shot)' : paused;
  const routine = s.skill === undefined ? '' : ` | skill: ${s.skill}${s.playbookId !== undefined ? `, playbook: ${s.playbookId}` : ''}`;
  const last = s.lastOutcome === undefined ? '' : ` | last: ${s.lastOutcome.kind} -- ${outcomeDetail(s.lastOutcome).slice(0, 80)}`;
  const watch = s.watch === undefined ? '' : ` | watches ${s.watch.kind} ${s.watch.target.slice(0, 60)}`;
  return `${s.id} | "${s.name}" | ${s.spec}${watch} | ${state}${routine} | next: ${s.enabled ? s.nextRunAt : '-'}${last}`;
}

/** The words each outcome carries. Only 'done' was shown until 2026-09-29, so a failure listed as a bare "failed" with no reason. */
function outcomeDetail(o: Outcome): string {
  switch (o.kind) {
    case 'done':
      return o.report;
    case 'needs-approval':
      return o.reason;
    case 'question':
      return o.text;
    case 'failed':
      return o.error;
    case 'skipped':
      return o.why;
  }
}

function parseOneShotSpecSafely(raw: string): boolean {
  try {
    const spec = parseSpec(raw);
    return spec.kind === 'at' || spec.kind === 'in';
  } catch {
    return false;
  }
}

export function listText(schedules: readonly Schedule[]): string {
  if (schedules.length === 0) return 'No schedules exist.';
  return schedules.map(describeSchedule).join('\n');
}

/** What a routine's run is told, ahead of its own prompt: follow the approved skill, and stop at an approval rather than go around it. */
export function routinePrompt(skill: string, prompt: string): string {
  return (
    `This is a scheduled routine. Before any work, read the skill "${skill}" with the skill tool and follow it. ` +
    'When a step needs the owner\'s approval, stop and say so; never route around it.\n\n' +
    prompt
  );
}
