/**
 * How long the hub's subscription logins are good for, read from the files the
 * CLIs keep them in. Read-only: nothing here renews a login -- each CLI renews
 * its own when it runs (measured 2026-10-26 on senka-hub: the claude credential
 * was rewritten at the time of a run; `claude auth status` did not touch it).
 *
 * Token VALUES never leave the functions below: only an expiry, a "has a
 * refresh token" flag and the file's last write.
 */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface LoginHealth {
  /** ISO time the access token stops working, or null when unknown. */
  readonly validUntil: string | null;
  /** Whether a refresh token is held -- without one, expiry is the end. */
  readonly refreshToken: boolean;
  /** ISO time the credential file was last written (a renewal rewrites it). */
  readonly lastWritten: string | null;
  /** Past its expiry: the next run has to renew it. An early warning, not a failure. */
  readonly stale: boolean;
  /** Set when the file is missing or unreadable. */
  readonly unknown?: string;
}

function jwtExpiryMs(token: unknown): number | null {
  if (typeof token !== 'string') return null;
  const part = token.split('.')[1];
  if (part === undefined) return null;
  try {
    const exp = (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: unknown }).exp;
    return typeof exp === 'number' && Number.isFinite(exp) ? exp * 1000 : null;
  } catch {
    // Not a JWT payload: no expiry from it, said as validUntil null.
    return null;
  }
}

function read(file: string, now: number, pick: (j: Record<string, unknown>) => { exp: number | null; refresh: boolean }): LoginHealth {
  let text: string;
  let written: string | null;
  try {
    text = readFileSync(file, 'utf8');
    written = statSync(file).mtime.toISOString();
  } catch (e) {
    return { validUntil: null, refreshToken: false, lastWritten: null, stale: false, unknown: `no login file (${(e as NodeJS.ErrnoException).code ?? 'unreadable'})` };
  }
  let j: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
    j = parsed as Record<string, unknown>;
  } catch {
    // The parse error could quote the file; it is not passed on.
    return { validUntil: null, refreshToken: false, lastWritten: written, stale: false, unknown: 'the login file is not readable JSON' };
  }
  const { exp, refresh } = pick(j);
  return { validUntil: exp === null ? null : new Date(exp).toISOString(), refreshToken: refresh, lastWritten: written, stale: exp !== null && exp <= now };
}

/** Claude Code: `<home>/.claude/.credentials.json`, claudeAiOauth.expiresAt (ms). */
export function claudeLogin(home: string, now = Date.now()): LoginHealth {
  return read(join(home, '.claude', '.credentials.json'), now, (j) => {
    const o = (j['claudeAiOauth'] ?? {}) as Record<string, unknown>;
    // Measured 2026-11-09: a working login on the owner's PC holds expiresAt 0 and no
    // refresh token -- 0 is "no expiry given", never "expired in 1970".
    const exp = typeof o['expiresAt'] === 'number' && Number.isFinite(o['expiresAt']) && o['expiresAt'] > 0 ? o['expiresAt'] : null;
    return { exp, refresh: typeof o['refreshToken'] === 'string' && o['refreshToken'] !== '' };
  });
}

/** Codex CLI: `<home>/.codex/auth.json`, the access token's own `exp`. */
export function codexLogin(home: string, now = Date.now()): LoginHealth {
  return read(join(home, '.codex', 'auth.json'), now, (j) => {
    const t = (j['tokens'] ?? {}) as Record<string, unknown>;
    return { exp: jwtExpiryMs(t['access_token']), refresh: typeof t['refresh_token'] === 'string' && t['refresh_token'] !== '' };
  });
}

/**
 * Why a run of this CLI cannot succeed on the hub's login, or null. Only the
 * certain case: past its expiry with NO refresh token, so the CLI has nothing
 * to renew it with. A stale login that holds one is renewed by the run itself.
 */
export function deadLogin(cli: 'claude' | 'codex', home: string, now = Date.now()): string | null {
  const h = (cli === 'codex' ? codexLogin : claudeLogin)(home, now);
  if (h.unknown !== undefined || !h.stale || h.refreshToken) return null;
  return `the hub's ${cli === 'codex' ? 'Codex' : 'Claude'} login expired at ${h.validUntil ?? 'an unknown time'} and holds no refresh token; sign in to ${cli} on the hub again`;
}

export function hubLogins(home: string, now = Date.now()): { claude: LoginHealth; codex: LoginHealth } {
  return { claude: claudeLogin(home, now), codex: codexLogin(home, now) };
}

/**
 * The long-lived Claude sign-in for runs nobody attends (`claude setup-token`),
 * under the name the CLI itself reads. An ordinary login ends without warning
 * (2026-11-24: "reached its time limit and cannot be renewed"); this one lasts
 * about a year and its end is written down the day it is made.
 */
export const CLAUDE_TOKEN_ENV = 'CLAUDE_CODE_OAUTH_TOKEN';
/** The day it ends (YYYY-MM-DD or ISO), kept beside it: the token itself says nothing. */
export const CLAUDE_TOKEN_EXPIRES_ENV = 'SENKA_HUB_CLAUDE_TOKEN_EXPIRES';

export interface LongLived {
  /** ISO time it ends; null when nobody wrote the day down. */
  readonly expiresAt: string | null;
}

/**
 * Where scripts/hub-signin.sh keeps the long-lived sign-in it made, in the hub's
 * login home beside the CLI's own login. Read for every run, so a sign-in made
 * while the hub runs is used at once -- keys.env is read only when the container starts.
 */
export const CLAUDE_TOKEN_FILE = '.senka-claude-token.json';

const isoOf = (v: unknown): string | null => {
  const at = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
};

/**
 * The hub's long-lived Claude sign-in: the file hub-signin.sh wrote, else
 * keys.env. `token` is the VALUE, for the Claude child's environment and
 * nothing else; `mark` changes when a new one was stored.
 */
export function claudeToken(env: NodeJS.ProcessEnv, home?: string): (LongLived & { readonly token: string; readonly mark: string }) | null {
  if (home !== undefined) {
    const file = join(home, CLAUDE_TOKEN_FILE);
    try {
      const j = JSON.parse(readFileSync(file, 'utf8')) as { token?: unknown; expiresAt?: unknown; disabled?: unknown };
      // An ordinary sign-in made after it (hub-signin.sh): the hub runs on that login, and an old token in keys.env must not stand in its way.
      if (j.disabled === true) return null;
      if (typeof j.token === 'string' && j.token !== '') return { token: j.token, expiresAt: isoOf(j.expiresAt), mark: `file:${statSync(file).mtimeMs}` };
    } catch (e) {
      // No file is the usual case. A file that is there and unreadable is said: the hub would otherwise fall back in silence.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`hub: ${CLAUDE_TOKEN_FILE} is there but could not be read (${(e as NodeJS.ErrnoException).code ?? 'not JSON'}); it is not used`);
    }
  }
  const token = env[CLAUDE_TOKEN_ENV];
  if (token === undefined || token === '') return null;
  return { token, expiresAt: isoOf(env[CLAUDE_TOKEN_EXPIRES_ENV]), mark: 'env' };
}

/** Whether the hub runs Claude on the long-lived sign-in, and until when. Never the token. */
export function longLivedClaude(env: NodeJS.ProcessEnv, home?: string): LongLived | null {
  const t = claudeToken(env, home);
  return t === null ? null : { expiresAt: t.expiresAt };
}
