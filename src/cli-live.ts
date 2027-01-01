/**
 * A Claude CLI process that stays alive across Senka's tool calls.
 *
 * Why: measured 2026-10-08 (session c9553308), every model step was a NEW
 * `claude -p` process that re-read the whole conversation and thought it
 * through again, because the capture MCP server only RECORDED a call and the
 * result arrived "in the next message". Tools took 2-8 s; model steps took
 * 211-461 s; 11 steps went by without one edit. Claude Code itself runs one
 * process that sees each result as soon as the tool returns.
 *
 * How, without touching the agent loop: when the CLI calls a tool, the live
 * MCP server (claude-live-mcp.mjs) records it and POSTs it here. This module
 * ends the provider's `send()` with that call as the step's tool call -- so the
 * loop runs it exactly as before, through its policy gate, approvals, stall
 * guard and log -- and PARKS the process, still waiting on the POST. When the
 * loop calls `send()` again with the result at the tail of the conversation,
 * the result goes back down the waiting POST and the same process carries on:
 * same context, same thinking, warm prompt cache.
 *
 * The conversation in the loop stays the source of truth. Anything that does
 * not line up -- the process died, the tail is not the parked call's result, a
 * call arrives that is not the one the stream announced, the park timed out --
 * kills the process and the step starts fresh from the full conversation,
 * which is exactly what every step did before. Speed is lost then; nothing else.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Attachment, Message, RequestedTool } from './providers.ts';

/** Tokens, in the provider's shape (cli-provider.ts Parsed). */
export interface LiveUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedTokens: number;
  readonly cacheWriteTokens?: number;
  readonly thinkingTokens?: number;
}

/** What one CLI step returns to the provider: tool calls to run, or the end. */
export interface LiveParsed {
  readonly text: string;
  readonly toolCalls: readonly RequestedTool[];
  /**
   * What the process consumed since the previous step was handed over.
   *
   * Until 2026-10-13 a live step that ended in tool calls carried NO usage,
   * and a turn that closed with `done` was disposed before the CLI printed its
   * `result` -- so its whole spend read 0. Measured: 86 of 175 turns since
   * 2026-10-10 recorded 0 tokens (Opus 5.5: 60 of 95). TODO -339,
   * docs/PLAN-effort.md Faza 0.
   */
  readonly usage?: LiveUsage;
  /** What the model reasoned in this step, where its CLI shows it (kept in the session record, never replayed). */
  readonly thinking?: string;
  /** The call came too soon after the last answer for the model to have seen it (SAME_STEP_MS). */
  readonly sameStep?: boolean;
}

const ZERO: Required<LiveUsage> = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, thinkingTokens: 0 };

/**
 * Chat only (light-modes.ts, daemon `light`): where a step's text goes while
 * the model is still writing it. Unset for every other turn, so nothing else
 * changes; a live run reads it when its step starts (a spare was spawned
 * outside this context).
 */
export const liveText = new AsyncLocalStorage<(text: string) => void>();

/**
 * The string value of `key` in a JSON object still arriving (a tool call's
 * input_json_delta), decoded as far as it is complete; null before the key.
 */
export function partialJsonString(buf: string, key: string): string | null {
  const m = new RegExp(`"${key}"\\s*:\\s*"`).exec(buf);
  if (m === null) return null;
  const from = m.index + m[0].length;
  let end = from;
  while (end < buf.length && buf[end] !== '"') {
    if (buf[end] !== '\\') {
      end++;
      continue;
    }
    const step = buf[end + 1] === 'u' ? 6 : 2;
    if (end + step > buf.length) break; // an escape cut in half waits for the rest
    end += step;
  }
  try {
    return JSON.parse(`"${buf.slice(from, end)}"`) as string;
  } catch {
    return null;
  }
}

/** Per content block of the message streaming now: which answer field it carries and how much of it was passed on. */
export type DeltaBlocks = Map<number, { key: string | null; buf: string; sent: number }>;

/**
 * The new visible text in one Claude stream_event line: a text block's delta,
 * or the growing `text` of StructuredOutput / `report` of Senka's done. Other
 * tool calls show nothing. Mutates `blocks`.
 */
export function claudeDelta(line: string, blocks: DeltaBlocks): string {
  let e: { event?: { type?: string; index?: number; content_block?: { type?: string; name?: string }; delta?: { type?: string; text?: string; partial_json?: string } } };
  try {
    e = JSON.parse(line) as typeof e;
  } catch {
    return '';
  }
  const ev = e.event;
  if (ev === undefined) return '';
  if (ev.type === 'message_start') blocks.clear();
  const i = ev.index ?? -1;
  if (ev.type === 'content_block_start') {
    const b = ev.content_block;
    const key = b?.type === 'text' ? null : b?.name === 'StructuredOutput' ? 'text' : b?.name === `${SENKA_DONE}` ? 'report' : undefined;
    if (key !== undefined) blocks.set(i, { key, buf: '', sent: 0 });
    return '';
  }
  const b = blocks.get(i);
  if (ev.type !== 'content_block_delta' || b === undefined) return '';
  if (b.key === null) return ev.delta?.type === 'text_delta' ? (ev.delta.text ?? '') : '';
  if (ev.delta?.type !== 'input_json_delta') return '';
  b.buf += ev.delta.partial_json ?? '';
  const s = partialJsonString(b.buf, b.key);
  if (s === null || s.length <= b.sent) return '';
  const fresh = s.slice(b.sent);
  b.sent = s.length;
  return fresh;
}
const SENKA_DONE = 'mcp__senka__done';

/**
 * One finished API message's usage, from a `message_delta` stream event
 * (`--include-partial-messages`). The ONLY exact per-message count: the
 * `assistant` event's usage is a snapshot taken while the message streams.
 * Measured 2026-10-13 on claude-sonnet-5-5: assistant output_tokens 6, the
 * message_delta 145 = the result's 145.
 */
