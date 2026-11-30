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
}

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
}

const MAX_NAME = 80;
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
  return { ok: true, value: { name, spec, prompt, repo, createdBy, ...(provider !== undefined ? { provider } : {}) } };
}

interface FileShape {
  readonly schedules: readonly Schedule[];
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
    let text: string;
    try {
      text = await readFile(this.file(), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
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
    return [...shape.schedules];
  }

  private async writeAll(list: readonly Schedule[]): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = join(this.dir, `schedules.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    const body: FileShape = { schedules: list };
    await writeFile(tmp, JSON.stringify(body, null, 2), 'utf8');
    await renameWithRetry(tmp, this.file());
  }

  async list(): Promise<Schedule[]> {
    return this.readAll();
  }

  async get(id: string): Promise<Schedule | null> {
    return (await this.readAll()).find((s) => s.id === id) ?? null;
  }

  async add(input: NewSchedule, now: Date = new Date()): Promise<Schedule> {
    const spec = parseSpec(input.spec, now);
    const sched: Schedule = {
      id: randomUUID(),
      name: input.name,
      spec: input.spec,
      prompt: input.prompt,
      repo: input.repo,
      ...(input.provider !== undefined ? { provider: input.provider } : {}),
      enabled: true,
      createdBy: input.createdBy,
      createdAt: now.toISOString(),
      nextRunAt: nextRun(spec, now).toISOString(),
    };
    return this.locked(async () => {
      const list = await this.readAll();
      list.push(sched);
      await this.writeAll(list);
      return sched;
    });
  }

  async remove(id: string): Promise<boolean> {
    return this.locked(async () => {
      const list = await this.readAll();
      const next = list.filter((s) => s.id !== id);
      if (next.length === list.length) return false;
      await this.writeAll(next);
      return true;
    });
  }

  private async patch(id: string, fn: (s: Schedule) => Schedule): Promise<Schedule | null> {
    return this.locked(async () => {
      const list = await this.readAll();
      const i = list.findIndex((s) => s.id === id);
      if (i < 0) return null;
      const updated = fn(list[i]!);
      list[i] = updated;
      await this.writeAll(list);
      return updated;
    });
  }

  async pause(id: string): Promise<Schedule | null> {
    return this.patch(id, (s) => ({ ...s, enabled: false }));
  }

  async resume(id: string, now: Date = new Date()): Promise<Schedule | null> {
    return this.patch(id, (s) => {
      // Every path that resumes (the panel, the route, the model's tool) ends
      // here, so this is where a moved schedule is kept from running twice.
      if (s.cloudId !== undefined) throw new MovedToCloudError(s.name);
      // Re-anchored from now, not left at whatever went stale while paused --
      // otherwise a schedule paused for a week wakes up believing it missed a
      // week of runs.
      const spec = parseSpec(s.spec, now);
      return { ...s, enabled: true, nextRunAt: nextRun(spec, now).toISOString() };
    });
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
   */
  async claim(id: string, now: Date = new Date()): Promise<Schedule | null> {
    return this.patch(id, (s) => {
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

  /** Record what a fired run produced, once the turn has ended. */
  async recordOutcome(id: string, sessionId: string, outcome: Outcome): Promise<Schedule | null> {
    return this.patch(id, (s) => ({ ...s, lastSessionId: sessionId, lastOutcome: outcome }));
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
    '"remove" need id (from list).',
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['list', 'add', 'pause', 'resume', 'remove'] },
      id: { type: 'string', description: 'Required for pause/resume/remove.' },
      name: { type: 'string', description: 'Short label, e.g. "Morning TODO review". Required for add.' },
      spec: { type: 'string', description: 'Cron line, "every Nm/h", "at <ISO time>", or "in Nm/h". Required for add.' },
      prompt: { type: 'string', description: 'The full instruction the fired session will receive. Required for add.' },
      provider: { type: 'string', description: 'Pin a specific worker; omit to let the router choose.' },
    },
    required: ['op'],
  },
};

/** One line per schedule, for the model's own view of what it has set up. */
export function describeSchedule(s: Schedule): string {
  const state = s.enabled ? 'enabled' : (s.lastOutcome !== undefined && parseOneShotSpecSafely(s.spec)) ? 'fired (one-shot)' : 'paused';
  const last = s.lastOutcome === undefined ? '' : ` | last: ${s.lastOutcome.kind} -- ${outcomeDetail(s.lastOutcome).slice(0, 80)}`;
  return `${s.id} | "${s.name}" | ${s.spec} | ${state} | next: ${s.enabled ? s.nextRunAt : '-'}${last}`;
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
