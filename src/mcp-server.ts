/**
 * Senka as an MCP SERVER.
 *
 * Until now Senka was only an MCP client: it could call other servers' tools,
 * but nothing outside could call Senka's. Its internal `agy-capture-mcp.mjs`
 * is a private channel to one worker, not a door. This module is the door:
 * Claude Code, the Stvorio Copilot, or any MCP client can hand Senka a job
 * ("send this to Senka"), keep working, and check back.
 *
 * Transport: Streamable HTTP, `POST /mcp` on the daemon's own server. JSON
 * responses only -- the spec lets a server answer a POST with plain JSON, and
 * nothing here streams (a long turn is watched with `senka_wait`, which is a
 * bounded call, not an open stream). GET /mcp answers 405, which the spec
 * defines as "this server offers no server-initiated stream".
 *
 * Authority stays where it was:
 *
 *   - Auth is the daemon's own `authorise()`, run by the daemon BEFORE this
 *     module sees the request. Loopback / the shared token = the owner; a
 *     personal token = that person; nothing from another machine = 401.
 *   - Every tool is a thin wrapper over an EXISTING route or session method.
 *     Creating a session goes through `POST /api/session` itself (re-entered
 *     in-process with the caller's own headers and address, so the same auth
 *     runs again and yields the same actor); a turn goes through the daemon's
 *     `send()` with that actor as `by`. No turn logic is copied here.
 *   - Approvals are NOT offered. A remote caller is exactly the "model
 *     approving itself" case the daemon refuses elsewhere: the thing calling
 *     this server is very often another model. `senka_status` says that an
 *     approval is pending and where to give it -- the Senka panel -- and
 *     nothing more (not the fingerprint that would let a caller forge one).
 */

import { Readable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sessionState, isTurnNote, type SessionState, type AttentionKind } from './session-state.ts';
import { settledRemote } from './peer-process.ts';
import { connSocket } from './http2-compat.ts';
import { parseChain } from './handoff.ts';

/** Newest first. The first is what we answer when a client asks for one we do not know. */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

/** The longest a single `senka_wait` may hold a request open. */
export const MAX_WAIT_SEC = 120;
/** A JSON-RPC body larger than this is not a tool call, it is a mistake. */
const MAX_BODY_BYTES = 1_000_000;

/** What one in-process call to an existing daemon route answered. */
export interface RouteAnswer {
  readonly status: number;
  readonly body: unknown;
}

/**
 * What this module may ask of the daemon -- the whole list.
 *
 * Deliberately narrow: `route` is the daemon's own HTTP surface (so every
 * check those routes make still applies), and the three live facts that
 * exist only in the daemon's memory.
 */
export interface McpBackend {
  /** The name `authorise()` matched. The only source of attribution. */
  readonly actor: string;
  /** Call an existing `/api/...` route as this same caller. */
  route(method: string, path: string, body?: unknown): Promise<RouteAnswer>;
  isRunning(sessionId: string): boolean;
  hasHeldProposal(sessionId: string): boolean;
  /**
   * Start a turn and return as soon as it is running. `null` when started,
   * otherwise the reason it was not. The turn runs on after this returns.
   */
  startTurn(sessionId: string, text: string, prefer?: string): string | null;
  /** Poll interval for `senka_wait`; tests shorten it. */
  readonly pollMs?: number;
}

// ---------------------------------------------------------------------------
// In-process re-entry into the daemon's own routes.
// ---------------------------------------------------------------------------

/**
 * Run `handle` (the daemon's request handler) for a synthetic request that
 * carries the ORIGINAL caller's headers and socket address.
 *
 * That is what makes it a wrapper rather than a copy: the route validates the
 * folder, derives the title, applies the defaults, and -- because the
 * authorisation header and remote address are the caller's -- `authorise()`
 * reaches the same verdict it reached for the `/mcp` request itself. A tool
 * cannot become the owner by being called from inside the daemon.
 */
