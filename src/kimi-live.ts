/**
 * Kimi in its own harness: the Kimi Code CLI (`kimi -p`), ONE process per turn
 * across Senka's tool calls, exactly as Claude runs (cli-live.ts).
 *
 * Why: on 2026-10-27 and again on 2026-10-28 the owner waited an hour while
 * Kimi "worked" through plain API calls and finished nothing. The loop rebuilt
 * Kimi's history every step and folded its reasoning away; the model walked in
 * circles. Claude never did -- and the difference was the harness, not the
 * model: Claude Code keeps one process with its own context across tool
 * calls. Kimi Code CLI does the same for Kimi, so Kimi gets the same deal.
 *
 * How, measured on Kimi Code CLI 2.3.1 (2026-10-28, this machine):
 *   - `kimi -p <prompt> --output-format stream-json` runs headless, no
 *     approvals; stdout is one JSON object per line: {"role":"assistant",
 *     "tool_calls":[...]}, {"role":"tool",...}, {"role":"assistant",
 *     "content":"..."}, then {"role":"meta","type":"session.resume_hint"}
 *     once the answer is complete (the process exits ~2 s later).
 *   - Senka's tools reach it over MCP through the SAME live server Claude uses
 *     (claude-live-mcp.mjs): each call is held until Senka's loop has run it.
 *     Measured: ping went out, Senka answered 1.5 s later, the same process
 *     carried on and answered with the result -- 11 s end to end.
 *   - Its own tools (Read, Bash, WebSearch, sub-agents...) are OFF: the agent
 *     file's `tools` allowlist admits only mcp__senka__*, "enforced again
 *     before execution" (Kimi docs); the answer is still CHECKED for one.
 *   - `-p -` does NOT read stdin (measured: the model saw a literal "-"), and
 *     a prompt argument dies at Windows' 32 K command line. So the whole
 *     conversation rides in the agent file BODY -- the system prompt, a file
 *     of any size -- and the -p prompt is one fixed line. Codex and agy
 *     already carry instructions and conversation as one text the same way.
 *   - Model and key come from KIMI_MODEL_* in the child's environment (the
 *     CLI synthesizes a provider in memory, writes nothing), in a per-step
 *     KIMI_CODE_HOME inside the scratch folder: the owner's ~/.kimi-code is
 *     never touched, and the sessions and logs go with the scratch. A bad key
 *     fails in 3 s with "provider.auth_error: 401" on stderr (measured).
 *   - Images: the CLI's stdin takes none, so they go as files Kimi opens with
 *     its own ReadMediaFile, gated by a PreToolUse hook (kimi-gate.mjs) to the
 *     exact paths Senka wrote -- agy's view_file pattern (agy.ts). Measured
 *     2026-11-01 on kimi-for-coding-highspeed: it opened the listed PNG and
 *     named its colours, and the hook refused an unlisted one. Before that a
 *     session with ONE pasted picture ran every Kimi step as a plain API call
 *     resending the whole history: 5.5 M input tokens in one 62-step turn.
 *     A video still makes the step a plain API call (withKimiCli).
 *   - Token counts: the print stream carries none (23 of 23 Kimi turns read 0
 *     tokens in the 30 days to 2026-12-22), and 2.3.1 has no `--wire` switch.
 *     But the CLI writes its WIRE record to a file all the same --
 *     <KIMI_CODE_HOME>/sessions/<workspace>/session_<id>/agents/main/wire.jsonl
 *     -- and that home is the step's own scratch folder. Measured 2026-12-22:
 *     one `usage.record` per model step ({inputOther, output, inputCacheRead,
 *     inputCacheCreation}), written BEFORE the step's tool calls go out, and
 *     the reasoning as `content.part` events of type `think`. kimiWire reads
 *     it as the run's side record (cli-live.ts LiveSide). SENKA_KIMI_WIRE=0
 *     is the way back: the process runs exactly as before and reports no usage.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { closeSync, fstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpTools } from './agy.ts';
import { normalise } from './agy-gate-lib.mjs';
import { cliAvailability, type AvailabilityService } from './availability-service.ts';
import { flatSystem } from './cache-boundary.ts';
import { cliUnavailableWhy } from './cli-command.ts';
import { LiveDied, LiveRun, LiveStopped, LiveTimeout, findParked, liveText, releaseParked, type LiveDeps, type LiveParsed, type LiveSide, type LiveStream } from './cli-live.ts';
import { CLAUDE_LIVE_SCRIPT, CLI_STEP_TIMEOUT_MS, Refused, SENKA_MCP_PREFIX, checkedCommand, childEnv, classifyMessage, failureFrom, killTree, removeScratch, writeAgyMedia } from './cli-provider.ts';
import { withPonytail } from './ponytail.ts';
import { ProviderFailure, isVideo, keyViaHub, lookupKey, type Effort, type Message, type Provider, type ProviderConfig, type RequestedTool, type Tuning, type Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';
import { lowerIfBackground } from './worker-priority.ts';

/** `SENKA_KIMI_LIVE=0` keeps Kimi on plain API calls. */
export function kimiLiveEnabled(): boolean {
  return process.env['SENKA_KIMI_LIVE'] !== '0';
}

