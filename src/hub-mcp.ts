/**
 * The owner's MCP servers for team members, through the team hub (owner,
 * 2026-10-30: "drugi način ... uz mogućnost čekiranja i odčekiranja šta
 * dozvoljavam da se vidi"). A member's Senka gets the tools of the servers the
 * owner ticked; the servers, their keys and their settings never leave the
 * owner's computer.
 *
 *   member's Senka --POST /hub/mcp/call--> hub --GET /hub/mcp/next--> owner's Senka
 *                  <------- answer -------     <--POST /hub/mcp/answer--
 *
 * The hub is a relay, as it is for tool calls in a run (hub.ts): it runs no MCP
 * server and holds no key. The owner's computer opens every connection, so
 * nothing listens there. Four parts:
 *
 *  - TeamMcpSettings (owner's computer): the ticks, state/team-mcp.json.
 *    Nothing is shared until the owner ticks it. A change takes effect at once.
 *  - McpRelay (hub): what the owner offers -- server names, tool names,
 *    descriptions, input schemas, nothing else -- and the calls in flight.
 *    A call to a server or tool that is not offered is REFUSED, not only
 *    left out of the list: a member who guesses a name gets a 403.
 *  - TeamMcpOffer (owner's computer): offers the ticked servers, polls for
 *    calls, and runs each through its own registry -- checking the tick
 *    again at call time, so a hub that lies cannot reach an unticked server.
 *  - TeamMcpClient + withTeamTools (member's computer): the offered tools,
 *    beside the member's own; a call goes to the hub.
 *
 * What a member does get: whatever the tool returns. A server that reads the
 * owner's files returns the owner's files -- the screen says so beside the ticks.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { HUB_POLL_MS, type HubAnswer, type HubTarget } from './hub-protocol.ts';
import { HubError, hubRequest } from './hub-client.ts';
import type { McpRegistry, McpResult, McpTool } from './mcp.ts';

export interface TeamTool {
  /** The server's own (bare) tool name. */
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  /** The server wants the Senka session's name (config/mcp.json `sessionArg`); the member's session fills it. */
  readonly sessionArg?: boolean;
}

export interface TeamServer {
  readonly name: string;
  readonly tools: readonly TeamTool[];
}

export interface TeamCall {
  readonly id: string;
  readonly server: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  /** Who asked (the hub's name for them): for the owner's log. */
  readonly who: string;
}

const NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const TOOL = /^[A-Za-z0-9_.-]{1,128}$/;
const MAX_SERVERS = 50;
const MAX_TOOLS = 300;
const MAX_DESCRIPTION = 8_000;

/**
 * The offer as the owner's computer sends it, rebuilt field by field: anything
 * else in the body (a command, an env, a URL) is dropped here, so it can never
 * reach a member even if a sender put it in.
 */
export function readOffer(x: unknown): TeamServer[] | string {
  const raw = (x as { servers?: unknown } | null)?.servers;
  if (!Array.isArray(raw) || raw.length > MAX_SERVERS) return `servers must be a list of at most ${MAX_SERVERS}`;
  const out: TeamServer[] = [];
  for (const s of raw as unknown[]) {
    const o = s as { name?: unknown; tools?: unknown } | null;
    if (o === null || typeof o !== 'object' || typeof o.name !== 'string' || !NAME.test(o.name)) return 'a server name must be letters, digits, _ . or -';
    if (out.some((x) => x.name === o.name)) return `server ${o.name} is listed twice`;
    if (!Array.isArray(o.tools) || o.tools.length > MAX_TOOLS) return `the tools of ${o.name} must be a list of at most ${MAX_TOOLS}`;
    const tools: TeamTool[] = [];
    for (const t of o.tools as unknown[]) {
      const r = t as { name?: unknown; description?: unknown; inputSchema?: unknown; sessionArg?: unknown } | null;
      if (r === null || typeof r !== 'object' || typeof r.name !== 'string' || !TOOL.test(r.name)) return `a tool of ${o.name} has no valid name`;
      const schema = r.inputSchema !== null && typeof r.inputSchema === 'object' && !Array.isArray(r.inputSchema) ? r.inputSchema : { type: 'object', properties: {} };
      tools.push({
        name: r.name,
        description: typeof r.description === 'string' ? r.description.slice(0, MAX_DESCRIPTION) : '',
        inputSchema: schema,
        ...(r.sessionArg === true ? { sessionArg: true } : {}),
      });
    }
    out.push({ name: o.name, tools });
  }
  return out;
}

