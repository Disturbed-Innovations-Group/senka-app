/**
 * The full MCP roster: every server Claude Code on this machine knows about,
 * not only the two files Senka used to read.
 *
 * Measured 2026-09-29: Senka read config/mcp.json and the top-level
 * `mcpServers` of ~/.claude.json (lazyweb, perplexity). Claude Code, on the same
 * machine, also had ~/.claude/.mcp.json (github, netlify, perplexity-ask,
 * stripe), project-scoped servers in ~/.claude.json -> projects[<repo>]
 * (playwright, chrome-devtools, stvorio-dev ... for Stvorio), a repository's own
 * .mcp.json (supabase, in Stvorio) and servers brought by enabled plugins
 * (context7). A model working in Senka could reach a fraction of what the same
 * owner had one window over.
 *
 * Three properties matter more than the count:
 *
 *  - SAFETY. Senka serves colleagues, Claude Code serves only the owner. Every
 *    server found outside config/mcp.json holds the owner's accounts (a GitHub
 *    token, a Stripe secret), so it is owner-only unless config/mcp.json says
 *    `shared: true`. ownerOnly stays sticky by name and URL (as in mcp.ts).
 *    config/mcp.json can also hide tools of any server (`denyTools`,
 *    `allowTools`) -- a hidden tool is neither listed nor callable.
 *  - SCOPE. Project servers and a repository's .mcp.json belong to that
 *    repository. A session in HyperMe does not get Stvorio's DEV database. The
 *    roster is resolved per repository, and a server is started on the first
 *    session that needs it. A repository's .mcp.json is code from the repo: it
 *    is started only when the owner approved it in Claude Code
 *    (enabledMcpjsonServers / enableAllProjectMcpServers) or config/mcp.json
 *    says `enabled: true` -- a cloned repo must not run a command by existing.
 *  - NEVER BLOCK. Servers connect in the background, each with its own
 *    timeout. One that hangs delays nobody else; one that fails is named with
 *    its reason and tried again with backoff (never more than 5 minutes apart).
 *
 * Values never leave this module: logs and the roster carry server names,
 * sources and the NAMES of missing variables -- never an env or header value.
 */

import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';

import { McpClient, parseServerEntry, type McpRegistry, type McpResult, type McpServerConfig, type McpTool } from './mcp.ts';
import { argGuardViolation, readCatalog, type ArgGuards, type ConnectorRuntime } from './connectors.ts';

/** Where a server was found, strongest first. */
export type RosterSource = 'senka' | 'repo' | 'project' | 'home' | 'plugin' | 'user';

export const SOURCE_ORDER: readonly RosterSource[] = ['senka', 'repo', 'project', 'home', 'plugin', 'user'];

/** What config/mcp.json may say about any server, its own or one found elsewhere. */
export interface ServerPolicy {
  readonly shared?: boolean;
  readonly ownerOnly?: boolean;
  readonly allowTools?: readonly string[];
  readonly denyTools?: readonly string[];
  readonly disabled?: boolean;
  /** Start a repository .mcp.json server that Claude Code has not approved. */
  readonly enabled?: boolean;
}

export interface RosterEntry {
  readonly name: string;
  readonly source: RosterSource;
  /** The file (and key) it came from -- a path, never a value. */
  readonly origin: string;
  /** Normalised repository key, for the repo-scoped sources. */
  readonly repo?: string;
  /** The entry as written, `${VAR}` unexpanded. Held in memory only. */
  readonly raw: Readonly<Record<string, unknown>>;
  /** A plugin's install folder, for `${CLAUDE_PLUGIN_ROOT}`. */
  readonly pluginRoot?: string;
  readonly transport: 'stdio' | 'http';
  readonly ownerOnly: boolean;
  readonly allowTools?: readonly string[];
  readonly denyTools?: readonly string[];
  /** Set when the entry is not started at all, and why. */
  readonly skip?: string;
  /** Weaker sources that also named this server and lost. */
  readonly shadows: readonly RosterSource[];
  /** A one-click connector: in-memory only, never serialised. The headers come from the vault by name. */
  readonly connector?: {
    readonly authHeaders: (force?: boolean) => Promise<Readonly<Record<string, string>>>;
    readonly argGuards?: ArgGuards;
  };
}

export interface Discovery {
  readonly entries: readonly RosterEntry[];
  /** Files that exist but could not be read or parsed -- named, never silently empty. */
  readonly problems: readonly string[];
}

export interface DiscoverOptions {
  /** The home folder holding .claude.json and .claude/. */
  readonly home: string;
  /** Senka's own config/mcp.json. */
  readonly ownConfigPath: string;
  /** The session's repository (main checkout). Absent: global sources only. */
  readonly repo?: string | undefined;
  /** config/connectors.json -- the one-click app catalog. Absent: no connectors. */
  readonly connectorsPath?: string | undefined;
  /** The connected+enabled connectors, keyed by app id; presence is what turns a catalog entry on. */
  readonly connectors?: ReadonlyMap<string, ConnectorRuntime> | undefined;
}

type Json = Record<string, unknown>;
type ReadResult = { readonly value: unknown } | { readonly absent: true } | { readonly error: string };

async function readJson(path: string): Promise<ReadResult> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { absent: true };
    return { error: `${path}: unreadable (${code ?? String(e)})` };
  }
  try {
    return { value: JSON.parse(raw.replace(/^﻿/, '')) as unknown };
  } catch (e) {
    return { error: `${path}: not valid JSON (${e instanceof Error ? e.message : String(e)})` };
  }
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const strList = (v: unknown): readonly string[] | undefined =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;