export function messageDeltaUsage(line: string): Required<LiveUsage> | null {
  if (!line.includes('"message_delta"')) return null;
  let e: { type?: string; event?: { type?: string; usage?: Record<string, unknown> } };
  try {
    e = JSON.parse(line) as typeof e;
  } catch {
    return null;
  }
  if (e.type !== 'stream_event' || e.event?.type !== 'message_delta' || e.event.usage === undefined) return null;
  const u = e.event.usage;
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const fresh = n(u['input_tokens']);
  const write = n(u['cache_creation_input_tokens']);
  const read = n(u['cache_read_input_tokens']);
  const details = (u['output_tokens_details'] ?? {}) as Record<string, unknown>;
  return {
    inputTokens: fresh + write + read,
    outputTokens: n(u['output_tokens']),
    cachedTokens: read,
    cacheWriteTokens: write,
    thinkingTokens: n(details['thinking_tokens']),
  };
}

function addUsage(a: Required<LiveUsage>, b: Required<LiveUsage>): Required<LiveUsage> {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedTokens: a.cachedTokens + b.cachedTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
  };
}

function subUsage(a: Required<LiveUsage>, b: Required<LiveUsage>): Required<LiveUsage> {
  const d = (x: number, y: number): number => Math.max(0, x - y);
  return {
    inputTokens: d(a.inputTokens, b.inputTokens),
    outputTokens: d(a.outputTokens, b.outputTokens),
    cachedTokens: d(a.cachedTokens, b.cachedTokens),
    cacheWriteTokens: d(a.cacheWriteTokens, b.cacheWriteTokens),
    thinkingTokens: d(a.thinkingTokens, b.thinkingTokens),
  };
}

const anyUsage = (u: LiveUsage): boolean =>
  u.inputTokens > 0 || u.outputTokens > 0 || u.cachedTokens > 0 || (u.cacheWriteTokens ?? 0) > 0 || (u.thinkingTokens ?? 0) > 0;

function fullUsage(u: LiveUsage | undefined): Required<LiveUsage> {
  if (u === undefined) return ZERO;
  return { ...ZERO, ...u, cacheWriteTokens: u.cacheWriteTokens ?? 0, thinkingTokens: u.thinkingTokens ?? 0 };
}

/** The answer to one held tool call, as the live MCP server passes it on. */
interface Answer {
  readonly text: string;
  readonly images?: readonly Attachment[];
  readonly isError?: boolean;
}

/** One POST from the live MCP server, held until its result is known. */
interface Held {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly answer: (a: Answer) => void;
}

/** A Senka tool call the CLI's stream announced, in order. */
interface Announced {
  readonly name: string;
  readonly input: Record<string, unknown>;
  /** Which assistant message it came in: calls of one message form one batch. */
  readonly message: number;
}

/**
 * How one CLI's stdout is read: which lines are the model's messages, which
 * line ends the answer, and whether the CLI has reached its API yet.
 */
export interface LiveStream {
  /** Answer text streamed outside Claude's stream_event envelope. */
  delta?(line: string): string | undefined;
  /**
   * One complete stdout line that is an assistant message: its prose and the
   * Senka calls it carries (names with `prefix` stripped, only those in
   * `offered`). Null for any other line.
   */
  assistant(line: string, offered: ReadonlySet<string>, prefix: string): { said: string[]; calls: { name: string; input: Record<string, unknown> }[] } | null;
  /** Whether `line` marks the answer complete (the process may still be exiting). */
  isResult(line: string): boolean;
  /** Whether the CLI reported its session, i.e. reached its API. */
  reachedInit(stdout: string): boolean;
  /** One model step's usage when `line` reports it (a CLI without Claude's message_delta events). */
  usage?(line: string): LiveUsage | null;
  /** The reasoning text `line` carries, when the CLI prints it. */
  thinking?(line: string): string | null;
  /**
   * This CLI prints a step's usage only AFTER the step's tools ran (or the
   * whole turn's at its end), so a run closed by `done` is given a moment to
   * print it before it is let go (LiveRun.settle).
   */
  readonly lateUsage?: boolean;
}

/** What a CLI keeps beside its stdout (Kimi's wire file): the process's totals so far. */
export interface LiveSide {
  readonly usage?: LiveUsage;
  /** Every reasoning text so far, in order. */
  readonly thinking?: readonly string[];
}

/** At most this much reasoning text is kept per step in the session record (state.ts stepRecord): it is a record, not a replay. */
export const THINKING_CAP = 8_000;

/** `claude -p --output-format stream-json --verbose`: assistant events with tool_use blocks, a system/init event, a result event. */
export const claudeStream: LiveStream = {
  assistant(line, offered, prefix) {
    if (!line.includes('"assistant"')) return null;
    let e: { type?: string; message?: { content?: { type?: string; name?: string; text?: string; input?: unknown }[] } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      return null;
    }
    if (e.type !== 'assistant') return null;
    const said: string[] = [];
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    for (const b of e.message?.content ?? []) {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') said.push(b.text);
      if (b.type !== 'tool_use' || typeof b.name !== 'string' || !b.name.startsWith(prefix)) continue;
      const name = b.name.slice(prefix.length);
      // A name Senka never offered is turned away by the CLI and never reaches the server.
      if (!offered.has(name)) continue;
      const input = b.input !== null && typeof b.input === 'object' && !Array.isArray(b.input) ? (b.input as Record<string, unknown>) : {};
      calls.push({ name, input });
    }
    return { said, calls };
  },
  isResult(line) {
    if (!line.includes('"type":"result"')) return false;
    try {
      return (JSON.parse(line) as { type?: unknown }).type === 'result';
    } catch {
      // Not the event itself (the words inside some other line's text).
      return false;
    }
  },
  reachedInit: (stdout) => /"subtype":"init"/.test(stdout),
  thinking(line) {
    if (!line.includes('"thinking"') || !line.includes('"assistant"')) return null;
    let e: { type?: string; message?: { content?: { type?: string; thinking?: unknown }[] } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      return null;
    }
    if (e.type !== 'assistant') return null;
    const t = (e.message?.content ?? []).flatMap((b) => (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim() !== '' ? [b.thinking] : []));
    return t.length > 0 ? t.join('\n\n') : null;
  },
};