/** The ticked servers' tools, from the owner's own registry: names and schemas only. */
export function buildOffer(reg: McpRegistry | null, shared: ReadonlySet<string>): TeamServer[] {
  if (reg === null) return [];
  const by = new Map<string, TeamTool[]>();
  for (const t of reg.tools) {
    // One-click connectors are the owner's private accounts by construction and
    // are never shared, whatever a tick says (they are not even tickable).
    if (t.connector === true) continue;
    if (!shared.has(t.server)) continue;
    const list = by.get(t.server) ?? [];
    list.push({ name: t.bareName, description: t.description, inputSchema: t.parameters, ...(t.sessionArg === true ? { sessionArg: true } : {}) });
    by.set(t.server, list);
  }
  return [...by].sort(([a], [b]) => a.localeCompare(b)).map(([name, tools]) => ({ name, tools }));
}

// ---------------------------------------------------------------- owner's ticks

/** state/team-mcp.json: {"shared": ["stvorio", ...]}. Absent = nothing shared. */
export class TeamMcpSettings {
  private names = new Set<string>();
  private readonly file: string;
  constructor(file: string) {
    this.file = file;
  }

  /** Unreadable is said, and shares nothing (fail closed); absent is simply nothing yet. */
  async load(): Promise<string | null> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return `team MCP sharing not read (${this.file}): ${(e as Error).message}; nothing is shared`;
    }
    try {
      const list = (JSON.parse(text.replace(/^﻿/, '')) as { shared?: unknown }).shared;
      this.names = new Set(Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string' && NAME.test(n)) : []);
      return null;
    } catch (e) {
      return `team MCP sharing not read (${this.file} is not JSON: ${(e as Error).message}); nothing is shared`;
    }
  }

  shared(): ReadonlySet<string> {
    return this.names;
  }

  /** Written before it is believed: a tick that did not reach the disk is not reported as saved. */
  async set(name: string, on: boolean): Promise<void> {
    if (!NAME.test(name)) throw new Error('not a server name');
    const next = new Set(this.names);
    if (on) next.add(name);
    else next.delete(name);
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ shared: [...next].sort() }, null, 2)}\n`, 'utf8');
    await rename(tmp, this.file);
    this.names = next;
  }
}

// ---------------------------------------------------------------- hub

export type RelayCall = { readonly ok: true; readonly answer: HubAnswer } | { readonly ok: false; readonly status: number; readonly error: string };

/** The owner's computer is reachable while it asked for calls this recently. */
const ONLINE_MS = HUB_POLL_MS * 2 + 10_000;
/** Longer than any tool the owner runs (McpClient's own default is 2 minutes). */
const CALL_MS = 10 * 60_000;
const PER_PERSON = 4;
/** Every member's calls together: the hub's memory is bounded whatever the team's size. */
const RELAY_MAX = 64;

export class McpRelay {
  private servers: TeamServer[] | null = null;
  private lastPoll = 0;
  private readonly queue: { call: TeamCall; settle: (a: HubAnswer) => void }[] = [];
  private readonly held = new Map<string, { who: string; settle: (a: HubAnswer) => void }>();
  private readonly waiters = new Set<() => void>();
  private readonly now: () => number;
  private readonly callMs: number;
  constructor(o: { readonly now?: () => number; readonly callMs?: number } = {}) {
    this.now = o.now ?? Date.now;
    this.callMs = o.callMs ?? CALL_MS;
  }

  private online(): boolean {
    return this.servers !== null && this.now() - this.lastPoll < ONLINE_MS;
  }

  /** The owner's computer says what it shares. Calls still queued for a server no longer offered are refused. */
  setOffer(servers: TeamServer[]): void {
    this.servers = servers;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const q = this.queue[i]!;
      if (!this.offered(q.call.server, q.call.tool)) {
        this.queue.splice(i, 1);
        q.settle({ text: `${q.call.server} is no longer shared with the team`, isError: true });
      }
    }
  }

  private offered(server: string, tool: string): boolean {
    return this.servers?.find((s) => s.name === server)?.tools.some((t) => t.name === tool) === true;
  }

  /** What a member sees: the offer while the owner's computer is answering, else nothing. */
  list(): { readonly servers: readonly TeamServer[]; readonly online: boolean } {
    return this.online() ? { servers: this.servers ?? [], online: true } : { servers: [], online: false };
  }

  /** The owner's computer: the calls waiting, after at most `waitMs`. `offered: false` asks it to send its offer. */
  async next(waitMs: number, signal?: AbortSignal): Promise<{ readonly calls: readonly TeamCall[]; readonly offered: boolean }> {
    this.lastPoll = this.now();
    if (this.queue.length === 0 && this.servers !== null) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(timer);
          this.waiters.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        this.waiters.add(done);
        signal?.addEventListener('abort', done);
      });
    }
    this.lastPoll = this.now();
    if (signal?.aborted === true) return { calls: [], offered: this.servers !== null };
    const taken = this.queue.splice(0);
    for (const q of taken) this.held.set(q.call.id, { who: q.call.who, settle: q.settle });
    return { calls: taken.map((q) => q.call), offered: this.servers !== null };
  }

  answer(id: string, a: HubAnswer): boolean {
    const h = this.held.get(id);
    if (h === undefined) return false;
    this.held.delete(id);
    h.settle(a);
    return true;
  }

  /** A member's call. Refused unless the server AND the tool are in the current offer. */
  async call(who: string, server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<RelayCall> {
    if (signal?.aborted === true) return { ok: false, status: 499, error: 'the caller went away' };
    if (!this.online()) return { ok: false, status: 503, error: "the team owner's Senka is not connected to the team server right now" };
    if (!this.offered(server, tool)) return { ok: false, status: 403, error: `${server}/${tool} is not shared with the team` };
    const mine = this.queue.filter((q) => q.call.who === who).length + [...this.held.values()].filter((h) => h.who === who).length;
    if (mine >= PER_PERSON) return { ok: false, status: 429, error: `at most ${PER_PERSON} shared tool calls at a time` };
    if (this.queue.length + this.held.size >= RELAY_MAX) return { ok: false, status: 429, error: 'the team owner\'s Senka has too many shared tool calls waiting; try again shortly' };
    const call: TeamCall = { id: randomUUID(), server, tool, args, who };
    const answer = await new Promise<HubAnswer>((resolve) => {
      let settled = false;
      const settle = (a: HubAnswer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', gone);
        resolve(a);
      };
      const drop = (why: string): void => {
        const i = this.queue.findIndex((q) => q.call.id === call.id);
        if (i !== -1) this.queue.splice(i, 1);
        this.held.delete(call.id);
        settle({ text: why, isError: true });
      };
      const gone = (): void => drop('the caller went away');
      const timer = setTimeout(() => drop(`the team owner's Senka did not answer within ${Math.round(this.callMs / 1000)} s`), this.callMs);
      signal?.addEventListener('abort', gone);
      this.queue.push({ call, settle });
      for (const w of [...this.waiters]) w();
    });
    return { ok: true, answer };
  }
}

