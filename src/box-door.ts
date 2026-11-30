/**
 * The box's one door to Senka's MCP tools.
 *
 * A box (box-runner.ts) has no way out but its vendor API. Some coding jobs
 * want a lookup on the way -- which models exist, what an asset looks like --
 * and the tools for that live in Senka's MCP registry, on this machine. This
 * door lets a box call SELECTED ones, under the same policy gate every other
 * MCP call passes:
 *
 *  - Opened per box run by the daemon, with a random token, and closed when
 *    the run ends. A closed door's token is worth nothing.
 *  - The token never enters the box. The box's proxy holds it and adds it on
 *    the way out (runners/box/proxy.mjs), with Senka's certificate pinned.
 *  - Only tools the owner listed under `boxTools` in config/mcp.json are
 *    visible, and only those can be called. A server with no `boxTools` is not
 *    there at all. Senka's own orchestration tools (senka_*) are never here --
 *    this door is not /mcp, and a box that could start Senka turns would be a
 *    box with the owner's hands.
 *  - Every call goes through the caller's policy gate (agent-loop runMcp). An
 *    `ask` verdict FAILS the call at once with `needsApproval`: a box cannot
 *    wait hours for the owner, and a parked container is a leak surface. The
 *    refusals are handed back with the delegate's report, so the host-side
 *    worker can do those calls after the box.
 *  - Every call is logged, and listed in the report.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { McpRegistry, McpTool } from './mcp.ts';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from './mcp-server.ts';
import type { ToolResult } from './tools.ts';

export type DoorOutcome = 'ok' | 'error' | 'refused' | 'needs-approval' | 'not-open';

export interface DoorCall {
  readonly at: string;
  readonly tool: string;
  readonly outcome: DoorOutcome;
  readonly detail?: string;
}

/** `server -> patterns` from config/mcp.json `boxTools`. */
export type BoxToolsPolicy = ReadonlyMap<string, readonly string[]>;

/** `list_*` style patterns, anchored, case-sensitive (as mcp-roster's allowTools). */
function globMatch(pattern: string, name: string): boolean {
  return new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(name);
}

/** May the box see this tool? Only when its server lists it in boxTools, and never a senka_* tool. */
export function boxToolAllowed(policy: BoxToolsPolicy, t: Pick<McpTool, 'server' | 'bareName' | 'name'>): boolean {
  if (/^senka_/.test(t.bareName) || /(^|__)senka_/.test(t.name)) return false;
  const pats = policy.get(t.server);
  return pats !== undefined && pats.some((p) => globMatch(p, t.bareName));
}

/**
 * Read `boxTools` from Senka's own config/mcp.json. Missing file or no entries:
 * an empty policy (the door shows nothing). A file that will not parse is also
 * empty -- closed, the safe side -- and SAID, never silent.
 */
export async function readBoxTools(configPath: string, log: (s: string) => void = console.error): Promise<BoxToolsPolicy> {
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`box-door: ${configPath} unreadable (${String(e)}); the box gets no MCP tools`);
    return new Map();
  }
  let j: unknown;
  try {
    j = JSON.parse(raw.replace(/^﻿/, ''));
  } catch (e) {
    log(`box-door: ${configPath} is not valid JSON (${String(e)}); the box gets no MCP tools`);
    return new Map();
  }
  const servers = (j as { mcpServers?: Record<string, unknown> } | null)?.mcpServers;
  const out = new Map<string, readonly string[]>();
  if (servers === undefined || servers === null || typeof servers !== 'object') return out;
  for (const [name, cfg] of Object.entries(servers)) {
    const bt = (cfg as { boxTools?: unknown } | null)?.boxTools;
    if (Array.isArray(bt)) {
      const pats = bt.filter((x): x is string => typeof x === 'string' && x !== '');
      if (pats.length > 0) out.set(name, pats);
    }
  }
  return out;
}

interface Door {
  readonly token: Buffer;
  /** Snapshot at open: what the box was told it has is what it can call. */
  readonly tools: ReadonlyMap<string, McpTool>;
  readonly call: (name: string, input: Record<string, unknown>) => Promise<ToolResult>;
  readonly calls: DoorCall[];
  readonly log: (s: string) => void;
}

export interface OpenedDoor {
  readonly id: string;
  readonly token: string;
  readonly tools: readonly string[];
  /** Revoke the token and get what happened. Idempotent. */
  close(): readonly DoorCall[];
}

type Json = Record<string, unknown>;
const MAX_BODY = 1024 * 1024;

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

const rpcError = (id: unknown, code: number, message: string): Json => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });

export class BoxDoors {
  private readonly doors = new Map<string, Door>();

  open(o: {
    readonly registry: McpRegistry;
    readonly policy: BoxToolsPolicy;
    /** The gated call: agent-loop runMcp with the delegating session's context. */
    readonly call: (name: string, input: Record<string, unknown>) => Promise<ToolResult>;
    readonly log?: (s: string) => void;
  }): OpenedDoor {
    const id = randomBytes(12).toString('hex');
    const token = randomBytes(32).toString('hex');
    const tools = new Map(o.registry.tools.filter((t) => boxToolAllowed(o.policy, t)).map((t) => [t.name, t] as const));
    const door: Door = { token: Buffer.from(token), tools, call: o.call, calls: [], log: o.log ?? console.log };
    this.doors.set(id, door);
    let closed: readonly DoorCall[] | null = null;
    return {
      id,
      token,
      tools: [...tools.keys()],
      close: () => {
        if (closed === null) {
          this.doors.delete(id);
          closed = [...door.calls];
        }
        return closed;
      },
    };
  }

