/**
 * The schedule routes: `/api/schedules` and `/api/schedules/:id[/run]`.
 *
 * Moved out of daemon.ts on 2026-10-02 unchanged (pattern: profile-routes.ts).
 * GET is open to any authenticated actor -- seeing what is scheduled is not
 * the sensitive part -- every write is OWNER-ONLY: creating unattended future
 * work, or cancelling someone else's, is the same class of authority as the
 * push routes, gated the same way.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { isOwner, type Person } from './auth.ts';
import { MovedToCloudError, ScheduleLimitError, validateNew, MAX_FIRES_PER_HOUR, type NewSchedule, type RoutinePin, type Schedule, type Schedules } from './schedule.ts';
import { moveToCloud, releaseMoved, resumeGuarded, type CloudScheduleApi } from './cloud-schedules.ts';

export interface ScheduleRouteDeps {
  readonly schedules: Schedules;
  readonly people: readonly Person[];
  /** Whether a session is running a turn right now. */
  readonly isBusy: (sessionId: string) => boolean;
  /**
   * Fire one schedule now, through the SAME claim-then-fire path the tick
   * uses, tracked as background work. Not awaited by the route.
   */
  readonly fireNow: (s: Schedule) => void;
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
  /** Schedules that run in the cloud (PLAN-cloud F6), as the signed-in owner. */
  readonly cloudSchedules?: CloudScheduleApi;
  /** A schedule naming a skill becomes a routine: checked, its Playbook form filled, pinned (daemon.ts). */
  readonly prepareRoutine: (value: NewSchedule, rawParams: unknown) => Promise<{ ok: true; value: NewSchedule } | { ok: false; error: string }>;
  /** Null when this routine may run as approved; otherwise why not. */
  readonly routineBlock: (s: Schedule) => Promise<string | null>;
  /** The routine's skill/Playbook hashes as they are now, for the owner's approval. */
  readonly currentPin: (s: Schedule) => Promise<{ ok: true; pin: RoutinePin } | { ok: false; error: string }>;
}

/**
 * `/api/schedules/cloud[/:id]` and `/api/schedules/:id/move-to-cloud`.
 * Every one of them is owner-only: a cloud schedule spends the owner's models
 * unattended, the same authority as creating a local one.
 */
