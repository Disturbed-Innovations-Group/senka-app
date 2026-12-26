/**
 * Codex in its own harness the way Claude runs in Claude Code (cli-live.ts):
 * ONE `codex exec` process per turn across Senka's tool calls, Senka's tools
 * reaching it natively over MCP through the same live server Claude, Kimi and
 * DeepSeek use (claude-live-mcp.mjs).
 *
 * Why: measured 2026-11-03 (scorecard since 2026-10-28), every Codex step was a
 * NEW process fed the whole conversation as one text and answering in a JSON
 * schema; gpt-5.6-sol read 27 M input tokens with 17.5% of them cached, against
 * 93.7% for Claude Opus in its live process. The weekly OpenAI window went 18%
 * in a few turns. One process per turn keeps Codex's own context and its
 * prompt cache warm between calls, as Claude Code does.
 *
 * How, measured on codex-cli 0.153.4 (2026-11-03, this machine):
 *   - `-c mcp_servers.senka.command=... args=[...] env={...}` adds the server
 *     even under --ignore-user-config; its tool appears to the model natively.
 *   - Without `default_tools_approval_mode="approve"` every MCP call fails
 *     "requires approval, but approval policy is never". With it the call ran
 *     and the same process answered with the result.
 *   - `--json` stream: thread.started, item.started/item.completed per item
 *     (agent_message, reasoning, mcp_tool_call {server, tool, arguments}),
 *     then turn.completed with the whole process's usage, or turn.failed.
 *   - The conversation rides on stdin (`-`), read in full; no output schema:
 *     the last agent_message is the answer.
 *   - Its own tools stay off as before (read-only sandbox, no shell); the
 *     answer is still CHECKED for any item that acted outside Senka's server.
 *   - shortcut: each mcp_tool_call item is its own batch, so parallel calls in
 *     one model step run one after another (dsh-live.ts has the same limit).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpTools } from './agy.ts';
import { cliAvailability, type AvailabilityService } from './availability-service.ts';
import { flatSystem } from './cache-boundary.ts';
import { LiveDied, LiveRun, LiveStopped, LiveTimeout, findParked, liveText, releaseParked, type LiveDeps, type LiveParsed, type LiveStream, type LiveUsage } from './cli-live.ts';
import {
  CLAUDE_LIVE_SCRIPT,
  CLI_STEP_TIMEOUT_MS,
  Refused,
  SENKA_MCP_PREFIX,
  checkedCommand,
  childEnv,
  classifyMessage,
  codexRunsOnHub,
  codexTurnedAway,
  effortArgs,
  failureFrom,
  hubFailure,
  killTree,
  promptImages,
  removeScratch,
  revokedOnHub,
} from './cli-provider.ts';
import { HubChild, asChild, hubTarget, startHubRun } from './hub-client.ts';
import { dshTask } from './dsh-live.ts';
import { renderConversation } from './kimi-live.ts';
import { withPonytail } from './ponytail.ts';
import { ProviderFailure, isSmallModel, type Effort, type Message, type Provider, type RequestedTool, type Tuning, type Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';
import { lowerIfBackground } from './worker-priority.ts';

/** `SENKA_CODEX_LIVE=0` keeps Codex on one fresh process per step. */
export const CODEX_LIVE_SANDBOX_NOTE =
  "IMPORTANT: only your OWN built-in tools (apply_patch, shell) are off and your sandbox is read-only BY DESIGN -- this session is NOT read-only. " +
  "Senka's tools (mcp__senka__edit, mcp__senka__write, mcp__senka__bash) CAN change files and run commands: use them for every change. " +
  'Never tell the person that the session, the folder or the files are read-only, or that you lack write access, unless one of those Senka calls was refused -- then quote the refusal.';

export function codexLiveEnabled(): boolean {
  return process.env['SENKA_CODEX_LIVE'] !== '0';
}

/** Items that do not act; a Senka mcp_tool_call is checked separately. */
const INERT = new Set(['agent_message', 'reasoning', 'todo_list']);