/** The one fixed `-p` prompt: the conversation itself is in the agent file. */
export const KIMI_PROMPT = "Your instructions and the whole conversation so far are above. Continue the work from the latest message: use Senka's tools as you need them, and answer the person.";

/** Told to the Kimi CLI after Senka's own system prompt (the live counterpart of CLI_LIVE_TOOL_NOTE). */
export const KIMI_LIVE_TOOL_NOTE =
  'TOOLS: your tools are Senka\'s, offered natively by the MCP server "senka" (named mcp__senka__<tool>); you have no file, shell or web tools of your own. ' +
  'Call them directly, like any tool: each one RUNS and returns its real result to you immediately. Work step by step -- read what you need, then act on it; do not re-read what you already have. ' +
  'Calls that do not depend on each other go out together in one step. For web search or reading a URL, use Senka’s web_search or fetch when offered. If Senka denies a call, respect that decision. ' +
  "When the task is finished, call Senka's `done` tool if it is offered, and put your WHOLE answer to the person in its `report` and the proof in its `evidence` -- " +
  'Senka ends this process once `done` is accepted, so nothing you write after that call is kept or shown. Without `done`, your last message is what the person reads.';

/** The Kimi Code CLI's stream-json (v2.3.1, measured 2026-10-28). */
export const kimiStream: LiveStream = {
  assistant(line, offered, prefix) {
    if (!line.includes('"assistant"')) return null;
    let e: { role?: unknown; content?: unknown; tool_calls?: { function?: { name?: unknown; arguments?: unknown } }[] };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      return null;
    }
    if (e.role !== 'assistant') return null;
    const said = typeof e.content === 'string' && e.content.trim() !== '' ? [e.content] : [];
    const calls: { name: string; input: Record<string, unknown> }[] = [];
    for (const c of Array.isArray(e.tool_calls) ? e.tool_calls : []) {
      const full = c.function?.name;
      if (typeof full !== 'string' || !full.startsWith(prefix)) continue;
      const name = full.slice(prefix.length);
      if (!offered.has(name)) continue;
      calls.push({ name, input: parseArgs(c.function?.arguments) });
    }
    return { said, calls };
  },
  isResult(line) {
    if (!line.includes('session.resume_hint')) return false;
    try {
      const e = JSON.parse(line) as { role?: unknown; type?: unknown };
      return e.role === 'meta' && e.type === 'session.resume_hint';
    } catch {
      // The words inside some other line's text (a tool result quoting this file).
      return false;
    }
  },
  reachedInit: (stdout) => stdout.includes('"system.version"'),
  // Box/older streams can include the count on the assistant message.
  usage(line) {
    if (!line.includes('"usage"')) return null;
    let e: { role?: unknown; usage?: Record<string, unknown> | null };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      return null;
    }
    if (e.role !== 'assistant' || e.usage == null) return null;
    const u = e.usage;
    const n = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
    return {
      inputTokens: n(u['prompt_tokens'] ?? u['input_tokens']),
      outputTokens: n(u['completion_tokens'] ?? u['output_tokens']),
      cachedTokens: n(u['cached_tokens'] ?? u['cache_read_tokens']),
    };
  },
};