/** How the provider starts, checks and finishes one live CLI process. */
export interface LiveDeps {
  /** How this CLI's stdout is read; the Claude CLI's stream when absent. */
  readonly stream?: LiveStream;
  /**
   * Spawn the CLI with the live MCP server pointed at `url`/`token`. Its stdin
   * stays OPEN: the prompt goes in later through LiveRun.feed(), so a spare
   * process can be started before anyone has asked it anything.
   */
  start(live: { url: string; token: string; toolTimeoutMs: number }): Promise<{ child: ChildProcessWithoutNullStreams; callsFile: string; cleanup: () => Promise<void>; side?: () => LiveSide }>;
  /** Throw when the session the CLI reported may not run Senka's tools (billing, own tools). */
  checkInit(stdout: string): void;
  /**
   * The finished process's answer. `delivered` calls were already answered
   * live. `early`: taken from the `result` line while the process was still
   * shutting down, so `code` is not known yet and is no verdict. Throws a
   * ProviderFailure.
   */
  final(out: { stdout: string; stderr: string; code: number | null; recorded: string; delivered: readonly RequestedTool[]; early: boolean }): LiveParsed & Record<string, unknown>;
  /** End the process: by pid when it runs here, through `child` when it runs on the hub (hub-client.ts, no pid). */
  kill(pid: number | undefined, child: ChildProcessWithoutNullStreams): Promise<void>;
  /** The names Senka offered; a call to any other never reaches the server. */
  readonly offered: ReadonlySet<string>;
  readonly strictCalls?: true;
  readonly prefix: string;
}

/**
 * How long a parked process waits for the loop to bring the result back. The
 * loop lets go of it itself when it ends (agent-loop.ts runAgentLoop), so this
 * only bounds a loop that is waiting -- on an approval, a long tool.
 */
export const PARK_MS = 10 * 60_000;
/**
 * A call arriving this soon after the last answer was sent WITH the one before
 * it: no model reads a result and asks again that fast. Codex runs the calls of
 * one step one after another and its stream does not say they belong together,
 * so time is the only sign. Measured 2026-12-19 over the sessions active since
 * 2026-12-10: 9 000 Codex gaps under 0.7 s, 142 from 0.7 to 1.5 s, 8 800 above
 * 1.5 s. Until then each such call was charged as a step: session
 * 0a72ef8a paid 20 for 13 and was ended with its work delivered.
 */
const SAME_STEP_MS = 1_000;
/** How long the stream may lag behind a call that already arrived. */
const ANNOUNCE_WAIT_MS = 1_000;
/** How long the init event may lag behind the first call. */
const INIT_WAIT_MS = 2_000;
/** How long the next call of an announced batch may take to arrive once the previous one is answered. */
const NEXT_CALL_MS = 60_000;
/**
 * How long a process that already printed its `result` may take to exit on
 * its own before it is killed. Waited in the background: measured 2026-10-15,
 * the CLI exits 2.1-2.3 s after its result, and until then every Copilot
 * answer sat waiting for that exit.
 */
const RETIRE_MS = 10_000;

/** Parked runs, by the ids of the tool calls they handed to the loop. */
const parked = new Map<string, LiveRun>();
/** Every run with a live process, parked or working: all are killed on exit. */
const open = new Set<LiveRun>();

/**
 * No CLI outlives the daemon. The whole tree, synchronously -- `exit` allows
 * nothing else -- because a plain kill on Windows ends only the top process,
 * and a `claude.exe` under it would keep its subscription session.
 */