async function cloudRoute(path: string, req: IncomingMessage, res: ServerResponse, actor: string, d: ScheduleRouteDeps): Promise<boolean> {
  const move = /^\/api\/schedules\/([^/]+)\/move-to-cloud$/.exec(path);
  const release = /^\/api\/schedules\/([^/]+)\/release-cloud$/.exec(path);
  if (path !== '/api/schedules/cloud' && !path.startsWith('/api/schedules/cloud/') && move === null && release === null) return false;
  if (!isOwner(actor, d.people)) {
    d.json(res, 403, { ok: false, error: 'only the owner may see or change cloud schedules' });
    return true;
  }
  const api = d.cloudSchedules;
  if (api === undefined) {
    d.json(res, 503, { ok: false, error: 'the cloud is not set up on this Senka' });
    return true;
  }
  try {
    if (move !== null && req.method === 'POST') {
      const r = await moveToCloud(d.schedules, api, decodeURIComponent(move[1]!));
      d.json(res, r.ok ? 200 : r.status, r);
      return true;
    }
    // A remove whose local half failed leaves the schedule marked as moved with
    // nothing in the cloud; this clears it, after the cloud confirms the copy is gone.
    if (release !== null && req.method === 'POST') {
      const r = await releaseMoved(d.schedules, api, decodeURIComponent(release[1]!));
      d.json(res, r.ok ? 200 : r.status, r);
      return true;
    }
    if (path === '/api/schedules/cloud' && req.method === 'GET') {
      d.json(res, 200, { ok: true, schedules: await api.list() });
      return true;
    }
    const id = decodeURIComponent(path.slice('/api/schedules/cloud/'.length));
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      d.json(res, 404, { ok: false, error: `no cloud schedule ${id}` });
      return true;
    }
    if (req.method === 'PATCH') {
      let body: Record<string, unknown>;
      try {
        body = await d.body(req);
      } catch {
        d.json(res, 400, { ok: false, error: 'the body is not JSON' });
        return true;
      }
      const enabled = body['enabled'];
      if (typeof enabled !== 'boolean') {
        d.json(res, 400, { ok: false, error: 'PATCH needs {"enabled": true|false}' });
        return true;
      }
      const ok = await api.setEnabled(id, enabled);
      d.json(res, ok ? 200 : 404, ok ? { ok: true } : { ok: false, error: `no cloud schedule ${id}` });
      return true;
    }
    if (req.method === 'DELETE') {
      // Which local schedule it came from, read BEFORE it is gone.
      const localId = (await api.list()).find((r) => r.id === id)?.local_id ?? null;
      const ok = await api.remove(id);
      if (!ok) {
        d.json(res, 404, { ok: false, error: `no cloud schedule ${id}` });
        return true;
      }
      // The local copy may now be resumed again (it stays paused until then).
      let note: string | undefined;
      // The cloud row is gone either way; `partial` says the local half failed,
      // so the UI shows it as a problem rather than as a plain remark.
      let partial = false;
      if (localId !== null) {
        try {
          if ((await d.schedules.clearMoved(localId)) === null) note = 'its local copy no longer exists';
        } catch (e) {
          partial = true;
          note = `removed in the cloud, but the local copy could not be released (${(e as Error).message}) -- use Release on it (Daemon tab) to run it here again`;
        }
      }
      d.json(res, 200, { ok: true, ...(note !== undefined ? { note } : {}), ...(partial ? { partial: true } : {}) });
      return true;
    }
    d.json(res, 404, { ok: false, error: 'no such route' });
  } catch (e) {
    // The cloud's own status where it has one (401 signed out, 400 refused):
    // "bad gateway" only for what really is the cloud failing.
    const st = (e as { status?: unknown }).status;
    d.json(res, typeof st === 'number' && st >= 400 && st < 500 ? st : 502, { ok: false, error: (e as Error).message });
  }
  return true;
}