/** `SENKA_KIMI_WIRE=0`: the wire record is not read (the step reports no usage, as before 2026-12-22). */
export function kimiWireEnabled(): boolean {
  return process.env['SENKA_KIMI_WIRE'] !== '0';
}

/**
 * The reader of one step's wire record: every call returns the process's
 * totals so far. It reads only what was appended since the last call, whole
 * lines only, and keeps its totals when the scratch folder is gone -- the
 * last hand-over comes after the cleanup.
 */
export function kimiWire(home: string): () => LiveSide {
  const pos = new Map<string, number>();
  const usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0 };
  const thinking: string[] = [];
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  return () => {
    for (const file of kimiWireFiles(home)) {
      const from = pos.get(file) ?? 0;
      let buf: Buffer;
      try {
        const fd = openSync(file, 'r');
        try {
          const length = fstatSync(fd).size - from;
          if (length <= 0) continue;
          buf = Buffer.allocUnsafe(length);
          buf = buf.subarray(0, readSync(fd, buf, 0, length, from));
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        continue;
      }
      const end = buf.lastIndexOf(0x0a);
      if (end < 0) continue;
      pos.set(file, from + end + 1);
      for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
        const isUsage = line.includes('"usage.record"');
        if (!isUsage && !line.includes('"think"')) continue;
        let e: { type?: unknown; usage?: Record<string, unknown>; event?: { type?: unknown; part?: { type?: unknown; think?: unknown } } };
        try {
          e = JSON.parse(line) as typeof e;
        } catch {
          continue;
        }
        if (e.type === 'usage.record' && e.usage !== undefined) {
          const read = n(e.usage['inputCacheRead']);
          const write = n(e.usage['inputCacheCreation']);
          usage.inputTokens += n(e.usage['inputOther']) + read + write;
          usage.outputTokens += n(e.usage['output']);
          usage.cachedTokens += read;
          usage.cacheWriteTokens += write;
        } else if (e.event?.type === 'content.part' && e.event.part?.type === 'think' && typeof e.event.part.think === 'string' && e.event.part.think.trim() !== '') {
          thinking.push(e.event.part.think);
        }
      }
    }
    return { usage: { ...usage }, thinking: [...thinking] };
  };
}