let exitHook = false;
function ensureExitHook(): void {
  if (exitHook) return;
  exitHook = true;
  process.on('exit', () => {
    for (const run of open) {
      const pid = run.child?.pid;
      if (pid === undefined || run.child?.exitCode !== null) continue;
      try {
        if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
        else process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
}

const stable = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(stable)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]))
      : v;
const sameCall = (a: { name: string; input: unknown }, b: { name: string; input: unknown }): boolean =>
  a.name === b.name && JSON.stringify(stable(a.input)) === JSON.stringify(stable(b.input));

export class LiveRun {
  child: ChildProcessWithoutNullStreams | undefined;
  /**
   * The instructions this process was started with. A step whose instructions
   * differ (the supervisor's direction arrived) never resumes it: a running
   * CLI cannot take a new system prompt, and the direction must not travel as
   * a tool result.
   */
  system = '';
  private server: Server | undefined;
  private url = '';
  private readonly token = randomBytes(24).toString('hex');
  private stdout = '';
  /** A stdout line still arriving: stream events are filtered per complete line. */
  private partial = '';
  private stderr = '';
  /** What the process printed on stderr so far (the provider reads a hub revocation from it). */
  get errText(): string {
    return this.stderr;
  }
  private code: number | null = null;
  private closed = false;
  /** The CLI printed its `result` line: the answer is complete even while the process is still exiting. */
  private resulted = false;
  /** The prompt went down stdin (feed). */
  private fed = false;
  /** Sum of every finished message's usage (message_delta), and how much of it was handed over. */
  private spent: Required<LiveUsage> = ZERO;
  private reported: Required<LiveUsage> = ZERO;
  /** Reasoning text read from the stream since the last hand-over, and how much of the side record's was handed over. */
  private thought: string[] = [];
  private sideThoughts = 0;
  private side: (() => LiveSide) | undefined;
  /** API messages started and finished, from the stream events: equal when none is mid-flight. */
  private started = 0;
  private finished = 0;
  private readonly held: Held[] = [];
  private wake: (() => void) | undefined;
  /** Senka calls announced in the stream so far, and how far the stream was read. */
  private readonly announced: Announced[] = [];
  private messages = 0;
  private readPos = 0;
  /** Text the model said since the last batch was handed over. */
  private said: string[] = [];
  /** Calls answered so far, in order; its length is the index of the next POST in `announced`. */
  private readonly answered: RequestedTool[] = [];
  private get delivered(): number {
    return this.answered.length;
  }
  /** Set when a call did not match the stream: batches are then one call each. */
  private unaligned = false;
  private callsFile = '';
  private cleanup: (() => Promise<void>) | undefined;
  private parkTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the last batch was answered in full; undefined before the first. */
  private answeredAt: number | undefined;
  /** The batch handed to the loop and not yet answered. */
  private batch: RequestedTool[] = [];
  private checked = false;
  /** Chat's text sink (liveText), set by the provider when a step starts; undefined everywhere else. */
  onDelta: ((text: string) => void) | undefined;
  private readonly deltaBlocks: DeltaBlocks = new Map();

  private readonly deps: LiveDeps;

  constructor(deps: LiveDeps) {
    this.deps = deps;
  }

  /** Start the server and the CLI. Throws when either cannot start. */
  async open(): Promise<void> {
    ensureExitHook();
    this.server = createServer((req, res) => void this.onRequest(req, res));
    // A held request may wait as long as the tool runs; no timeout ends it.
    this.server.requestTimeout = 0;
    this.server.headersTimeout = 0;
    await new Promise<void>((ok, bad) => {
      this.server!.once('error', bad);
      this.server!.listen(0, '127.0.0.1', () => ok());
    });
    const addr = this.server.address();
    if (addr === null || typeof addr === 'string') throw new Error('live server has no port');
    this.url = `http://127.0.0.1:${addr.port}/call`;
    const s = await this.deps.start({ url: this.url, token: this.token, toolTimeoutMs: PARK_MS + 120_000 });
    open.add(this);
    this.child = s.child;
    this.callsFile = s.callsFile;
    this.cleanup = s.cleanup;
    this.side = s.side;
    s.child.stdout.setEncoding('utf8');
    s.child.stderr.setEncoding('utf8');
    s.child.stdout.on('data', (d: string) => {
      this.take(d);
      this.readStream();
      this.wake?.();
    });
    s.child.stderr.on('data', (d: string) => (this.stderr += d));
    s.child.on('close', (c) => {
      // The last line may lack its newline: it is part of the answer all the same.
      if (this.partial !== '') {
        this.stdout += this.partial;
        this.noteResult(this.partial);
        this.partial = '';
      }
      this.code = c;
      this.closed = true;
      // A call still held when the process is gone can never be answered.
      for (const h of this.held.splice(0)) h.answer({ text: 'the CLI process ended', isError: true });
      this.wake?.();
    });
    s.child.on('error', (e) => {
      this.stderr += `\n[spawn: ${e.message}]`;
      this.closed = true;
      this.wake?.();
    });
  }

  /**
   * Hand the process its prompt (stream-json stdin) and close stdin. Once per
   * process. Returns false when the process is already gone -- a spare that
   * died while it waited -- and nothing was written.
   */
  feed(input: string): boolean {
    if (this.fed) throw new Error('cli-live: a process is fed once');
    if (this.closed || this.child === undefined || this.child.exitCode !== null || this.child.stdin.destroyed) return false;
    this.fed = true;
    this.child.stdin.end(input);
    return true;
  }

  /** Whether the process is still there to be fed (a spare's health check). */
  get alive(): boolean {
    return !this.closed && !this.fed && this.child !== undefined && this.child.exitCode === null && !this.child.stdin.destroyed;
  }

  private get stream(): LiveStream {
    return this.deps.stream ?? claudeStream;
  }

  /** Whether the CLI reported its session (init): before that it never reached the API. */
  get reachedInit(): boolean {
    return this.stream.reachedInit(this.stdout);
  }

  /** How the process ended, for a log line: exit code and the tail of stderr. */
  exitNote(): string {
    const tail = this.stderr.trim().slice(-300);
    return `exit ${String(this.child?.exitCode ?? this.code)}${tail !== '' ? `, stderr: ${tail}` : ''}`;
  }

  /** Wait until the CLI reports its session or ends, bounded; false when neither came in time. */
  async initWithin(ms: number, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.until(() => this.reachedInit || this.closed || this.held.length > 0, ms, signal, 'the init event');
      return this.reachedInit || this.held.length > 0;
    } catch (e) {
      notTimeout(e);
      return false;
    }
  }

  private onRequest(req: IncomingMessage, res: ServerResponse): void {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d: string) => (body += d));
    req.on('end', () => {
      let m: { token?: unknown; name?: unknown; arguments?: unknown };
      try {
        m = JSON.parse(body) as typeof m;
      } catch {
        res.writeHead(400).end('not JSON');
        return;
      }
      if (m === null || typeof m !== 'object' || m.token !== this.token) {
        res.writeHead(403).end('wrong token');
        return;
      }
      const objectArgs = m.arguments !== null && typeof m.arguments === 'object' && !Array.isArray(m.arguments);
      if (this.deps.strictCalls === true && (typeof m.name !== 'string' || !this.deps.offered.has(m.name) || !objectArgs)) {
        res.writeHead(400).end('Refused by policy: expected an offered tool name and an arguments object');
        return;
      }
      const args = objectArgs ? (m.arguments as Record<string, unknown>) : {};
      this.held.push({
        name: String(m.name ?? ''),
        args,
        answer: (a) => {
          if (res.writableEnded) return;
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(a));
        },
      });
      this.wake?.();
    });
  }

  /**
   * Keep the stdout the answer is parsed from, minus the partial-message
   * stream events (one per streamed token): only their per-message usage is
   * read, and the line itself is dropped, so the buffer and every parse of it
   * stay the size they were before `--include-partial-messages`.
   */
  private take(d: string): void {
    const text = this.partial + d;
    const end = text.lastIndexOf('\n');
    if (end < 0) {
      this.partial = text;
      return;
    }
    this.partial = text.slice(end + 1);
    for (const line of text.slice(0, end).split('\n')) {
      if (line.includes('"type":"stream_event"')) {
        if (line.includes('"message_start"')) this.started++;
        if (this.onDelta !== undefined) {
          const t = claudeDelta(line, this.deltaBlocks);
          if (t !== '') this.onDelta(t);
        }
        const u = messageDeltaUsage(line);
        if (u !== null) {
          this.spent = addUsage(this.spent, u);
          this.finished++;
        }
        continue;
      }
      this.stdout += `${line}\n`;
      if (this.onDelta !== undefined && this.stream.delta !== undefined) {
        const delta = this.stream.delta(line);
        if (delta) this.onDelta(delta);
      }
      const u = this.stream.usage?.(line) ?? null;
      if (u !== null) this.spent = addUsage(this.spent, fullUsage(u));
      const t = this.stream.thinking?.(line) ?? null;
      if (t !== null && t !== '') this.thought.push(t);
      this.noteResult(line);
    }
  }

  /** Mark the answer complete when `line` is the CLI's end-of-answer event (Claude's `result`). */
  private noteResult(line: string): void {
    if (this.resulted) return;
    if (this.stream.isResult(line)) this.resulted = true;
  }

  /**
   * What was consumed since the last hand-over, and mark it handed over.
   *
   * `whole` is the CLI's own total for the process (its `result`), at the end
   * only: it covers what no message_delta reported -- an older CLI, a
   * stand-in, a delta lost on the way.
   */
  private handOver(whole?: LiveUsage): LiveUsage | undefined {
    // The larger of the two, field by field: a message whose delta was never
    // seen is still in the CLI's total, and the total never hides a delta.
    const w = whole === undefined ? ZERO : fullUsage(whole);
    // The CLI's own record beside the stream (Kimi's wire file) is a total too.
    const s = fullUsage(this.readSide().usage);
    const total: Required<LiveUsage> = {
      inputTokens: Math.max(this.spent.inputTokens, w.inputTokens, s.inputTokens),
      outputTokens: Math.max(this.spent.outputTokens, w.outputTokens, s.outputTokens),
      cachedTokens: Math.max(this.spent.cachedTokens, w.cachedTokens, s.cachedTokens),
      cacheWriteTokens: Math.max(this.spent.cacheWriteTokens, w.cacheWriteTokens, s.cacheWriteTokens),
      thinkingTokens: Math.max(this.spent.thinkingTokens, w.thinkingTokens, s.thinkingTokens),
    };
    const now = subUsage(total, this.reported);
    // A temporary loss of a usage source cannot undo tokens already handed over.
    this.reported = addUsage(this.reported, now);
    if (!anyUsage(now)) return undefined;
    return {
      inputTokens: now.inputTokens,
      outputTokens: now.outputTokens,
      cachedTokens: now.cachedTokens,
      ...(now.cacheWriteTokens > 0 ? { cacheWriteTokens: now.cacheWriteTokens } : {}),
      ...(now.thinkingTokens > 0 ? { thinkingTokens: now.thinkingTokens } : {}),
    };
  }

  private readSide(): LiveSide {
    try {
      return this.side?.() ?? {};
    } catch (e) {
      // A record that cannot be read costs the count, never the step -- but it is said.
      console.error(`cli-live: the CLI's own usage record could not be read: ${String(e)}`);
      return {};
    }
  }

  /** The reasoning text since the last hand-over (stream and side record); undefined when there is none. */
  private takeThought(): string | undefined {
    const side = this.readSide().thinking ?? [];
    const all = [...this.thought, ...side.slice(this.sideThoughts)];
    this.thought = [];
    this.sideThoughts = Math.max(this.sideThoughts, side.length);
    // Whole: it is cut where it is stored, AFTER the keys are taken out of it (state.ts stepRecord) -- half a key no longer matches the key.
    const text = all.join('\n\n').trim();
    return text === '' ? undefined : text;
  }

  /**
   * The loop that parked this run has ended: what it consumed and nobody was
   * handed yet. A CLI that prints a step's usage only after its tools ran
   * (`lateUsage`) gets its held calls answered and up to `graceMs` to print it
   * -- before this, every such turn closed by `done` lost its last step, and a
   * CLI with one total at the end lost everything (282 of 419 GPT turns in 30
   * days read 0 tokens, 2026-12-22). The caller disposes the run.
   */
  async settle(graceMs: number): Promise<{ usage?: LiveUsage; thinking?: string }> {
    if (this.stream.lateUsage === true && graceMs > 0 && lateUsageEnabled() && !this.closed && !this.resulted && this.held.length > 0) {
      // Says only what is true of every ending (done, a question, a refusal): the turn is over.
      for (const h of this.held.splice(0)) h.answer({ text: 'The turn has ended here: nothing after this call is kept or shown. Stop now, in one short sentence, and call no more tools.' });
      // To the CLI's own end of answer, not to the first count: the result just
      // handed back makes it ask its model once more, and that request is paid
      // for -- so it is counted, never cut off half-way and left out.
      // shortcut: one extra model request per turn closed this way; read the CLI's own record instead (as kimiWire does) once it keeps one.
      await this.until(() => this.closed || this.resulted, graceMs, undefined, 'the usage after the last call').catch((e: unknown) => {
        notTimeout(e);
        console.error('cli-live: final token count did not arrive before the process was released');
      });
    }
    const usage = this.handOver();
    const thinking = this.takeThought();
    return { ...(usage !== undefined ? { usage } : {}), ...(thinking !== undefined ? { thinking } : {}) };
  }

  /** Read the new complete lines of the stream: Senka calls and spoken text. */
  private readStream(): void {
    const end = this.stdout.lastIndexOf('\n');
    if (end < this.readPos) return;
    const chunk = this.stdout.slice(this.readPos, end);
    this.readPos = end + 1;
    for (const line of chunk.split('\n')) {
      const a = this.stream.assistant(line, this.deps.offered, this.deps.prefix);
      if (a === null) continue;
      const n = this.messages++;
      this.said.push(...a.said);
      for (const c of a.calls) this.announced.push({ name: c.name, input: c.input, message: n });
    }
  }

  /** Wait for a held call or the end of the process, bounded and stoppable. */
  private async until(cond: () => boolean, timeoutMs: number, signal: AbortSignal | undefined, what: string): Promise<void> {
    if (cond()) return;
    await new Promise<void>((ok, bad) => {
      const timer = setTimeout(() => {
        this.wake = undefined;
        signal?.removeEventListener('abort', onAbort);
        bad(new LiveTimeout(`${what} took longer than ${timeoutMs} ms`));
      }, timeoutMs);
      const onAbort = (): void => {
        clearTimeout(timer);
        this.wake = undefined;
        bad(new LiveStopped());
      };
      if (signal?.aborted === true) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.wake = () => {
        if (!cond()) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.wake = undefined;
        ok();
      };
    });
  }

  /**
   * Run until the next batch of calls or the end. Calls come back with ids of
   * our own and the run is parked under them; the end comes back parsed.
   */
  async next(timeoutMs: number, signal?: AbortSignal): Promise<{ kind: 'calls'; parsed: LiveParsed } | { kind: 'end'; parsed: LiveParsed & Record<string, unknown> }> {
    // The `result` line is the end of the answer: the process still takes ~2 s
    // to exit after it, and nothing it does then changes what it answered.
    await this.until(() => this.held.length > 0 || this.closed || this.resulted, timeoutMs, signal, 'the model step');
    if (this.held.length === 0) {
      // Died with no result AFTER it had worked live: its results are all in
      // the conversation, so a fresh process can carry on from there. Before
      // any live call it is the CLI's own failure, said as one (final below).
      if (this.delivered > 0 && !this.resulted) {
        const stderr = this.stderr;
        await this.dispose();
        throw new LiveDied(`the CLI process ended after ${this.delivered} live call(s) without an answer (exit ${String(this.code)})`, stderr);
      }
      // Ended. Whatever it answered, it is the final answer of this step.
      const early = !this.closed;
      const recorded = await readRecorded(this.callsFile);
      // A refusal throws from here; the provider disposes the run (cli-provider.ts drive).
      const parsed = this.deps.final({ stdout: this.stdout, stderr: this.stderr, code: this.code, recorded, delivered: this.answered, early });
      // Answered while still exiting: let it finish on its own, off the answer's path.
      if (early) this.retire();
      else await this.dispose();
      // The result's usage covers the whole process; the steps already
      // handed over carried their part, so only the rest goes with the end.
      const rest = this.handOver(parsed.usage as LiveUsage | undefined);
      const thinking = this.takeThought();
      const { usage: _whole, ...answer } = parsed;
      return { kind: 'end', parsed: { ...answer, ...(rest !== undefined ? { usage: rest } : {}), ...(thinking !== undefined ? { thinking } : {}) } };
    }
    const sameStep = this.answeredAt !== undefined && Date.now() - this.answeredAt < SAME_STEP_MS;
    // The first tool call is the first moment a tool would run: the session
    // must be proven subscription-billed and toolless before it does.
    if (!this.checked) {
      // The pipe and the HTTP request are separate sources: the init line
      // can trail the first call by a moment. Waited for, never assumed.
      await this.until(() => this.reachedInit || this.closed, INIT_WAIT_MS, signal, 'the init event').catch(notTimeout);
      this.deps.checkInit(this.stdout);
      this.checked = true;
    }
    const first = this.held[0]!;
    // The stream normally shows the call before it arrives; give it a moment.
    // Only a timeout is expected here; a Stop still ends the step.
    if (!this.unaligned) {
      await this.until(() => this.announced.length > this.delivered, ANNOUNCE_WAIT_MS, signal, 'the stream').catch(notTimeout);
    }
    const expected = this.announced[this.delivered];
    let batch: { name: string; input: Record<string, unknown> }[];
    if (!this.unaligned && expected !== undefined && sameCall({ name: first.name, input: first.args }, expected)) {
      // Every call of the same assistant message: the loop runs them as one
      // step, so consecutive delegates still start together.
      batch = this.announced.filter((a, i) => i >= this.delivered && a.message === expected.message);
    } else {
      this.unaligned = true;
      batch = [{ name: first.name, input: first.args }];
    }
    const stamp = Date.now().toString(36);
    this.batch = batch.map((c, i) => ({ id: `live-${stamp}-${randomUUID().slice(0, 8)}-${i}`, name: c.name, input: c.input }));
    const text = this.said.join('\n\n');
    this.said = [];
    // The message carrying these calls has ended before its tools run, but its
    // message_delta travels on stdout and the call on HTTP: give it a moment,
    // so the step carries its own tokens. Missed, they ride on the next step.
    if (this.started > 0) {
      await this.until(() => this.finished >= this.started || this.closed, ANNOUNCE_WAIT_MS, signal, 'the message usage').catch(notTimeout);
    }
    const usage = this.handOver();
    const thinking = this.takeThought();
    this.park();
    return { kind: 'calls', parsed: { text, toolCalls: this.batch, ...(usage !== undefined ? { usage } : {}), ...(thinking !== undefined ? { thinking } : {}), ...(sameStep ? { sameStep } : {}) } };
  }

  private park(): void {
    for (const c of this.batch) parked.set(c.id, this);
    this.parkTimer = setTimeout(() => {
      console.error(`cli-live: a parked Claude process waited ${PARK_MS / 60_000} min for its result; let go -- the next step starts fresh`);
      void this.dispose();
    }, PARK_MS);
    this.parkTimer.unref?.();
  }

  private unpark(): void {
    if (this.parkTimer !== undefined) clearTimeout(this.parkTimer);
    this.parkTimer = undefined;
    for (const c of this.batch) parked.delete(c.id);
  }

  /**
   * Hand the loop's results down the held calls, in order. Returns why the
   * process cannot carry on (it died, or a call is not the announced one) --
   * the caller then starts fresh from the conversation -- or null when it can.
   */
  async deliver(results: readonly Answer[], signal?: AbortSignal): Promise<string | null> {
    this.unpark();
    for (const [i, call] of this.batch.entries()) {
      if (i > 0) {
        try {
          await this.until(() => this.held.length > 0 || this.closed, NEXT_CALL_MS, signal, 'the next call of the batch');
        } catch (e) {
          if (e instanceof LiveStopped) throw e;
          return `call ${i + 1} of ${this.batch.length} (${call.name}) never arrived within ${NEXT_CALL_MS / 1000} s`;
        }
      }
      const h = this.held[0];
      if (this.closed) return `the CLI process had ended (exit ${String(this.code)})${this.stderr.trim() !== '' ? `: ${this.stderr.trim().slice(-200)}` : ''}`;
      if (h === undefined) return `call ${i + 1} of ${this.batch.length} (${call.name}) is not held`;
      if (!sameCall({ name: h.name, input: h.args }, call)) return `the CLI sent ${h.name} where the stream announced ${call.name}`;
      this.held.shift();
      h.answer(results[i]!);
      this.answered.push(call);
    }
    this.batch = [];
    this.answeredAt = Date.now();
    return null;
  }

  /**
   * Let a process that already answered exit on its own, in the background;
   * killed after RETIRE_MS. Stays in `open` until then, so a daemon exit
   * still takes it down. Never throws.
   */
  private retire(): void {
    this.unpark();
    void this.until(() => this.closed, RETIRE_MS, undefined, 'the exit after the answer')
      .then(
        () => {
          // The answer was already taken; an exit that is not clean is still
          // said, so a CLI that fails on its way out does not go unseen.
          if (this.code !== 0) console.error(`cli-live: a Claude process exited ${String(this.code)} after its answer was taken${this.stderr.trim() !== '' ? `: ${this.stderr.trim().slice(-300)}` : ''}`);
        },
        () => console.error(`cli-live: a Claude process was still running ${RETIRE_MS / 1000} s after its answer -- killed`),
      )
      .then(() => this.dispose())
      .catch((e: unknown) => console.error(`cli-live: an answered Claude process was not cleaned up: ${String(e)}`));
  }

  async dispose(): Promise<void> {
    this.unpark();
    open.delete(this);
    for (const h of this.held.splice(0)) h.answer({ text: 'Senka ended this step', isError: true });
    if (!this.closed && this.child !== undefined && this.child.exitCode === null) await this.deps.kill(this.child.pid, this.child);
    // Connections first: a keep-alive socket from the MCP server would hold close() open.
    this.server?.closeAllConnections?.();
    await new Promise<void>((ok) => (this.server ? this.server.close(() => ok()) : ok()));
    // The side record lives in the scratch folder: read once more before it goes (its reader keeps the totals).
    this.readSide();
    await this.cleanup?.();
    this.cleanup = undefined;
  }
}

