/**
 * Settings -> Team -> "Edit access": the daemon's routes for who may use which
 * model on the hub (plan: docs/PLAN-team-access.md, part 3).
 *
 *   GET  /api/cloud/hub/policies   the model list, my own policy, and -- for
 *                                  the owner and admins -- everyone's + seats
 *                                  (only the owner may edit: canEdit)
 *   POST /api/cloud/hub/policies   {userId, access, seats, models}: set one
 *                                  member's policy, then tell the hub
 *
 * Kept out of daemon.ts (like team-routes.ts) so they can be driven with a
 * stubbed cloud. The daemon calls `hubPolicyRoute` from inside cloudRoute, so
 * the owner-only and credential gates on /api/cloud/* apply unchanged.
 *
 * The rule "only the team owner" (decision D2) is the DATABASE's
 * (set_hub_policy, create_invite). This file
 * passes the person's own sign-in through and maps the database's refusal
 * (42501) to HTTP 403 -- it never decides on its own who may.
 */

import { CloudError, type Cloud, type TeamRole } from './cloud.ts';
import { HUB_MODELS, checkPolicyInput, parseHubPolicy } from './hub-access.ts';
import type { HubTarget } from './hub-protocol.ts';

export type HubRouteCloud = Pick<Cloud, 'teams' | 'currentTeam' | 'hubPolicies' | 'hubSeats' | 'myHubPolicy' | 'setHubPolicy' | 'hubToken' | 'loadTeamHub' | 'setTeamHub' | 'setHubReserve'>;

export interface HubRouteDeps {
  readonly cloud: HubRouteCloud;
  /** The hub this computer uses (SENKA_HUB_URL/TOKEN), or null: then nobody is told. */
  readonly hubTarget: () => HubTarget | null;
  readonly fetch?: typeof fetch;
  readonly log?: (line: string) => void;
}

export interface HubRouteResult {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tell the hub a policy changed, so it drops its cache and ends the member's
 * runs that are no longer allowed. The write already happened; a hub that did
 * not hear is REPORTED beside it, never folded into success -- the hub then
 * catches up within its 20 s cache.
 */
async function tellHub(deps: HubRouteDeps, team: string, userId: string): Promise<{ notified: boolean; hubError?: string }> {
  const target = deps.hubTarget();
  if (target === null) return { notified: false, hubError: 'no hub is configured on this computer; the hub picks the change up within 20 s' };
  const log = deps.log ?? ((l: string) => console.warn(l));
  try {
    const token = await deps.cloud.hubToken();
    const r = await (deps.fetch ?? fetch)(`${target.url}/hub/policy-changed`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ team, userId }),
      signal: AbortSignal.timeout(10_000),
    });
    if (r.ok) return { notified: true };
    let why = `the hub answered ${r.status}`;
    try {
      const b = (await r.json()) as { error?: unknown };
      if (typeof b.error === 'string' && b.error !== '') why = `${why}: ${b.error.slice(0, 200)}`;
    } catch {
      // A non-JSON answer: the status alone says it.
    }
    log(`hub access: policy saved, but ${why}`);
    return { notified: false, hubError: `${why}; the hub picks the change up within 20 s` };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    log(`hub access: policy saved, but the hub could not be told: ${why}`);
    return { notified: false, hubError: `the hub could not be reached (${why}); it picks the change up within 20 s` };
  }
}

