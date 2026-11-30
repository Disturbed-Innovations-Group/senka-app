/**
 * The hub's half of "who are you, and what may you use" (plan:
 * docs/PLAN-team-access.md, part 2, points 1, 2 and 5).
 *
 * Who you are: a Senka Cloud access token (Bearer). The hub asks the cloud's
 * own Auth -- GET /auth/v1/user with the PUBLIC anon key -- so it holds no
 * secret at all: no JWT secret, no service-role key. A yes is kept 60 s per
 * token hash (never past the token's own expiry).
 *
 * What you may: the hub calls rpc/my_hub_policy WITH THE MEMBER'S OWN TOKEN
 * for the one team this hub belongs to. The database answers only the
 * caller's own row (there is no user parameter), so a hub that is broken into
 * still cannot read anyone else's. Kept 20 s per user; `forget` drops it the
 * moment the owner says a policy changed.
 *
 * FAIL CLOSED, everywhere. Every answer that is not exactly a yes -- a network
 * error, a 5xx, a body of the wrong shape, a policy of another team, a cloud
 * without the migration -- is a refusal with its reason. Nothing here throws:
 * a throw that a caller forgot to catch would be the one way a "no" could turn
 * into a crash instead of a 403. What is NOT definitive (the cloud did not
 * answer) refuses new runs but does not end live ones; a definitive "no"
 * (the policy says so, or you are not on the team) does both.
 */

import { createHash } from 'node:crypto';

import { parseHubPolicy, type HubPolicy } from './hub-access.ts';

export interface HubCloud {
  /** The Senka Cloud project URL (https, or http to 127.0.0.1 for a local stack). */
  readonly url: string;
  /** Its publishable (anon) key. Public by design. */
  readonly key: string;
  /** The ONE team whose policies this hub enforces. */
  readonly team: string;
}

export interface HubAuthOptions {
  readonly cloud: HubCloud;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly identityTtlMs?: number;
  readonly policyTtlMs?: number;
  readonly timeoutMs?: number;
  readonly log?: (line: string) => void;
}

export type Identity =
  | { readonly ok: true; readonly userId: string }
  | { readonly ok: false; readonly status: 401 | 503; readonly error: string };

export type PolicyRead =
  | { readonly ok: true; readonly policy: HubPolicy }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 503;
      readonly error: string;
      /** True when the cloud SAID no (end live runs); false when it could not be asked (only refuse new ones). */
      readonly definitive: boolean;
    };

export const IDENTITY_TTL_MS = 60_000;
export const POLICY_TTL_MS = 20_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Three base64url parts: what a Supabase access token looks like. A hub.json token never does. */
export function looksLikeJwt(token: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
}

/** The token's own `exp` in ms, read without trusting it (the cloud checks the signature); null when unreadable. */
function expiryMs(token: string): number | null {
  try {
    const part = token.split('.')[1];
    if (part === undefined) return null;
    const exp = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    // An unreadable payload only means no expiry cap from it; the cloud's own
    // check still decides whether the token is good.
    return null;
  }
}

const hashOf = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

export class HubAuth {
  readonly team: string;
  private readonly cloud: HubCloud;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly identityTtl: number;
  private readonly policyTtl: number;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;
  private readonly identities = new Map<string, { userId: string; until: number }>();
  private readonly policies = new Map<string, { policy: HubPolicy; until: number }>();
  /** Token hashes already logged as refused: a run polling every 2 s says it once, not 45 times. */
  private readonly refused = new Set<string>();

  /**
   * Said in the hub's log. Measured 2026-10-26: a computer was refused here
   * several times and the hub logged none of it, so nobody could see why.
   */
  private logRefusal(key: string, what: string): void {
    if (this.refused.has(key)) return;
    if (this.refused.size > 1000) this.refused.clear();
    this.refused.add(key);
    this.log(`hub-auth: refused ${what}`);
  }

  constructor(o: HubAuthOptions) {
    this.cloud = { ...o.cloud, url: o.cloud.url.replace(/\/+$/, '') };
    this.team = o.cloud.team;
    this.fetchFn = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.identityTtl = o.identityTtlMs ?? IDENTITY_TTL_MS;
    this.policyTtl = o.policyTtlMs ?? POLICY_TTL_MS;
    this.timeoutMs = o.timeoutMs ?? 8_000;
    this.log = o.log ?? ((l: string) => console.log(l));
  }

