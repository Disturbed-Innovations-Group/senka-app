/**
 * MCP: tools that live in other processes.
 *
 * Without this the daemon can edit files and run commands but cannot reach the
 * things the owner actually works with -- a database, a browser, an image
 * pipeline. Measured on this machine: the MCP servers are configured in
 * ~/.claude.json, over two transports (a spawned process speaking JSON-RPC on
 * stdio, and HTTP).
 *
 * The important property is that an MCP tool is NOT special. It arrives as a
 * name and a JSON schema, it is offered to the model alongside the built-in
 * tools, and when the model calls it the request passes through the same policy
 * gate. A vendor's server does not get to bypass the owner's rules because it
 * came from somewhere else.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { ToolDefinition } from './tools.ts';
import type { Attachment } from './providers.ts';

/**
 * What a tool call produced: its text, and any images it returned.
 *
 * Before this, a non-text content block became the literal string `[image]`
 * and the pixels were thrown away (measured 2026-09-24) -- so an MCP server
 * that renders a chart or a screen could not show a model anything. The bytes
 * now ride out as attachments and the loop puts them on the tool message.
 */
export interface McpResult {
  readonly text: string;
  readonly images: readonly Attachment[];
  /** A widget declared by the tool, with its isolated HTML and result data. */
  readonly app?: McpApp;
}

/** A self-contained MCP App resource safe for the browser to render in an iframe. */
export interface McpApp {
  readonly uri: string;
  readonly html: string;
  readonly data: unknown;
}

export interface McpServerConfig {
  readonly name: string;
  readonly transport: 'stdio' | 'http';
  readonly command?: string;
  readonly args?: readonly string[];
  readonly url?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Only the owner's turns see this server. For a server that acts as the
   * owner -- Stvorio's, whose key spends the owner's credits -- a colleague on
   * people.json must not be handed the owner's identity through a tool list.
   */
  readonly ownerOnly?: boolean;
  /** The server names its folder after a `session` argument: its tools get the session's title unless the model sent one (TODO -399). */
  readonly sessionArg?: boolean;
  /**
   * `${VAR}` references in this entry that were not set. A server with any is
   * never connected: sending a literal `Bearer ${KEY}` would be a request that
   * fails for a reason nobody can see. It is named in `failed` instead.
   */
  readonly missing?: readonly string[];
  /**
   * Why this entry cannot be used as written -- a header that is not a
   * string, or Senka's own config not parsing. Never connected; named in
   * `failed` with this reason.
   */
  readonly broken?: string;
  /**
   * A one-click connector (Gmail, Drive, Calendar, Notion): supplies fresh
   * `Authorization` headers per request. `true` asks it to force a refresh
   * instead of reusing a cached access token -- used on HTTP 401.
   */
  readonly tokenProvider?: (force?: boolean) => Promise<Readonly<Record<string, string>>>;
  /** True for a connector server: its tools are owner-only by construction and never offered to the team. */
  readonly connector?: boolean;
}

const VAR_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/**
 * `${NAME}` and `${NAME:-default}`, the spelling Claude Code's .mcp.json uses,
 * so a config can name a key without holding it. The value comes from the
 * environment the daemon hands in (see sealReferencedVars).
 *
 * A value that is empty or only whitespace counts as unset, and so does an
 * empty default: `Bearer ` or `Bearer  ` would be a request that is refused for
 * a reason the status could never show. Values are trimmed -- a vault entry
 * with a trailing newline must not become part of a header.
 */
export function expandVars(
  s: string,
  env: Readonly<Record<string, string | undefined>>,
  missing: string[],
): string {
  return s.replace(VAR_REF, (_m, name: string, dflt: string | undefined) => {
    const v = env[name]?.trim();
    if (v !== undefined && v !== '') return v;
    if (dflt !== undefined && dflt.trim() !== '') return dflt;
    if (!missing.includes(name)) missing.push(name);
    return '';
  });
}

