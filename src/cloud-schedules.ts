/**
 * Schedules that run in the cloud, from the desktop's side (docs/PLAN-cloud.md, F6).
 *
 * The planner is the database (20261007100000_cloud_schedules.sql): it fires
 * each due schedule as an `ask` job and moves its next run in one
 * transaction. This file is what the owner's Senka does around that:
 *
 *   cloudSpecOf   which local specs have an exact cloud form, and why the
 *                 others do not (never rewritten to a "close enough" one)
 *   moveToCloud   pause here FIRST (persisted in schedules.json, so a restart
 *                 cannot bring local firing back), then create the cloud row;
 *                 if that fails, resume here and say so -- a schedule must
 *                 never end up running nowhere, or in both places.
 *   resumeGuarded resume here only if the cloud has no copy, even when the
 *                 local record of the move was lost
 *   releaseMoved  clear a stale "moved" mark once the cloud confirms its copy
 *                 is gone (a remove whose local half failed)
 */

import { MovedToCloudError, MovedUnderOtherAccountError, type Schedule, type Schedules } from './schedule.ts';

export type CloudSpec = { readonly ok: true; readonly spec: string } | { readonly ok: false; readonly why: string };

/**
 * The cloud form of a local spec, or why there is none. Mirrors the SQL
 * subset exactly: `every N m|h` (N >= 2 for minutes), and a cron line that is
 * a fixed time every day (`M H * * *` -> daily) or on weekdays
 * (`M H * * 1-5` -> weekdays).
 */
export function cloudSpecOf(raw: string): CloudSpec {
  const text = raw.trim();
  const every = /^every\s+(\d{1,4})\s*(m|h)$/i.exec(text);
  if (every !== null) {
    const n = Number(every[1]);
    const unit = every[2]!.toLowerCase();
    if (n < 1 || (unit === 'm' && n < 2)) return { ok: false, why: 'the cloud runs "every" schedules of 2 minutes or more' };
    return { ok: true, spec: `every ${n}${unit}` };
  }
  if (/^(at|in)\s/i.test(text)) return { ok: false, why: 'a one-time schedule stays on this PC' };
  const f = text.split(/\s+/);
  if (f.length === 5) {
    const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
    const fixed = /^\d{1,2}$/.test(min) && /^\d{1,2}$/.test(hour) && Number(min) <= 59 && Number(hour) <= 23;
    if (fixed && dom === '*' && mon === '*' && (dow === '*' || dow === '1-5')) {
      const at = `${hour.padStart(2, '0')}:${min.padStart(2, '0')}`;
      return { ok: true, spec: `${dow === '*' ? 'daily' : 'weekdays'} ${at}` };
    }
    return { ok: false, why: `"${text}" has no exact cloud form: the cloud runs "every N m|h", or a fixed time daily or on weekdays (e.g. "0 9 * * *", "30 8 * * 1-5")` };
  }
  return { ok: false, why: `"${text}" is not a spec the cloud runs` };
}

export interface CloudScheduleRow {
  readonly id: string;
  readonly name: string;
  readonly spec: string;
  readonly tz: string;
  readonly enabled: boolean;
  readonly next_run_at: string;
  readonly last_fired_at: string | null;
  readonly local_id: string | null;
  readonly last_error: string | null;
  readonly payload: { readonly question?: string };
}

export interface CloudScheduleApi {
  list(): Promise<CloudScheduleRow[]>;
  /**
   * Whose rows `list()` answers with: the signed-in cloud account's user id,
   * or null when nobody is signed in. Optional only so that stand-ins in
   * tests may leave it out; the real API (cloudScheduleApi) always has it.
   */
  userId?(): string | null;
  create(name: string, question: string, spec: string, tz: string, localId: string | null, enabled?: boolean): Promise<string>;
  setEnabled(id: string, enabled: boolean): Promise<boolean>;
  remove(id: string): Promise<boolean>;
}

/** The API through the owner's signed-in Cloud (rpc + select, as everything else). */
export function cloudScheduleApi(cloud: {
  rpc<T>(name: string, args: Record<string, unknown>): Promise<T>;
  select<T>(table: string, query: string): Promise<T>;
  /** `Cloud.userId`: the signed-in account, or null. */
  readonly userId?: string | null;
}): CloudScheduleApi {
  return {
    userId: () => cloud.userId ?? null,
    async list() {
      const rows = await cloud.select<unknown>('cloud_schedules', 'select=id,name,spec,tz,enabled,next_run_at,last_fired_at,last_error,local_id,payload&order=name');
      if (!Array.isArray(rows)) throw new Error('the cloud answered the schedule list with something that is not a list');
      return rows as CloudScheduleRow[];
    },
    create: (name, question, spec, tz, localId, enabled = true) =>
      cloud.rpc<string>('create_cloud_schedule', { p_name: name, p_question: question, p_spec: spec, p_tz: tz, p_local_id: localId, p_enabled: enabled }),
    setEnabled: (id, enabled) => cloud.rpc<boolean>('set_cloud_schedule_enabled', { p_id: id, p_enabled: enabled }),
    remove: (id) => cloud.rpc<boolean>('remove_cloud_schedule', { p_id: id }),
  };
}