  /** One request to the cloud. Never throws: a failure is `null` with the reason logged. */
  private async ask(path: string, init: { method: string; token: string; body?: unknown }): Promise<{ status: number; body: unknown } | null> {
    try {
      const r = await this.fetchFn(`${this.cloud.url}${path}`, {
        method: init.method,
        headers: { apikey: this.cloud.key, authorization: `Bearer ${init.token}`, 'content-type': 'application/json' },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await r.text();
      let body: unknown = null;
      try {
        body = text === '' ? null : JSON.parse(text);
      } catch {
        // Not JSON (a proxy page): only the status is used, and a 200 without
        // the expected JSON is refused by the shape checks below.
        body = null;
      }
      return { status: r.status, body };
    } catch (e) {
      this.log(`hub-auth: ${init.method} ${path} could not reach Senka Cloud: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** Who holds this token. Cached 60 s per token hash, never past the token's expiry. */
  async identify(token: string): Promise<Identity> {
    try {
      const key = hashOf(token);
      const now = this.now();
      const hit = this.identities.get(key);
      if (hit !== undefined && hit.until > now) return { ok: true, userId: hit.userId };
      this.identities.delete(key);
      const exp = expiryMs(token);
      if (exp !== null && exp <= now) {
        this.logRefusal(key, `an expired Senka Cloud sign-in (expired ${new Date(exp).toISOString()})`);
        return { ok: false, status: 401, error: 'your Senka Cloud sign-in has expired; sign in again' };
      }

      const r = await this.ask('/auth/v1/user', { method: 'GET', token });
      if (r === null) return { ok: false, status: 503, error: 'the hub could not check your sign-in with Senka Cloud; try again in a moment' };
      if (r.status === 401 || r.status === 403) {
        this.logRefusal(key, `a Senka Cloud sign-in the cloud rejected (${r.status})`);
        return { ok: false, status: 401, error: 'your Senka Cloud sign-in is not valid on this hub (expired, signed out, or another project); sign in again' };
      }
      const id = (r.body as { id?: unknown } | null)?.id;
      if (r.status !== 200 || typeof id !== 'string' || !UUID.test(id)) {
        this.log(`hub-auth: /auth/v1/user answered ${r.status} without a user id`);
        return { ok: false, status: 503, error: `the hub could not check your sign-in with Senka Cloud (it answered ${r.status})` };
      }
      const until = Math.min(now + this.identityTtl, exp ?? Number.POSITIVE_INFINITY);
      this.identities.set(key, { userId: id, until });
      if (this.identities.size > 5000) this.identities.delete(this.identities.keys().next().value as string);
      return { ok: true, userId: id };
    } catch (e) {
      this.log(`hub-auth: identify failed: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, status: 503, error: 'the hub could not check your sign-in' };
    }
  }

  /**
   * The caller's policy on this hub's team, read with THEIR token. Cached 20 s
   * per user; only a good answer is cached, so a refusal is asked again.
   */
  async policy(userId: string, token: string): Promise<PolicyRead> {
    try {
      const now = this.now();
      const hit = this.policies.get(userId);
      if (hit !== undefined && hit.until > now) return { ok: true, policy: hit.policy };
      this.policies.delete(userId);

      const r = await this.ask('/rest/v1/rpc/my_hub_policy', { method: 'POST', token, body: { p_team: this.team } });
      if (r === null) return { ok: false, status: 503, error: 'the hub could not read your server access from Senka Cloud; try again in a moment', definitive: false };
      const code = (r.body as { code?: unknown } | null)?.code;
      if (r.status === 401) return { ok: false, status: 401, error: 'your Senka Cloud sign-in is not valid on this hub; sign in again', definitive: false };
      if (code === '42501') return { ok: false, status: 403, error: 'you are not on the team this hub belongs to', definitive: true };
      if (r.status === 404 && (code === 'PGRST202' || code === 'PGRST205' || code === '42P01')) {
        return { ok: false, status: 503, error: 'Senka Cloud has no server access settings yet (the update is not installed)', definitive: false };
      }
      if (r.status !== 200 || !Array.isArray(r.body)) {
        this.log(`hub-auth: my_hub_policy answered ${r.status}`);
        return { ok: false, status: 503, error: `the hub could not read your server access (Senka Cloud answered ${r.status})`, definitive: false };
      }
      const p = parseHubPolicy(r.body[0]);
      // Another person's row, or another team's, is never used -- whatever
      // sent it. Refused like an unreadable answer.
      if (p === null || p.userId !== userId || p.teamId !== this.team) {
        this.log('hub-auth: my_hub_policy answered a row that is not this person on this team');
        return { ok: false, status: 503, error: 'the hub could not read your server access (an unexpected answer)', definitive: false };
      }
      this.policies.set(userId, { policy: p, until: now + this.policyTtl });
      return { ok: true, policy: p };
    } catch (e) {
      this.log(`hub-auth: policy read failed: ${e instanceof Error ? e.message : String(e)}`);
      return { ok: false, status: 503, error: 'the hub could not read your server access', definitive: false };
    }
  }

  /** Drop the cached policy of one person: the next check asks the cloud. */
  forget(userId: string): void {
    this.policies.delete(userId);
  }
}