interface CodexEvent {
  type?: unknown;
  item?: { type?: unknown; text?: unknown; server?: unknown; tool?: unknown; arguments?: unknown };
  usage?: Record<string, unknown>;
  message?: unknown;
  error?: { message?: unknown };
}

function event(line: string): CodexEvent | null {
  if (!line.startsWith('{"type":')) return null;
  try {
    return JSON.parse(line) as CodexEvent;
  } catch {
    return null;
  }
}

function usageOf(u: Record<string, unknown>): LiveUsage {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const thinking = n(u['reasoning_output_tokens']);
  // The same shape parseCodex reports, so the meter reads both paths alike.
  return {
    inputTokens: n(u['input_tokens']),
    outputTokens: n(u['output_tokens']),
    cachedTokens: n(u['cached_input_tokens']),
    ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
  };
}

const args = (a: unknown): Record<string, unknown> => (a !== null && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {});

/** The `codex exec --json` stream (0.153.4, measured 2026-11-03). */
export const codexStream: LiveStream = {
  assistant(line, offered) {
    const e = event(line);
    if (e === null) return null;
    if (e.type === 'item.completed' && e.item?.type === 'agent_message') {
      return { said: typeof e.item.text === 'string' && e.item.text.trim() !== '' ? [e.item.text] : [], calls: [] };
    }
    if (e.type !== 'item.started' || e.item?.type !== 'mcp_tool_call' || e.item.server !== 'senka') return null;
    const name = String(e.item.tool ?? '');
    if (!offered.has(name)) return null;
    return { said: [], calls: [{ name, input: args(e.item.arguments) }] };
  },
  isResult: (line) => {
    const t = event(line)?.type;
    return t === 'turn.completed' || t === 'turn.failed';
  },
  reachedInit: (stdout) => stdout.includes('"type":"thread.started"'),
  usage(line) {
    if (!line.includes('"turn.completed"')) return null;
    const e = event(line);
    return e?.type === 'turn.completed' && e.usage !== undefined ? usageOf(e.usage) : null;
  },
  thinking(line) {
    if (!line.includes('"reasoning"')) return null;
    const e = event(line);
    return e?.type === 'item.completed' && e.item?.type === 'reasoning' && typeof e.item.text === 'string' && e.item.text.trim() !== '' ? e.item.text : null;
  },
  // One total, on turn.completed: a turn closed by `done` was let go before it (282 of 419 GPT turns read 0 tokens, 2026-12-22).
  lateUsage: true,
};

/** Codex features (`codex features list`, 0.153.4) that add tools Senka never lets run. NOT code_mode_host: measured, without it no MCP call can run ("code-mode host is disabled"). */
export const CODEX_EXTRAS: readonly string[] = [
  'apps', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation', 'multi_agent', 'plugins', 'remote_plugin', 'goals',
  'skill_search', 'tool_suggest', 'sleep_tool', 'unified_exec', 'view_image', 'in_app_browser', 'skill_mcp_dependency_install',
  'workspace_dependencies', 'shell_snapshot', 'hooks', 'personality',
];

/** TOML basic strings take JSON's escapes, so a Windows path or a token survives as written. */
const toml = (s: string): string => JSON.stringify(s);

type LiveServer = { command: string; args: readonly string[]; env: Record<string, string> };

/** Senka's live server as Codex config, and the web search Codex has of its own turned off. */
function senkaServer(server: LiveServer, toolTimeoutMs: number): string[] {
  const env = `{${Object.entries(server.env).map(([k, v]) => `${k}=${toml(v)}`).join(',')}}`;
  return [
    '-c', 'web_search="disabled"',
    '-c', `mcp_servers.senka.command=${toml(server.command)}`,
    '-c', `mcp_servers.senka.args=[${server.args.map(toml).join(',')}]`,
    '-c', `mcp_servers.senka.env=${env}`,
    // Senka's loop holds a call (approvals, long tests); Senka -- never the CLI -- decides when it waited too long.
    '-c', `mcp_servers.senka.tool_timeout_sec=${Math.ceil(toolTimeoutMs / 1000)}`,
    '-c', 'mcp_servers.senka.startup_timeout_sec=30',
    // Measured: without it every call fails "requires approval, but approval policy is never". Senka's own gate still judges each call.
    '-c', 'mcp_servers.senka.default_tools_approval_mode="approve"',
  ];
}