/**
 * Take the values a config names as `${VAR}` OUT of the process environment.
 *
 * Measured by silent-failure-hunter on this change: run-daemon.ps1 puts keys in
 * process.env, and every child the daemon starts -- the bash tool, hooks,
 * stdio MCP servers, CLI workers -- inherits process.env. A colleague's turn
 * could then `echo $STVORIO_MCP_KEY_PROD` and hold the owner's PROD key, no
 * tool list involved. So the values are copied into a private map for config
 * expansion and deleted from process.env, before any child exists.
 *
 * A missing or unreadable file seals nothing; the caller's config read then
 * reports the problem where the owner looks (the MCP status).
 */
export async function sealReferencedVars(
  configPath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<Readonly<Record<string, string>>> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch {
    return {};
  }
  const sealed: Record<string, string> = {};
  for (const m of raw.matchAll(VAR_REF)) {
    const name = m[1];
    if (name === undefined) continue;
    const v = env[name];
    if (v !== undefined) sealed[name] = v;
    delete env[name];
  }
  return sealed;
}

/** Same address, however it was written: case and a trailing slash do not make a different server. */
function sameUrl(a: string, b: string): boolean {
  const norm = (u: string): string => u.trim().replace(/\/+$/, '').toLowerCase();
  return a !== '' && norm(a) === norm(b);
}

export interface McpTool extends ToolDefinition {
  /** Which server owns it. The model sees a prefixed name; the server sees the bare one. */
  readonly server: string;
  readonly bareName: string;
  /** From the server's `sessionArg` config flag. */
  readonly sessionArg?: boolean;
  /** MCP Apps convention: the resource the host renders for this tool result. */
  readonly appUri?: string;
  /** From a one-click connector: never offered to the team, whatever the team settings say. */
  readonly connector?: boolean;
}

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

/**
 * Read the server list from a Claude-style config. Only the shape is borrowed.
 *
 * `strict` is for Senka's own config: there a file that exists but will not
 * parse is not "no servers" -- it is the file that marks servers owner-only,
 * and reading it as empty would drop that protection without a word. It comes
 * back as one broken entry named after the file, so the status names it.
 * ~/.claude.json stays lenient: the owner edits it for other tools.
 */