// ---------------------------------------------------------------- owner's computer

export interface OfferDeps {
  readonly target: () => HubTarget | null;
  /** The owner's own registry (owner view, no team tools). */
  readonly registry: () => Promise<McpRegistry | null>;
  readonly shared: () => ReadonlySet<string>;
  readonly log?: (line: string) => void;
  /** Re-offer at least this often, so a restarted hub learns it again (default 60 s). */
  readonly heartbeatMs?: number;
  readonly idleMs?: number;
}

const OWNER_PARALLEL = 4;
/** Calls waiting on the owner's computer; past this a call is answered "busy" at once, never kept. */
const OWNER_WAITING = 32;
const NO_HUB = 'no team server is configured on this computer, so nothing is shared';

/** A call as the hub sends it; anything else is dropped before it is queued or logged. */
function isCall(c: unknown): c is TeamCall {
  const o = c as Partial<TeamCall> | null;
  return o !== null && typeof o === 'object' && typeof o.id === 'string' && typeof o.server === 'string' && typeof o.tool === 'string' && typeof o.who === 'string';
}

function why(e: unknown): string {
  if (e instanceof HubError && e.status === 404) return 'the team server is older than shared tools; it needs the new version (hub deploy)';
  return e instanceof Error ? e.message : String(e);
}