/** The process's arguments: the old step's lockdown, Senka's live server instead of an output schema. */
export function codexLiveArgs(model: string, effort: Effort | undefined, server: LiveServer, toolTimeoutMs: number, imageArgs: readonly string[]): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-rules',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '-s', 'read-only',
    '--disable', 'shell_tool',
    // Its own extras, each a tool description in every request: measured 2026-11-03, a bare request went 12 099 -> 8 248 input tokens without them.
    ...CODEX_EXTRAS.flatMap((f) => ['--disable', f]),
    '-m', model,
    ...effortArgs('codex', effort),
    ...senkaServer(server, toolTimeoutMs),
    ...imageArgs,
    '-',
  ];
}

/**
 * Chat's Codex (light-modes.ts): `codex app-server`, the one Codex door that
 * streams the answer as it is written (item/agentMessage/delta) -- `exec
 * --json` prints an agent_message only once it is whole (measured 2026-12-07,
 * codex-cli 0.170.0). Same lockdown and the same Senka server; the sandbox,
 * approvals and model go in thread/start, which takes no flags for them.
 */
export function codexAppArgs(effort: Effort | undefined, server: LiveServer, toolTimeoutMs: number): string[] {
  return ['app-server', '--disable', 'shell_tool', ...CODEX_EXTRAS.flatMap((f) => ['--disable', f]), ...effortArgs('codex', effort), ...senkaServer(server, toolTimeoutMs)];
}

interface AppMessage {
  id?: unknown;
  method?: unknown;
  result?: { thread?: { id?: unknown } };
  error?: { message?: unknown };
  params?: {
    delta?: unknown;
    willRetry?: unknown;
    error?: { message?: unknown };
    item?: { type?: unknown; text?: unknown; server?: unknown; tool?: unknown; arguments?: unknown };
    turn?: { status?: unknown; error?: { message?: unknown } | null };
    tokenUsage?: { total?: Record<string, unknown>; last?: Record<string, unknown> };
  };
}

function appMessage(line: string): AppMessage | null {
  if (!line.startsWith('{')) return null;
  try {
    return JSON.parse(line) as AppMessage;
  } catch {
    return null;
  }
}

/** app-server's token counts in exec's names, so both paths read alike. */
const appUsage = (u: Record<string, unknown>): LiveUsage =>
  usageOf({ input_tokens: u['inputTokens'], cached_input_tokens: u['cachedInputTokens'], output_tokens: u['outputTokens'], reasoning_output_tokens: u['reasoningOutputTokens'] });

/** The `codex app-server` stream (JSON-RPC notifications, 0.170.0). */
export const codexAppStream: LiveStream = {
  assistant(line, offered) {
    const m = appMessage(line);
    const item = m?.params?.item;
    if (m === null || item === undefined) return null;
    if (m.method === 'item/completed' && item.type === 'agentMessage') {
      return { said: typeof item.text === 'string' && item.text.trim() !== '' ? [item.text] : [], calls: [] };
    }
    if (m.method !== 'item/started' || item.type !== 'mcpToolCall' || item.server !== 'senka') return null;
    const name = String(item.tool ?? '');
    if (!offered.has(name)) return null;
    return { said: [], calls: [{ name, input: args(item.arguments) }] };
  },
  isResult: (line) => appMessage(line)?.method === 'turn/completed',
  reachedInit: (stdout) => stdout.includes('"method":"thread/started"'),
  usage(line) {
    if (!line.includes('"thread/tokenUsage/updated"')) return null;
    const last = appMessage(line)?.params?.tokenUsage?.last;
    return last !== undefined ? appUsage(last) : null;
  },
};

/** Items of the app-server stream that do not act; a Senka mcpToolCall is counted separately. */
const APP_INERT = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction']);