/** The step went over its time. Said in the router's terms by the provider. */
export class LiveTimeout extends Error {}
/** Stop was pressed while the step ran. */
export class LiveStopped extends Error {}
/** A process that worked live ended without an answer; the step can start fresh. */
export class LiveDied extends Error {
  /** What it printed on its way out: the provider reads a usage limit or a sign-in failure from it. */
  readonly stderr: string;
  constructor(message: string, stderr: string) {
    super(message);
    this.stderr = stderr;
  }
}

/** Swallow only a timeout: a Stop, or anything else, still propagates. */
function notTimeout(e: unknown): void {
  if (!(e instanceof LiveTimeout)) throw e;
}

async function readRecorded(file: string): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  return readFile(file, 'utf8');
}

/**
 * The parked run this conversation continues, with the answers to hand it --
 * or null when the tail is not exactly the parked batch's results.
 *
 * The tail must be: the assistant message carrying the batch's calls, then one
 * tool result per call in the same order, and NOTHING after them. A user
 * message there (the person typing mid-run, a note from Senka) is not handed
 * down a tool result: the model reads tool output as data, and "stop, do not
 * touch X" would arrive with the authority of a grep hit (Fable review,
 * 2026-10-08). The step starts fresh instead, where it is a real user turn.
 */
export function findParked(messages: readonly Message[]): { run: LiveRun; answers: Answer[] } | null {
  let i = messages.length - 1;
  const results: Message[] = [];
  while (i >= 0 && messages[i]!.role === 'tool') results.unshift(messages[i--]!);
  const asked = messages[i];
  if (asked === undefined || asked.role !== 'assistant' || results.length === 0) return null;
  const calls = asked.toolCalls ?? [];
  const run = calls[0] !== undefined ? parked.get(calls[0].id) : undefined;
  if (run === undefined) return null;
  if (calls.length !== results.length || calls.some((c, k) => results[k]!.toolCallId !== c.id || parked.get(c.id) !== run)) return null;
  const answers: Answer[] = results.map((r) => ({ text: r.content, ...(r.images !== undefined && r.images.length > 0 ? { images: r.images } : {}) }));
  return { run, answers };
}