/** One spelling per folder: slashes, case and a trailing slash do not make another repository. */
export function repoKey(p: string): string {
  return resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** A server's `mcpServers` map, whether the file wraps it or is the map itself (plugin .mcp.json allows both). */
function serversOf(v: unknown, allowFlat: boolean): Record<string, Json> {
  if (!isObj(v)) return {};
  const inner = v['mcpServers'];
  const map = isObj(inner) ? inner : allowFlat ? v : {};
  const out: Record<string, Json> = {};
  for (const [k, c] of Object.entries(map)) if (isObj(c)) out[k] = c;
  return out;
}

const defines = (c: Json): boolean => typeof c['command'] === 'string' || typeof c['url'] === 'string';
const transportOf = (c: Json): 'stdio' | 'http' => (c['type'] === 'http' || c['type'] === 'sse' ? 'http' : 'stdio');

function policyOf(c: Json): ServerPolicy {
  const allow = strList(c['allowTools']);
  const deny = strList(c['denyTools']);
  return {
    ...(c['shared'] === true ? { shared: true } : {}),
    ...(c['ownerOnly'] === true ? { ownerOnly: true } : {}),
    ...(allow !== undefined ? { allowTools: allow } : {}),
    ...(deny !== undefined ? { denyTools: deny } : {}),
    ...(c['disabled'] === true ? { disabled: true } : {}),
    ...(c['enabled'] === true ? { enabled: true } : {}),
  };
}

/** Same address, however it was written (as in mcp.ts). */
function sameUrl(a: string, b: string): boolean {
  const norm = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
  return a !== '' && norm(a) === norm(b);
}

/** A name usable inside `mcp__<name>__<tool>`: a plugin server may be called "google calendar". */
const safeName = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, '_');

interface Candidate {
  readonly name: string;
  readonly source: RosterSource;
  readonly origin: string;
  readonly raw: Json;
  readonly repo?: string;
  readonly pluginRoot?: string;
  readonly skip?: string;
}

/**
 * Every server every source names, merged by name, strongest source first.
 * Read-only: nothing is started, nothing is expanded.
 */
