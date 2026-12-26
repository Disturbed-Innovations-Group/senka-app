/**
 * DeepSeek in its own harness: the DeepSeek Harness (`dsh --profile headless`),
 * ONE process per turn across Senka's tool calls -- the same deal Kimi got
 * (kimi-live.ts) and Claude always had (cli-live.ts).
 *
 * How, measured on DeepSeek Harness 0.2.1-rc.2 (2026-10-28):
 *   - `headless-runner` config `json: true` makes stdout one JSON event per
 *     line: session, status (step_start / step_end with usage / turn_end),
 *     thinking, text, tool_call, tool_result, then `final`. 18 s end to end
 *     for a ping round trip.
 *   - The task comes from stdin, read verbatim: the whole conversation AND
 *     Senka's system prompt ride there, because the persona fields are
 *     templates ({{name}} is interpolated, an unknown name fails the turn)
 *     and Senka's text may carry braces. Codex and agy carry instructions the
 *     same way.
 *   - Senka's tools reach it over MCP through the SAME live server Claude and
 *     Kimi use (claude-live-mcp.mjs, via `dsh-mcp-client`): each call is held
 *     until Senka's loop -- with its policy and approvals -- has run it.
 *   - Its own tools are OFF: every tool plugin is disabled in the patch, so
 *     the model's whole list is mcp__senka__* (measured). The answer is still
 *     CHECKED for an own call.
 *   - Model, endpoint and key: an `llm-pi-ai` route in the step's own
 *     DSH_HOME settings (scratch), the key by env reference -- nothing written.
 *     Its pi-ai layer reads a deepseek.com base URL as DeepSeek and passes
 *     reasoning_content back, which DeepSeek's API demands once tools are on.
 *   - 0.1.x named the persona field `persona`; this needs 0.2 or newer.
 *   - shortcut: each tool_call line is its own batch, so parallel calls in one
 *     model step run one after another; group by step_start when it matters.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mcpTools } from './agy.ts';
import { cliAvailability, type AvailabilityService } from './availability-service.ts';
import { flatSystem } from './cache-boundary.ts';
import { cliUnavailableWhy } from './cli-command.ts';
import { LiveDied, LiveRun, LiveStopped, LiveTimeout, findParked, liveText, releaseParked, type LiveDeps, type LiveParsed, type LiveStream, type LiveUsage } from './cli-live.ts';
import { CLAUDE_LIVE_SCRIPT, CLI_STEP_TIMEOUT_MS, Refused, SENKA_MCP_PREFIX, checkedCommand, childEnv, classifyMessage, failureFrom, killTree, removeScratch } from './cli-provider.ts';
import { KIMI_LIVE_TOOL_NOTE, renderConversation } from './kimi-live.ts';
import { withPonytail } from './ponytail.ts';
import { ProviderFailure, lookupKey, type Effort, type Message, type Provider, type ProviderConfig, type RequestedTool, type Tuning, type Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';
import { lowerIfBackground } from './worker-priority.ts';

/** `SENKA_DSH_LIVE=0` keeps DeepSeek on Senka's own loop of plain API calls. */
export function dshLiveEnabled(): boolean {
  return process.env['SENKA_DSH_LIVE'] !== '0';
}

/** Every tool plugin of the headless profile (0.2.1-rc.2 --dump-config): off, so Senka's are the only ones. */
export const DSH_OWN_TOOLS: readonly string[] = [
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-skill', 'tool-subagent-control', 'tool-subagent-list-agents',
  'tool-subagent', 'tool-subagent-fork', 'tool-workflow', 'tool-todo', 'tool-goal', 'tool-web', 'web-search-deepseek', 'plan-mode',
  'tool-working-directory', 'mcp-resources',
];

/** The env var the route reads its key from; set only in the child. */
const KEY_ENV = 'SENKA_DSH_API_KEY';