export class TeamMcpOffer {
  private readonly d: OfferDeps;
  private stopped = false;
  private wake: (() => void) | null = null;
  private lastSent: { key: string; at: number } | null = null;
  private running = 0;
  private readonly waiting: TeamCall[] = [];
  private lastProblem = '';
  /** The last thing that went wrong, for the owner's screen; null while it works. */
  problem: string | null = null;

  constructor(d: OfferDeps) {
    this.d = d;
  }

  private log(line: string): void {
    (this.d.log ?? ((l: string) => console.error(l)))(line);
  }

  private say(problem: string | null): void {
    this.problem = problem;
    if (problem !== null && problem !== this.lastProblem) this.log(`team mcp: ${problem}`);
    this.lastProblem = problem ?? '';
  }

  /**
   * The ticks changed: offer again now, not after the poll in flight (an
   * untick is also checked per call, in run). Resolves once the hub took it or
   * refused it, so the screen can say which -- saved here is not yet shared.
   */
  async poke(): Promise<void> {
    this.lastSent = null;
    this.wake?.();
    const target = this.d.target();
    if (target === null) {
      this.say(this.d.shared().size > 0 ? NO_HUB : null);
      return;
    }
    try {
      await this.offer(target);
      this.say(null);
    } catch (e) {
      this.say(why(e));
    }
  }