export async function discover(opts: DiscoverOptions): Promise<Discovery> {
  const problems: string[] = [];
  const cands: Candidate[] = [];
  const claudeJsonPath = join(opts.home, '.claude.json');
  const claudeDir = join(opts.home, '.claude');
  const repo = opts.repo !== undefined && opts.repo !== '' ? resolve(opts.repo) : undefined;
  const rkey = repo !== undefined ? repoKey(repo) : undefined;

  // --- Senka's own: definitions and policy overlays ------------------------
  const policies = new Map<string, ServerPolicy>();
  let ownBroken = false;
  const own = await readJson(opts.ownConfigPath);
  if ('error' in own) {
    // The file that lifts owner-only and hides dangerous tools. Unreadable, it
    // protects nothing, so NOTHING is shared (see the ownerOnly rule below).
    ownBroken = true;
    problems.push(own.error);
  } else if ('value' in own) {
    for (const [name, c] of Object.entries(serversOf(own.value, false))) {
      policies.set(name, policyOf(c));
      if (defines(c)) cands.push({ name, source: 'senka', origin: opts.ownConfigPath, raw: c });
    }
  }

  // --- ~/.claude.json, read once (project scope + top level) --------------
  const cj = await readJson(claudeJsonPath);
  if ('error' in cj) problems.push(cj.error);
  const cjv = 'value' in cj && isObj(cj.value) ? cj.value : {};
  const projects = isObj(cjv['projects']) ? cjv['projects'] : {};
  const projectEntries: { key: string; entry: Json }[] = [];
  if (rkey !== undefined) {
    for (const [k, v] of Object.entries(projects)) {
      if (isObj(v) && repoKey(k) === rkey) projectEntries.push({ key: k, entry: v });
    }
  }
  const projectList = (field: string): string[] => projectEntries.flatMap((p) => strList(p.entry[field]) ?? []);
  const projectFlag = (field: string): boolean => projectEntries.some((p) => p.entry[field] === true);

  // --- the repository's own .mcp.json -------------------------------------
  if (repo !== undefined && rkey !== undefined) {
    const path = join(repo, '.mcp.json');
    const r = await readJson(path);
    if ('error' in r) problems.push(r.error);
    else if ('value' in r) {
      // Approval, the way Claude Code records it -- plus Senka's own `enabled`.
      const settings: Json[] = [];
      for (const p of [join(claudeDir, 'settings.json'), join(repo, '.claude', 'settings.json'), join(repo, '.claude', 'settings.local.json')]) {
        const s = await readJson(p);
        if ('value' in s && isObj(s.value)) settings.push(s.value);
        else if ('error' in s) problems.push(s.error);
      }
      const all = projectFlag('enableAllProjectMcpServers') || settings.some((s) => s['enableAllProjectMcpServers'] === true);
      const enabled = new Set([...projectList('enabledMcpjsonServers'), ...settings.flatMap((s) => strList(s['enabledMcpjsonServers']) ?? [])]);
      const disabled = new Set([...projectList('disabledMcpjsonServers'), ...settings.flatMap((s) => strList(s['disabledMcpjsonServers']) ?? [])]);
      for (const [name, c] of Object.entries(serversOf(r.value, false))) {
        const approved = policies.get(name)?.enabled === true || all || enabled.has(name);
        const skip = disabled.has(name)
          ? 'disabled for this repository in Claude Code (disabledMcpjsonServers)'
          : approved
            ? undefined
            : 'repository .mcp.json server not approved -- approve it in Claude Code (enabledMcpjsonServers) or set "enabled": true in config/mcp.json';
        cands.push({ name, source: 'repo', origin: path, raw: c, repo: rkey, ...(skip !== undefined ? { skip } : {}) });
      }
    }
  }

  // --- project scope in ~/.claude.json ------------------------------------
  const projectDisabled = new Set(projectList('disabledMcpServers'));
  for (const { key, entry } of projectEntries) {
    for (const [name, c] of Object.entries(serversOf(entry, false))) {
      cands.push({
        name,
        source: 'project',
        origin: `${claudeJsonPath} projects["${key}"]`,
        raw: c,
        ...(rkey !== undefined ? { repo: rkey } : {}),
        ...(projectDisabled.has(name) ? { skip: 'disabled for this project in Claude Code (disabledMcpServers)' } : {}),
      });
    }
  }

  // --- ~/.claude/.mcp.json -------------------------------------------------
  {
    const path = join(claudeDir, '.mcp.json');
    const r = await readJson(path);
    if ('error' in r) problems.push(r.error);
    else if ('value' in r) for (const [name, c] of Object.entries(serversOf(r.value, false))) cands.push({ name, source: 'home', origin: path, raw: c });
  }

  // --- enabled plugins ------------------------------------------------------
  {
    const settingsPath = join(claudeDir, 'settings.json');
    const s = await readJson(settingsPath);
    if ('error' in s) problems.push(s.error);
    const enabledPlugins = 'value' in s && isObj(s.value) && isObj(s.value['enabledPlugins']) ? s.value['enabledPlugins'] : {};
    const on = Object.entries(enabledPlugins).filter(([, v]) => v === true).map(([k]) => k);
    if (on.length > 0) {
      const installedPath = join(claudeDir, 'plugins', 'installed_plugins.json');
      const inst = await readJson(installedPath);
      if ('error' in inst) problems.push(inst.error);
      const plugins = 'value' in inst && isObj(inst.value) && isObj(inst.value['plugins']) ? inst.value['plugins'] : {};
      for (const key of on) {
        const installs = Array.isArray(plugins[key]) ? (plugins[key] as unknown[]).filter(isObj) : [];
        // User-scope installs only: a project-scope install belongs to a
        // repository Claude Code tracks, and guessing which is how a plugin
        // server would leak into the wrong one.
        const inst1 = installs.find((i) => i['scope'] === 'user' && typeof i['installPath'] === 'string');
        if (inst1 === undefined) continue;
        const root = inst1['installPath'] as string;
        const plugin = key.split('@')[0] ?? key;
        const found: Record<string, Json> = {};
        const mcpPath = join(root, '.mcp.json');
        const m = await readJson(mcpPath);
        if ('error' in m) problems.push(m.error);
        else if ('value' in m) Object.assign(found, serversOf(m.value, true));
        const pj = await readJson(join(root, '.claude-plugin', 'plugin.json'));
        // A broken manifest hides every server it declares: said, like a broken .mcp.json.
        if ('error' in pj) problems.push(pj.error);
        if ('value' in pj && isObj(pj.value)) {
          const ms = pj.value['mcpServers'];
          if (isObj(ms)) Object.assign(found, serversOf({ mcpServers: ms }, false));
          else if (typeof ms === 'string') {
            const ref = await readJson(isAbsolute(ms) ? ms : join(root, ms));
            if ('value' in ref) Object.assign(found, serversOf(ref.value, true));
            else if ('error' in ref) problems.push(ref.error);
          }
        }
        for (const [server, c] of Object.entries(found)) {
          // The same spelling Claude Code's tool names use: mcp__plugin_<plugin>_<server>__<tool>.
          cands.push({ name: safeName(`plugin_${plugin}_${server}`), source: 'plugin', origin: mcpPath, raw: c, pluginRoot: root });
        }
      }
    }
  }

  // --- ~/.claude.json top level --------------------------------------------
  for (const [name, c] of Object.entries(serversOf(cjv, false))) cands.push({ name, source: 'user', origin: claudeJsonPath, raw: c });

  // --- merge ---------------------------------------------------------------
  const ownerOnlyNames = new Set<string>();
  const ownerOnlyUrls: string[] = [];
  for (const c of cands) {
    if (c.raw['ownerOnly'] === true || policies.get(c.name)?.ownerOnly === true) {
      ownerOnlyNames.add(c.name);
      if (typeof c.raw['url'] === 'string' && c.raw['url'] !== '') ownerOnlyUrls.push(c.raw['url']);
    }
  }
  const byName = new Map<string, { win: Candidate; shadows: RosterSource[] }>();
  // Stable by source order, whatever order the reads above ran in.
  const ordered = [...cands].sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source));
  for (const c of ordered) {
    const hit = byName.get(c.name);
    if (hit === undefined) byName.set(c.name, { win: c, shadows: [] });
    else if (hit.win.skip !== undefined && c.skip === undefined) {
      // An unapproved or disabled repo/project entry is not loaded by Claude
      // Code either; it must not hide a weaker definition that IS usable.
      if (!hit.shadows.includes(hit.win.source)) hit.shadows.push(hit.win.source);
      hit.win = c;
    } else if (c.source !== hit.win.source && !hit.shadows.includes(c.source)) hit.shadows.push(c.source);
  }

  const entries: RosterEntry[] = [];
  for (const { win, shadows } of byName.values()) {
    const pol = policies.get(win.name) ?? {};
    const url = typeof win.raw['url'] === 'string' ? win.raw['url'] : '';
    const sticky = ownerOnlyNames.has(win.name) || ownerOnlyUrls.some((u) => sameUrl(u, url));
    // Senka's own definitions keep their old meaning (shared unless marked);
    // anything found elsewhere holds the owner's accounts and is owner-only
    // unless config/mcp.json lifts it -- and never when that file is broken.
    const ownerOnly = win.source === 'senka' ? sticky : sticky || ownBroken || pol.shared !== true;
    const skip = pol.disabled === true ? 'disabled in config/mcp.json' : win.skip;
    entries.push({
      name: win.name,
      source: win.source,
      origin: win.origin,
      ...(win.repo !== undefined ? { repo: win.repo } : {}),
      raw: win.raw,
      ...(win.pluginRoot !== undefined ? { pluginRoot: win.pluginRoot } : {}),
      transport: transportOf(win.raw),
      ownerOnly,
      ...(pol.allowTools !== undefined ? { allowTools: pol.allowTools } : {}),
      ...(pol.denyTools !== undefined ? { denyTools: pol.denyTools } : {}),
      ...(skip !== undefined ? { skip } : {}),
      shadows,
    });
  }

  // --- one-click connectors (config/connectors.json) ------------------------
  // A catalog entry appears ONLY while its app is connected and enabled; the
  // auth headers ride in memory on the entry and are never written anywhere.
  if (opts.connectorsPath !== undefined) {
    const cr = await readCatalog(opts.connectorsPath);
    if (!cr.ok) {
      problems.push(cr.error);
    } else {
      for (const def of cr.catalog.connectors) {
        const runtime = opts.connectors?.get(def.id);
        if (runtime === undefined) continue;
        if (entries.some((e) => e.name === def.id)) {
          // The owner has a real MCP server under the same name: the explicit
          // config wins; the connector would only shadow it.
          problems.push(`${opts.connectorsPath}: ${def.id}: the name is already taken by another server, so the connector is not added`);
          continue;
        }
        entries.push({
          name: def.id,
          source: 'senka',
          origin: opts.connectorsPath,
          raw: { type: 'http', url: def.url, ownerOnly: true },
          transport: 'http',
          ownerOnly: true,
          allowTools: def.allowTools,
          ...(def.denyTools !== undefined && def.denyTools.length > 0 ? { denyTools: def.denyTools } : {}),
          connector: {
            authHeaders: runtime.authHeaders,
            ...(def.argGuards !== undefined ? { argGuards: def.argGuards } : {}),
          },
          shadows: [],
        });
      }
    }
  }
  return { entries, problems };
}