/** parseCodexLive for the app-server stream: the same checks on the same facts. */
export function parseCodexApp(stdout: string, stderr: string, code: number | null, recorded: string, delivered: readonly RequestedTool[], model: string): LiveParsed & Record<string, unknown> {
  let last: string | null = null;
  let shown = 0;
  let usage: LiveUsage | undefined;
  const own: string[] = [];
  const errors: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const m = appMessage(line);
    if (m === null) continue;
    const p = m.params;
    if (m.error !== undefined) errors.push(String(m.error.message ?? 'request refused'));
    if (m.method === 'error' && p?.willRetry !== true) errors.push(String(p?.error?.message ?? 'error'));
    if (m.method === 'turn/completed' && p?.turn?.status === 'failed') errors.push(String(p.turn.error?.message ?? 'the turn failed'));
    if (m.method === 'thread/tokenUsage/updated' && p?.tokenUsage?.total !== undefined) usage = appUsage(p.tokenUsage.total);
    if ((m.method !== 'item/started' && m.method !== 'item/completed') || p?.item === undefined) continue;
    const type = String(p.item.type ?? '');
    if (type === 'agentMessage' && m.method === 'item/completed') last = typeof p.item.text === 'string' ? p.item.text.trim() : '';
    else if (type === 'mcpToolCall' && p.item.server === 'senka') {
      if (m.method === 'item/started') shown++;
    } else if (!APP_INERT.has(type) && m.method === 'item/started') own.push(type === 'mcpToolCall' ? `${String(p.item.server)}:${String(p.item.tool)}` : type);
  }
  return settleCodex({ last, shown, usage, own, errors }, stderr, code, recorded, delivered, model);
}

/**
 * Read the finished process: its last words, that nothing acted outside
 * Senka's server, and that every Senka call it showed was handed over and
 * answered (or failed on the way back). Throws Refused.
 */
export function parseCodexLive(stdout: string, stderr: string, code: number | null, recorded: string, delivered: readonly RequestedTool[], model: string): LiveParsed & Record<string, unknown> {
  let last: string | null = null;
  let shown = 0;
  let usage: LiveUsage | undefined;
  const own: string[] = [];
  const errors: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const e = event(line);
    if (e === null) continue;
    const t = String(e.type);
    if (t === 'turn.failed' || t === 'error') errors.push(String(e.error?.message ?? e.message ?? t));
    if (t === 'turn.completed' && e.usage !== undefined) usage = usageOf(e.usage);
    if (t !== 'item.started' && t !== 'item.completed') continue;
    const type = String(e.item?.type ?? '');
    if (type === 'agent_message' && t === 'item.completed') last = typeof e.item?.text === 'string' ? e.item.text.trim() : '';
    else if (type === 'mcp_tool_call' && e.item?.server === 'senka') {
      if (t === 'item.started') shown++;
    } else if (!INERT.has(type) && t === 'item.started') own.push(type === 'mcp_tool_call' ? `${String(e.item?.server)}:${String(e.item?.tool)}` : type);
  }
  return settleCodex({ last, shown, usage, own, errors }, stderr, code, recorded, delivered, model);
}