/** Every wire file under a step's own KIMI_CODE_HOME (sessions/<workspace>/session_<id>/agents/<agent>/wire.jsonl). */
export function kimiWireFiles(home: string): string[] {
  try {
    return (readdirSync(join(home, 'sessions'), { recursive: true }) as string[]).filter((f) => basename(f) === 'wire.jsonl').map((f) => join(home, 'sessions', f));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
}

/** The CLI prints a call's arguments as the JSON string the model wrote. */
function parseArgs(a: unknown): Record<string, unknown> {
  let v: unknown = a;
  if (typeof a === 'string') {
    try {
      v = JSON.parse(a);
    } catch {
      v = undefined;
    }
  }
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * The conversation as text for the agent file: Senka's ids kept so a result
 * reads against its call (renderPrompt's shape, without the tool list and the
 * JSON answer format -- Kimi's tools are native and its last words are the
 * answer).
 */
export function renderConversation(messages: readonly Message[], mediaPaths: readonly string[] = []): string {
  const out: string[] = ['CONVERSATION SO FAR:'];
  // `mediaPaths` follow promptImages(messages), every role counted (renderAgyPrompt's numbering).
  let n = 0;
  const picsOf = (m: Message): string => {
    const list = m.images ?? [];
    if (list.length === 0) return '';
    const named = list.map(() => {
      const path = mediaPaths[n];
      n += 1;
      return path === undefined ? null : `image ${n} at ${path}`;
    });
    if (named.some((x) => x === null)) return ` [${list.length} image(s) attached; you cannot see images on this worker]`;
    return ` [attached: ${named.join('; ')} -- open each with your ReadMediaFile tool, path exactly as written, to see it before you answer; it is the one tool of your own you may use, and only on these files]`;
  };
  for (const m of messages) {
    const pics = picsOf(m);
    if (m.role === 'user') {
      out.push(`[user]${pics}\n${m.content}`);
    } else if (m.role === 'assistant') {
      out.push(`[you]${pics}\n${m.content}`);
      for (const c of m.toolCalls ?? []) out.push(`[you called ${c.name} (call ${c.id})] ${JSON.stringify(c.input)}`);
    } else {
      out.push(`[tool result for call ${m.toolCallId ?? '?'}]${pics}\n${m.content}`);
    }
  }
  return out.join('\n');
}

/**
 * The agent file: Senka's tools only, no sub-agents, and the body is the whole
 * system prompt. Kimi renders the body as a template -- `${cwd}`, `${os}`,
 * `${now}`, `${shell}` and a few more are substituted, unknown names stay --
 * shortcut: such a token quoted in the conversation is replaced too; when it
 * bites, move the conversation to an ACP prompt (kimi acp).
 */
export function agentFile(system: string, conversation: string, media = false): string {
  const own = media ? `\n  - ${READ_MEDIA}` : '';
  return `---\nname: senka\ndescription: Senka's worker\ntools:\n  - ${SENKA_MCP_PREFIX}*${own}\nsubagents: []\n---\n${system}\n\n${KIMI_LIVE_TOOL_NOTE}\n\n${conversation}\n`;
}

/** Kimi's own tool for pictures: the one own tool a step with attachments admits. */
export const READ_MEDIA = 'ReadMediaFile';
/** The hook that holds ReadMediaFile to the files Senka wrote (kimi-gate.mjs). */
export const KIMI_GATE_SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), 'kimi-gate.mjs');
/** What the hook answers a refused call with -- the same words in kimi-gate.mjs. */
export const KIMI_GATE_REFUSAL = "Only the attachment files Senka listed may be opened with ReadMediaFile; use Senka's tools for everything else.";

/** The step home's config.toml: every tool call that is not Senka's goes through the gate first. */
export function gateConfig(listFile: string, node: string = process.execPath): string {
  return `[[hooks]]\nevent = "PreToolUse"\nmatcher = ${JSON.stringify(`^(?!${SENKA_MCP_PREFIX})`)}\ncommand = ${JSON.stringify(`"${node}" "${KIMI_GATE_SCRIPT}" "${listFile}"`)}\n`;
}

/** Context windows as `GET /models` reports them (providers.ts, 2026-10-02): the 256k cuts say so in their name, the rest are 1M. */
const contextSize = (model: string): number => (/256k|highspeed/.test(model) ? 262_144 : 1_048_576);

/** The child's environment: every key stripped (childEnv), then Kimi's own model and key, in a home of its own. */
export function kimiEnv(cfg: ProviderConfig, model: string, effort: Effort | undefined, home: string, key: string, toolTimeoutMs: number, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = childEnv(model, source);
  Object.assign(env, {
    KIMI_CODE_HOME: home,
    KIMI_MODEL_NAME: model,
    KIMI_MODEL_API_KEY: key,
    KIMI_MODEL_PROVIDER_TYPE: 'kimi',
    KIMI_MODEL_BASE_URL: cfg.baseUrl,
    KIMI_MODEL_MAX_CONTEXT_SIZE: String(contextSize(model)),
    KIMI_MODEL_CAPABILITIES: 'thinking,tool_use,image_in,video_in',
    // The CLI's own wait on one tool call: longer than a park, so Senka -- never the CLI -- decides when a held call has waited too long.
    KIMI_MCP_TOOL_TIMEOUT_MS: String(toolTimeoutMs),
    KIMI_DISABLE_TELEMETRY: '1',
    // Senka's worker must never start an updater of its own (agy's did, and its window stole the owner's focus).
    KIMI_CODE_NO_AUTO_UPDATE: '1',
    CI: '1',
    NO_COLOR: '1',
  });
  // The HTTP API took low/medium/high (providers.ts, measured 2026-09-24), but the CLI
  // endpoint rejects medium with a bare 400 on every model (measured 2026-11-24, Kimi Code
  // 2.3.1: low/high/unset pass, medium fails on k3, kimi-for-coding and highspeed alike).
  // So medium collapses upward like the deeper two.
  if (effort !== undefined) env['KIMI_MODEL_THINKING_EFFORT'] = { low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'high' }[effort];
  return env;
}

