/**
 * One-click connectors: Gmail, Google Drive, Google Calendar and Notion, as
 * owner-only MCP servers (owner, 2026-12-07: "katalog aplikacija koje se povežu
 * jednim klikom").
 *
 * The catalog (config/connectors.json) names what each app may do -- its URL,
 * its OAuth scopes and the exact tool allowlist -- and holds no secret. The
 * secrets live where every other secret on this machine lives, the DPAPI vault,
 * under NAMES only. This module never reads a value from the vault itself: it
 * asks `scripts/connector-vault.ps1` to store or remove a token, and gets the
 * client id/secret back from the launcher's environment by name, the same way
 * run-daemon.ps1 hands the MCP keys to the daemon.
 *
 * The OAuth flow is desktop-style: PKCE + a `state` held in memory (10
 * minutes), and the provider redirects back to a one-off plain-HTTP listener on
 * 127.0.0.1 -- NOT to the daemon's own port, which speaks only TLS when it has
 * a certificate, and a loopback redirect is http. The access token lives only in
 * memory; the refresh token goes straight into the vault, again every time the
 * provider rotates it. No model, log or API response ever sees a token value.
 *
 * The roster (src/mcp-roster.ts) turns each connected, enabled connector into a
 * plain `senka`-source entry with `ownerOnly: true`, so every existing guard --
 * owner-only filtering, the allowlist, the team hub's refusal -- applies to it
 * without a separate code path.
 */

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';

// ---------------------------------------------------------------------------
// Catalog shape (config/connectors.json)

export interface ArgGuardRule {
  readonly when: Record<string, unknown>;
  readonly reason?: string;
}

export interface ArgGuards {
  /** `note` is put in front of the tool's description: what no argument check can decide. */
  readonly [tool: string]: { readonly note?: string; readonly reject: readonly ArgGuardRule[] };
}

export interface ConnectorDef {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly description: string;
  readonly access: string;
  /** The auth group (config/connectors.json `auth`): one Google approval covers Gmail, Drive and Calendar. */
  readonly auth: string;
  readonly url: string;
  readonly scopes: readonly string[];
  readonly allowTools: readonly string[];
  readonly denyTools?: readonly string[];
  readonly argGuards?: ArgGuards;
}

export interface AuthDef {
  readonly authorizeUrl: string;
  readonly tokenUrl: string;
  readonly revokeUrl?: string;
  /** Dynamic client registration (RFC 7591): a public client is made on Connect, no secret. Notion MCP. */
  readonly registrationUrl?: string;
  /** The protected resource the token is for (RFC 8707). */
  readonly resource?: string;
  readonly clientIdName?: string;
  readonly clientSecretName?: string;
  readonly refreshTokenName: string;
  readonly extraParams?: Readonly<Record<string, string>>;
}

export interface Catalog {
  readonly connectors: readonly ConnectorDef[];
  readonly auth: Readonly<Record<string, AuthDef>>;
}

export type CatalogRead = { readonly ok: true; readonly catalog: Catalog } | { readonly ok: false; readonly error: string };

/** What the roster needs for one connected connector: fresh auth headers on demand. */
export interface ConnectorRuntime {
  readonly authHeaders: (force?: boolean) => Promise<Readonly<Record<string, string>>>;
}

// ---------------------------------------------------------------------------
// Pure helpers (tested directly)