export const MOVE_NOTE = 'In the cloud this schedule is asked to several models (no tools, no repository on this PC); the result comes back here as a ☁ session.';

export type MoveResult =
  | { readonly ok: true; readonly cloudId: string; readonly spec: string; readonly note: string }
  | { readonly ok: false; readonly status: number; readonly error: string };

/**
 * Move one local schedule to the cloud. Order is the guarantee: local firing
 * is switched OFF (and saved) before the cloud row exists, so the two can
 * never both fire; a failed create switches it back ON, so it never fires
 * nowhere. Every failure says which state it left.
 */
/** This machine's time zone: a local cron line means local time here, so the cloud copy uses the same zone. */
export function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Belgrade';
  } catch {
    return 'Europe/Belgrade';
  }
}

export async function moveToCloud(
  schedules: Pick<Schedules, 'get' | 'pause' | 'resume' | 'markMoved'>,
  api: Pick<CloudScheduleApi, 'create' | 'list' | 'userId'>,
  id: string,
  tz = localZone(),
): Promise<MoveResult> {
  const s: Schedule | null = await schedules.get(id);
  if (s === null) return { ok: false, status: 404, error: `no schedule with id ${id}` };
  // The cloud has neither this PC's files nor its git, and an `ask` job cannot take a snapshot.
  if (s.watch !== undefined) return { ok: false, status: 400, error: `cannot move "${s.name}": a schedule that watches for a change runs on this PC only` };
  const spec = cloudSpecOf(s.spec);
  if (!spec.ok) return { ok: false, status: 400, error: `cannot move "${s.name}": ${spec.why}` };
  if (s.prompt.trim() === '') return { ok: false, status: 400, error: `cannot move "${s.name}": it has no prompt to ask` };

  const wasEnabled = s.enabled;
  if (wasEnabled && (await schedules.pause(id)) === null) return { ok: false, status: 404, error: `no schedule with id ${id}` };

  // The cloud copy exists: recorded here, so no path can resume the local one
  // while it runs there. If even that cannot be written, it is still paused
  // here and the result says so.
  // Tried twice: a lost record is what lets a later resume run it in both
  // places (resumeGuarded below is the second line of defence for that).
  // Recorded with the account that made the copy: another sign-in on this PC
  // cannot see that account's rows, so it must not release or resume it.
  const me = api.userId?.() ?? undefined;
  const moved = async (cloudId: string, note: string): Promise<MoveResult> => {
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await schedules.markMoved(id, cloudId, me);
        return { ok: true, cloudId, spec: spec.spec, note };
      } catch (e) {
        last = e;
      }
    }
    return { ok: true, cloudId, spec: spec.spec, note: `${note} Note: this PC could not record the move (${(last as Error).message}); it is paused here -- do not resume it while it runs in the cloud.` };
  };
  try {
    // A paused schedule moves paused: moving it is not a reason to start it.
    const cloudId = await api.create(s.name, s.prompt, spec.spec, tz, s.id, wasEnabled);
    return await moved(cloudId, `${MOVE_NOTE} Time zone: ${tz}.`);
  } catch (e) {
    const why = /already exists|23505|duplicate key/i.test((e as Error).message)
      ? `a cloud schedule named "${s.name}" already exists -- rename one of them`
      : (e as Error).message;
    // The answer may have been lost AFTER the row was created. Resuming here
    // then would fire it in both places, so the cloud is asked first; if it
    // cannot even be asked, the schedule stays paused (undoable) and says so.
    let existing: CloudScheduleRow | undefined;
    try {
      existing = (await api.list()).find((r) => r.local_id === s.id);
    } catch (le) {
      return { ok: false, status: 502, error: `state unknown: ${why}, and the cloud list could not be read (${(le as Error).message}). It is PAUSED here so it cannot fire twice -- check the Cloud tab and resume it here only if it is not there.` };
    }
    if (existing !== undefined) {
      return await moved(existing.id, `${MOVE_NOTE} (The answer was lost, but the cloud has it.)`);
    }
    if (!wasEnabled) return { ok: false, status: 502, error: `not moved: ${why} (it stays paused here, as it was)` };
    try {
      const back = await schedules.resume(id);
      return { ok: false, status: 502, error: `not moved: ${why}${back === null ? ' -- and it could not be found to resume here' : ' (it runs here again)'}` };
    } catch (re) {
      return { ok: false, status: 502, error: `not moved: ${why} -- AND it could not be resumed here (${(re as Error).message}): it is paused, resume it by hand` };
    }
  }
}