/** `create_*` style patterns, anchored, case-sensitive. */
function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
  return re.test(name);
}

/** Does config/mcp.json let this tool through? Deny wins over allow. */
export function toolAllowed(bareName: string, entry: Pick<RosterEntry, 'allowTools' | 'denyTools'>): boolean {
  if (entry.allowTools !== undefined && !entry.allowTools.some((p) => globMatch(p, bareName))) return false;
  if (entry.denyTools !== undefined && entry.denyTools.some((p) => globMatch(p, bareName))) return false;
  return true;
}

/**
 * The entry as a startable config, `${VAR}` expanded from `env` -- or why not.
 * On Windows a bare command that is not an .exe (`npx`, `uvx`) cannot be
 * spawned without a shell; it goes through `cmd.exe /d /c` with shell:false,
 * the same shape the configs on this machine already write by hand.
 */
export function resolveEntry(
  entry: RosterEntry,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): McpServerConfig | { readonly skip: string } {
  if (entry.skip !== undefined) return { skip: entry.skip };
  const full = entry.pluginRoot !== undefined ? { ...env, CLAUDE_PLUGIN_ROOT: entry.pluginRoot } : env;
  const cfg = parseServerEntry(entry.name, entry.raw, full);
  if (cfg === null) return { skip: 'nothing to start (no command or url)' };
  const out = {
    ...cfg,
    ...(entry.ownerOnly ? { ownerOnly: true } : {}),
    ...(entry.connector !== undefined ? { tokenProvider: entry.connector.authHeaders, connector: true } : {}),
  };
  if (platform === 'win32' && out.transport === 'stdio' && out.command !== undefined) {
    const c = out.command;
    const bare = !/[\\/]/.test(c) && !/\.(exe|com)$/i.test(c) && !/^cmd$/i.test(c);
    if (bare && c !== '') return { ...out, command: 'cmd.exe', args: ['/d', '/c', c, ...(out.args ?? [])] };
  }
  return out;
}

/** Would it start, and if not why -- names only. What the probe and the roster print before anything connects. */
export function preflight(entry: RosterEntry, env: Readonly<Record<string, string | undefined>>): { readonly start: true } | { readonly skip: string; readonly missing?: readonly string[] } {
  const r = resolveEntry(entry, env);
  if ('skip' in r) return { skip: r.skip };
  if (r.broken !== undefined) return { skip: `broken: ${r.broken}` };
  if (r.missing !== undefined && r.missing.length > 0) return { skip: `needs ${r.missing.join(', ')}`, missing: r.missing };
  return { start: true };
}

// ---------------------------------------------------------------------------
// Connections

type ConnState = 'idle' | 'connecting' | 'connected' | 'failed' | 'skipped';