/**
 * Read the finished process: its last words, and that every Senka call it
 * showed was handed over and answered (or failed on the way back and is marked
 * so). A call that simply vanished would leave the words resting on a result
 * nobody saw. Throws Refused.
 */
export function parseKimi(stdout: string, stderr: string, code: number | null, recorded: string, delivered: readonly RequestedTool[], model: string, media: readonly string[] = []): LiveParsed & Record<string, unknown> {
  let last = '';
  let any = false;
  let shown = 0;
  const own: string[] = [];
  const reads: { id: string; path: unknown }[] = [];
  const refused = new Set<string>();
  const listed = new Set(media.map(normalise).filter((p): p is string => p !== null));
  for (const line of stdout.split(/\r?\n/)) {
    if (line.includes('"tool"')) {
      // A read the gate refused: the CLI shows the hook's words as its result.
      try {
        const t = JSON.parse(line) as { role?: unknown; tool_call_id?: unknown; content?: unknown };
        if (t.role === 'tool' && typeof t.content === 'string' && t.content.trim() === KIMI_GATE_REFUSAL) refused.add(String(t.tool_call_id));
      } catch {
        // not a stream line
      }
    }
    if (!line.includes('"assistant"')) continue;
    let e: { role?: unknown; content?: unknown; tool_calls?: { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[] };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    if (e.role !== 'assistant') continue;
    any = true;
    // The LAST message's words: an earlier message's prose already went out with its calls.
    last = typeof e.content === 'string' ? e.content.trim() : '';
    for (const c of Array.isArray(e.tool_calls) ? e.tool_calls : []) {
      const name = String(c?.function?.name ?? '');
      if (name.startsWith(SENKA_MCP_PREFIX)) shown++;
      else if (name === READ_MEDIA && listed.size > 0) reads.push({ id: String(c.id), path: parseArgs(c.function?.arguments)['path'] });
      else own.push(name);
    }
  }
  // Checked, not trusted: a read of a listed file, or one the gate refused. Anything else ran outside the gate.
  for (const r of reads) {
    const p = normalise(r.path);
    if ((p === null || !listed.has(p)) && !refused.has(r.id)) own.push(`${READ_MEDIA} on ${String(r.path)}`);
  }
  if (own.length > 0) throw new Refused('fatal', `kimi CLI used a tool of its own (${own.join(', ')}) -- refusing its answer`);
  if (!any) {
    if (code !== null && code !== 0) throw new Refused(classifyMessage(stderr), `kimi CLI exited ${String(code)} with no answer: ${stderr.trim().slice(-300)}`);
    throw new Refused('transient', 'kimi CLI printed no answer');
  }
  const failed = recorded.split('\n').filter((l) => {
    try {
      return l.trim() !== '' && (JSON.parse(l) as { failed?: unknown }).failed === true;
    } catch {
      return false;
    }
  }).length;
  if (shown !== delivered.length + failed) {
    throw new Refused('transient', `kimi CLI showed ${shown} Senka call(s), ${delivered.length} were answered and ${failed} failed -- a call went unrecorded; refusing its answer`);
  }
  if (code !== null && code !== 0) throw new Refused(classifyMessage(stderr), `kimi CLI exited ${String(code)} after answering: ${stderr.trim().slice(-300)}`);
  if (last === '') throw new Refused('transient', 'kimi CLI ended with no words and no call');
  return { text: last, toolCalls: [], model };
}

/** One Kimi step through a LIVE Kimi Code CLI process: resumes the parked run this conversation continues, or starts one. */
export async function kimiLiveStep(
  cfg: ProviderConfig,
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
  const key = cfg.keyEnv.map(lookupKey).find((k) => k !== null) ?? null;
  if (key === null) throw new ProviderFailure({ kind: 'auth' }, `${cfg.id}: no key (${cfg.keyEnv.join(', ')}) for the Kimi Code CLI`);
  const bin = await checkedCommand('kimi', availability);
  /** Every accepted spelling of each attachment written for this run (writeAgyMedia), for parseKimi's check. */
  let mediaForms: string[] = [];
  const deps: LiveDeps = {
    offered: new Set(tools.map((t) => t.name)),
    prefix: SENKA_MCP_PREFIX,
    stream: kimiStream,
    kill: (pid) => killTree(pid),
    // No init to check: the allowlist is the CLI's, the key is Senka's, and an own tool is refused in parseKimi.
    checkInit: () => undefined,
    final: ({ stdout, stderr, code, recorded, delivered }) => {
      try {
        return parseKimi(stdout, stderr, code, recorded, delivered, model, mediaForms);
      } catch (e) {
        throw failureFrom('kimi', e, code, stderr, classifyMessage);
      }
    },
    start: async ({ url, token, toolTimeoutMs }) => {
      let scratch: string;
      try {
        scratch = await mkdtemp(join(tmpdir(), 'senka-kimi-'));
      } catch (e) {
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `kimi CLI: could not create a scratch folder: ${String(e)}`);
      }
      const home = join(scratch, 'home');
      const cleanup = () => removeScratch(scratch);
      const noSkills = join(scratch, 'no-skills');
      const agentPath = join(scratch, 'senka-agent.md');
      const toolsFile = join(scratch, 'tools.json');
      const callsFile = join(scratch, 'calls.jsonl');
      try {
        await mkdir(home);
        await mkdir(noSkills);
        // Not started without them: the conversation would name files that are not there.
        const { paths, forms } = await writeAgyMedia(scratch, messages);
        mediaForms = forms.flat();
        if (paths.length > 0) {
          const listFile = join(scratch, 'media.json');
          await writeFile(listFile, JSON.stringify(mediaForms), 'utf8');
          await writeFile(join(home, 'config.toml'), gateConfig(listFile), 'utf8');
        }
        await writeFile(agentPath, agentFile(withPonytail(system), renderConversation(messages, paths), paths.length > 0), 'utf8');
        await writeFile(toolsFile, JSON.stringify(mcpTools(tools)), 'utf8');
        await writeFile(callsFile, '', 'utf8');
        const env = { SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: callsFile, SENKA_AGY_READY: join(scratch, 'mcp.ready'), SENKA_LIVE_URL: url, SENKA_LIVE_TOKEN: token };
        // User-level in the step's own home: a project-level file would wait on a workspace-trust prompt.
        await writeFile(join(home, 'mcp.json'), JSON.stringify({ mcpServers: { senka: { command: process.execPath, args: [CLAUDE_LIVE_SCRIPT], env } } }), 'utf8');
      } catch (e) {
        await cleanup();
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `kimi CLI: could not write its profile, an attached image or the tool server config: ${String(e)}`);
      }
      // --skills-dir: an empty folder, so neither the owner's nor the project's skills load (no machine context).
      const args = ['-p', KIMI_PROMPT, '--output-format', 'stream-json', '--agent-file', agentPath, '--skills-dir', noSkills];
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(bin.cmd, [...bin.pre, ...args], { cwd: scratch, env: kimiEnv(cfg, model, effort, home, key, toolTimeoutMs), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        lowerIfBackground(child);
      } catch (e) {
        await cleanup();
        const msg = `kimi CLI could not start: ${String(e)}`;
        throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
      }
      child.stdin.on('error', () => undefined);
      return { child, callsFile, cleanup, ...(kimiWireEnabled() ? { side: kimiWire(home) } : {}) };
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
        console.error(`kimi-live: a parked Kimi process could not carry on (${cannot}); starting the step fresh from the conversation`);
        await run.dispose();
        return null;
      }
      const r = await run.next(timeoutMs, signal);
      return turnOf(r.parsed);
    } catch (e) {
      await run.dispose();
      if (e instanceof LiveStopped) throw new Error('kimi CLI step stopped by you');
      if (e instanceof LiveDied) {
        // A usage limit or a bad key kills the process the same way, and a fresh one would only hit it again: that is the router's to decide.
        const k = classifyMessage(e.stderr);
        const tail = e.stderr.trim().slice(-300);
        if (k === 'rate_limit') throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, `kimi CLI: ${e.message}: ${tail}`);
        if (k === 'auth') throw new ProviderFailure({ kind: 'auth' }, `kimi CLI: ${e.message}: ${tail}`);
        console.error(`kimi-live: ${e.message}${tail !== '' ? ` (stderr: ${tail})` : ''}; starting the step fresh from the conversation`);
        return null;
      }
      if (e instanceof LiveTimeout) throw new ProviderFailure({ kind: 'transient', status: 504 }, `kimi CLI step timed out after ${timeoutMs} ms`);
      if (e instanceof ProviderFailure) throw e;
      throw failureFrom('kimi', e, null, '', classifyMessage);
    }
  };

  const found = findParked(messages);
  // New instructions (the supervisor's direction arrived): the parked process has the old ones, so the step starts fresh with these.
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
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `kimi CLI: the live tool channel could not start: ${String(e)}`);
  }
  // The CLI reads nothing from stdin (measured): closed at once, so nothing can ever wait on it.
  if (!run.feed('')) {
    const why = run.exitNote();
    await run.dispose();
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `kimi CLI ended before it started (${why})`);
  }
  const r = await drive(run, async () => null);
  if (r === null) throw new ProviderFailure({ kind: 'transient', status: 500 }, 'kimi CLI: the live step ended without an answer');
  return r;
}