/**
 * Let go of every run parked under a call in `messages`: the loop that would
 * have resumed it has ended. Never throws -- it runs on the way out of a loop
 * whose outcome must reach the caller either way.
 */
export async function releaseParked(messages: readonly Message[] | undefined): Promise<void> {
  const runs = new Set<LiveRun>();
  for (const m of messages ?? []) for (const c of m.toolCalls ?? []) {
    const run = parked.get(c.id);
    if (run !== undefined) runs.add(run);
  }
  for (const run of runs) await run.dispose().catch((e: unknown) => console.error(`cli-live: could not release a parked Claude process: ${String(e)}`));
}

/** How long a `lateUsage` CLI may take to print its usage once the turn has ended. */
export const LATE_USAGE_MS = 8_000;

/** `SENKA_LATE_USAGE=0`: a turn's end waits for nothing (the last step of such a CLI reads no usage, as before 2026-12-22). */
export function lateUsageEnabled(): boolean {
  return process.env['SENKA_LATE_USAGE'] !== '0';
}

/**
 * releaseParked for the loop that has ENDED (agent-loop.ts runAgentLoop): the
 * same letting go, and what the runs had consumed that no step carried
 * (LiveRun.settle). Never throws.
 */
export async function settleParked(messages: readonly Message[] | undefined, graceMs = LATE_USAGE_MS): Promise<{ usage?: LiveUsage; thinking?: string }> {
  const runs = new Set<LiveRun>();
  for (const m of messages ?? []) for (const c of m.toolCalls ?? []) {
    const run = parked.get(c.id);
    if (run !== undefined) runs.add(run);
  }
  let late: LiveUsage | undefined;
  const thoughts: string[] = [];
  for (const run of runs) {
    try {
      const { usage, thinking } = await run.settle(graceMs);
      if (usage !== undefined) late = late === undefined ? usage : addUsage(fullUsage(late), fullUsage(usage));
      if (thinking !== undefined) thoughts.push(thinking);
    } catch (e) {
      console.error(`cli-live: a parked process's last usage could not be read: ${String(e)}`);
    }
    await run.dispose().catch((e: unknown) => console.error(`cli-live: could not release a parked process: ${String(e)}`));
  }
  return {
    ...(late !== undefined ? { usage: late } : {}),
    ...(thoughts.length > 0 ? { thinking: thoughts.join('\n\n') } : {}),
  };
}