  /** Open doors, for tests and status. */
  get size(): number {
    return this.doors.size;
  }

  /**
   * Serve one request to /box-door/<id>. Reached WITHOUT the daemon's owner
   * auth (a box is not the owner); the per-run token is the only key, and an
   * unknown id and a wrong token look the same.
   */
  async serve(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const door = this.doors.get(id);
    const auth = String(req.headers['authorization'] ?? '');
    const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (door === undefined || given.length !== door.token.length || !timingSafeEqual(given, door.token)) {
      return send(res, 401, rpcError(null, -32001, 'this box door is closed or the key is wrong'));
    }
    if (req.method !== 'POST') return send(res, 405);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) return send(res, 413, rpcError(null, -32600, 'request body too large'));
      chunks.push(c as Buffer);
    }
    let msg: unknown;
    try {
      msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return send(res, 400, rpcError(null, -32700, 'parse error'));
    }
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return send(res, 400, rpcError(null, -32600, 'one JSON-RPC message per request'));
    const m = msg as Json;
    if (!('id' in m)) return send(res, 202); // notifications
    const rid = m['id'];
    const params = (m['params'] !== null && typeof m['params'] === 'object' ? m['params'] : {}) as Json;
    switch (m['method']) {
      case 'initialize': {
        const asked = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '';
        const version = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
        return send(res, 200, {
          jsonrpc: '2.0',
          id: rid,
          result: {
            protocolVersion: version,
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'senka-box-door', version: '0.1.0' },
            instructions: 'Tools the owner opened to this box. Each call is checked by Senka\'s policy; one that needs the owner\'s approval fails with needsApproval -- report it, do not retry.',
          },
        });
      }
      case 'ping':
        return send(res, 200, { jsonrpc: '2.0', id: rid, result: {} });
      case 'tools/list':
        return send(res, 200, {
          jsonrpc: '2.0',
          id: rid,
          result: { tools: [...door.tools.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters })) },
        });
      case 'tools/call': {
        const name = typeof params['name'] === 'string' ? params['name'] : '';
        const args = (params['arguments'] !== null && typeof params['arguments'] === 'object' && !Array.isArray(params['arguments']) ? params['arguments'] : {}) as Record<string, unknown>;
        const record = (outcome: DoorOutcome, detail?: string): void => {
          door.calls.push({ at: new Date().toISOString(), tool: name, outcome, ...(detail !== undefined ? { detail: detail.slice(0, 300) } : {}) });
          door.log(`box-door ${id.slice(0, 8)}: ${name || '(no name)'} -> ${outcome}${detail !== undefined ? ` (${detail.slice(0, 120)})` : ''}`);
        };
        if (!door.tools.has(name)) {
          // Refused HERE: never reaches the gate or the server.
          record('not-open');
          return send(res, 403, rpcError(rid, -32602, `"${name}" is not open to the box (the owner opens tools with boxTools in config/mcp.json)`));
        }
        let r: ToolResult;
        try {
          r = await door.call(name, args);
        } catch (e) {
          r = { ok: false, error: e instanceof Error ? e.message : String(e) };
        }
        if (r.ok) {
          record('ok');
          const content = [
            { type: 'text', text: r.content },
            ...(r.images ?? []).map((im) => ({ type: 'image', data: im.base64, mimeType: im.mime })),
          ];
          return send(res, 200, { jsonrpc: '2.0', id: rid, result: { content, isError: false } });
        }
        if ('needsApproval' in r) {
          record('needs-approval', r.reason);
          const body = { needsApproval: true, tool: name, reason: r.reason };
          return send(res, 200, { jsonrpc: '2.0', id: rid, result: { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: true } });
        }
        const why = 'error' in r ? r.error : 'the call could not be completed';
        record(why.startsWith('Refused by policy') ? 'refused' : 'error', why);
        return send(res, 200, { jsonrpc: '2.0', id: rid, result: { content: [{ type: 'text', text: why }], isError: true } });
      }
      default:
        return send(res, 200, rpcError(rid, -32601, `method not found: ${String(m['method'])}`));
    }
  }
}

/**
 * The door's calls, as lines for the delegate's report. A door that was
 * offered but never used SAYS so -- "offered, 0 calls" and "no door" must not
 * read the same (a CLI that never connected to it looks exactly like that).
 * Empty only when no door was offered.
 */
export function doorSummary(calls: readonly DoorCall[], offered = 0): string {
  if (calls.length === 0) return offered > 0 ? `\n[box MCP: offered ${offered} tool(s), 0 calls]` : '';
  const pending = calls.filter((c) => c.outcome === 'needs-approval');
  const line = calls.map((c) => `${c.tool} ${c.outcome}`).join('; ');
  return (
    `\n[box MCP calls (${calls.length}): ${line}]` +
    (pending.length > 0
      ? `\n[NOT done -- these need the owner's approval; make them here after adopting: ${pending.map((c) => `${c.tool}${c.detail !== undefined ? ` (${c.detail})` : ''}`).join('; ')}]`
      : '')
  );
}