/** The DeepSeek Harness's `--json` event stream (0.2.1-rc.2, measured 2026-10-28). */
export const dshStream: LiveStream = {
  assistant(line, offered, prefix) {
    if (!line.includes('"type":"text"') && !line.includes('"type":"tool_call"')) return null;
    let e: { type?: unknown; text?: unknown; tool?: unknown; input?: unknown };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      return null;
    }
    if (e.type === 'text') return { said: typeof e.text === 'string' && e.text.trim() !== '' ? [e.text] : [], calls: [] };
    if (e.type !== 'tool_call' || typeof e.tool !== 'string' || !e.tool.startsWith(prefix)) return null;
    const name = e.tool.slice(prefix.length);
    if (!offered.has(name)) return null;
    if (e.input === null || typeof e.input !== 'object' || Array.isArray(e.input)) return null;
    return { said: [], calls: [{ name, input: e.input as Record<string, unknown> }] };
  },
  isResult: (line) => eventType(line) === 'final',
  reachedInit: (stdout) => stdout.includes('"type":"session"'),
  usage(line) {
    if (!line.includes('"step_end"') || eventType(line) !== 'status') return null;
    const e = JSON.parse(line) as { phase?: unknown; usage?: Record<string, unknown> };
    if (e.phase !== 'step_end' || e.usage === undefined) return null;
    return dshUsage(e.usage);
  },
  thinking(line) {
    if (eventType(line) !== 'thinking') return null;
    const t = (JSON.parse(line) as { text?: unknown }).text;
    return typeof t === 'string' && t.trim() !== '' ? t : null;
  },
  // step_end is written when the step's tools have run (dsh-headless json-stream.js).
  lateUsage: true,
};

/**
 * One step_end usage block in Senka's shape. Read off the harness's own code
 * (dsh-llm-pi-ai mapUsage, 0.2.1-rc.2): `inputTokens` is the input that MISSED
 * the cache, `cacheReadTokens` / `cacheWriteTokens` appear only above zero,
 * and reasoning is folded into `outputTokens` with no count of its own.
 * Until 2026-12-22 the cache was written down as 0, so every DeepSeek turn
 * was priced at the full input rate (30x a cache hit) and its input was short
 * by the part that hit.
 */
export function dshUsage(u: Record<string, unknown>): LiveUsage {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const read = n(u['cacheReadTokens']);
  const write = n(u['cacheWriteTokens']);
  const thinking = n(u['reasoningTokens']);
  return {
    inputTokens: n(u['inputTokens']) + read + write,
    outputTokens: n(u['outputTokens']),
    cachedTokens: read,
    ...(write > 0 ? { cacheWriteTokens: write } : {}),
    ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
  };
}

function eventType(line: string): string | null {
  if (!line.startsWith('{"type":')) return null;
  try {
    const t = (JSON.parse(line) as { type?: unknown }).type;
    return typeof t === 'string' ? t : null;
  } catch {
    return null;
  }
}

/** The task fed on stdin: Senka's instructions, the tool note, the conversation. */
export function dshTask(system: string, conversation: string): string {
  return `${system}\n\n${KIMI_LIVE_TOOL_NOTE}\n\n${conversation}\n\nContinue the work from the latest message: use Senka's tools as you need them, and answer the person.\n`;
}

/** The patch over the headless profile: own tools off, Senka's MCP server in, the run as a JSON stream. Written as JSON, which YAML reads as is. */
export function dshPatch(model: string, mcp: { command: string; args: readonly string[]; env: Record<string, string> }, toolTimeoutMs: number): string {
  const patch = [
    // The selection as plugin config: the same field in settings alone was not read (measured: it fell back to deepseek-official).
    { id: 'agent-default-model', config: { provider: 'senka', model } },
    { id: 'system-prompt', config: { personaPrefix: "You are Senka's worker. Your instructions and the conversation are in the user's message." } },
    { id: 'headless-runner', config: { json: true } },
    ...DSH_OWN_TOOLS.map((id) => ({ id, disabled: true })),
    {
      insert: [
        {
          id: 'mcp-senka',
          name: '@deepseek-ai/dsh-mcp-client',
          // The harness's own wait on one call: longer than a park, so Senka -- never the harness -- decides when a held call waited too long.
          config: { serverName: 'senka', transport: 'stdio', failOnStartupError: true, toolCallTimeoutMs: toolTimeoutMs, command: mcp.command, args: mcp.args, env: mcp.env },
        },
      ],
    },
  ];
  return `${JSON.stringify(patch, null, 1)}\n`;
}