/** What a finished Codex process reads as: refused (errors, own tools, an unrecorded call) or its last words. */
function settleCodex(
  { last, shown, usage, own, errors }: { last: string | null; shown: number; usage: LiveUsage | undefined; own: readonly string[]; errors: readonly string[] },
  stderr: string,
  code: number | null,
  recorded: string,
  delivered: readonly RequestedTool[],
  model: string,
): LiveParsed & Record<string, unknown> {
  if (errors.length > 0) throw new Refused(classifyMessage(errors.join(' ')), `codex CLI failed: ${errors.join('; ').slice(0, 300)}`);
  if (own.length > 0) throw new Refused('fatal', `codex CLI ran its own tool(s) (${own.join(', ')}) despite them being disabled -- refusing its answer`);
  const turnedAway = codexTurnedAway(stderr);
  // Turned away and then no Senka call at all: the give-up "I cannot access the tools" (cliProvider gaveUp), never a finished turn.
  if (turnedAway.length > 0 && shown === 0) throw new Refused('fatal', `codex CLI reached for its own ${turnedAway.join(', ')}, was turned away and called none of Senka's tools -- refusing its answer`);
  // Turned away beside real Senka calls: nothing of it ran, the work went on -- said, not refused.
  if (turnedAway.length > 0) console.error(`codex-live: Codex's own ${turnedAway.join(', ')} was turned away -- nothing of it ran`);
  if (last === null) {
    if (code !== null && code !== 0) throw new Refused(classifyMessage(stderr), `codex CLI exited ${String(code)} with no answer: ${stderr.trim().slice(-300)}`);
    throw new Refused('transient', 'codex CLI printed no answer');
  }
  const failed = recorded.split('\n').filter((l) => {
    try {
      return l.trim() !== '' && (JSON.parse(l) as { failed?: unknown }).failed === true;
    } catch {
      return false;
    }
  }).length;
  if (shown !== delivered.length + failed) {
    throw new Refused('transient', `codex CLI showed ${shown} Senka call(s), ${delivered.length} were answered and ${failed} failed -- a call went unrecorded; refusing its answer`);
  }
  if (code !== null && code !== 0) throw new Refused(classifyMessage(stderr), `codex CLI exited ${String(code)} after answering: ${stderr.trim().slice(-300)}`);
  if (last === '') throw new Refused('transient', 'codex CLI ended with no words and no call');
  return { text: last, toolCalls: [], model, ...(usage !== undefined ? { usage } : {}) };
}

/**
 * Drive one app-server turn over its stdin (JSON-RPC): initialize, a read-only
 * ephemeral thread, the task as its first turn. Passes each answer delta to
 * `onDelta`; closes stdin once the turn completes, so the server exits on its
 * own. A refused request ends the process: the answer's parse reads the error
 * off stdout (parseCodexApp). Codex asks Senka nothing it may grant: any
 * request from it is answered with a refusal.
 */