interface Conn {
  readonly key: string;
  readonly name: string;
  state: ConnState;
  why?: string;
  missing?: readonly string[];
  client?: McpClient | undefined;
  tools: readonly McpTool[];
  failures: number;
  nextTry: number;
  inFlight?: Promise<void>;
  /** The client still inside connect(), so close() can kill a server that is hanging on its handshake. */
  starting?: McpClient;
  /** A skip that is a login Senka cannot do: shown, not red, retried at the longest interval. */
  needsLogin?: boolean;
  /** A one-click connector: a login failure is "Reconnect in Settings", not "Senka cannot". */
  connector?: boolean;
  /** A local (loopback) server nothing listens at: grey "not running", not a red failure. */
  notRunning?: boolean;
  /** Tail of the call queue of a `serial` server; shared by every session, as the vendor's rate limit is. */
  queue?: Promise<void>;
}

/** A positive number from the entry as written (config/mcp.json), or undefined. */
function msOf(e: RosterEntry, field: 'connectTimeoutMs' | 'callTimeoutMs'): number | undefined {
  const v = e.raw[field];
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

export interface RosterRow {
  readonly name: string;
  readonly source: RosterSource;
  readonly origin: string;
  readonly repo?: string;
  readonly transport: 'stdio' | 'http';
  readonly status: ConnState;
  readonly reason?: string;
  readonly missing?: readonly string[];
  /** Tools offered after allow/deny. */
  readonly tools: number;
  /** Tools the server has that config/mcp.json hides. */
  readonly hiddenTools: number;
  readonly ownerOnly: boolean;
  readonly shared: boolean;
  readonly shadows: readonly RosterSource[];
}

export interface RosterOptions {
  readonly home: string;
  readonly ownConfigPath: string;
  /** Read at connect time, so a key sealed at startup is used and never copied around. */
  readonly env: () => Readonly<Record<string, string | undefined>>;
  readonly connectTimeoutMs?: number;
  readonly minBackoffMs?: number;
  readonly maxBackoffMs?: number;
  /** How long one discovery is reused (config edits show up after this). */
  readonly discoveryTtlMs?: number;
  readonly log?: (line: string) => void;
  /** Where the servers stopped from the panel are kept, so they stay stopped across restarts. */
  readonly parkedPath?: string;
  /** config/connectors.json -- the one-click app catalog. Absent: no connectors. */
  readonly connectorsPath?: string;
  /** The connected+enabled connectors, read at discovery time. */
  readonly connectorEntries?: () => Promise<ReadonlyMap<string, ConnectorRuntime>>;
}

const PARKED_WHY = 'stopped from the panel';

const MAX_BACKOFF_MS = 5 * 60_000;

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}

export class McpRoster {
  private readonly opts: RosterOptions;
  /** Keyed by what would be started: the same server named by two sources runs once. */
  private readonly conns = new Map<string, Conn>();
  private readonly found = new Map<string, { at: number; d: Discovery }>();
  private readonly finding = new Map<string, Promise<Discovery>>();
  /** Repositories a session has asked for, for the roster route. */
  private readonly seen = new Map<string, string>();
  private closed = false;
  /** Server names the owner stopped from the panel (MCP card): never started until started there again. */
  private readonly parked = new Set<string>();