/** The step's settings: one route to the provider's endpoint, its model, the depth. */
export function dshSettings(cfg: ProviderConfig, model: string, effort: Effort | undefined): string {
  // DeepSeek's own levels are low, high and max (api-docs.deepseek.com thinking_mode, 2026-12-22): max was sent as high until then.
  const depth = effort === undefined ? undefined : { low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'max' }[effort];
  return `${JSON.stringify({
    'llm-pi-ai': {
      providers: {
        senka: {
          apiKeyEnv: KEY_ENV,
          api: 'openai-completions',
          baseURL: cfg.baseUrl,
          // A private route name does not pick up the installed DeepSeek wire defaults.
          compat: { thinkingFormat: 'deepseek', supportsReasoningEffort: true, maxTokensField: 'max_tokens' },
          ...(depth !== undefined ? { reasoning: depth } : {}),
          models: [{ id: model, maxTokens: cfg.maxTokens, reasoningEfforts: { low: 'low', high: 'high', max: 'max' } }],
        },
      },
    },
    'agent-default-model': { provider: 'senka', model, ...(depth !== undefined ? { reasoningEffort: depth } : {}) },
  }, null, 1)}\n`;
}

/** The child's environment: every key stripped (childEnv), then the one the route reads, in a home of its own. */
export function dshEnv(model: string, home: string, key: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = childEnv(model, source);
  Object.assign(env, { DSH_HOME: home, [KEY_ENV]: key, DSH_PERMISSION_MODE: 'workspace-write', CI: '1', NO_COLOR: '1' });
  return env;
}

/**
 * Read the finished process: its final words, that it used no tool of its
 * own, and that every Senka call it showed was handed over and answered (or
 * failed on the way back). Usage is the sum of its step_end counts. Throws Refused.
 */
export function parseDsh(stdout: string, stderr: string, code: number | null, recorded: string, delivered: readonly RequestedTool[], model: string): LiveParsed & Record<string, unknown> & { model: string; maxTokens?: true } {
  let final: string | null = null;
  let reason: string | null = null;
  let shown = 0;
  const own: string[] = [];
  let spent: LiveUsage | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (eventType(line) === null) continue;
    const e = JSON.parse(line) as { type: string; text?: unknown; tool?: unknown; phase?: unknown; usage?: Record<string, unknown>; reason?: { kind?: unknown; error?: { message?: unknown } } };
    if (e.type === 'final') final = typeof e.text === 'string' ? e.text.trim() : '';
    else if (e.type === 'tool_call') {
      const name = String(e.tool ?? '');
      if (name.startsWith(SENKA_MCP_PREFIX)) shown++;
      else own.push(name);
    } else if (e.type === 'status' && e.phase === 'step_end' && e.usage !== undefined) {
      const u = dshUsage(e.usage);
      spent = spent === undefined ? u : {
        inputTokens: spent.inputTokens + u.inputTokens,
        outputTokens: spent.outputTokens + u.outputTokens,
        cachedTokens: spent.cachedTokens + u.cachedTokens,
        cacheWriteTokens: (spent.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0),
        thinkingTokens: (spent.thinkingTokens ?? 0) + (u.thinkingTokens ?? 0),
      };
    } else if (e.type === 'status' && e.phase === 'turn_end') {
      reason = String(e.reason?.kind ?? '');
      const message = e.reason?.error?.message;
      if (reason === 'error' && typeof message === 'string' && /^402:/.test(message) && /insufficient_balance_error|insufficient balance/i.test(message)) {
        throw new ProviderFailure({ kind: 'auth', reason: 'payment required' }, 'DeepSeek: insufficient account balance (HTTP 402)');
      }
    }
  }
  if (own.length > 0) throw new Refused('fatal', `DeepSeek harness used a tool of its own (${own.join(', ')}) -- refusing its answer`);
  if (final === null) {
    if (code !== null && code !== 0) throw new Refused(classifyMessage(stderr), `DeepSeek harness exited ${String(code)} with no answer: ${stderr.trim().slice(-300)}`);
    throw new Refused('transient', 'DeepSeek harness printed no answer');
  }
  // A turn that failed in-turn still ends with a (often empty) `final`: turn_end says how it really went.
  if (reason !== null && reason !== 'completed' && reason !== 'max-tokens') throw new Refused(classifyMessage(stderr), `DeepSeek harness turn ended "${reason}": ${stderr.trim().slice(-300)}`);
  const failed = recorded.split('\n').filter((l) => {
    try {
      return l.trim() !== '' && (JSON.parse(l) as { failed?: unknown }).failed === true;
    } catch {
      return false;
    }
  }).length;
  if (shown !== delivered.length + failed) {
    throw new Refused('transient', `DeepSeek harness showed ${shown} Senka call(s), ${delivered.length} were answered and ${failed} failed -- a call went unrecorded; refusing its answer`);
  }
  // The headless CLI exits 1 for every non-completed turn, including max-tokens.
  if (code !== null && code !== 0 && !(reason === 'max-tokens' && code === 1)) throw new Refused(classifyMessage(stderr), `DeepSeek harness exited ${String(code)} after answering: ${stderr.trim().slice(-300)}`);
  if (final === '' && reason !== 'max-tokens') throw new Refused('transient', 'DeepSeek harness ended with no words and no call');
  return {
    text: final,
    toolCalls: [],
    model,
    ...(reason === 'max-tokens' ? { maxTokens: true } : {}),
    ...(spent !== undefined && spent.inputTokens + spent.outputTokens > 0 ? { usage: spent } : {}),
  };
}