const said = new Set<string>();
function sayOnce(msg: string): void {
  if (said.has(msg)) return;
  said.add(msg);
  console.error(msg);
}

/**
 * Kimi's provider: a step WITH tools runs in the Kimi Code CLI; everything
 * else -- judges, namers, the media describer, a conversation carrying images
 * -- stays the plain API call it was, through `http`.
 */
export function withKimiCli(cfg: ProviderConfig, http: Provider, rebuild: (t: Tuning) => Provider, model: string, effort: Effort | undefined, availability: AvailabilityService = cliAvailability): Provider {
  return {
    ...http,
    at: rebuild,
    async send(messages, tools, system, signal): Promise<Turn> {
      if (tools.length === 0 || liveText.getStore() !== undefined || !kimiLiveEnabled()) return http.send(messages, tools, system, signal);
      // shortcut: ReadMediaFile on a video was never measured, and the gate (agy-gate-lib) admits Windows drive paths only;
      // a video, or any picture off Windows, stays a plain API call until measured.
      if (messages.some((m) => (m.images ?? []).some((i) => isVideo(i.mime) || process.platform !== 'win32'))) {
        console.log(`${cfg.id}: the conversation carries media the Kimi CLI is not given here -- this step is a plain API call`);
        return http.send(messages, tools, system, signal);
      }
      // shortcut: the Kimi CLI is not pointed at the hub's forwarder (its other endpoints were never measured); plain calls go through it.
      if (keyViaHub(cfg) !== null) {
        sayOnce(`${cfg.id}: this computer has no Kimi key; the team server makes the calls -- plain API calls, not the Kimi harness`);
        return http.send(messages, tools, system, signal);
      }
      if (!availability.configured('kimi')) {
        sayOnce(`${cfg.id}: ${cliUnavailableWhy('kimi')} -- Kimi works through plain API calls, not in its own harness`);
        return http.send(messages, tools, system, signal);
      }
      return kimiLiveStep(cfg, model, effort, system, messages, tools, signal, CLI_STEP_TIMEOUT_MS, availability);
    },
  };
}