  stop(): void {
    this.stopped = true;
    this.wake?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      t.unref?.();
      this.wake = () => {
        this.wake = null;
        clearTimeout(t);
        resolve();
      };
    });
  }

  private async offer(target: HubTarget): Promise<void> {
    const shared = this.d.shared();
    const servers = shared.size === 0 ? [] : buildOffer(await this.d.registry(), shared);
    await hubRequest(target, '/hub/mcp/offer', { servers });
    this.lastSent = { key: JSON.stringify(servers), at: Date.now() };
  }

  async start(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.round();
      } catch (e) {
        this.say(why(e));
        await this.sleep(this.d.idleMs ?? 30_000);
      }
    }
  }

  /** One pass: offer when it changed (or the heartbeat is due), then wait for calls. */
  async round(): Promise<void> {
    const target = this.d.target();
    const shared = this.d.shared();
    if (target === null) {
      this.say(shared.size > 0 ? NO_HUB : null);
      await this.sleep(this.d.idleMs ?? 30_000);
      return;
    }
    if (shared.size === 0) {
      // Nothing ticked: withdraw what was offered before, then no traffic at all.
      if (this.lastSent !== null && this.lastSent.key !== '[]') await this.offer(target);
      this.say(null);
      await this.sleep(this.d.idleMs ?? 30_000);
      return;
    }
    const key = JSON.stringify(buildOffer(await this.d.registry(), shared));
    if (this.lastSent === null || this.lastSent.key !== key || Date.now() - this.lastSent.at > (this.d.heartbeatMs ?? 60_000)) await this.offer(target);
    const asked = Date.now();
    const got = await hubRequest(target, '/hub/mcp/next', undefined, HUB_POLL_MS + 10_000);
    this.say(null);
    if (got['offered'] === false) this.lastSent = null;
    const calls = Array.isArray(got['calls']) ? (got['calls'] as unknown[]).filter(isCall) : [];
    for (const c of calls) {
      if (this.waiting.length >= OWNER_WAITING) {
        void hubRequest(target, '/hub/mcp/answer', { id: c.id, text: "the team owner's Senka is busy with other shared tool calls; try again shortly", isError: true }).catch(() => undefined);
        continue;
      }
      this.waiting.push(c);
    }
    this.pump(target);
    // A hub that answers an empty poll at once (broken, or not ours) must not spin this loop.
    if (calls.length === 0 && Date.now() - asked < 1_000) await this.sleep(1_000);
  }

  private pump(target: HubTarget): void {
    while (this.running < OWNER_PARALLEL && this.waiting.length > 0) {
      const c = this.waiting.shift()!;
      this.running++;
      void this.run(c)
        .then((a) => hubRequest(target, '/hub/mcp/answer', { id: c.id, ...a }))
        .catch((e: unknown) => this.log(`team mcp: the answer to ${c.who}'s ${c.server}/${c.tool} was not delivered: ${e instanceof Error ? e.message : String(e)}`))
        .finally(() => {
          this.running--;
          this.pump(target);
        });
    }
  }

  /** One member's call, run here -- only for a server ticked NOW. */
  async run(c: TeamCall): Promise<HubAnswer> {
    if (!isCall(c)) return { text: 'malformed call', isError: true };
    if (!this.d.shared().has(c.server)) return { text: `${c.server} is not shared with the team`, isError: true };
    const name = `mcp__${c.server}__${c.tool}`;
    const args = c.args !== null && typeof c.args === 'object' && !Array.isArray(c.args) ? c.args : {};
    // Never rejects: a member waiting on the hub gets an error now, not after the relay's 10 minutes.
    try {
      const reg = await this.d.registry();
      if (reg === null || !reg.tools.some((t) => t.name === name && t.server === c.server)) {
        return { text: `${c.server}/${c.tool} is not available on the team owner's computer right now`, isError: true };
      }
      const r = await reg.call(name, args);
      this.log(`team mcp: ${c.who} -> ${c.server}/${c.tool} ok`);
      return { text: r.text, ...(r.images.length > 0 ? { images: r.images.map((i) => ({ mime: i.mime, base64: i.base64 })) } : {}) };
    } catch (e) {
      this.log(`team mcp: ${c.who} -> ${c.server}/${c.tool} failed`);
      return { text: e instanceof Error ? e.message : String(e), isError: true };
    }
  }
}

// ---------------------------------------------------------------- member's computer

export class TeamMcpClient {
  private cache: { at: number; servers: readonly TeamServer[] } | null = null;
  private loading: Promise<void> | null = null;
  private readonly target: () => HubTarget | null;
  private readonly ttlMs: number;
  /** Why the list could not be read, for the status; null when it was. */
  error: string | null = null;

  constructor(o: { readonly target: () => HubTarget | null; readonly ttlMs?: number }) {
    this.target = o.target;
    this.ttlMs = o.ttlMs ?? 30_000;
  }