export async function routeInProcess(
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  original: IncomingMessage,
  method: string,
  path: string,
  body?: unknown,
): Promise<RouteAnswer> {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const headers: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(original.headers)) {
    // The body is ours now, so its framing headers are too.
    if (k === 'content-length' || k === 'content-type' || k === 'transfer-encoding') continue;
    headers[k] = v;
  }
  if (raw !== '') {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(raw));
  }
  const req = Readable.from(raw === '' ? [] : [Buffer.from(raw, 'utf8')]) as unknown as IncomingMessage & Record<string, unknown>;
  Object.assign(req, {
    method,
    url: path,
    headers,
    // The verdict already reached for the caller's real connection, not its
    // raw address: a container's 127.0.0.1 must stay a container when the
    // request is re-entered here (peer-process.ts).
    socket: { remoteAddress: settledRemote(connSocket(original)), senkaVerified: true },
  });

  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    writeHead(s: number) {
      status = s;
      this.headersSent = true;
      return this;
    },
    setHeader() {
      return this;
    },
    write(c: string | Buffer) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8'));
      return true;
    },
    end(c?: string | Buffer) {
      if (c !== undefined) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8'));
      return this;
    },
    on() {
      return this;
    },
  };

  try {
    await handle(req, res as unknown as ServerResponse);
  } catch (e) {
    // The daemon's own top-level handler answers 500 with the message for a
    // throw; this is that same answer, not a quieter one.
    return { status: 500, body: { error: e instanceof Error ? e.message : String(e) } };
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text === '') return { status, body: null };
  try {
    return { status, body: JSON.parse(text) };
  } catch {
    return { status, body: { error: `route ${method} ${path} answered non-JSON (${status})` } };
  }
}

// ---------------------------------------------------------------------------
// Tools.
// ---------------------------------------------------------------------------

interface ToolSpec {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: Record<string, unknown>;
}

const SESSION_ARG = { type: 'string', description: 'The Senka session id (from senka_start or senka_list_sessions).' };

export const TOOLS: readonly ToolSpec[] = [
  {
    name: 'senka_list_sessions',
    title: 'List Senka sessions',
    description: 'List Senka sessions, newest first, with each one\'s state (running, idle, needs-approval, needs-input, done, failed).',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'How many to return (default 20).' },
        pr: { type: 'string', description: 'Find sessions linked to a GitHub pull request or issue by URL or reference, e.g. owner/repo#123.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'senka_start',
    title: 'Start a Senka session',
    description:
      'Open a new Senka session and start a turn with this prompt. Returns the session id immediately; the work runs on. ' +
      'Check back with senka_status or senka_wait.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'What Senka should do.' },
        repo: { type: 'string', description: 'Folder the session works in (a repository or worktree). Default: the daemon\'s own folder.' },
        provider: { type: 'string', description: 'Preferred provider id (e.g. claude, gpt, gemini). Default: Senka routes.' },
        title: { type: 'string', description: 'Session title. Default: derived from the prompt.' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'senka_send',
    title: 'Send to a Senka session',
    description: 'Send a follow-up message to an existing session, starting a new turn. Refused while a turn is running.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_ARG,
        text: { type: 'string', description: 'The message.' },
        provider: { type: 'string', description: 'Optional: pin this vendor (claude, gpt, ...) to the session from this message on.' },
      },
      required: ['session', 'text'],
      additionalProperties: false,
    },
  },
  {
    name: 'senka_status',
    title: 'Senka session status',
    description:
      'State of a session (running / idle / needs-approval / needs-input / done / failed), its last log lines, the final answer when done, ' +
      'the question when the turn ended by asking one (needs-input: answer it with senka_send), ' +
      'and whether an approval is pending. Approvals can only be given by a human in the Senka panel.',
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_ARG,
        lines: { type: 'integer', minimum: 1, maximum: 100, description: 'How many recent log lines (default 15).' },
      },
      required: ['session'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'senka_wait',
    title: 'Wait for a Senka turn',
    description: `Wait until the session's turn stops running, or until timeoutSec (at most ${MAX_WAIT_SEC}) passes. Returns the same shape as senka_status plus timedOut.`,
    inputSchema: {
      type: 'object',
      properties: {
        session: SESSION_ARG,
        timeoutSec: { type: 'integer', minimum: 1, maximum: MAX_WAIT_SEC, description: 'Default 60.' },
      },
      required: ['session'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'senka_stop',
    title: 'Stop a Senka turn',
    description: 'Ask the running turn in this session to stop. Resumable by sending again.',
    inputSchema: {
      type: 'object',
      properties: { session: SESSION_ARG },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    name: 'senka_fanout',
    title: 'Fan out to several models',
    description:
      'Open a session and give several providers the same prompt at once: consensus (each answers alone, they challenge each other\'s answers, and a model that did not answer judges; nobody writes) or fanout (each does the task in its own git branch; nothing is merged). ' +
      'Returns the session id immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        mode: { type: 'string', enum: ['consensus', 'fanout'], description: 'Default consensus.' },
        providers: { type: 'array', items: { type: 'string' }, description: 'Provider ids. Default: every available one.' },
        repo: { type: 'string', description: 'Folder the session works in.' },
        title: { type: 'string' },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'senka_handoff',
    title: 'Hand work from one worker to the next',
    description: 'Inside a Senka session, run 2 to 4 workers in a fixed order. Each receives the prior worker\'s report; the final report is sent to the owner for approval without merging.',
    inputSchema: {
      type: 'object',
      properties: {
        goal: { type: 'string' },
        steps: { type: 'array', items: { type: 'object', properties: { role: { type: 'string' }, instruction: { type: 'string' } }, required: ['role', 'instruction'], additionalProperties: false } },
      },
      required: ['goal', 'steps'],
      additionalProperties: false,
    },
  },
  {
    name: 'senka_subtasks',
    title: 'Split this subtask further',
    description:
      'Only inside a subtask: split YOUR subtask into smaller subtasks that run at the same time on different models, each in its own branch ' +
      'made from yours. Their commits come back into your branch when all are done, and you then get one turn to check and report. ' +
      'At most 10 per split, at most 3 levels deep.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: { type: 'array', items: { type: 'string' }, description: 'One self-contained task per entry: what to change, which files, how to check it.' },
      },
      required: ['tasks'],
      additionalProperties: false,
    },
  },
];