export async function readServerConfig(
  configPath: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: { readonly strict?: boolean } = {},
): Promise<readonly McpServerConfig[]> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch {
    return [];
  }

  const brokenFile = (why: string): readonly McpServerConfig[] =>
    opts.strict === true
      ? [{ name: basename(configPath), transport: 'http', url: '', ownerOnly: true, broken: `${configPath}: ${why}` }]
      : [];

  let parsed: { mcpServers?: Record<string, Record<string, unknown>> };
  try {
    // A BOM makes JSON.parse throw, and a file saved by a Windows editor has one.
    parsed = JSON.parse(raw.replace(/^﻿/, '')) as typeof parsed;
  } catch (e) {
    return brokenFile(`not valid JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (typeof parsed !== 'object' || parsed === null) return brokenFile('not a JSON object');

  const out: McpServerConfig[] = [];
  for (const [name, cfg] of Object.entries(parsed.mcpServers ?? {})) {
    if (typeof cfg !== 'object' || cfg === null || cfg['creativeOnly'] === true) continue;
    const one = parseServerEntry(name, cfg, env);
    if (one !== null) out.push(one);
  }
  return out;
}

/**
 * One `mcpServers` entry, with its `${VAR}`s expanded from `env`. Null for an
 * entry that names nothing to start (no command, no url, nothing missing or
 * broken). Shared by readServerConfig and the roster (src/mcp-roster.ts), so
 * both read Claude's shape the same way.
 */
export function parseServerEntry(
  name: string,
  cfg: Readonly<Record<string, unknown>>,
  env: Readonly<Record<string, string | undefined>>,
): McpServerConfig | null {
  {
    const missing: string[] = [];
    const notStrings: string[] = [];
    const x = (s: string): string => expandVars(s, env, missing);
    // A header or env value that is not a string would become "[object Object]"
    // -- a garbage Authorization header whose only symptom is an HTTP status.
    const xMap = (m: unknown, what: string): Record<string, string> | undefined => {
      if (typeof m !== 'object' || m === null) return undefined;
      const entries: [string, string][] = [];
      for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
        if (typeof v === 'string') entries.push([k, x(v)]);
        else notStrings.push(`${what}.${k}`);
      }
      return Object.fromEntries(entries);
    };
    const extra = (): { ownerOnly?: true; sessionArg?: true; missing?: string[]; broken?: string } => ({
      ...(cfg['ownerOnly'] === true ? { ownerOnly: true } : {}),
      ...(cfg['sessionArg'] === true ? { sessionArg: true } : {}),
      ...(missing.length > 0 ? { missing } : {}),
      ...(notStrings.length > 0 ? { broken: `${notStrings.join(', ')} ${notStrings.length === 1 ? 'is' : 'are'} not a string` } : {}),
    });
    const type = typeof cfg['type'] === 'string' ? (cfg['type'] as string) : 'stdio';
    if (type === 'http' || type === 'sse') {
      const url = typeof cfg['url'] === 'string' ? x(cfg['url']) : '';
      const headers = xMap(cfg['headers'], 'headers');
      const more = extra();
      if (url !== '' || more.missing !== undefined || more.broken !== undefined) {
        return {
          name,
          transport: 'http',
          url,
          ...(headers !== undefined ? { headers } : {}),
          ...more,
        };
      }
      return null;
    }
    const command = typeof cfg['command'] === 'string' ? x(cfg['command']) : '';
    const args = Array.isArray(cfg['args']) ? (cfg['args'] as unknown[]).map((a) => x(String(a))) : [];
    const envMap = xMap(cfg['env'], 'env');
    const more = extra();
    if (command === '' && more.missing === undefined && more.broken === undefined) return null;
    return {
      name,
      transport: 'stdio',
      command,
      args,
      ...(envMap !== undefined ? { env: envMap } : {}),
      ...more,
    };
  }
}

/**
 * Several config files, merged by server name. The FIRST file that names a
 * server wins -- callers pass Senka's own config first, so a `stvorio` entry
 * that later appears in ~/.claude.json (with a literal key and no ownerOnly)
 * cannot quietly replace the definition that keeps it from colleagues.
 *
 * `ownerOnly` is sticky on top of that, by NAME and by URL: if any file marks
 * a server owner-only, every entry with that name or that address is
 * owner-only, whichever definition won -- a `stvorio-prod` entry pointing at
 * the same server is the same owner's key. Losing the flag would fail open;
 * keeping it too long only hides a tool from a colleague.
 *
 * Paths listed in `strict` are read strictly (see readServerConfig). When one
 * of them is broken, nobody can know which remote servers it meant to protect,
 * so every http server from the other files becomes owner-only until it is
 * fixed: colleagues lose remote tools, the owner loses nothing.
 */
export async function readServerConfigs(
  paths: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
  opts: { readonly strict?: readonly string[] } = {},
): Promise<readonly McpServerConfig[]> {
  const byName = new Map<string, McpServerConfig>();
  const ownerOnlyNames = new Set<string>();
  const ownerOnlyUrls: string[] = [];
  let strictBroken = false;
  for (const p of paths) {
    const strict = opts.strict?.includes(p) === true;
    for (const c of await readServerConfig(p, env, { strict })) {
      if (strict && c.broken !== undefined && c.url === '' && c.name === basename(p)) strictBroken = true;
      if (c.ownerOnly === true) {
        ownerOnlyNames.add(c.name);
        if (c.url !== undefined && c.url !== '') ownerOnlyUrls.push(c.url);
      }
      if (!byName.has(c.name)) byName.set(c.name, c);
    }
  }
  return [...byName.values()].map((c) => {
    const guarded =
      ownerOnlyNames.has(c.name) ||
      (c.url !== undefined && ownerOnlyUrls.some((u) => sameUrl(u, c.url ?? ''))) ||
      (strictBroken && c.transport === 'http');
    return guarded && c.ownerOnly !== true ? { ...c, ownerOnly: true } : c;
  });
}

/**
 * One connected server.
 *
 * Every call carries a timeout. An MCP server is someone else's process: it can
 * hang, and a hung tool call would hang the turn, which from the outside is
 * indistinguishable from a model thinking. A timeout becomes a tool ERROR the
 * model can react to, not a stall.
 */
export class McpClient {
  readonly config: McpServerConfig;
  private child: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private buffer = '';
  private tools: readonly McpTool[] = [];
  private stderrTail = '';
  /** Streamable HTTP session the server handed out on initialize; it rejects later calls without it (Unreal's MCP: HTTP 400). */
  private httpSessionId: string | null = null;
  /** Set by close(): a deliberate shutdown is not a failure to report. */
  private closing = false;
  /** Called once the child exits or errors AFTER a successful connect: the registry moves the server from connected to failed. */
  onGone?: (why: string) => void;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  private send(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    if (this.config.transport === 'http') return this.sendHttp(method, params, timeoutMs);
    return this.sendStdio(method, params, timeoutMs);
  }

  private async sendHttp(method: string, params: unknown, timeoutMs: number, notify = false, retried = false): Promise<unknown> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const auth = this.config.tokenProvider !== undefined ? await this.config.tokenProvider(retried) : undefined;
      const res = await fetch(this.config.url ?? '', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(this.httpSessionId !== null ? { 'mcp-session-id': this.httpSessionId } : {}),
          ...(this.config.headers ?? {}),
          ...(auth ?? {}),
        },
        body: JSON.stringify(notify ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id: this.nextId++, method, params }),
        signal: ctl.signal,
      });
      // A connector whose cached access token was revoked or expired before the
      // refresh window: force one refresh and try once more, then say HTTP 401.
      if (res.status === 401 && this.config.tokenProvider !== undefined && !retried) {
        return this.sendHttp(method, params, timeoutMs, notify, true);
      }
      if (!res.ok) throw new Error(`${this.config.name}: HTTP ${res.status}`);
      const sid = res.headers.get('mcp-session-id');
      if (sid !== null && sid !== '') this.httpSessionId = sid;
      if (notify) return undefined;
      const text = await res.text();
      // Some servers answer a plain POST with an SSE frame.
      const body = text.startsWith('event:') || text.startsWith('data:')
        ? (text.split('\n').find((l) => l.startsWith('data:'))?.slice(5).trim() ?? '{}')
        : text;
      const json = JSON.parse(body) as RpcResponse;
      if (json.error !== undefined) throw new Error(`${this.config.name}: ${json.error.message ?? 'rpc error'}`);
      return json.result;
    } catch (e) {
      if (ctl.signal.aborted) throw new Error(`${this.config.name}: timed out after ${timeoutMs}ms`, { cause: e });
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  private sendStdio(method: string, params: unknown, timeoutMs: number): Promise<unknown> {
    const child = this.child;
    if (child === null || child.stdin === null) return Promise.reject(new Error(`${this.config.name}: not connected`));

    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.config.name}: timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
    });

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return promise;
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    // Newline-delimited JSON. A partial line is kept for the next chunk rather
    // than parsed and discarded.
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line === '') continue;
      let msg: RpcResponse;
      try {
        msg = JSON.parse(line) as RpcResponse;
      } catch {
        continue; // Servers log to stdout; a non-JSON line is not our business.
      }
      if (msg.id === undefined) continue;
      const waiter = this.pending.get(msg.id);
      if (waiter === undefined) continue;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) waiter.reject(new Error(msg.error.message ?? 'rpc error'));
      else waiter.resolve(msg.result);
    }
  }

  async connect(timeoutMs = 20_000): Promise<readonly McpTool[]> {
    if (this.config.transport === 'stdio') {
      this.child = spawn(this.config.command ?? '', [...(this.config.args ?? [])], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        // The server's own env plus whatever the config names. Values already in
        // this process (injected by reference) are inherited, never printed.
        env: { ...process.env, ...(this.config.env ?? {}) },
      });
      this.child.stdout?.setEncoding('utf8');
      this.child.stdout?.on('data', (d: string) => this.onStdout(d));
      // Drained AND remembered: an undrained pipe fills up and freezes a chatty
      // server (npx install output), which then looks like a timeout; the tail
      // is kept so a server that dies after connect() reports WHY it died.
      this.child.stderr?.setEncoding('utf8');
      this.child.stderr?.on('data', (d: string) => {
        this.stderrTail = (this.stderrTail + d).slice(-500);
      });
      this.child.stderr?.resume();
      this.child.on('exit', () => {
        const tail = this.stderrTail.trim();
        const why = `server exited${tail === '' ? '' : ` (${tail})`}`;
        this.rejectAll(`${this.config.name}: ${why}`);
        this.child = null;
        // close() kills the child too, and that exit is a shutdown, not a death.
        if (!this.closing) this.onGone?.(why);
      });
      // Without these a missing command (spawn ENOENT) or a write to a server
      // that just died (EPIPE) is an uncaught 'error' event, which ends the
      // daemon. With retries this path runs once a minute, not once per start.
      this.child.on('error', (e) => {
        const tail = this.stderrTail.trim();
        const why = `${e.message}${tail === '' ? '' : ` (${tail})`}`;
        this.rejectAll(`${this.config.name}: ${why}`);
        this.child = null;
        if (!this.closing) this.onGone?.(why);
      });
      this.child.stdin?.on('error', (e) => this.rejectAll(`${this.config.name}: ${e.message}`));
    }

    await this.send(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'fable-os', version: '0.1.0' },
      },
      timeoutMs,
    );

    if (this.config.transport === 'stdio') {
      this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    } else if (this.httpSessionId !== null) {
      // Only a stateful server (one that gave a session) is told; stateless ones never needed it and some answer it with an error.
      await this.sendHttp('notifications/initialized', {}, timeoutMs, true);
    }

    const listed = (await this.send('tools/list', {}, timeoutMs)) as {
      tools?: { name: string; description?: string; inputSchema?: Record<string, unknown>; _meta?: { ui?: { resourceUri?: unknown } } }[];
    };

    this.tools = (listed.tools ?? []).map((t) => ({
      // Prefixed so two servers cannot collide on a common name like "search".
      name: `mcp__${this.config.name}__${t.name}`,
      bareName: t.name,
      server: this.config.name,
      ...(this.config.sessionArg === true ? { sessionArg: true } : {}),
      ...(typeof t._meta?.ui?.resourceUri === 'string' && t._meta.ui.resourceUri.startsWith('ui://') ? { appUri: t._meta.ui.resourceUri } : {}),
      ...(this.config.connector === true ? { connector: true } : {}),
      description: t.description ?? '',
      parameters: t.inputSchema ?? { type: 'object', properties: {} },
    }));

    return this.tools;
  }

  async callTool(bareName: string, args: Record<string, unknown>, timeoutMs = 120_000): Promise<McpResult> {
    const result = (await this.send('tools/call', { name: bareName, arguments: args }, timeoutMs)) as {
      content?: { type: string; text?: string; data?: string; mimeType?: string }[];
      isError?: boolean;
      structuredContent?: unknown;
    };

    const blocks = result.content ?? [];
    const images: Attachment[] = [];
    // An `image` block carries base64 in `data` and its type in `mimeType`
    // (MCP spec). Anything else with neither text nor image bytes keeps its old
    // placeholder, so an audio or resource block is still named rather than
    // silently gone.
    const text = blocks
      .map((c) => {
        if (c.type === 'text') return c.text ?? '';
        if (c.type === 'image' && typeof c.data === 'string' && typeof c.mimeType === 'string') {
          images.push({ mime: c.mimeType, base64: c.data });
          // A line the model can refer to, so the text and the picture that
          // follows it read as one result.
          return '[image returned below]';
        }
        return `[${c.type}]`;
      })
      .join('\n');

    // isError is the server saying the TOOL failed while the RPC succeeded.
    // Surfacing it as a thrown error keeps "the call returned" from being read
    // as "the tool worked".
    if (result.isError === true) throw new Error(text === '' ? 'tool reported an error' : text);
    const tool = this.tools.find((t) => t.bareName === bareName);
    const app = tool?.appUri === undefined ? undefined : await this.readApp(tool.appUri, result.structuredContent ?? blocks).catch((e: unknown) => {
      // The tool itself succeeded; a missing widget must not turn its result into an error.
      console.error(`${this.config.name}: MCP App ${tool.appUri} not read, result shown as text -- ${String(e)}`);
      return undefined;
    });
    return { text, images, ...(app === undefined ? {} : { app }) };
  }

  private async readApp(uri: string, data: unknown): Promise<McpApp | undefined> {
    const resource = (await this.send('resources/read', { uri }, 20_000)) as {
      contents?: { uri?: unknown; mimeType?: unknown; text?: unknown }[];
    };
    const item = resource.contents?.find((x) => x.uri === uri);
    if (item === undefined || typeof item.text !== 'string' || item.text.length > 262_144) return undefined;
    if (item.mimeType !== 'text/html;profile=mcp-app') return undefined;
    // A tool result is already JSON, but do not persist or inject an unbounded
    // structured payload merely because its companion UI is small.
    if (JSON.stringify(data).length > 262_144) return undefined;
    return { uri, html: item.text, data };
  }

  private rejectAll(why: string): void {
    for (const [, w] of this.pending) w.reject(new Error(why));
    this.pending.clear();
  }

  /**
   * Ends the server. Resolves once the kill has been carried out, so a caller
   * about to exit the process can wait for it: a taskkill still starting when
   * its parent exits may never run (2026-09-28, the restart path).
   */
  close(): Promise<void> {
    this.closing = true;
    const child = this.child;
    this.child = null;
    if (child === null) return Promise.resolve();
    child.stdin?.destroy();
    // `cmd /c npx ...` on Windows: kill() ends cmd.exe only and the server it
    // started keeps running (measured 2026-09-26, one orphan per timed-out
    // attempt). taskkill /T takes the whole tree.
    if (process.platform === 'win32' && child.pid !== undefined) {
      return new Promise((done) => {
        const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        tk.on('error', () => {
          child.kill();
          done();
        });
        tk.on('exit', () => done());
      });
    }
    child.kill();
    return Promise.resolve();
  }
}

export interface McpRegistry {
  readonly tools: readonly McpTool[];
  readonly connected: readonly string[];
  readonly failed: readonly { readonly name: string; readonly why: string }[];
  call(toolName: string, args: Record<string, unknown>): Promise<McpResult>;
  /**
   * Try the servers that failed again. Never rejects: a server that still will
   * not start stays in `failed` with its newest reason. Calls closer together
   * than `minIntervalMs` (measured from the previous attempt's start) and calls
   * while an attempt is running start nothing new.
   */
  retryFailed(opts?: { readonly minIntervalMs?: number; readonly timeoutMs?: number }): Promise<void>;
  /**
   * The same registry as a given person sees it. For the owner it is this
   * registry; for anyone else the owner-only servers' tools are absent from
   * `tools` and refused by `call` -- a hidden tool must not stay reachable by
   * a model that guesses its name. Live: a server that connects later is
   * filtered the same way.
   */
  visibleTo(owner: boolean): McpRegistry;
  /** Resolves once every server's kill has been carried out. */
  close(): Promise<void>;
}

/**
 * Connect to every configured server, keeping the ones that answer.
 *
 * A server that fails to start is NAMED rather than dropped: "that tool does not
 * exist" and "that server did not start" look identical to a model, and only one
 * of them is worth the owner's attention.
 *
 * A failure is not final. Measured 2026-09-26: perplexity (`npx -y ...`) timed
 * out once at 20s right after a daemon restart, yet answers in ~4s on its own.
 * The registry was built once and kept, so one slow start meant a red MCP chip
 * and no perplexity tools until the next restart. `retryFailed` gives the
 * failed servers another chance without touching the ones that work.
 */
export async function connectAll(
  configs: readonly McpServerConfig[],
  timeoutMs = 20_000,
): Promise<McpRegistry> {
  const clients = new Map<string, McpClient>();
  const tools: McpTool[] = [];
  const connected: string[] = [];
  const failed: { name: string; why: string }[] = [];
  const byName = new Map(configs.map((c) => [c.name, c] as const));
  let closed = false;
  let lastAttempt = Date.now();
  let inFlight: Promise<void> | null = null;

  const attempt = async (cfg: McpServerConfig, ms: number): Promise<void> => {
    if (cfg.broken !== undefined || (cfg.missing !== undefined && cfg.missing.length > 0)) {
      const why =
        cfg.broken !== undefined
          ? `not started: ${cfg.broken}`
          : `not started: ${(cfg.missing ?? []).join(', ')} ${(cfg.missing ?? []).length === 1 ? 'is' : 'are'} not set`;
      const prev = failed.find((f) => f.name === cfg.name);
      if (prev !== undefined) prev.why = why;
      else failed.push({ name: cfg.name, why });
      return;
    }
    const client = new McpClient(cfg);
    try {
      const listed = await client.connect(ms);
      // The registry may have been closed while this server was starting; a
      // client kept after close() would be a leaked child process.
      if (closed) {
        client.close();
        return;
      }
      clients.set(cfg.name, client);
      tools.push(...listed);
      connected.push(cfg.name);
      const i = failed.findIndex((f) => f.name === cfg.name);
      if (i !== -1) failed.splice(i, 1);
      // A server that dies AFTER connect() must not stay green with dead tools.
      // MEASURED 2026-09-26 (TODO -170): exit set child=null but left the name
      // in `connected`, so calls answered "not connected" forever and retryFailed
      // never saw it. Move it to `failed` and drop its tools on the spot.
      client.onGone = (why) => {
        clients.delete(cfg.name);
        const ci = connected.indexOf(cfg.name);
        if (ci !== -1) connected.splice(ci, 1);
        for (let k = tools.length - 1; k >= 0; k--) {
          if (tools[k]?.server === cfg.name) tools.splice(k, 1);
        }
        const prev = failed.find((f) => f.name === cfg.name);
        if (prev !== undefined) prev.why = why;
        else failed.push({ name: cfg.name, why });
      };
    } catch (e) {
      client.close();
      const why = e instanceof Error ? e.message : String(e);
      const prev = failed.find((f) => f.name === cfg.name);
      if (prev !== undefined) prev.why = why;
      else failed.push({ name: cfg.name, why });
    }
  };

  await Promise.all(configs.map((cfg) => attempt(cfg, timeoutMs)));

  const ownerOnly = new Set(configs.filter((c) => c.ownerOnly === true).map((c) => c.name));

  const registry: McpRegistry = {
    tools,
    connected,
    failed,
    async call(toolName: string, args: Record<string, unknown>): Promise<McpResult> {
      const tool = tools.find((t) => t.name === toolName);
      if (tool === undefined) throw new Error(`unknown MCP tool: ${toolName}`);
      const client = clients.get(tool.server);
      if (client === undefined) throw new Error(`${tool.server} is not connected`);
      return client.callTool(tool.bareName, args);
    },
    retryFailed(opts = {}): Promise<void> {
      if (inFlight !== null) return inFlight;
      if (closed || failed.length === 0) return Promise.resolve();
      if (Date.now() - lastAttempt < (opts.minIntervalMs ?? 0)) return Promise.resolve();
      lastAttempt = Date.now();
      const due = failed.map((f) => byName.get(f.name)).filter((c): c is McpServerConfig => c !== undefined);
      // attempt() records its own failures. The catch is for the case it cannot:
      // attempt() itself throwing. Without it inFlight would stay a rejected
      // promise (no server retried again) and the daemon's un-awaited call would
      // be an unhandled rejection, which ends the process.
      inFlight = Promise.all(due.map((cfg) => attempt(cfg, opts.timeoutMs ?? timeoutMs)))
        .then(() => undefined)
        .catch((e: unknown) => {
          const why = `retry failed: ${e instanceof Error ? e.message : String(e)}`;
          for (const f of failed) f.why = why;
        })
        .finally(() => {
          inFlight = null;
        });
      return inFlight;
    },
    visibleTo(owner: boolean): McpRegistry {
      if (owner || ownerOnly.size === 0) return registry;
      const view: McpRegistry = {
        get tools() {
          return tools.filter((t) => !ownerOnly.has(t.server));
        },
        get connected() {
          return connected.filter((n) => !ownerOnly.has(n));
        },
        get failed() {
          return failed.filter((f) => !ownerOnly.has(f.name));
        },
        call(toolName: string, args: Record<string, unknown>): Promise<McpResult> {
          const tool = tools.find((t) => t.name === toolName);
          if (tool !== undefined && ownerOnly.has(tool.server)) {
            return Promise.reject(new Error(`unknown MCP tool: ${toolName}`));
          }
          return registry.call(toolName, args);
        },
        retryFailed: (opts) => registry.retryFailed(opts),
        visibleTo: (o) => registry.visibleTo(o),
        // A view never owns the processes: closing the registry is the
        // daemon's call, not a colleague's turn ending.
        close: () => Promise.resolve(),
      };
      return view;
    },
    close: async () => {
      closed = true;
      await Promise.all([...clients.values()].map((c) => c.close()));
    },
  };
  return registry;
}

/**
 * The registry with `session` filled in on every call to a tool of a `sessionArg` server that
 * did not set it. Stvorio names its MCP folder after it; without it every Senka
 * session lands in one folder named after the key (TODO -399). A value the model
 * sent itself wins.
 */
export function withSession(view: McpRegistry, session: string): McpRegistry {
  return {
    get tools() { return view.tools; },
    get connected() { return view.connected; },
    get failed() { return view.failed; },
    call: (toolName, args) =>
      view.call(toolName, view.tools.find((t) => t.name === toolName)?.sessionArg === true && args['session'] === undefined ? { ...args, session } : args),
    retryFailed: (o) => view.retryFailed(o),
    visibleTo: (o) => view.visibleTo(o),
    close: () => view.close(),
  };
}

/**
 * The registry with `parent` set to `sessionId` on every call to Senka's own
 * `senka_start` / `senka_fanout`: a session a worker opens is its sub-session
 * (subsessions.ts). Set over the model's own value, so a worker can neither
 * leave it out nor file its work under another task.
 */
export function withParent(view: McpRegistry, sessionId: string): McpRegistry {
  const spawns = (toolName: string): boolean => {
    const t = view.tools.find((x) => x.name === toolName);
    return t !== undefined && t.server === 'senka' && (t.bareName === 'senka_start' || t.bareName === 'senka_fanout' || t.bareName === 'senka_subtasks' || t.bareName === 'senka_handoff');
  };
  return {
    get tools() { return view.tools; },
    get connected() { return view.connected; },
    get failed() { return view.failed; },
    call: (toolName, args) => view.call(toolName, spawns(toolName) ? { ...args, parent: sessionId } : args),
    retryFailed: (o) => view.retryFailed(o),
    visibleTo: (o) => view.visibleTo(o),
    close: () => view.close(),
  };
}

/**
 * Pin app tools that take a project ID to the Copilot room's own folder, including
 * older generate schemas that rely on the bridge to supply it.
 */
/**
 * What `member` sees plus one server of `full` -- a team member's turn in the app's chat gets
 * the owner's app server (owner, 2026-12-03) and still none of the owner's other servers.
 */
export function withServerOf(member: McpRegistry, full: McpRegistry, server: string): McpRegistry {
  const seen = (): Set<string> => new Set(member.tools.map((t) => t.name));
  const isServer = (name: string): boolean => full.tools.some((t) => t.name === name && t.server === server);
  return {
    get tools() { const own = seen(); return [...member.tools, ...full.tools.filter((t) => t.server === server && !own.has(t.name))]; },
    get connected() { return [...new Set([...member.connected, ...full.connected.filter((n) => n === server)])]; },
    get failed() { return [...member.failed.filter((f) => f.name !== server), ...full.failed.filter((f) => f.name === server)]; },
    call: (toolName, args) => (isServer(toolName) ? full.call(toolName, args) : member.call(toolName, args)),
    retryFailed: (o) => full.retryFailed(o),
    visibleTo: (owner) => (owner ? full : withServerOf(member, full, server)),
    close: () => full.close(),
  };
}

export function withFolder(view: McpRegistry, server: string, projectId: string, mayReadOther?: (id: string) => boolean): McpRegistry {
  const fills = (toolName: string): boolean => {
    const t = view.tools.find((x) => x.name === toolName);
    const params = t?.parameters?.['properties'];
    return t !== undefined && t.server === server &&
      (t.bareName.startsWith('generate_') || (typeof params === 'object' && params !== null && Object.hasOwn(params, 'project_id')));
  };
  return {
    get tools() { return view.tools; },
    get connected() { return view.connected; },
    get failed() { return view.failed; },
    call: (toolName, args) => {
      const requested = typeof args['project_id'] === 'string' ? args['project_id'].trim() : '';
      const readsFolder = toolName === `mcp__${server}__list_canvas` || toolName === `mcp__${server}__get_generator_state`;
      const other = readsFolder && requested !== '' && mayReadOther?.(requested) === true;
      return view.call(toolName, fills(toolName) && !other ? { ...args, project_id: projectId } : args);
    },
    retryFailed: (o) => view.retryFailed(o),
    visibleTo: (o) => view.visibleTo(o),
    close: () => view.close(),
  };
}