/** Testing seam: how many runs are parked right now. */
export function parkedCount(): number {
  return new Set(parked.values()).size;
}

/**
 * Spare processes: a Claude CLI already started and waiting, stdin open, for
 * the next step with the same instructions, tools, model and effort.
 *
 * Why: measured 2026-10-15 on the owner's machine, a fresh `claude -p` took
 * 4.4-8.7 s to start before the model saw a token; a process started ahead
 * and fed later answered "ok" 1.5 s after its prompt arrived, against 9.8 s
 * cold. Copilot turns (8-17 s each, ~1 s of it Senka's own preparation) spent
 * most of their time on that start.
 *
 * Only where a caller asks for it (spareScope): an idle process costs memory,
 * and a Copilot chat is where a person waits on every answer. Never more than
 * MAX_SPARES; each lives SPARE_TTL_MS unused. A spare that died while it
 * waited is found dead on take and the step starts cold, as before.
 */
export const spareScope = new AsyncLocalStorage<boolean>();

/** Whether the step running now should leave a spare behind (set by the caller's spareScope). */
export function sparesWanted(): boolean {
  return spareScope.getStore() === true;
}

const SPARE_TTL_MS = 20 * 60_000;
const MAX_SPARES = 2;
const spares = new Map<string, { run: LiveRun; timer: ReturnType<typeof setTimeout> }>();
/** Keys whose spare is being started: one at a time per key. */
const starting = new Set<string>();