/** A tool failed in a way the caller should read: `isError` result, never a fake success. */
class ToolError extends Error {}

/** Session ids are UUIDs; anything else must not reach a route path. */
function sessionArg(args: Record<string, unknown>): string {
  const s = args['session'];
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(s)) throw new ToolError('session must be a session id');
  return s;
}

function textArg(args: Record<string, unknown>, name: string): string {
  const v = args[name];
  if (typeof v !== 'string' || v.trim() === '') throw new ToolError(`${name} is required and must be non-empty text`);
  return v;
}

function optString(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ToolError(`${name} must be a string`);
  return v.trim() === '' ? undefined : v;
}

function optInt(args: Record<string, unknown>, name: string, def: number, min: number, max: number): number {
  const v = args[name];
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new ToolError(`${name} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

function routeError(what: string, a: RouteAnswer): ToolError {
  const b = a.body as { error?: unknown } | null;
  const why = b !== null && typeof b === 'object' && typeof b.error === 'string' ? b.error : `HTTP ${a.status}`;
  return new ToolError(`${what}: ${why}`);
}

/** The words a caller gets, mapped from Senka's richer per-session state. */
export type McpState = 'running' | 'idle' | 'needs-approval' | 'needs-input' | 'done' | 'failed';

export function mcpState(s: SessionState, why?: AttentionKind): McpState {
  switch (s) {
    case 'running':
      return 'running';
    case 'attention':
      // A refused approval and a diff held for review both wait on a human.
      return why === 'approval' || why === 'review' ? 'needs-approval' : 'failed';
    // The turn ended by asking something: nothing is finished until someone
    // answers. Reported as 'done' until 2026-09-29, which told a calling model
    // the work was complete while Senka sat waiting on a reply.
    case 'question':
      return 'needs-input';
    case 'done':
    case 'done-open':
      return 'done';
    case 'exhausted':
      return 'failed';
    case 'paused':
    case 'idle':
      return 'idle';
  }
}

type Rec = Record<string, unknown>;

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

/** One log record as one readable line, or null for bookkeeping records. */
function logLine(r: Rec): string | null {
  const t = r['t'];
  const at = typeof r['at'] === 'string' ? r['at'].slice(11, 19) : '';
  switch (t) {
    case 'user':
      return `${at} user${typeof r['by'] === 'string' ? ` (${r['by']})` : ''}: ${clip(String(r['text'] ?? ''), 300)}`;
    case 'assistant':
      return `${at} ${String(r['provider'] ?? 'assistant')}: ${clip(String(r['text'] ?? ''), 300)}`;
    case 'tool':
      return `${at} tool ${String(r['name'] ?? '?')} ${clip(JSON.stringify(r['input'] ?? {}), 160)}`;
    case 'result':
      return `${at} ${r['ok'] === true ? 'ok' : 'FAILED'}: ${clip(String(r['detail'] ?? ''), 200)}`;
    case 'approval':
      return `${at} approval ${r['granted'] === true ? 'granted' : 'needed'}: ${clip(String(r['reason'] ?? ''), 200)}`;
    case 'outcome':
      return `${at} outcome ${String(r['status'] ?? '?')}: ${clip(String(r['report'] ?? ''), 300)}`;
    case 'fanout':
    case 'worker':
      return `${at} ${String(t)}: ${clip(JSON.stringify(r), 200)}`;
    default:
      return null;
  }
}

/** The newest outcome, unless a newer user message started a turn since -- the rule `Store.list()` uses. */
function lastOutcomeOf(records: readonly Rec[]): { status: string; report: string; openSteps?: readonly string[] } | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.['t'] === 'user' || r?.['t'] === 'flush') return null;
    if (r?.['t'] === 'outcome' && !isTurnNote(String(r['status'] ?? ''))) {
      const open = r['openSteps'];
      return {
        status: String(r['status'] ?? ''),
        // A plan handed in apart from the report is part of the answer
        // (plan-doc.ts withPlan): a caller asking for the final answer gets it.
        report:
          typeof r['plan'] === 'string' && r['plan'].trim() !== ''
            ? String(r['report'] ?? '').trim() === ''
              ? r['plan']
              : `${String(r['report'] ?? '')}\n\n${r['plan']}`
            : String(r['report'] ?? ''),
        ...(Array.isArray(open) ? { openSteps: open as string[] } : {}),
      };
    }
  }
  return null;
}

/** The latest ungranted approval since the last user message. */
function pendingApprovalOf(records: readonly Rec[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.['t'] === 'user' || r?.['t'] === 'flush') return null;
    if (r?.['t'] === 'approval') return r['granted'] === true ? null : String(r['reason'] ?? '');
  }
  return null;
}

async function statusOf(b: McpBackend, id: string, lines: number): Promise<Rec> {
  let a = await b.route('GET', `/api/session/${id}`);
  if (a.status === 404) throw new ToolError(`no such session: ${id}`);
  if (a.status !== 200) throw routeError('could not read the session', a);
  // The log was read BEFORE the running flag. A turn that finished in between
  // left a log with no outcome yet and a flag already clear -- 'idle', as if
  // nothing had been asked (measured 2026-10-07 under load, 24 times). The
  // outcome is written before the turn lets go, so once the flag is clear a
  // second read sees it.
  const running = b.isRunning(id);
  if (!running) {
    const again = await b.route('GET', `/api/session/${id}`);
    if (again.status === 404) throw new ToolError(`no such session: ${id}`);
    if (again.status !== 200) throw routeError('could not re-read the session', again);
    a = again;
  }
  const snap = a.body as { title?: unknown; workDir?: unknown; branch?: unknown; records?: unknown };
  const records = Array.isArray(snap.records) ? (snap.records as Rec[]) : [];
  const last = lastOutcomeOf(records);
  const st = sessionState({ running, heldProposal: b.hasHeldProposal(id), last });
  const state = mcpState(st.state, st.why);
  const log = records.map(logLine).filter((l): l is string => l !== null).slice(-lines);

  const out: Rec = {
    session: id,
    state,
    senkaState: st.state,
    ...(st.why !== undefined ? { why: st.why } : {}),
    title: snap.title ?? null,
    workDir: snap.workDir ?? null,
    branch: snap.branch ?? null,
    log,
  };
  if (!running && last !== null && state === 'done') out['finalAnswer'] = last.report;
  if (!running && last !== null && state === 'failed') out['failure'] = last.report;
  if (!running && last !== null && state === 'needs-input') out['question'] = last.report;
  if (!running && state === 'needs-approval') {
    const reason = st.why === 'review' ? 'a proposed change is held for review' : (pendingApprovalOf(records) ?? last?.report ?? '');
    out['pendingApproval'] = {
      summary: reason,
      // Said, not offered: a remote caller -- very often another model --
      // approving Senka's gated action is the model approving itself.
      where: `only a human can approve this, in the Senka panel (session ${id}); it cannot be approved over MCP`,
    };
  }
  return out;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function createSession(b: McpBackend, prompt: string, repo: string | undefined, title: string | undefined, parent: string | undefined): Promise<string> {
  const a = await b.route('POST', '/api/session', {
    // Set by the daemon on a worker's call (mcp.ts withParent): the new session is that session's sub-session.
    ...(parent !== undefined ? { parent } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(repo !== undefined ? { workDir: repo } : {}),
    seedMessage: prompt,
    goal: prompt,
    doneWhen: 'The requested outcome is complete, relevant checks pass, and delivery state is measured.',
    scope: [],
  });
  const id = (a.body as { id?: unknown } | null)?.id;
  if (a.status !== 200 || typeof id !== 'string') throw routeError('could not open a session', a);
  return id;
}

export async function callTool(b: McpBackend, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Rec> {
  switch (name) {
    case 'senka_list_sessions': {
      const limit = optInt(args, 'limit', 20, 1, 100);
      const a = await b.route('GET', '/api/status');
      if (a.status !== 200) throw routeError('could not list sessions', a);
      let rows = ((a.body as { sessions?: unknown } | null)?.sessions ?? []) as Rec[];
      const ref = optString(args, 'pr');
      if (ref !== undefined) {
        const linked = await b.route('GET', `/api/sessions/github?ref=${encodeURIComponent(ref)}`);
        if (linked.status !== 200) throw routeError('could not find GitHub-linked sessions', linked);
        const matches = new Set(((linked.body as { sessions?: Rec[] } | null)?.sessions ?? []).map((row) => row['id']));
        rows = rows.filter((row) => matches.has(row['id']));
      }
      return {
        sessions: rows.slice(0, limit).map((r) => ({
          id: r['id'],
          title: r['title'],
          state: mcpState(r['state'] as SessionState, r['why'] as AttentionKind | undefined),
          senkaState: r['state'],
          at: r['at'],
          workDir: r['workDir'],
          ...(typeof r['parent'] === 'string' ? { parent: r['parent'] } : {}),
          ...(r['done'] === true ? { done: true } : {}),
        })),
        total: rows.length,
      };
    }

    case 'senka_start': {
      const prompt = textArg(args, 'prompt');
      const repo = optString(args, 'repo');
      const provider = optString(args, 'provider');
      const title = optString(args, 'title');
      const id = await createSession(b, prompt, repo, title, optString(args, 'parent'));
      const refused = b.startTurn(id, prompt, provider);
      if (refused !== null) throw new ToolError(`session ${id} was opened but the turn did not start: ${refused}`);
      return { session: id, state: 'running', by: b.actor };
    }

    case 'senka_handoff': {
      // `parent` is the calling session, set by the daemon (mcp.ts withParent), never by the model.
      const from = optString(args, 'parent');
      if (from === undefined || !/^[A-Za-z0-9_-]{1,80}$/.test(from)) throw new ToolError('senka_handoff works only from inside a Senka session');
      const parsed = parseChain({ goal: args['goal'], steps: args['steps'] });
      if (!parsed.ok) throw new ToolError(parsed.error);
      const a = await b.route('POST', `/api/session/${from}/handoff`, parsed.chain);
      if (a.status !== 200) throw routeError('the handoff did not start', a);
      return a.body as Record<string, unknown>;
    }

    case 'senka_subtasks': {
      // `parent` is the calling session, set by the daemon (mcp.ts withParent), never by the model.
      const from = optString(args, 'parent');
      if (from === undefined || !/^[A-Za-z0-9_-]{1,80}$/.test(from)) throw new ToolError('senka_subtasks works only from inside a Senka session');
      const tasks = args['tasks'];
      if (!Array.isArray(tasks) || tasks.some((t) => typeof t !== 'string')) throw new ToolError('tasks must be a list of task texts');
      const a = await b.route('POST', `/api/session/${from}/split`, { tasks });
      if (a.status !== 200) throw routeError('nothing was split', a);
      return a.body as Record<string, unknown>;
    }

    case 'senka_send': {
      const id = sessionArg(args);
      const text = textArg(args, 'text');
      const a = await b.route('GET', `/api/session/${id}`);
      if (a.status === 404) throw new ToolError(`no such session: ${id}`);
      if (a.status !== 200) throw routeError('could not read the session', a);
      const refused = b.startTurn(id, text, optString(args, 'provider'));
      if (refused !== null) throw new ToolError(refused);
      return { session: id, state: 'running', by: b.actor };
    }

    case 'senka_status': {
      const id = sessionArg(args);
      return statusOf(b, id, optInt(args, 'lines', 15, 1, 100));
    }

    case 'senka_wait': {
      const id = sessionArg(args);
      const timeoutSec = optInt(args, 'timeoutSec', 60, 1, MAX_WAIT_SEC);
      // Existence first: waiting 120 s on a typo would read as "still running".
      const first = await b.route('GET', `/api/session/${id}`);
      if (first.status === 404) throw new ToolError(`no such session: ${id}`);
      const deadline = Date.now() + timeoutSec * 1000;
      const poll = b.pollMs ?? 250;
      let timedOut = false;
      while (b.isRunning(id)) {
        if (signal?.aborted === true) throw new ToolError('the caller went away');
        if (Date.now() >= deadline) {
          timedOut = true;
          break;
        }
        await sleep(Math.min(poll, Math.max(1, deadline - Date.now())));
      }
      return { ...(await statusOf(b, id, 15)), timedOut };
    }

    case 'senka_stop': {
      const id = sessionArg(args);
      const a = await b.route('POST', `/api/session/${id}/stop`);
      if (a.status !== 200) throw routeError('could not stop', a);
      const was = (a.body as { wasRunning?: unknown } | null)?.wasRunning === true;
      return { session: id, wasRunning: was, note: was ? 'stop requested; the turn ends at its next step' : 'nothing was running' };
    }

    case 'senka_fanout': {
      const prompt = textArg(args, 'prompt');
      const modeRaw = optString(args, 'mode') ?? 'consensus';
      if (modeRaw !== 'consensus' && modeRaw !== 'fanout') throw new ToolError('mode must be consensus or fanout');
      const p = args['providers'];
      if (p !== undefined && (!Array.isArray(p) || p.some((x) => typeof x !== 'string'))) {
        throw new ToolError('providers must be a list of provider ids');
      }
      const id = await createSession(b, prompt, optString(args, 'repo'), optString(args, 'title'), optString(args, 'parent'));
      const a = await b.route('POST', `/api/session/${id}/fanout`, {
        mode: modeRaw,
        text: prompt,
        ...(Array.isArray(p) && p.length > 0 ? { providers: p } : {}),
      });
      if (a.status !== 202) throw routeError(`session ${id} was opened but the fan-out did not start`, a);
      return { session: id, mode: modeRaw, state: 'running', by: b.actor };
    }

    default:
      throw new UnknownTool(name);
  }
}

class UnknownTool extends Error {}

// ---------------------------------------------------------------------------
// JSON-RPC.
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function rpcError(id: unknown, code: number, message: string): Json {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/**
 * Answer one JSON-RPC message. `null` for a notification (no reply is owed).
 * Exported so tests can drive the protocol without a socket.
 */
export async function handleRpc(b: McpBackend, msg: unknown, signal?: AbortSignal): Promise<Json | null> {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return rpcError(null, -32600, 'invalid request');
  const m = msg as Json;
  const isNotification = !('id' in m);
  const id = m['id'];
  if (m['jsonrpc'] !== '2.0' || typeof m['method'] !== 'string') {
    // A response the client sent us (it has no method): we never ask anything, so there is nothing it can answer.
    return isNotification || !('method' in m) ? null : rpcError(id, -32600, 'invalid request');
  }
  const method = m['method'];
  const params = (m['params'] !== null && typeof m['params'] === 'object' ? m['params'] : {}) as Json;

  if (isNotification) return null; // notifications/initialized, notifications/cancelled, ...

  switch (method) {
    case 'initialize': {
      const asked = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : '';
      const version = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'senka', title: 'Senka', version: '0.1.0' },
          instructions:
            'Senka is a local orchestration daemon. senka_start hands it a job and returns at once; ' +
            'poll with senka_status or block (up to 120 s) with senka_wait. Approvals are given by a human in the Senka panel, never over MCP.',
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    case 'tools/call': {
      const name = params['name'];
      if (typeof name !== 'string') return rpcError(id, -32602, 'tools/call needs a tool name');
      const args = (params['arguments'] !== null && typeof params['arguments'] === 'object' ? params['arguments'] : {}) as Json;
      try {
        const out = await callTool(b, name, args, signal);
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], structuredContent: out, isError: false },
        };
      } catch (e) {
        if (e instanceof UnknownTool) return rpcError(id, -32602, `unknown tool: ${name}`);
        // A tool that failed is a RESULT the calling model should read, not a
        // protocol error its client swallows. An unexpected throw is reported
        // the same way, with its real message, and logged.
        if (!(e instanceof ToolError)) console.error(`mcp-server: ${name} threw: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
        const why = e instanceof Error ? e.message : String(e);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: why }], isError: true } };
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP.
// ---------------------------------------------------------------------------

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  if (body === undefined) {
    res.writeHead(status, extra);
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', ...extra });
  res.end(JSON.stringify(body));
}