/** PKCE: a random verifier and its S256 challenge, so the code exchange is safe without a client secret. */
export function makePkce(): { readonly verifier: string; readonly challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** Does `actual` contain `pattern` (an object/array may match a subset)? */
function contains(actual: unknown, pattern: unknown): boolean {
  if (pattern === null || typeof pattern !== 'object') return actual === pattern;
  if (Array.isArray(pattern)) {
    if (!Array.isArray(actual)) return false;
    return pattern.every((p) => actual.some((a) => contains(a, p)));
  }
  if (actual === null || typeof actual !== 'object') return false;
  return Object.entries(pattern).every(
    ([k, v]) => Object.prototype.hasOwnProperty.call(actual, k) && contains((actual as Record<string, unknown>)[k], v),
  );
}

/**
 * One connector call that the allowlist cannot express as a tool name. The
 * catalog's `argGuards` reject a call whose ARGUMENTS cross a line -- Notion's
 * `create_pages` writing into the personal memory, or creating a Skill that
 * gets shared with the team. Returns why the call is refused, or null.
 */
export function argGuardViolation(guards: ArgGuards | undefined, bareName: string, args: Record<string, unknown>): string | null {
  const forTool = guards?.[bareName];
  if (forTool === undefined) return null;
  for (const rule of forTool.reject) {
    if (contains(args, rule.when)) return rule.reason ?? 'this action is not allowed for this app';
  }
  return null;
}

/** The email out of an id_token, when the provider sends one -- otherwise ''. */
function jwtEmail(token: string | undefined): string {
  if (token === undefined || token === '') return '';
  try {
    const payload = token.split('.')[1] ?? '';
    const obj = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: string };
    return typeof obj.email === 'string' ? obj.email : '';
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Catalog reading

const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export async function readCatalog(path: string): Promise<CatalogRead> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return { ok: false, error: `${path}: missing` };
  }
  let top: unknown;
  try {
    top = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (e) {
    return { ok: false, error: `${path}: not valid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
  if (!isObj(top)) return { ok: false, error: `${path}: not a JSON object` };

  const connectors: ConnectorDef[] = [];
  for (const c of Array.isArray(top['connectors']) ? (top['connectors'] as unknown[]) : []) {
    if (!isObj(c)) return { ok: false, error: `${path}: a connector is not an object` };
    const id = typeof c['id'] === 'string' ? c['id'] : '';
    const auth = typeof c['auth'] === 'string' ? c['auth'] : '';
    const url = typeof c['url'] === 'string' ? c['url'] : '';
    if (id === '' || auth === '' || url === '') return { ok: false, error: `${path}: connector "${id}" needs id, auth and url` };
    connectors.push({
      id,
      name: typeof c['name'] === 'string' ? c['name'] : id,
      icon: typeof c['icon'] === 'string' ? c['icon'] : '',
      description: typeof c['description'] === 'string' ? c['description'] : '',
      access: typeof c['access'] === 'string' ? c['access'] : '',
      auth,
      url,
      scopes: strArr(c['scopes']),
      allowTools: strArr(c['allowTools']),
      ...(Array.isArray(c['denyTools']) && c['denyTools'].length > 0 ? { denyTools: strArr(c['denyTools']) } : {}),
      ...(isObj(c['argGuards']) ? { argGuards: c['argGuards'] as ArgGuards } : {}),
    });
  }

  const auth: Record<string, AuthDef> = {};
  for (const [k, a] of Object.entries(isObj(top['auth']) ? top['auth'] : {})) {
    if (!isObj(a)) return { ok: false, error: `${path}: auth "${k}" is not an object` };
    const authorizeUrl = typeof a['authorizeUrl'] === 'string' ? a['authorizeUrl'] : '';
    const tokenUrl = typeof a['tokenUrl'] === 'string' ? a['tokenUrl'] : '';
    const refreshTokenName = typeof a['refreshTokenName'] === 'string' ? a['refreshTokenName'] : '';
    if (authorizeUrl === '' || tokenUrl === '' || refreshTokenName === '') return { ok: false, error: `${path}: auth "${k}" needs authorizeUrl, tokenUrl and refreshTokenName` };
    auth[k] = {
      authorizeUrl,
      tokenUrl,
      refreshTokenName,
      ...(typeof a['revokeUrl'] === 'string' ? { revokeUrl: a['revokeUrl'] } : {}),
      ...(typeof a['registrationUrl'] === 'string' ? { registrationUrl: a['registrationUrl'] } : {}),
      ...(typeof a['resource'] === 'string' ? { resource: a['resource'] } : {}),
      ...(typeof a['clientIdName'] === 'string' ? { clientIdName: a['clientIdName'] } : {}),
      ...(typeof a['clientSecretName'] === 'string' ? { clientSecretName: a['clientSecretName'] } : {}),
      ...(isObj(a['extraParams']) ? { extraParams: Object.fromEntries(Object.entries(a['extraParams']).filter(([, v]) => typeof v === 'string') as [string, string][]) } : {}),
    };
  }
  return { ok: true, catalog: { connectors, auth } };
}

/** The secret NAMES a catalog points at (client id/secret, refresh token). Never the values. */
export function connectorSecretNames(catalog: Catalog): string[] {
  const names = new Set<string>();
  for (const a of Object.values(catalog.auth)) {
    if (a.clientIdName !== undefined) names.add(a.clientIdName);
    if (a.clientSecretName !== undefined) names.add(a.clientSecretName);
    names.add(a.refreshTokenName);
  }
  return [...names];
}

/**
 * Take the connectors' secrets OUT of the environment before any child process
 * exists (same reason as mcp.ts sealReferencedVars): a model's shell would
 * otherwise inherit a refresh token. The name prefixes are taken too, so a
 * broken catalog cannot leave them behind.
 */
export function sealNames(names: readonly string[], env: Record<string, string | undefined> = process.env): Record<string, string> {
  const sealed: Record<string, string> = {};
  for (const name of new Set([...names, ...Object.keys(env).filter((k) => /^(GOOGLE_SENKA_|NOTION_MCP_)/.test(k))])) {
    const v = env[name];
    if (v !== undefined) sealed[name] = v;
    delete env[name];
  }
  return sealed;
}

// ---------------------------------------------------------------------------
// State (state/connectors.json)

interface Account {
  readonly account: string;
  readonly connectedAt: string;
  /** The provider ended the grant (invalid_grant): the card says Reconnect. */
  expired?: boolean;
}

interface ConnectorState {
  accounts: Record<string, Account>;
  disabled: string[];
}

export const RECONNECT = 'login expired -- click Reconnect in Settings → Apps';

// ---------------------------------------------------------------------------
// The hub

export interface ConnectorHubOptions {
  readonly catalogPath: string;
  readonly statePath: string;
  /** scripts/connector-vault.ps1, run with powershell.exe. */
  readonly vaultScript: string;
  /** The secrets sealed out of the launcher's environment, by name -- never printed. */
  readonly env: () => Readonly<Record<string, string | undefined>>;
  readonly log?: (line: string) => void;
  /** Every token this hub receives, so the log redactor knows it. */
  readonly onSecret?: (value: string) => void;
  /** The set of connected apps changed: the roster reads its list again. */
  readonly onChange?: () => void;
  /** Test hook: replaces the powershell vault writer entirely (records what would be stored). */
  readonly runVault?: (action: 'store' | 'remove', name: string, value?: string) => Promise<string>;
}

interface PendingFlow {
  readonly group: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly createdAt: number;
  readonly close: () => void;
}

export interface ConnectorCard {
  readonly id: string;
  readonly name: string;
  readonly icon: string;
  readonly description: string;
  readonly access: string;
  readonly tools: number;
  readonly connected: boolean;
  readonly expired: boolean;
  readonly account: string;
  readonly connectedAt: string;
  readonly warning: string;
}

const NOT_ARRIVED = 'The saved login did not reach Senka, so this app does not work yet: restart the whole Senka task, or Disconnect and Connect again.';
const FLOW_TTL_MS = 10 * 60_000;
const HTTP_TIMEOUT_MS = 30_000;
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class ConnectorHub {
  private readonly opts: ConnectorHubOptions;
  private catalogCache: Catalog | null | undefined;
  private readonly pending = new Map<string, PendingFlow>();
  private readonly tokens = new Map<string, { readonly access: string; readonly expiresAt: number }>();
  /** Values newer than the environment the daemon started with; '' = removed. */
  private readonly newer = new Map<string, string>();
  /** One refresh per grant at a time: Notion rotates the token, and a second use of the old one ends the grant. */
  private readonly refreshing = new Map<string, Promise<string>>();
  /** Groups whose rotated token was not saved. */
  private readonly unsaved = new Set<string>();
  /** connect, callback, refresh and disconnect run one at a time: they share the saved logins and one state file. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(opts: ConnectorHubOptions) {
    this.opts = opts;
  }

  private log(line: string): void {
    (this.opts.log ?? ((l: string) => console.error(l)))(line);
  }

  private async catalog(): Promise<Catalog> {
    if (this.catalogCache === undefined) {
      const r = await readCatalog(this.opts.catalogPath);
      if (!r.ok) this.log(r.error);
      this.catalogCache = r.ok ? r.catalog : null;
    }
    if (this.catalogCache === null) throw new Error('connector catalog unreadable');
    return this.catalogCache;
  }

  /** A missing file is "nothing connected"; an unreadable one is an error, never silently overwritten. */
  private async loadState(): Promise<ConnectorState> {
    let raw: string;
    try {
      raw = await readFile(this.opts.statePath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { accounts: {}, disabled: [] };
      throw new Error(`connector state unreadable: ${msg(e)}`);
    }
    let v: Partial<ConnectorState>;
    try {
      v = JSON.parse(raw.replace(/^﻿/, '')) as Partial<ConnectorState>;
    } catch (e) {
      throw new Error(`connector state is not valid JSON (${this.opts.statePath}): ${msg(e)}`);
    }
    return {
      accounts: isObj(v.accounts) ? (v.accounts as Record<string, Account>) : {},
      disabled: strArr(v.disabled),
    };
  }

  private async saveState(s: ConnectorState): Promise<void> {
    // Written aside and renamed: a half-written file would refuse every later read.
    await writeFile(`${this.opts.statePath}.tmp`, JSON.stringify(s, null, 2), 'utf8');
    await rename(`${this.opts.statePath}.tmp`, this.opts.statePath);
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private envVal(name: string | undefined): string {
    if (name === undefined) return '';
    return this.newer.get(name) ?? this.opts.env()[name]?.trim() ?? '';
  }

  /** One store/remove through scripts/connector-vault.ps1. The value goes only through stdin. */
  private runVault(action: 'store' | 'remove', name: string, value?: string): Promise<string> {
    if (this.opts.runVault !== undefined) return this.opts.runVault(action, name, value);
    return new Promise((resolve, reject) => {
        const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this.opts.vaultScript, '-Action', action, '-Name', name];
        const child = spawn('powershell.exe', args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 60_000 });
        let out = '';
        let err = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d: string) => (out += d));
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d: string) => (err += d));
        child.on('error', reject);
        // A child that died before reading: 'close' below reports it.
        child.stdin.on('error', () => {});
        child.on('close', (code) => {
          if (code === 0) return resolve(out.trim());
          // The writer's own words go to the log; the page gets a fixed sentence.
          this.log(`vault ${action} ${name} failed (exit ${code}): ${err.trim()}`);
          reject(new Error("the vault writer failed -- see Senka's log"));
        });
        child.stdin.end(value !== undefined ? `${value}\n` : '');
    });
  }

  private async vaultStore(name: string, value: string): Promise<void> {
    const out = await this.runVault('store', name, value);
    if (!out.startsWith(`stored ${name} `)) throw new Error(out === '' ? 'vault wrote nothing' : out);
  }

  private async vaultRemove(name: string): Promise<void> {
    const out = await this.runVault('remove', name);
    if (!/^(removed|absent) /.test(out)) throw new Error(out === '' ? 'vault wrote nothing' : out);
  }

  /** POST and read JSON. The error carries the status and the OAuth `error` code only -- never the body. */
  private async post(url: string, body: URLSearchParams | string): Promise<Record<string, unknown>> {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': typeof body === 'string' ? 'application/json' : 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const obj = isObj(json) ? json : {};
    if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}${typeof obj['error'] === 'string' ? `: ${obj['error']}` : ''}`);
    return obj;
  }

  private cacheAccess(group: string, json: Record<string, unknown>): string {
    const access = typeof json['access_token'] === 'string' ? json['access_token'] : '';
    if (access === '') return '';
    const expiresIn = typeof json['expires_in'] === 'number' && json['expires_in'] > 0 ? json['expires_in'] : 3600;
    this.opts.onSecret?.(access);
    this.tokens.set(group, { access, expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000 });
    return access;
  }

  private accessToken(group: string, force: boolean): Promise<string> {
    const cached = this.tokens.get(group);
    if (!force && cached !== undefined && Date.now() < cached.expiresAt) return Promise.resolve(cached.access);
    let p = this.refreshing.get(group);
    if (p === undefined) {
      p = this.inTurn(() => this.refresh(group)).finally(() => this.refreshing.delete(group));
      this.refreshing.set(group, p);
    }
    return p;
  }

  private async refresh(group: string): Promise<string> {
    const auth = (await this.catalog()).auth[group];
    const account = (await this.loadState()).accounts[group];
    if (auth === undefined || account === undefined) throw new Error(`${group}: not connected`);
    if (account.expired === true) throw new Error(`${group}: ${RECONNECT}`);
    const refresh = this.envVal(auth.refreshTokenName);
    if (refresh === '') throw new Error(`${group}: no saved login -- disconnect and connect again in Settings → Apps`);
    const params = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refresh, client_id: this.envVal(auth.clientIdName) });
    if (auth.clientSecretName !== undefined) params.set('client_secret', this.envVal(auth.clientSecretName));
    if (auth.resource !== undefined) params.set('resource', auth.resource);
    let json: Record<string, unknown>;
    try {
      json = await this.post(auth.tokenUrl, params);
    } catch (e) {
      if (!msg(e).endsWith('invalid_grant')) throw e;
      const state = await this.loadState();
      const a = state.accounts[group];
      if (a !== undefined) {
        a.expired = true;
        await this.saveState(state);
      }
      this.tokens.delete(group);
      throw new Error(`${group}: ${RECONNECT}`);
    }
    // A rotated refresh token replaces the one just used; losing it ends the login at the next restart.
    const rotated = typeof json['refresh_token'] === 'string' ? json['refresh_token'] : '';
    if (rotated !== '' && rotated !== refresh) {
      this.newer.set(auth.refreshTokenName, rotated);
      this.opts.onSecret?.(rotated);
      try {
        await this.vaultStore(auth.refreshTokenName, rotated);
        this.unsaved.delete(group);
      } catch (e) {
        this.unsaved.add(group);
        this.log(`${group}: the new login token was NOT saved (${msg(e)}); it works until Senka restarts`);
      }
    }
    const access = this.cacheAccess(group, json);
    if (access === '') throw new Error(`${group}: no access token in the refresh answer`);
    return access;
  }

  // -------------------------------------------------------------------------
  // The routes behind it

  /** What Settings → Apps draws: one card per app, connected or not, never a token. */
  async list(): Promise<{ readonly cards: readonly ConnectorCard[] }> {
    const catalog = await this.catalog();
    const state = await this.loadState();
    const cards = catalog.connectors.map((def): ConnectorCard => {
      const account = state.accounts[def.auth];
      const on = account !== undefined && !state.disabled.includes(def.id);
      return {
        id: def.id,
        name: def.name,
        icon: def.icon,
        description: def.description,
        access: def.access,
        tools: def.allowTools.length,
        connected: on && account.expired !== true,
        expired: on && account.expired === true,
        account: account?.account ?? '',
        connectedAt: account?.connectedAt ?? '',
        warning:
          !on || account.expired === true ? ''
          // The launcher reads its key names only when it starts, so a restart of the daemon alone can arrive without the login.
          : this.envVal(catalog.auth[def.auth]?.refreshTokenName) === '' ? NOT_ARRIVED
          : this.unsaved.has(def.auth) ? 'The renewed login could not be saved: reconnect after the next restart.'
          : '',
      };
    });
    return { cards };
  }

  private cancelFlows(group: string): void {
    for (const [k, v] of this.pending) {
      if (v.group !== group) continue;
      this.pending.delete(k);
      v.close();
    }
  }

  /** The one-off loopback listener the provider redirects to. Only a pending `state` is answered. */
  private async listen(): Promise<{ readonly server: Server; readonly redirectUri: string }> {
    const server = createServer((req, res) => {
      // A request line URL cannot parse (`//[`) would otherwise throw out of the handler and take the daemon down.
      const url = URL.parse(req.url ?? '/', 'http://127.0.0.1');
      const state = url?.searchParams.get('state') ?? '';
      const say = (status: number, text: string): void => {
        res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
        res.end(text);
      };
      if (req.method !== 'GET' || url?.pathname !== '/callback' || !this.pending.has(state)) return say(404, 'Not a Senka connection link.');
      this.callback(state, url.searchParams.get('code') ?? '', url.searchParams.get('error') ?? '')
        .then((r) => say(r.ok ? 200 : 400, r.ok ? 'Connected. You can close this tab and go back to Senka.' : `Not connected: ${r.error}`))
        .catch((e: unknown) => {
          this.log(`callback failed: ${msg(e)}`);
          say(500, `Not connected: ${msg(e)}`);
        });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const a = server.address();
    if (a === null || typeof a === 'string') throw new Error('no loopback port');
    return { server, redirectUri: `http://127.0.0.1:${a.port}/callback` };
  }

  /** Begin the flow for one app. The daemon opens the returned URL in the system browser. */
  connect(id: string): Promise<{ ok: true; url: string; alreadyConnected: boolean } | { ok: false; error: string }> {
    return this.inTurn(() => this.connectNow(id));
  }

  private async connectNow(id: string): Promise<{ ok: true; url: string; alreadyConnected: boolean } | { ok: false; error: string }> {
    const catalog = await this.catalog();
    const def = catalog.connectors.find((c) => c.id === id);
    if (def === undefined) return { ok: false, error: 'no such connector' };
    const auth = catalog.auth[def.auth];
    if (auth === undefined) return { ok: false, error: `no auth for ${def.auth}` };
    const state = await this.loadState();

    // The auth GROUP is already approved: enabling one more card (Gmail after
    // Drive) needs no browser -- the token already covers it.
    const known = state.accounts[def.auth];
    if (known !== undefined && known.expired !== true) {
      if (state.disabled.includes(id)) {
        await this.saveState({ ...state, disabled: state.disabled.filter((d) => d !== id) });
        this.opts.onChange?.();
      }
      return { ok: true, url: '', alreadyConnected: true };
    }

    let clientId = auth.registrationUrl === undefined ? this.envVal(auth.clientIdName) : '';
    if (auth.registrationUrl === undefined && clientId === '') return { ok: false, error: `${auth.clientIdName ?? 'client id'} is not set in the vault` };

    this.cancelFlows(def.auth);
    const { server, redirectUri } = await this.listen();
    // shortcut: a new public client per Connect (the redirect port is new each time);
    // Connect happens only when there is no live grant, so nothing is orphaned.
    if (auth.registrationUrl !== undefined) {
      try {
        const reg = await this.post(
          auth.registrationUrl,
          JSON.stringify({
            client_name: 'Senka',
            redirect_uris: [redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
          }),
        );
        clientId = typeof reg['client_id'] === 'string' ? reg['client_id'] : '';
        if (clientId === '') throw new Error('the answer has no client_id');
      } catch (e) {
        server.close();
        return { ok: false, error: `${def.name} did not register Senka: ${msg(e)}` };
      }
    }

    const pkce = makePkce();
    const flowState = randomBytes(16).toString('hex');
    const scopes = [...new Set(catalog.connectors.filter((c) => c.auth === def.auth).flatMap((c) => c.scopes))];
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      state: flowState,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
    });
    if (scopes.length > 0) params.set('scope', scopes.join(' '));
    if (auth.resource !== undefined) params.set('resource', auth.resource);
    for (const [k, v] of Object.entries(auth.extraParams ?? {})) params.set(k, v);

    const expiry = setTimeout(() => {
      this.pending.delete(flowState);
      server.close();
    }, FLOW_TTL_MS);
    expiry.unref();
    this.pending.set(flowState, {
      group: def.auth,
      verifier: pkce.verifier,
      redirectUri,
      clientId,
      createdAt: Date.now(),
      close: () => {
        clearTimeout(expiry);
        server.close();
      },
    });
    return { ok: true, url: `${auth.authorizeUrl}?${params.toString()}`, alreadyConnected: false };
  }

  /** The provider's redirect back. Exchanges the code for tokens and saves the login. */
  callback(state: string, code: string, error: string): Promise<{ ok: true; group: string; account: string } | { ok: false; error: string }> {
    return this.inTurn(() => this.callbackNow(state, code, error));
  }

  private async callbackNow(state: string, code: string, error: string): Promise<{ ok: true; group: string; account: string } | { ok: false; error: string }> {
    const pending = this.pending.get(state);
    if (pending === undefined) return { ok: false, error: 'unknown or expired link -- start the connection again' };
    this.pending.delete(state);
    pending.close();
    if (Date.now() - pending.createdAt > FLOW_TTL_MS) return { ok: false, error: 'the link expired -- start the connection again' };
    if (error !== '') return { ok: false, error: `the app refused: ${error}` };
    if (code === '') return { ok: false, error: 'the app sent no code' };

    const catalog = await this.catalog();
    const auth = catalog.auth[pending.group];
    if (auth === undefined) return { ok: false, error: `no auth for ${pending.group}` };
    const params = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: pending.redirectUri, client_id: pending.clientId, code_verifier: pending.verifier });
    if (auth.clientSecretName !== undefined) params.set('client_secret', this.envVal(auth.clientSecretName));
    if (auth.resource !== undefined) params.set('resource', auth.resource);

    let json: Record<string, unknown>;
    try {
      json = await this.post(auth.tokenUrl, params);
    } catch (e) {
      return { ok: false, error: msg(e) };
    }
    const refresh = typeof json['refresh_token'] === 'string' ? json['refresh_token'] : '';
    if (refresh === '') return { ok: false, error: 'the app gave no refresh token -- connect again and approve' };
    this.opts.onSecret?.(refresh);
    try {
      // A registered client id is part of the login: without it a restart cannot refresh.
      if (auth.registrationUrl !== undefined && auth.clientIdName !== undefined) {
        await this.vaultStore(auth.clientIdName, pending.clientId);
        this.newer.set(auth.clientIdName, pending.clientId);
      }
      await this.vaultStore(auth.refreshTokenName, refresh);
    } catch (e) {
      return { ok: false, error: `the login could not be stored: ${msg(e)}` };
    }

    const account = jwtEmail(typeof json['id_token'] === 'string' ? json['id_token'] : undefined);
    this.newer.set(auth.refreshTokenName, refresh);
    this.tokens.delete(pending.group);
    this.unsaved.delete(pending.group);
    this.cacheAccess(pending.group, json);
    const next = await this.loadState();
    next.accounts[pending.group] = { account, connectedAt: new Date().toISOString() };
    next.disabled = next.disabled.filter((d) => !catalog.connectors.some((c) => c.auth === pending.group && c.id === d));
    await this.saveState(next);
    this.opts.onChange?.();
    return { ok: true, group: pending.group, account };
  }

  /** Turn one card off. The shared token is revoked only when the group's LAST card goes off. */
  disconnect(id: string): Promise<{ ok: true; warning?: string } | { ok: false; error: string }> {
    return this.inTurn(() => this.disconnectNow(id));
  }

  private async disconnectNow(id: string): Promise<{ ok: true; warning?: string } | { ok: false; error: string }> {
    const catalog = await this.catalog();
    const def = catalog.connectors.find((c) => c.id === id);
    if (def === undefined) return { ok: false, error: 'no such connector' };
    const auth = catalog.auth[def.auth];
    if (auth === undefined) return { ok: false, error: `no auth for ${def.auth}` };
    this.cancelFlows(def.auth);
    const state = await this.loadState();
    if (state.accounts[def.auth] === undefined) return { ok: true };
    const disabled = state.disabled.includes(id) ? state.disabled : [...state.disabled, id];
    let warning: string | undefined;
    if (catalog.connectors.every((c) => c.auth !== def.auth || disabled.includes(c.id))) {
      const refresh = this.envVal(auth.refreshTokenName);
      if (refresh !== '' && auth.revokeUrl !== undefined) {
        const params = new URLSearchParams({ token: refresh });
        // A public client names itself when revoking; Google takes the token alone.
        if (auth.registrationUrl !== undefined) params.set('client_id', this.envVal(auth.clientIdName));
        try {
          await this.post(auth.revokeUrl, params);
        } catch (e) {
          warning = `Senka forgot the login, but the provider did not confirm revoking it: remove Senka's access in your ${def.name} account settings.`;
          this.log(`${def.auth}: revoke failed (${msg(e)})`);
        }
      }
      try {
        await this.vaultRemove(auth.refreshTokenName);
      } catch (e) {
        return { ok: false, error: `the token could not be removed: ${msg(e)}` };
      }
      this.newer.set(auth.refreshTokenName, '');
      this.tokens.delete(def.auth);
      this.unsaved.delete(def.auth);
      delete state.accounts[def.auth];
    }
    await this.saveState({ ...state, disabled });
    this.opts.onChange?.();
    return { ok: true, ...(warning !== undefined ? { warning } : {}) };
  }

  /** Which connectors are connected and enabled, for the roster's discovery. Never throws: other MCP servers must not depend on it. */
  async activeEntries(): Promise<ReadonlyMap<string, ConnectorRuntime>> {
    const out = new Map<string, ConnectorRuntime>();
    try {
      const catalog = await this.catalog();
      const state = await this.loadState();
      for (const def of catalog.connectors) {
        if (state.accounts[def.auth] === undefined || state.disabled.includes(def.id)) continue;
        out.set(def.id, {
          authHeaders: async (force) => {
            // Asked again at call time: a turn already running must not outlive a Disconnect.
            const now = await this.loadState();
            if (now.disabled.includes(def.id) || now.accounts[def.auth] === undefined) throw new Error(`${def.id}: disconnected`);
            return { Authorization: `Bearer ${await this.accessToken(def.auth, force === true)}` };
          },
        });
      }
    } catch (e) {
      this.log(`no connected apps are offered: ${msg(e)}`);
    }
    return out;
  }
}

/** Open the provider's approval page in the system browser. No shell: `cmd /c start` cuts a URL at its first `&`. */
export function openBrowser(url: string): Promise<void> {
  const [cmd, args]: [string, string[]] =
    process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  const child = spawn(cmd, args, { stdio: 'ignore', windowsHide: true });
  child.unref();
  return new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
}