function letGo(run: LiveRun, why: string): void {
  void run.dispose().catch((e: unknown) => console.error(`cli-live: a spare Claude process (${why}) was not cleaned up: ${String(e)}`));
}

/** The spare waiting under `key`, taken out of the pool -- or null (none, or it died while it waited). */
export function takeSpare(key: string): LiveRun | null {
  const s = spares.get(key);
  if (s === undefined) return null;
  spares.delete(key);
  clearTimeout(s.timer);
  if (!s.run.alive) {
    console.error(`cli-live: a spare Claude process had ended while it waited (${s.run.exitNote()}) -- this step starts cold`);
    letGo(s.run, 'ended');
    return null;
  }
  return s.run;
}

/**
 * Start a spare under `key` in the background, unless one is there or on its
 * way. `open` starts the process and returns it unfed. Never throws: a spare
 * that cannot start is said and simply not there.
 */
export function keepSpare(key: string, open: () => Promise<LiveRun>): void {
  if (spares.has(key) || starting.has(key)) return;
  starting.add(key);
  void (async () => {
    let run: LiveRun;
    try {
      run = await open();
    } catch (e) {
      console.error(`cli-live: a spare Claude process could not start (${String(e)}) -- the next step starts cold`);
      return;
    } finally {
      starting.delete(key);
    }
    // The oldest goes first (a Map keeps insertion order).
    while (spares.size >= MAX_SPARES) {
      const [oldKey, old] = spares.entries().next().value as [string, { run: LiveRun; timer: ReturnType<typeof setTimeout> }];
      spares.delete(oldKey);
      clearTimeout(old.timer);
      letGo(old.run, 'over the cap');
    }
    const timer = setTimeout(() => {
      if (spares.get(key)?.run !== run) return;
      spares.delete(key);
      letGo(run, 'unused');
    }, SPARE_TTL_MS);
    timer.unref?.();
    spares.set(key, { run, timer });
  })();
}

/** Testing seam: how many spares wait right now. */
export function spareCount(): number {
  return spares.size;
}

/** Testing seam, and a clean exit: every spare let go, and whatever is still starting waited for. */
export async function dropSpares(): Promise<void> {
  while (starting.size > 0) await new Promise((r) => setTimeout(r, 20));
  const all = [...spares.values()];
  spares.clear();
  for (const s of all) {
    clearTimeout(s.timer);
    await s.run.dispose().catch(() => undefined);
  }
}