export function appTurn(child: ChildProcessWithoutNullStreams, o: { model: string; cwd: string; task: string; images: readonly string[]; onDelta: (text: string) => void }): void {
  const send = (m: object): void => {
    if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(m)}\n`);
  };
  let buf = '';
  child.stdout.on('data', (d: string | Buffer) => {
    buf += String(d);
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const m = appMessage(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m === null) continue;
      if (m.method !== undefined && m.id !== undefined) send({ id: m.id, error: { code: -32601, message: 'Senka grants Codex nothing over this channel' } });
      else if (m.error !== undefined) {
        if (child.pid !== undefined) killTree(child.pid);
      } else if (m.id === 0) {
        send({ method: 'initialized' });
        send({ id: 1, method: 'thread/start', params: { model: o.model, cwd: o.cwd, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true } });
      } else if (m.id === 1) {
        const input = [{ type: 'text', text: o.task, text_elements: [] }, ...o.images.map((path) => ({ type: 'localImage', path }))];
        send({ id: 2, method: 'turn/start', params: { threadId: m.result?.thread?.id, input } });
      } else if (m.method === 'item/agentMessage/delta' && typeof m.params?.delta === 'string') o.onDelta(m.params.delta);
      else if (m.method === 'turn/completed') child.stdin.end();
    }
  });
  send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'senka', version: '1' } } });
}

/** One Codex step through a LIVE codex process: resumes the parked run this conversation continues, or starts one. */
export async function codexLiveStep(
  model: string,
  effort: Effort | undefined,
  rawSystem: string,
  messages: readonly Message[],
  tools: readonly ToolDefinition[],
  signal: AbortSignal | undefined,
  timeoutMs = CLI_STEP_TIMEOUT_MS,
  availability: AvailabilityService = cliAvailability,
): Promise<Turn> {
  const system = flatSystem(rawSystem);
  // On the hub (this computer has no usable Codex of its own) the process runs there: no CLI here to check.
  const hub = codexRunsOnHub(availability) ? hubTarget() : null;
  const bin = hub !== null ? { cmd: `hub:${hub.url}`, pre: [] as string[] } : await checkedCommand('codex', availability);
  // Chat needs no coding instructions or directions to write files with unavailable tools.
  const conversation = renderConversation(messages);
  const task = liveText.getStore() !== undefined
    ? `${system}\n\n${conversation}`
    : dshTask(`${withPonytail(system)}\n\n${CODEX_LIVE_SANDBOX_NOTE}`, conversation);
  const images = promptImages(messages);
  // Chat on this computer: app-server, which streams the answer to the panel as it is written.
  const toChat = hub === null ? liveText.getStore() : undefined;
  const deps: LiveDeps = {
    offered: new Set(tools.map((t) => t.name)),
    prefix: SENKA_MCP_PREFIX,
    stream: toChat !== undefined ? codexAppStream : codexStream,
    kill: (pid, child) => (child instanceof HubChild ? child.stop() : killTree(pid)),
    // The ChatGPT sign-in is checked before the step (checkedCommand); own tools are refused in parseCodexLive.
    checkInit: () => undefined,
    final: ({ stdout, stderr, code, recorded, delivered }) => {
      const stopped = revokedOnHub(stderr);
      if (stopped !== null) throw stopped;
      try {
        return (toChat !== undefined ? parseCodexApp : parseCodexLive)(stdout, stderr, code, recorded, delivered, model);
      } catch (e) {
        throw failureFrom('codex', e, code, stderr, classifyMessage);
      }
    },
    start: async ({ url, token, toolTimeoutMs }) => {
      let scratch: string;
      try {
        scratch = await mkdtemp(join(tmpdir(), 'senka-codex-'));
      } catch (e) {
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `codex CLI: could not create a scratch folder: ${String(e)}`);
      }
      const cleanup = () => removeScratch(scratch);
      const toolsFile = join(scratch, 'tools.json');
      const callsFile = join(scratch, 'calls.jsonl');
      const imageFiles: string[] = [];
      if (hub !== null) {
        // The hub builds the command line itself; it gets the tools and the pictures, and its tool calls come back to `url` -- this run's server.
        try {
          await writeFile(callsFile, '', 'utf8');
          const remote = await startHubRun(hub, { cli: 'codex', mode: 'live', model, ...(effort !== undefined ? { effort } : {}), system: '', images, tools: mcpTools(tools), toolTimeoutMs }, { url, token }, callsFile);
          return { child: asChild(remote), callsFile, cleanup };
        } catch (e) {
          await cleanup();
          throw hubFailure(e, 'codex');
        }
      }
      try {
        await writeFile(toolsFile, JSON.stringify(mcpTools(tools)), 'utf8');
        await writeFile(callsFile, '', 'utf8');
        for (const [i, img] of images.entries()) {
          const file = join(scratch, `image-${i + 1}.${img.mime.split('/')[1] ?? 'png'}`);
          await writeFile(file, Buffer.from(img.base64, 'base64'));
          imageFiles.push(file);
        }
      } catch (e) {
        await cleanup();
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `codex CLI: could not write the tool list or an image: ${String(e)}`);
      }
      const env = { SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: callsFile, SENKA_AGY_READY: join(scratch, 'mcp.ready'), SENKA_LIVE_URL: url, SENKA_LIVE_TOKEN: token };
      const server = { command: process.execPath, args: [CLAUDE_LIVE_SCRIPT], env };
      // `--image=<file>`: a bare `--image a` would swallow the `-` that reads the prompt from stdin.
      const argv = toChat !== undefined ? codexAppArgs(effort, server, toolTimeoutMs) : codexLiveArgs(model, effort, server, toolTimeoutMs, imageFiles.map((f) => `--image=${f}`));
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(bin.cmd, [...bin.pre, ...argv], { cwd: scratch, env: childEnv(model), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        lowerIfBackground(child);
      } catch (e) {
        await cleanup();
        const msg = `codex CLI could not start: ${String(e)}`;
        throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
      }
      child.stdin.on('error', () => undefined);
      if (toChat !== undefined) appTurn(child, { model, cwd: scratch, task, images: imageFiles, onDelta: toChat });
      return { child, callsFile, cleanup };
    },
  };
  const turnOf = (p: LiveParsed): Turn => ({
    text: p.text,
    toolCalls: p.toolCalls,
    stop: p.toolCalls.length > 0 ? 'tools' : 'end',
    model,
    ...(p.usage !== undefined ? { usage: p.usage } : {}),
    ...(p.thinking !== undefined ? { thinking: p.thinking } : {}),
    ...(p.sameStep === true ? { sameStep: true } : {}),
  });
  const drive = async (run: LiveRun, first: () => Promise<string | null>): Promise<Turn | null> => {
    try {
      const cannot = await first();
      if (cannot !== null) {
        // Revoked while parked: the turn stops here -- a fresh step would ask the hub again.
        const stopped = revokedOnHub(run.errText);
        if (stopped !== null) throw stopped;
        console.error(`codex-live: a parked Codex process could not carry on (${cannot}); starting the step fresh from the conversation`);
        await run.dispose();
        return null;
      }
      const r = await run.next(timeoutMs, signal);
      return turnOf(r.parsed);
    } catch (e) {
      await run.dispose();
      if (e instanceof LiveStopped) throw new Error('codex CLI step stopped by you');
      if (e instanceof LiveDied) {
        const stopped = revokedOnHub(e.stderr);
        if (stopped !== null) throw stopped;
        const k = classifyMessage(e.stderr);
        const tail = e.stderr.trim().slice(-300);
        if (k === 'rate_limit') throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, `codex CLI: ${e.message}: ${tail}`);
        if (k === 'auth') throw new ProviderFailure({ kind: 'auth' }, `codex CLI: ${e.message}: ${tail}`);
        console.error(`codex-live: ${e.message}${tail !== '' ? ` (stderr: ${tail})` : ''}; starting the step fresh from the conversation`);
        return null;
      }
      if (e instanceof LiveTimeout) throw new ProviderFailure({ kind: 'transient', status: 504 }, `codex CLI step timed out after ${timeoutMs} ms`);
      if (e instanceof ProviderFailure) throw e;
      throw failureFrom('codex', e, null, '', classifyMessage);
    }
  };

  const found = findParked(messages);
  const resume = found !== null && found.run.system === system ? found : null;
  if (resume !== null) {
    const r = await drive(resume.run, () => resume.run.deliver(resume.answers, signal));
    if (r !== null) return r;
  } else {
    await releaseParked(messages);
  }
  const run = new LiveRun(deps);
  run.system = system;
  try {
    await run.open();
  } catch (e) {
    await run.dispose();
    if (e instanceof ProviderFailure) throw e;
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `codex CLI: the live tool channel could not start: ${String(e)}`);
  }
  // app-server got the task over its own protocol (appTurn) and needs stdin open until the turn ends.
  if (toChat === undefined && !run.feed(task)) {
    const why = run.exitNote();
    await run.dispose();
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `codex CLI ended before it started (${why})`);
  }
  const r = await drive(run, async () => null);
  if (r === null) throw new ProviderFailure({ kind: 'transient', status: 500 }, 'codex CLI: the live step ended without an answer');
  return r;
}

/**
 * Codex's provider: a step WITH tools, or a Chat answer, runs live on this computer's Codex;
 * judges, namers, a step on the hub and SENKA_CODEX_LIVE=0 stay the one-process-
 * per-step call they were, through `step`.
 */
export function withCodexLive(step: Provider, rebuild: (t: Tuning) => Provider, model: string, effort: Effort | undefined, availability: AvailabilityService = cliAvailability): Provider {
  return {
    ...step,
    at: rebuild,
    async send(messages, tools, system, signal): Promise<Turn> {
      // A small model is refused in step.send (the no-small-models rule); it never reaches the live path.
      // Local Chat streams through app-server even without search. The hub needs a nonempty tool list.
      const chat = liveText.getStore() !== undefined && !codexRunsOnHub(availability);
      if ((tools.length === 0 && !chat) || !codexLiveEnabled() || isSmallModel(model)) return step.send(messages, tools, system, signal);
      return codexLiveStep(model, effort, system, messages, tools, signal, CLI_STEP_TIMEOUT_MS, availability);
    },
  };
}