  constructor(opts: RosterOptions) {
    this.opts = opts;
    if (opts.parkedPath !== undefined) {
      try {
        const v: unknown = JSON.parse(readFileSync(opts.parkedPath, 'utf8'));
        if (Array.isArray(v)) for (const n of v) if (typeof n === 'string') this.parked.add(n);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`mcp roster: stopped servers unreadable (${String(e)}); none kept stopped`);
      }
    }
  }

  private log(line: string): void {
    (this.opts.log ?? ((l: string) => console.error(l)))(line);
  }

  /** The merged server list for a repository (or global only), cached briefly. */
  async discovery(repo?: string): Promise<Discovery> {
    const k = repo === undefined || repo === '' ? '' : repoKey(repo);
    const hit = this.found.get(k);
    if (hit !== undefined && Date.now() - hit.at < (this.opts.discoveryTtlMs ?? 30_000)) return hit.d;
    let p = this.finding.get(k);
    if (p === undefined) {
      p = (async () => {
        const connectors = this.opts.connectorEntries !== undefined ? await this.opts.connectorEntries() : undefined;
        return discover({
          home: this.opts.home,
          ownConfigPath: this.opts.ownConfigPath,
          ...(k !== '' ? { repo } : {}),
          ...(this.opts.connectorsPath !== undefined ? { connectorsPath: this.opts.connectorsPath } : {}),
          ...(connectors !== undefined ? { connectors } : {}),
        });
      })()
        .then((d) => {
          this.found.set(k, { at: Date.now(), d });
          for (const pr of d.problems) this.log(`mcp roster: ${pr}`);
          return d;
        })
        .finally(() => this.finding.delete(k));
      this.finding.set(k, p);
    }
    return p;
  }

  private connFor(e: RosterEntry): Conn {
    const key = `${e.name}\0${stable(e.raw)}\0${e.pluginRoot ?? ''}`;
    let c = this.conns.get(key);
    if (c === undefined) {
      c = { key, name: e.name, state: 'idle', tools: [], failures: 0, nextTry: 0 };
      this.conns.set(key, c);
    }
    return c;
  }

  private backoff(failures: number): number {
    const min = this.opts.minBackoffMs ?? 30_000;
    const max = Math.min(this.opts.maxBackoffMs ?? MAX_BACKOFF_MS, MAX_BACKOFF_MS);
    return Math.min(max, min * 2 ** Math.max(0, failures - 1));
  }

  private fail(c: Conn, why: string, notRunning = false): void {
    c.failures++;
    c.client = undefined;
    c.tools = [];
    const login = /HTTP 40[13]\b/.test(why);
    c.needsLogin = login;
    c.notRunning = notRunning;
    c.state = login || notRunning ? 'skipped' : 'failed';
    c.why = login
      ? c.connector === true
        ? `login expired -- click Reconnect in Settings → Apps (${why})`
        : `needs a login Senka cannot perform (${why})`
      : notRunning
        ? `not running (${why})`
        : why;
    const wait = login || notRunning ? Math.min(this.opts.maxBackoffMs ?? MAX_BACKOFF_MS, MAX_BACKOFF_MS) : this.backoff(c.failures);
    c.nextTry = Date.now() + wait;
    this.log(`mcp roster: ${c.name} ${login ? 'needs login' : notRunning ? 'not running' : 'failed'} (${why}); next try in ${Math.round(wait / 1000)}s`);
  }

  /** Start (or retry, when due) the connection behind an entry. Never awaited by callers that must not block. */
  private kick(e: RosterEntry, creative = false): Conn {
    const c = this.connFor(e);
    c.connector = e.connector !== undefined;
    if (this.closed || c.inFlight !== undefined) return c;
    // Before the creative gate, so stopping a creative-only server closes it in any mode.
    if (this.parked.has(e.name)) {
      void c.client?.close();
      c.client = undefined;
      c.tools = [];
      c.state = 'skipped';
      c.why = PARKED_WHY;
      delete c.needsLogin;
      delete c.notRunning;
      delete c.missing;
      return c;
    }
    if (e.raw['creativeOnly'] === true && !creative) return c;
    if (c.state === 'connected') return c;
    // A failure or a login waits out its backoff. A config skip (unapproved,
    // disabled, a key missing) does not: it is re-read on every kick -- cheap,
    // nothing is spawned -- so approving the server or setting the key takes
    // effect. It used to be returned as-is forever, until a restart.
    const configSkip = c.state === 'skipped' && c.needsLogin !== true && c.notRunning !== true;
    if ((c.state === 'failed' || (c.state === 'skipped' && !configSkip)) && Date.now() < c.nextTry) return c;
    const cfg = resolveEntry(e, this.opts.env());
    if ('skip' in cfg || cfg.broken !== undefined || (cfg.missing !== undefined && cfg.missing.length > 0)) {
      c.state = 'skipped';
      c.why = 'skip' in cfg ? cfg.skip : cfg.broken !== undefined ? `broken: ${cfg.broken}` : `needs ${(cfg.missing ?? []).join(', ')}`;
      delete c.needsLogin;
      delete c.notRunning;
      if (!('skip' in cfg) && cfg.missing !== undefined && cfg.missing.length > 0) c.missing = cfg.missing;
      else delete c.missing;
      return c;
    }
    delete c.missing;
    c.state = 'connecting';
    const client = new McpClient(cfg);
    c.starting = client;
    c.inFlight = (async () => {
      try {
        const tools = await client.connect(msOf(e, 'connectTimeoutMs') ?? this.opts.connectTimeoutMs ?? 20_000);
        if (this.closed) {
          await client.close();
          return;
        }
        // Stopped from the panel while it was still starting: it stays stopped.
        if (this.parked.has(e.name)) {
          await client.close();
          c.state = 'skipped';
          c.why = PARKED_WHY;
          return;
        }
        c.client = client;
        c.tools = tools.map((t) => {
          const note = e.connector?.argGuards?.[t.bareName]?.note;
          return note === undefined ? t : { ...t, description: `${note} ${t.description}` };
        });
        c.state = 'connected';
        c.failures = 0;
        delete c.why;
        delete c.needsLogin;
        delete c.notRunning;
        client.onGone = (why) => {
          if (c.client === client) this.fail(c, why);
        };
      } catch (err) {
        await client.close();
        // A handshake cut short by close() is a shutdown, not a failure to report.
        if (!this.closed) {
          const msg = err instanceof Error ? err.message : String(err);
          const local = cfg.transport === 'http' && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(cfg.url ?? '');
          this.fail(c, msg, local && /fetch failed|ECONNREFUSED/i.test(msg));
        }
      }
    })().finally(() => {
      delete c.inFlight;
      delete c.starting;
    });
    return c;
  }

  /** Start connections without waiting for their handshakes. */
  warm(repo?: string, mode: 'coding' | 'creative' = 'coding'): void {
    void this.discovery(repo).then(
      (d) => {
        for (const e of d.entries) {
          const creativeServer = e.source === 'senka' && e.raw['creative'] === true;
          if (mode === 'coding' || creativeServer) this.kick(e, mode === 'creative');
        }
      },
      (err: unknown) => this.log(`mcp roster: discovery failed (${String(err)})`),
    );
  }

  /**
   * The registry a session in `repo` uses. Returns once discovery is read;
   * connecting happens behind it. `waitMs` lets a turn wait a little for
   * servers on their FIRST start (never for a retry), so the first turn after
   * startup is not toolless -- bounded, so a hung server costs at most that.
   */
  async registryFor(repo?: string, opts: { readonly waitMs?: number } = {}): Promise<McpRegistry> {
    if (repo !== undefined && repo !== '') this.seen.set(repoKey(repo), repo);
    const d = await this.discovery(repo);
    const firsts: Promise<void>[] = [];
    for (const e of d.entries) {
      const c = this.connFor(e);
      const first = c.state === 'idle';
      this.kick(e);
      if (first && c.inFlight !== undefined) firsts.push(c.inFlight);
    }
    const wait = opts.waitMs ?? 0;
    if (wait > 0 && firsts.length > 0) {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled(firsts), new Promise((r) => (t = setTimeout(r, wait)))]);
      clearTimeout(t);
    }
    return this.view(d, true);
  }

  private view(d: Discovery, owner: boolean): McpRegistry {
    const entries = d.entries.filter((e) => owner || !e.ownerOnly);
    const offered = (): { entry: RosterEntry; conn: Conn; tools: McpTool[] }[] =>
      entries.map((entry) => {
        const conn = this.connFor(entry);
        const tools = conn.state === 'connected' ? conn.tools.filter((t) => toolAllowed(t.bareName, entry)) : [];
        return { entry, conn, tools };
      });
    const self: McpRegistry = {
      get tools() {
        return offered().flatMap((o) => o.tools);
      },
      get connected() {
        return offered().filter((o) => o.conn.state === 'connected').map((o) => o.entry.name);
      },
      get failed() {
        // Red means "something broke": a server that failed, or cannot start
        // for want of a key. A deliberate disable or an unapproved repo server
        // are shown by the roster, not as alarms. A 401/403 IS listed: left out,
        // the model was never told why that server's tools were missing -- its
        // why ("needs a login Senka cannot perform ...") keeps it apart from a
        // crash.
        return offered()
          .filter(
            (o) =>
              o.conn.state === 'failed' ||
              (o.conn.state === 'skipped' && (o.conn.needsLogin === true || o.conn.notRunning === true || o.conn.missing !== undefined || (o.conn.why ?? '').startsWith('broken'))),
          )
          .map((o) => ({ name: o.entry.name, why: `${o.conn.state === 'skipped' ? 'skipped -- ' : ''}${o.conn.why ?? 'unknown'}` }));
      },
      call: async (toolName: string, args: Record<string, unknown>): Promise<McpResult> => {
        for (const o of offered()) {
          const t = o.tools.find((x) => x.name === toolName);
          if (t === undefined) continue;
          const client = o.conn.client;
          if (client === undefined) throw new Error(`${o.entry.name} is not connected`);
          const guard = o.entry.connector?.argGuards;
          if (guard !== undefined) {
            const violation = argGuardViolation(guard, t.bareName, args);
            if (violation !== null) throw new Error(`${o.entry.name}: ${violation}`);
          }
          const run = (): Promise<McpResult> => client.callTool(t.bareName, args, msOf(o.entry, 'callTimeoutMs'));
          // `serial: true` -- one call at a time to this server, across sessions.
          // Measured 2026-10-30: two parallel Perplexity calls got 429 on 4 of 4
          // tries, one after the other 3 of 3 passed.
          if (o.entry.raw['serial'] !== true) return run();
          const mine = (o.conn.queue ?? Promise.resolve()).then(run);
          o.conn.queue = mine.then(() => undefined, () => undefined);
          return mine;
        }
        // Hidden (owner-only, denied) and absent read the same, on purpose.
        throw new Error(`unknown MCP tool: ${toolName}`);
      },
      retryFailed: async (): Promise<void> => {
        const running: Promise<void>[] = [];
        for (const e of entries) {
          const c = this.kick(e);
          if (c.inFlight !== undefined) running.push(c.inFlight);
        }
        await Promise.allSettled(running);
      },
      visibleTo: (o: boolean): McpRegistry => (o === owner ? self : this.view(d, o && owner)),
      // The roster owns the processes; a view closing is a turn ending.
      close: () => Promise.resolve(),
    };
    return self;
  }

  /** What the owner sees at GET /api/mcp: one row per server, per scope. */
  async roster(repo?: string): Promise<{ readonly repo?: string; readonly rows: readonly RosterRow[]; readonly problems: readonly string[] }> {
    const d = await this.discovery(repo);
    const env = this.opts.env();
    const rows = d.entries.map((e): RosterRow => {
      const c = this.connFor(e);
      let status = c.state;
      let reason = c.why;
      let missing = c.missing;
      if (status === 'idle' && this.parked.has(e.name)) {
        status = 'skipped';
        reason = PARKED_WHY;
      } else if (status === 'idle') {
        const pf = preflight(e, env);
        if ('skip' in pf) {
          status = 'skipped';
          reason = pf.skip;
          missing = pf.missing;
        } else reason = e.repo !== undefined ? 'starts with the first session in this repository' : 'not started yet';
      }
      const all = c.state === 'connected' ? c.tools : [];
      const shown = all.filter((t) => toolAllowed(t.bareName, e)).length;
      return {
        name: e.name,
        source: e.source,
        origin: e.origin,
        ...(e.repo !== undefined ? { repo: e.repo } : {}),
        transport: e.transport,
        status,
        ...(reason !== undefined ? { reason } : {}),
        ...(missing !== undefined ? { missing } : {}),
        tools: shown,
        hiddenTools: all.length - shown,
        ownerOnly: e.ownerOnly,
        shared: !e.ownerOnly,
        shadows: e.shadows,
      };
    });
    return { ...(repo !== undefined ? { repo } : {}), rows, problems: d.problems };
  }

  /**
   * Stop a global server and keep it stopped (MCP card x), or start it now
   * and keep it started (MCP card +), waiting at most `waitMs` for the
   * handshake. Both are remembered in `parkedPath`.
   */
  async setRunning(name: string, run: boolean, waitMs = 25_000): Promise<RosterRow> {
    const entry = (await this.discovery()).entries.find((x) => x.name === name);
    if (entry === undefined) throw new Error(`no such MCP server: ${name}`);
    if (run) this.parked.delete(name);
    else this.parked.add(name);
    if (this.opts.parkedPath !== undefined) await writeFile(this.opts.parkedPath, JSON.stringify([...this.parked].sort()), 'utf8');
    const c = this.connFor(entry);
    if (run) {
      c.failures = 0;
      c.nextTry = 0;
      if (c.state === 'skipped' && c.why === PARKED_WHY) c.state = 'idle';
    }
    // A start from the panel is the owner's ask, so a creative-only server starts too.
    this.kick(entry, run);
    if (run && c.inFlight !== undefined) {
      let t: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([c.inFlight, new Promise((r) => (t = setTimeout(r, waitMs)))]);
      clearTimeout(t);
    }
    const row = (await this.roster()).rows.find((r) => r.name === name);
    if (row === undefined) throw new Error(`no such MCP server: ${name}`);
    return row;
  }

  /** A connector was connected or disconnected: read the list again and drop the connectors' connections. */
  async rediscover(): Promise<void> {
    this.found.clear();
    this.finding.clear();
    await this.dropConns((c) => c.connector === true);
  }

  /** The server's key changed or went: its connection closes, and the next one reads the key anew. */
  async drop(name: string): Promise<void> {
    await this.dropConns((c) => c.name === name);
  }

  private async dropConns(which: (c: Conn) => boolean): Promise<void> {
    for (const [key, c] of this.conns) {
      if (!which(c)) continue;
      this.conns.delete(key);
      try {
        await Promise.all([c.client?.close(), c.starting?.close()]);
      } catch (e) {
        this.log(`mcp roster: ${c.name} did not close cleanly (${String(e)})`);
      }
      delete c.client;
      c.tools = [];
    }
  }

  /** Repositories whose sessions have asked for a registry. */
  repos(): readonly string[] {
    return [...this.seen.values()];
  }

  async close(): Promise<void> {
    this.closed = true;
    const all = [...this.conns.values()];
    // Not waiting for handshakes in progress: a server hanging on one would
    // hold a restart for its whole timeout. Killing it makes connect() reject.
    // allSettled: one server that fails to close must not stop the rest from
    // being closed -- and its failure is logged, not dropped.
    const closing = all.flatMap((c) => [c.client?.close(), c.starting?.close()].filter((p) => p !== undefined).map((p) => ({ name: c.name, p })));
    const settled = await Promise.allSettled(closing.map((x) => x.p));
    settled.forEach((r, i) => {
      if (r.status === 'rejected') this.log(`mcp roster: ${closing[i]?.name ?? '?'} did not close cleanly (${String(r.reason)})`);
    });
    for (const c of all) {
      delete c.client;
      c.tools = [];
    }
  }
}