/** One DeepSeek step through a LIVE harness process: resumes the parked run this conversation continues, or starts one. */
export async function dshLiveStep(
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
  if (key === null) throw new ProviderFailure({ kind: 'auth' }, `${cfg.id}: no key (${cfg.keyEnv.join(', ')}) for the DeepSeek harness`);
  const bin = await checkedCommand('dsh', availability);
  const task = dshTask(withPonytail(system), renderConversation(messages));
  const deps: LiveDeps = {
    offered: new Set(tools.map((t) => t.name)),
    strictCalls: true,
    prefix: SENKA_MCP_PREFIX,
    stream: dshStream,
    kill: (pid) => killTree(pid),
    // No init to check: the tools are off in the patch, the key is Senka's, and an own tool is refused in parseDsh.
    checkInit: () => undefined,
    final: ({ stdout, stderr, code, recorded, delivered }) => {
      try {
        return parseDsh(stdout, stderr, code, recorded, delivered, model);
      } catch (e) {
        throw failureFrom('dsh', e, code, stderr, classifyMessage);
      }
    },
    start: async ({ url, token, toolTimeoutMs }) => {
      let scratch: string;
      try {
        scratch = await mkdtemp(join(tmpdir(), 'senka-dsh-'));
      } catch (e) {
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `DeepSeek harness: could not create a scratch folder: ${String(e)}`);
      }
      const cleanup = () => removeScratch(scratch);
      const home = join(scratch, 'home');
      const work = join(scratch, 'work');
      const patchPath = join(scratch, 'senka.patch.yml');
      const toolsFile = join(scratch, 'tools.json');
      const callsFile = join(scratch, 'calls.jsonl');
      try {
        await mkdir(home);
        await mkdir(work);
        await writeFile(join(home, 'settings.yaml'), dshSettings(cfg, model, effort), 'utf8');
        await writeFile(toolsFile, JSON.stringify(mcpTools(tools)), 'utf8');
        await writeFile(callsFile, '', 'utf8');
        const env = { SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: callsFile, SENKA_AGY_READY: join(scratch, 'mcp.ready'), SENKA_LIVE_URL: url, SENKA_LIVE_TOKEN: token };
        await writeFile(patchPath, dshPatch(model, { command: process.execPath, args: [CLAUDE_LIVE_SCRIPT], env }, toolTimeoutMs), 'utf8');
      } catch (e) {
        await cleanup();
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `DeepSeek harness: could not write its settings or the tool server config: ${String(e)}`);
      }
      let child: ChildProcessWithoutNullStreams;
      try {
        // No task argument: the runner reads it from stdin (LiveRun.feed).
        child = spawn(bin.cmd, [...bin.pre, '--profile', 'headless', '--patch', patchPath], { cwd: work, env: dshEnv(model, home, key), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        lowerIfBackground(child);
      } catch (e) {
        await cleanup();
        const msg = `DeepSeek harness could not start: ${String(e)}`;
        throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
      }
      child.stdin.on('error', () => undefined);
      return { child, callsFile, cleanup };
    },
  };
  const turnOf = (p: LiveParsed & { maxTokens?: unknown }): Turn => ({
    text: p.text,
    toolCalls: p.toolCalls,
    stop: p.toolCalls.length > 0 ? 'tools' : p.maxTokens === true ? 'length' : 'end',
    ...(p.maxTokens === true ? { resumeAfterLength: true } : {}),
    model,
    ...(p.usage !== undefined ? { usage: p.usage } : {}),
    ...(p.thinking !== undefined ? { thinking: p.thinking } : {}),
    ...(p.sameStep === true ? { sameStep: true } : {}),
  });
  const drive = async (run: LiveRun, first: () => Promise<string | null>): Promise<Turn | null> => {
    try {
      const cannot = await first();
      if (cannot !== null) {
        console.error(`dsh-live: a parked DeepSeek process could not carry on (${cannot}); starting the step fresh from the conversation`);
        await run.dispose();
        return null;
      }
      const r = await run.next(timeoutMs, signal);
      return turnOf(r.parsed);
    } catch (e) {
      await run.dispose();
      if (e instanceof LiveStopped) throw new Error('DeepSeek harness step stopped by you');
      if (e instanceof LiveDied) {
        const k = classifyMessage(e.stderr);
        const tail = e.stderr.trim().slice(-300);
        if (k === 'rate_limit') throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, `DeepSeek harness: ${e.message}: ${tail}`);
        if (k === 'auth') throw new ProviderFailure({ kind: 'auth' }, `DeepSeek harness: ${e.message}: ${tail}`);
        console.error(`dsh-live: ${e.message}${tail !== '' ? ` (stderr: ${tail})` : ''}; starting the step fresh from the conversation`);
        return null;
      }
      if (e instanceof LiveTimeout) throw new ProviderFailure({ kind: 'transient', status: 504 }, `DeepSeek harness step timed out after ${timeoutMs} ms`);
      if (e instanceof ProviderFailure) throw e;
      throw failureFrom('dsh', e, null, '', classifyMessage);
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
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `DeepSeek harness: the live tool channel could not start: ${String(e)}`);
  }
  if (!run.feed(task)) {
    const why = run.exitNote();
    await run.dispose();
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `DeepSeek harness ended before it started (${why})`);
  }
  const r = await drive(run, async () => null);
  if (r === null) throw new ProviderFailure({ kind: 'transient', status: 500 }, 'DeepSeek harness: the live step ended without an answer');
  return r;
}