/** The hub's ledger for the owner's overview; a hub that cannot say is reported, never shown as 0% used. */
async function hubBudgets(deps: HubRouteDeps): Promise<{ budgets: unknown } | { budgetsError: string }> {
  const target = deps.hubTarget();
  if (target === null) return { budgetsError: 'no hub is configured on this computer' };
  try {
    const token = await deps.cloud.hubToken();
    const r = await (deps.fetch ?? fetch)(`${target.url}/hub/budgets`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    const b = (await r.json().catch(() => null)) as { pools?: unknown; error?: unknown } | null;
    if (!r.ok || b === null || typeof b.pools !== 'object' || b.pools === null) {
      return { budgetsError: `the hub answered ${r.status}${typeof b?.error === 'string' ? `: ${b.error.slice(0, 200)}` : ''}` };
    }
    return { budgets: b.pools };
  } catch (e) {
    return { budgetsError: `the hub could not be reached (${e instanceof Error ? e.message : String(e)})` };
  }
}

/** The routes above, or null when the path is not one of them. Other failures are thrown to cloudRoute. */
export async function hubPolicyRoute(
  deps: HubRouteDeps,
  method: string,
  path: string,
  readBody: () => Promise<Record<string, unknown>>,
): Promise<HubRouteResult | null> {
  // The team's hub address (F3): the owner sets it, every member's Senka reads it.
  if (path === '/api/cloud/hub/url') {
    if (method !== 'POST') return { status: 405, body: { ok: false, error: 'POST' } };
    const b = await readBody();
    const url = typeof b['url'] === 'string' ? b['url'] : '';
    try {
      return { status: 200, body: { ok: true, hubUrl: await deps.cloud.setTeamHub(url) } };
    } catch (e) {
      if (e instanceof CloudError && e.code === '42501') return { status: 403, body: { ok: false, error: e.message } };
      if (e instanceof CloudError && e.code === '22023') return { status: 400, body: { ok: false, error: e.message } };
      throw e;
    }
  }
  // The owner's guaranteed share of every hub subscription (hub-budget.ts); the database checks who.
  if (path === '/api/cloud/hub/reserve') {
    if (method !== 'POST') return { status: 405, body: { ok: false, error: 'POST' } };
    const raw = (await readBody())['pct'];
    const pct = raw === null || raw === '' || raw === undefined ? null : Number(raw);
    if (pct !== null && !(Number.isFinite(pct) && pct > 0 && pct < 100)) return { status: 400, body: { ok: false, error: 'the reserve is a percentage above 0 and below 100, or empty for none' } };
    try {
      const reservePct = await deps.cloud.setHubReserve(pct);
      // The hub reads the reserve with each member's policy; its 20 s cache picks the change up.
      return { status: 200, body: { ok: true, reservePct } };
    } catch (e) {
      if (e instanceof CloudError && e.code === '42501') return { status: 403, body: { ok: false, error: e.message } };
      if (e instanceof CloudError && e.code === '22023') return { status: 400, body: { ok: false, error: e.message } };
      throw e;
    }
  }
  if (path !== '/api/cloud/hub/policies') return null;
  const c = deps.cloud;
  try {
    if (method === 'GET') {
      const team = c.currentTeam();
      const teams = await c.teams();
      const role: TeamRole | null = teams.find((t) => t.id === team)?.role ?? null;
      // The owner edits; an admin reads everyone's (decision D2). Only what the
      // screen draws -- the database refuses an admin's write either way.
      const canEdit = role === 'owner';
      const canRead = canEdit || role === 'admin';
      const mineRow = await c.myHubPolicy();
      const mine = parseHubPolicy(mineRow);
      // A row the client cannot read is not shown as "no access" either: the
      // screen says it could not read it, rather than drawing a guess.
      const mineError = mine === null ? 'your server access could not be read' : null;
      let policies: unknown[] | null = null;
      let seats: unknown[] | null = null;
      if (canRead) [policies, seats] = await Promise.all([c.hubPolicies(), c.hubSeats()]);
      // Who used how much of each subscription: the hub measures it, only the owner sees it.
      const usage = canEdit ? await hubBudgets(deps) : null;
      return {
        status: 200,
        body: {
          ok: true,
          available: true,
          role,
          canEdit,
          userId: mine?.userId ?? null,
          hubUrl: await c.loadTeamHub(),
          models: HUB_MODELS.map((m) => ({ id: m.id, provider: m.provider, providerLabel: m.providerLabel, cli: m.cli })),
          mine,
          mineError,
          policies,
          seats,
          ...(usage !== null ? usage : {}),
        },
      };
    }
    if (method === 'POST') {
      const b = await readBody();
      const userId = typeof b['userId'] === 'string' ? b['userId'] : '';
      if (!UUID.test(userId)) return { status: 400, body: { ok: false, error: 'userId must be a member id' } };
      const input = checkPolicyInput(b);
      if (typeof input === 'string') return { status: 400, body: { ok: false, error: input } };
      const team = c.currentTeam();
      const version = await c.setHubPolicy(userId, input.access, input.seats, input.models, { week: input.budgetWeekPct, fiveHour: input.budget5hPct });
      const hub = await tellHub(deps, team, userId);
      return { status: 200, body: { ok: true, version, ...hub } };
    }
    return { status: 405, body: { ok: false, error: 'GET or POST' } };
  } catch (e) {
    if (e instanceof CloudError) {
      // The database said no: anyone but the owner (decision D2).
      if (e.code === '42501') return { status: 403, body: { ok: false, error: e.message } };
      // The cloud predates the migration: not an error for a READ, the panel
      // hides the buttons. A write is never "unavailable" -- it failed.
      if (method === 'GET' && e.isUnavailable()) {
        return { status: 200, body: { ok: true, available: false, reason: 'server access needs a Senka Cloud update', models: [] } };
      }
    }
    throw e;
  }
}