/**
 * An Origin header from anywhere but this machine or this daemon's own host is
 * a web page trying to drive a loopback-trusted shell (DNS rebinding / CSRF).
 * The spec requires servers to check it. MCP clients that are not browsers
 * send no Origin at all.
 */
export function originAllowed(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined || origin === '') return true;
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return false;
  }
  const h = u.hostname.replace(/^\[|\]$/g, '');
  if (h === '127.0.0.1' || h === 'localhost' || h === '::1') return true;
  return host !== undefined && u.host === host;
}

/**
 * Serve one request to `/mcp`. The daemon has ALREADY authorised it; the
 * backend carries the actor that authorisation produced.
 */
export async function serveMcp(req: IncomingMessage, res: ServerResponse, b: McpBackend): Promise<void> {
  if (!originAllowed(req.headers['origin'], req.headers['host'])) {
    return send(res, 403, rpcError(null, -32000, 'cross-origin requests to /mcp are refused'));
  }
  if (req.method === 'GET' || req.method === 'DELETE') {
    // No server-initiated stream and no server-held session to end.
    return send(res, 405, undefined, { allow: 'POST' });
  }
  if (req.method !== 'POST') return send(res, 405, undefined, { allow: 'POST' });

  const pv = req.headers['mcp-protocol-version'];
  if (typeof pv === 'string' && pv !== '' && !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(pv)) {
    return send(res, 400, rpcError(null, -32600, `unsupported MCP-Protocol-Version ${pv}; this server speaks ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`));
  }
  const ct = String(req.headers['content-type'] ?? '');
  if (!/^application\/json\b/i.test(ct)) {
    // Also what keeps a browser's "simple" text/plain POST out: JSON forces a preflight.
    return send(res, 415, rpcError(null, -32600, 'POST /mcp needs content-type: application/json'));
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY_BYTES) return send(res, 413, rpcError(null, -32600, 'request body too large'));
    chunks.push(c as Buffer);
  }
  let msg: unknown;
  try {
    msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return send(res, 400, rpcError(null, -32700, 'parse error'));
  }

  const ctl = new AbortController();
  res.on('close', () => ctl.abort());

  if (Array.isArray(msg)) {
    // Batches (2025-03-26). Later versions dropped them; answering one costs nothing.
    if (msg.length === 0) return send(res, 400, rpcError(null, -32600, 'empty batch'));
    const answers = (await Promise.all(msg.map((m) => handleRpc(b, m, ctl.signal)))).filter((a): a is Json => a !== null);
    return answers.length === 0 ? send(res, 202, undefined) : send(res, 200, answers);
  }
  const answer = await handleRpc(b, msg, ctl.signal);
  return answer === null ? send(res, 202, undefined) : send(res, 200, answer);
}