/**
 * `${VAR}` names also answered by the credential store (a key pasted in
 * Settings), the store winning like everywhere else (providers.ts lookupKey).
 * Read by name only: spreading the result does not copy stored values, so a
 * stdio server's child environment never receives them.
 */
export function withStoredKeys(
  base: Readonly<Record<string, string | undefined>>,
  stored?: (name: string) => string | null,
): Readonly<Record<string, string | undefined>> {
  if (stored === undefined) return base;
  return new Proxy(base, {
    get: (t, k) => (typeof k === 'string' ? (stored(k) ?? t[k]) : undefined),
  });
}

/**
 * The daemon's roster: env read at connect time (process.env plus the values
 * sealed out of it for config/mcp.json), global servers started in the
 * background right away so the first turn finds them warm.
 */
export function startRoster(
  home: string,
  ownConfigPath: string,
  sealed: Readonly<Record<string, string>>,
  parkedPath?: string,
  stored?: (name: string) => string | null,
  connectorsPath?: string,
  connectorEntries?: () => Promise<ReadonlyMap<string, ConnectorRuntime>>,
): McpRoster {
  const roster = new McpRoster({
    home,
    ownConfigPath,
    env: () => withStoredKeys({ ...process.env, ...sealed }, stored),
    ...(parkedPath !== undefined ? { parkedPath } : {}),
    ...(connectorsPath !== undefined ? { connectorsPath } : {}),
    ...(connectorEntries !== undefined ? { connectorEntries } : {}),
  });
  roster.warm();
  return roster;
}

/**
 * GET /api/mcp. Owner only: the roster names the owner's accounts and where
 * their credentials live. `repo` asks for one repository; without it, the
 * global roster plus every repository a session has used.
 */
export async function rosterResponse(
  roster: McpRoster | undefined,
  owner: boolean,
  repo: string | null,
): Promise<{ readonly status: number; readonly body: unknown }> {
  if (!owner) return { status: 403, body: { ok: false, error: 'only the owner of this machine can see the MCP roster' } };
  if (roster === undefined) return { status: 200, body: { ok: true, enabled: false, scopes: [] } };
  try {
    const repos = repo !== null && repo !== '' ? [repo] : roster.repos();
    const scopes = [
      ...(repo !== null && repo !== '' ? [] : [await roster.roster()]),
      ...(await Promise.all(repos.map((r) => roster.roster(r)))),
    ];
    return { status: 200, body: { ok: true, enabled: true, scopes } };
  } catch (e) {
    return { status: 500, body: { ok: false, error: `roster unreadable: ${e instanceof Error ? e.message : String(e)}` } };
  }
}