/**
 * The schedule, when it was moved under a cloud account other than `me`;
 * null when it was not, or when nobody is signed in (nothing to compare).
 */
async function movedUnderOther(schedules: Pick<Schedules, 'get'>, id: string, me: string | null): Promise<Schedule | null> {
  if (me === null) return null;
  const s = await schedules.get(id);
  return s !== null && s.cloudUserId !== undefined && s.cloudUserId !== me ? s : null;
}

/**
 * Resume one local schedule, refusing when the cloud still runs a copy of it.
 *
 * `Schedules.resume` already refuses a schedule whose `cloudId` is recorded.
 * This covers the case where that record was lost (moveToCloud's markMoved
 * failed twice): the cloud row's `local_id` is the other half of the same
 * fact. A found copy is recorded again, so the next resume refuses locally.
 * If the cloud cannot be asked (signed out, offline), the local record is the
 * only guard left and the resume goes through it -- refusing every resume
 * whenever the cloud is down would stop schedules that never moved.
 */
export async function resumeGuarded(
  schedules: Pick<Schedules, 'get' | 'resume' | 'markMoved'>,
  api: Pick<CloudScheduleApi, 'list' | 'userId'> | undefined,
  id: string,
): Promise<Schedule | null> {
  if (api !== undefined) {
    // Moved under another account: that account's rows are not in this list,
    // so an empty answer would read as "no copy" and the schedule would run
    // in both places. Refused before the cloud is even asked.
    const me = api.userId?.() ?? null;
    const other = await movedUnderOther(schedules, id, me);
    if (other !== null) throw new MovedUnderOtherAccountError(other.name);
    let copy: CloudScheduleRow | undefined;
    try {
      copy = (await api.list()).find((r) => r.local_id === id);
    } catch {
      copy = undefined;
    }
    if (copy !== undefined) {
      const s = await schedules.get(id);
      if (s === null) return null;
      // The refusal is the point; a failed re-record must not replace its
      // reason with a file error the caller would simply retry.
      try {
        await schedules.markMoved(id, copy.id, me ?? undefined);
      } catch {
        throw new MovedToCloudError(s.name, 'this PC could not record the move again, so check the Cloud tab before resuming');
      }
      throw new MovedToCloudError(s.name);
    }
  }
  return schedules.resume(id);
}

export type ReleaseResult = { readonly ok: true; readonly schedule: Schedule } | { readonly ok: false; readonly status: number; readonly error: string };

/**
 * Clear the "moved" mark on a local schedule whose cloud copy is gone. Only
 * after the cloud says so: an unreadable cloud list refuses, because releasing
 * a schedule that still runs there is how it would run twice.
 */
export async function releaseMoved(
  schedules: Pick<Schedules, 'get' | 'clearMoved'>,
  api: Pick<CloudScheduleApi, 'list' | 'userId'>,
  id: string,
): Promise<ReleaseResult> {
  const s = await schedules.get(id);
  if (s === null) return { ok: false, status: 404, error: `no schedule with id ${id}` };
  // Under another account the list cannot show the copy, so its absence
  // proves nothing: releasing on it is how the schedule would run twice.
  const me = api.userId?.() ?? null;
  if (me !== null && s.cloudUserId !== undefined && s.cloudUserId !== me) {
    return { ok: false, status: 409, error: new MovedUnderOtherAccountError(s.name).message };
  }
  let rows: readonly CloudScheduleRow[];
  try {
    rows = await api.list();
  } catch (e) {
    return { ok: false, status: 502, error: `the cloud list could not be read (${(e as Error).message}), so "${s.name}" stays marked as moved` };
  }
  if (rows.some((r) => r.local_id === id || r.id === s.cloudId)) {
    return { ok: false, status: 409, error: `"${s.name}" still has a copy in the cloud; remove it on the Cloud tab first` };
  }
  const cleared = await schedules.clearMoved(id);
  return cleared === null ? { ok: false, status: 404, error: `no schedule with id ${id}` } : { ok: true, schedule: cleared };
}