  /** Read the list now (bounded by the request's own timeout). Never rejects. */
  load(): Promise<void> {
    const target = this.target();
    if (target === null) {
      this.cache = null;
      this.error = null;
      return Promise.resolve();
    }
    this.loading ??= hubRequest(target, '/hub/mcp/tools', undefined, 10_000)
      .then((b) => {
        const servers = readOffer(b);
        if (typeof servers === 'string') throw new Error(`the team server sent an unreadable tool list: ${servers}`);
        this.cache = { at: Date.now(), servers };
        this.error = null;
      })
      .catch((e: unknown) => {
        // A hub from before shared tools: nothing shared, and nothing broken.
        if (e instanceof HubError && e.status === 404) {
          this.cache = { at: Date.now(), servers: [] };
          this.error = null;
          return;
        }
        // Kept for a while on a blip; dropped once it is old, so dead tools are not offered forever.
        if (this.cache !== null && Date.now() - this.cache.at > this.ttlMs * 4) this.cache = null;
        this.error = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }

  /** The list was read at least once (a turn waits for the first read only). */
  get loaded(): boolean {
    return this.cache !== null;
  }

  private fresh(): readonly TeamServer[] {
    if (this.cache === null || Date.now() - this.cache.at > this.ttlMs) void this.load();
    return this.cache?.servers ?? [];
  }

  servers(): readonly string[] {
    return this.fresh().map((s) => s.name);
  }

  tools(): readonly McpTool[] {
    return this.fresh().flatMap((s) =>
      s.tools.map((t) => ({
        name: `mcp__${s.name}__${t.name}`,
        bareName: t.name,
        server: s.name,
        ...(t.sessionArg === true ? { sessionArg: true } : {}),
        description: t.description,
        parameters: t.inputSchema as Record<string, unknown>,
      })),
    );
  }

  /** Like McpClient.callTool: a tool error is thrown, so "it returned" is never read as "it worked". */
  async call(server: string, tool: string, args: Record<string, unknown>): Promise<McpResult> {
    const target = this.target();
    if (target === null) throw new Error('no team server is configured on this computer');
    const b = await hubRequest(target, '/hub/mcp/call', { server, tool, args }, CALL_MS + 30_000);
    const text = typeof b['text'] === 'string' ? b['text'] : '';
    if (b['isError'] === true) throw new Error(text === '' ? 'the shared tool reported an error' : text);
    const images = Array.isArray(b['images'])
      ? (b['images'] as { mime?: unknown; base64?: unknown }[]).filter((i) => typeof i.mime === 'string' && typeof i.base64 === 'string').map((i) => ({ mime: i.mime as string, base64: i.base64 as string }))
      : [];
    return { text, images };
  }
}

/**
 * The member's registry with the team's tools beside their own. Their own
 * server wins on a shared name. Only for this computer's owner (the member):
 * a colleague using the member's Senka does not get what was shared with them.
 */
export function withTeamTools(base: McpRegistry | null, team: TeamMcpClient): McpRegistry {
  const extra = (): readonly McpTool[] => {
    const own = new Set((base?.tools ?? []).map((t) => t.name));
    return team.tools().filter((t) => !own.has(t.name));
  };
  const self: McpRegistry = {
    get tools() {
      return [...(base?.tools ?? []), ...extra()];
    },
    get connected() {
      return [...(base?.connected ?? []), ...team.servers().map((s) => `${s} (team)`)];
    },
    get failed() {
      return [...(base?.failed ?? []), ...(team.error !== null ? [{ name: 'team server', why: team.error }] : [])];
    },
    call(toolName, args) {
      const t = extra().find((x) => x.name === toolName);
      if (t !== undefined) return team.call(t.server, t.bareName, args);
      if (base === null) return Promise.reject(new Error(`unknown MCP tool: ${toolName}`));
      return base.call(toolName, args);
    },
    retryFailed: async (o) => {
      await Promise.all([base?.retryFailed(o), team.load()]);
    },
    visibleTo: (owner) => (owner ? self : (base?.visibleTo(false) ?? emptyRegistry)),
    close: () => base?.close() ?? Promise.resolve(),
  };
  return self;
}

const emptyRegistry: McpRegistry = {
  tools: [],
  connected: [],
  failed: [],
  call: (toolName) => Promise.reject(new Error(`unknown MCP tool: ${toolName}`)),
  retryFailed: () => Promise.resolve(),
  visibleTo: () => emptyRegistry,
  close: () => Promise.resolve(),
};