const said = new Set<string>();
function sayOnce(msg: string): void {
  if (said.has(msg)) return;
  said.add(msg);
  console.error(msg);
}

/**
 * DeepSeek's provider: a step WITH tools runs in the DeepSeek Harness;
 * judges, namers, the supervisor and a conversation carrying images stay the
 * plain API call they were, through `http`.
 */
export function withDshHarness(cfg: ProviderConfig, http: Provider, rebuild: (t: Tuning) => Provider, model: string, effort: Effort | undefined, availability: AvailabilityService = cliAvailability): Provider {
  return {
    ...http,
    at: rebuild,
    async send(messages, tools, system, signal): Promise<Turn> {
      if (tools.length === 0 || liveText.getStore() !== undefined || !dshLiveEnabled()) return http.send(messages, tools, system, signal);
      if (messages.some((m) => (m.images?.length ?? 0) > 0)) {
        console.log(`${cfg.id}: the conversation carries images -- this step is a plain API call`);
        return http.send(messages, tools, system, signal);
      }
      // Not installed must fall back to the old loop, not cool DeepSeek down as a sign-in refusal (checkedCommand).
      if (!availability.configured('dsh') || availability.snapshot('dsh')?.state === 'unavailable') {
        sayOnce(`${cfg.id}: ${cliUnavailableWhy('dsh')} -- DeepSeek works through plain API calls, not in its own harness`);
        return http.send(messages, tools, system, signal);
      }
      return dshLiveStep(cfg, model, effort, system, messages, tools, signal, CLI_STEP_TIMEOUT_MS, availability);
    },
  };
}
