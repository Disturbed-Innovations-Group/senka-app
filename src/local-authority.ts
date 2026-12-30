import { randomUUID } from 'node:crypto';
import { authorise, hashToken, isLocalHost, isLoopback, isOwner, newToken, type AuthConfig, type AuthVerdict } from './auth.ts';

type Headers = Record<string, string | string[] | undefined>;

export const OWNER_GRANTS_PATH = '/api/owner-grants';
const credentialPath = /^\/api\/(?:keys(?:$|\/)|connect-app$|providers(?:$|\/)|accounts(?:$|\/)|cloud(?:$|\/)|push\/(?:subscribe|unsubscribe|test)$)/;
const authorityChange = /^\/api\/session\/[^/]+\/(?:approve|accept-review|desktop)$/;
const postSettings = new Set(['/api/merge-lock/break', '/api/team/mcp']);

export function ownerAction(method: string, url: URL, configured: boolean): string | null {
  const path = url.pathname;
  const credential = credentialPath.test(path);
  const changesCredentials = credential && (
    (method === 'PUT' && (path === '/api/keys' || path === '/api/providers' || /^\/api\/providers\/[^/]+\/(?:enabled|tiers)$/.test(path))) ||
    (method === 'DELETE' && path === '/api/keys') ||
    (method === 'POST' && (/^\/api\/accounts\/[^/]+\/(?:sign-in|sign-out)$/.test(path) || /^\/api\/providers\/[^/]+\/(?:verify|hub-sign-in)$/.test(path) || /^\/api\/push\//.test(path))) ||
    (path.startsWith('/api/cloud/') && ['PUT', 'POST', 'DELETE'].includes(method))
  );
  const privileged = changesCredentials || (configured && credential)
    || (configured && method !== 'GET' && /^\/api\/phone(?:$|\/)/.test(path))
    || (method === 'GET' && /^\/api\/providers\/[^/]+\/models$/.test(path))
    || (method === 'POST' && (path === '/api/connect-app' || postSettings.has(path) || authorityChange.test(path)));
  return privileged ? `${method} ${path}${url.search}` : null;
}

// The three groups a fresh install must reach before it can have an owner
// credential at all: team sign-in, accounts/keys and model settings.
const setupPath = /^\/api\/(?:cloud\/|accounts\/|keys$|connect-app$|providers(?:$|\/))/;

/**
 * A machine with no token and no people has exactly one possible owner: the
 * person at it. Only then, only from the socket's own loopback address (never a
 * header: a proxy would make every caller look local), and only for setup paths.
 * The daemon refuses to bind beyond loopback in this state (auth.ts refuseUnsafeBind).
 */
export function freshSetupOwner(cfg: AuthConfig, path: string, socketAddress: string | undefined, host: string | string[] | undefined): boolean {
  return (cfg.token ?? '') === '' && (cfg.people?.length ?? 0) === 0
    && setupPath.test(path) && isLoopback(socketAddress) && isLocalHost(host);
}

export function explicitOwner(cfg: AuthConfig, headers: Headers): AuthVerdict {
  if ((cfg.token ?? '') === '' && (cfg.people?.length ?? 0) === 0) {
    return { ok: false, status: 401, reason: 'Set up a Senka owner token before changing protected settings or permissions' };
  }
  const verdict = authorise({ ...cfg, trustLocal: false }, { headers });
  if (verdict.ok && !isOwner(verdict.who, cfg.people ?? [])) {
    return { ok: false, status: 403, reason: `this action requires an explicit Senka owner credential. An administrator can mark this account with daemon.ts owner ${JSON.stringify(verdict.who)} on the machine.` };
  }
  return verdict;
}

const MAX_TTL_SECONDS = 900;
interface Grant {
  readonly id: string;
  readonly action: string;
  readonly who: string;
  readonly expiresAt: number;
}

/** An exact HTTP action, granted by an owner. Restart revokes all outstanding grants. */
export class OwnerGrants {
  private readonly grants = new Map<string, Grant>();

  issue(action: string, who: string, seconds: number, now = Date.now()): Grant & { token: string } {
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TTL_SECONDS) {
      throw new Error(`expiresInSeconds must be an integer between 1 and ${MAX_TTL_SECONDS}`);
    }
    for (const [key, grant] of this.grants) if (grant.expiresAt <= now) this.grants.delete(key);
    const token = newToken();
    const grant = { id: randomUUID(), who, action, expiresAt: now + seconds * 1000 };
    this.grants.set(hashToken(token), grant);
    return { ...grant, token };
  }

  who(headers: Headers, action: string, cfg: AuthConfig, now = Date.now()): string | undefined {
    const header = headers['authorization'];
    if (typeof header !== 'string' || !/^Bearer /i.test(header)) return undefined;
    const key = hashToken(header.slice(7).trim());
    const grant = this.grants.get(key);
    if (grant === undefined) return undefined;
    if (grant.expiresAt <= now || !isOwner(grant.who, cfg.people ?? [])) {
      this.grants.delete(key);
      return undefined;
    }
    return grant.action === action ? grant.who : undefined;
  }

  revoke(id: string): boolean {
    for (const [key, grant] of this.grants) {
      if (grant.id === id) return this.grants.delete(key);
    }
    return false;
  }
}