/** Answers the request when it is a schedule route; false leaves it to the caller. */
export async function scheduleRoute(path: string, req: IncomingMessage, res: ServerResponse, actor: string, d: ScheduleRouteDeps): Promise<boolean> {
  // Before the local `/api/schedules/:id` routes: "cloud" is not a local id.
  if (await cloudRoute(path, req, res, actor, d)) return true;
  if (path === '/api/schedules' && req.method === 'GET') {
    // A schedule carries its whole instruction: a colleague reads only what they made.
    const all = await d.schedules.list();
    d.json(res, 200, { schedules: isOwner(actor, d.people) ? all : all.filter((s) => s.createdBy === actor) });
    return true;
  }
  if (path === '/api/schedules' && req.method === 'POST') {
    if (!isOwner(actor, d.people)) {
      d.json(res, 403, { ok: false, error: 'only the owner may create a schedule' });
      return true;
    }
    const b = await d.body(req);
    const v = validateNew({ ...b, createdBy: actor });
    if (!v.ok) {
      d.json(res, 400, { ok: false, error: v.error });
      return true;
    }
    const r = await d.prepareRoutine(v.value, b['params']);
    if (!r.ok) {
      d.json(res, 400, { ok: false, error: r.error });
      return true;
    }
    try {
      const added = await d.schedules.add(r.value);
      d.json(res, 200, { ok: true, schedule: added });
    } catch (e) {
      if (!(e instanceof ScheduleLimitError)) throw e;
      d.json(res, 400, { ok: false, error: e.message });
    }
    return true;
  }
  if (path.startsWith('/api/schedules/') && (req.method === 'PATCH' || req.method === 'DELETE' || req.method === 'POST')) {
    if (!isOwner(actor, d.people)) {
      d.json(res, 403, { ok: false, error: 'only the owner may change a schedule' });
      return true;
    }
    const rest = path.slice('/api/schedules/'.length).split('/');
    const id = rest[0] ?? '';
    const sub = rest[1];
    if (id === '') {
      d.json(res, 404, { ok: false, error: 'no such schedule' });
      return true;
    }

    if (req.method === 'DELETE' && sub === undefined) {
      const removed = await d.schedules.remove(id);
      d.json(res, removed ? 200 : 404, removed ? { ok: true } : { ok: false, error: `no schedule with id ${id}` });
      return true;
    }
    if (req.method === 'PATCH' && sub === undefined) {
      const b = await d.body(req);
      const enabled = b['enabled'];
      if (typeof enabled !== 'boolean') {
        d.json(res, 400, { ok: false, error: 'PATCH needs {"enabled": true|false}' });
        return true;
      }
      let s: Schedule | null;
      try {
        s = enabled ? await resumeGuarded(d.schedules, d.cloudSchedules, id) : await d.schedules.pause(id);
      } catch (e) {
        if (e instanceof MovedToCloudError) {
          d.json(res, 409, { ok: false, error: e.message });
          return true;
        }
        if (e instanceof ScheduleLimitError) {
          d.json(res, 400, { ok: false, error: e.message });
          return true;
        }
        throw e;
      }
      d.json(res, s === null ? 404 : 200, s === null ? { ok: false, error: `no schedule with id ${id}` } : { ok: true, schedule: s });
      return true;
    }
    // POST /api/schedules/:id/run -- fire it now, outside its own cadence.
    // Goes through the SAME claim-then-fire path the tick uses (fireSchedule),
    // so a manual run-now is recorded and notified exactly like an automatic
    // one, and a cron schedule's own nextRunAt is undisturbed by it (claim()
    // only reschedules one-shots and otherwise advances from the spec, which
    // a manual run-now does not change the meaning of).
    if (req.method === 'POST' && sub === 'run') {
      const s = await d.schedules.get(id);
      if (s === null) {
        d.json(res, 404, { ok: false, error: `no schedule with id ${id}` });
        return true;
      }
      if (s.lastSessionId !== undefined && d.isBusy(s.lastSessionId)) {
        d.json(res, 409, { ok: false, error: 'the previous run of this schedule is still going' });
        return true;
      }
      // Test on an approved routine needs no new approval (owner, 2026-12-05);
      // a changed skill or Playbook does, and the panel offers it.
      const block = await d.routineBlock(s);
      if (block !== null) {
        d.json(res, 409, { ok: false, needsApproval: true, error: block });
        return true;
      }
      if ((await d.schedules.firesInLastHour()) >= MAX_FIRES_PER_HOUR) {
        d.json(res, 429, { ok: false, error: `${MAX_FIRES_PER_HOUR} runs in the last hour already; try again later` });
        return true;
      }
      d.fireNow(s);
      d.json(res, 200, { ok: true, started: true });
      return true;
    }
    // POST /api/schedules/:id/approve -- the owner approves the routine's skill/Playbook as they are now.
    // A route only, never a model op: a worker must not approve its own change.
    if (req.method === 'POST' && sub === 'approve') {
      const s = await d.schedules.get(id);
      if (s === null || s.skill === undefined) {
        d.json(res, 404, { ok: false, error: `no routine with id ${id}` });
        return true;
      }
      const cur = await d.currentPin(s);
      if (!cur.ok) {
        d.json(res, 400, { ok: false, error: cur.error });
        return true;
      }
      try {
        const approved = await d.schedules.approve(id, cur.pin);
        d.json(res, approved === null ? 404 : 200, approved === null ? { ok: false, error: `no routine with id ${id}` } : { ok: true, schedule: approved });
      } catch (e) {
        if (!(e instanceof MovedToCloudError) && !(e instanceof ScheduleLimitError)) throw e;
        d.json(res, 409, { ok: false, error: e.message });
      }
      return true;
    }
    d.json(res, 404, { ok: false, error: 'no such route' });
    return true;
  }
  return false;
}
