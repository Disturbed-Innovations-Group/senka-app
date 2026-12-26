/**
 * Gemini in its own harness the way Claude runs in Claude Code (cli-live.ts):
 * ONE `agy` process per turn across Senka's tool calls, Senka's tools reaching
 * it over MCP through the same live server Claude, Codex, Kimi and DeepSeek
 * use (claude-live-mcp.mjs). The old path (cli-provider.ts stepAgy) started a
 * new agy for every step and fed it the whole conversation again.
 *
 * How, measured on agy 1.4.x (2026-11-03, this machine):
 *   - A held call_mcp_tool is waited for and the same process carries on with
 *     its result: two 30 s calls, one process, the right answer, 76 s.
 *   - agy's own wait on one MCP call is 180 s by default (the step ended ERROR
 *     after 180.1 s and the model moved on). `timeoutSeconds` on the server in
 *     mcp_config.json lifts it: a 200 s call ended DONE with 900. `timeout`
 *     (ms) was ignored; `--settings` names for it are refused as unknown. So
 *     Senka -- never agy -- decides when a held call waited too long.
 *   - agy reports cache_read_tokens 0 on every request, old path and live alike
 *     (measured, four requests of one process); the gain here is one process
 *     and one conversation per turn, not a cache the meter can show.
 *   - The profile is a fresh one per process, in the scratch folder: the gate
 *     (hooks.json, agy-gate.mjs) and the permission rules as Senka's shared
 *     profile has them, and an mcp_config.json naming the live server. The
 *     shared profile -- the one the running Senka's steps use -- is never
 *     touched. The Google sign-in is not kept in the profile (a fresh one ran).
 *   - The answer is checked by parseAgy, as on the old path: every tool step
 *     has a logged gate decision, no own tool ran, every Senka call agy shows
 *     DONE was recorded, no small model answered.
 *   - Media: agy opens a pasted picture only as a scratch file through
 *     view_file; a conversation carrying any stays on the old step.
 *   - shortcut: each call_mcp_tool step is its own batch, so parallel calls in
 *     one model step run one after another (codex-live.ts has the same limit).
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgyRefused, agyInput, classifyAgy, mcpTools, parseAgy } from './agy.ts';
import { cliAvailability, type AvailabilityService } from './availability-service.ts';
import { flatSystem } from './cache-boundary.ts';
import { LiveDied, LiveRun, LiveStopped, LiveTimeout, findParked, liveText, releaseParked, type LiveDeps, type LiveParsed, type LiveStream, type LiveUsage } from './cli-live.ts';
import { CLAUDE_LIVE_SCRIPT, CLI_STEP_TIMEOUT_MS, SENKA_MCP_PREFIX, agyEnv, agyRunsOnHub, checkedCommand, failureFrom, killTree, removeScratch } from './cli-provider.ts';
import { renderConversation } from './kimi-live.ts';
import { withPonytail } from './ponytail.ts';
import { ProviderFailure, isSmallModel, type Effort, type Message, type Provider, type RequestedTool, type Tuning, type Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';
import { lowerIfBackground } from './worker-priority.ts';

/** `SENKA_AGY_LIVE=0` keeps Gemini on one fresh agy process per step. */
export function agyLiveEnabled(): boolean {
  return process.env['SENKA_AGY_LIVE'] !== '0';
}

export const AGY_LIVE_TOOL_NOTE =
  'TOOLS: your own tools are all disabled BY DESIGN -- a denial of one is expected and does NOT mean you cannot work. ' +
  'Your tools are Senka\'s, offered by the MCP server "senka": call them with call_mcp_tool, ServerName "senka" and ToolName <name> ' +
  '(there is no tool named mcp__senka__<name> here, whatever earlier steps show). Each one RUNS and returns its real result to you immediately; ' +
  'A call may take minutes (a long command, an approval) -- wait for it. For web search or reading a URL, use Senka’s web_search or fetch when offered. If Senka denies a call, respect that decision. ' +
  "When the task is finished, call Senka's `done` tool if it is offered, and put your WHOLE answer to the person in its `report` and the proof in its `evidence` -- " +
  'Senka ends this process once `done` is accepted, so nothing you write after that call is kept or shown. Without `done`, your last message is what the person reads.';

interface AgyEvent {
  event?: unknown;
  init?: { model?: unknown };
  step_update?: { step_index?: unknown; step_type?: unknown; state?: unknown; tool_name?: unknown; text_delta?: unknown; tool_info?: { parameters?: unknown }; usage?: Record<string, unknown> };
}

/**
 * agy's usage block in Senka's shape. Measured on agy 1.6.2 (2026-12-22, six
 * steps): `input_tokens` is the fresh input only, `total_tokens` is input +
 * output, and `thinking_tokens` is INSIDE `output_tokens` (a step whose only
 * visible output was one `list({})` call read output 556, thinking 484).
 * Until then the two were added and thinking was counted twice.
 */
export function agyUsage(u: Record<string, unknown>): LiveUsage {
  const n = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const read = n(u['cache_read_tokens']);
  const thinking = n(u['thinking_tokens']);
  return { inputTokens: n(u['input_tokens']) + read, outputTokens: n(u['output_tokens']), cachedTokens: read, ...(thinking > 0 ? { thinkingTokens: thinking } : {}) };
}

function event(line: string): AgyEvent | null {
  if (!line.startsWith('{"event":')) return null;
  try {
    return JSON.parse(line) as AgyEvent;
  } catch {
    return null;
  }
}

function argsOf(v: unknown): Record<string, unknown> {
  let a = v;
  if (typeof a === 'string') {
    try {
      a = JSON.parse(a);
    } catch {
      return {};
    }
  }
  return a !== null && typeof a === 'object' && !Array.isArray(a) ? (a as Record<string, unknown>) : {};
}

/**
 * agy's `--output-format stream-json`: step_update events per step (a tool
 * step shows ACTIVE, then DONE or ERROR), text in pieces (`text_delta`), a
 * final `result`. One per process: it remembers which steps it announced and
 * holds the text pieces until a call or the end, so words are not split.
 */
export function agyStream(): LiveStream {
  const seen = new Set<string>();
  const counted = new Set<string>();
  let text = '';
  return {
    assistant(line, offered) {
      const s = event(line)?.step_update;
      if (s === undefined) return null;
      if (s.step_type === 'agent_response' && typeof s.text_delta === 'string') {
        text += s.text_delta;
        return null;
      }
      if (s.tool_name !== 'call_mcp_tool') return null;
      const key = String(s.step_index);
      if (seen.has(key)) return null;
      const p = argsOf(s.tool_info?.parameters);
      if (String(p['ServerName'] ?? p['serverName'] ?? '').toLowerCase() !== 'senka') return null;
      const name = String(p['ToolName'] ?? p['toolName'] ?? '');
      if (!offered.has(name)) return null;
      seen.add(key);
      const said = text.trim() !== '' ? [text.trim()] : [];
      text = '';
      return { said, calls: [{ name, input: argsOf(p['Arguments'] ?? p['arguments']) }] };
    },
    isResult: (line) => event(line)?.event === 'result',
    reachedInit: (stdout) => stdout.includes('"event":"init"'),
    // Each finished model step carries its own usage, BEFORE the step's tool calls
    // (measured 1.6.2): a turn closed by `done` never reaches the `result` total.
    usage(line) {
      if (!line.includes('"usage"')) return null;
      const s = event(line)?.step_update;
      if (s === undefined || s.step_type !== 'agent_response' || s.state !== 'DONE' || s.usage === undefined) return null;
      const key = String(s.step_index);
      if (counted.has(key)) return null;
      counted.add(key);
      return agyUsage(s.usage);
    },
  };
}

/** Before the first call runs: agy must have said which model answers, and not a small one. */
export function checkAgyInit(stdout: string): void {
  let model: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    const e = event(line);
    if (e?.event === 'init' && typeof e.init?.model === 'string') model = e.init.model;
  }
  if (model === undefined) throw new AgyRefused('fatal', 'agy did not report its model (no init event) -- cannot confirm no small model runs the tools');
  if (isSmallModel(model)) throw new AgyRefused('fatal', `agy runs ${model}, a small model -- refusing to run its tools`);
}

/**
 * Read the finished process through parseAgy (the old step's checks), then
 * hand back its words only: the Senka calls it recorded already ran live.
 */
export function parseAgyLive(stdout: string, stderr: string, code: number | null, recorded: string, gateLog: string, delivered: readonly RequestedTool[], ready: boolean): LiveParsed & Record<string, unknown> {
  const p = parseAgy(stdout, recorded, gateLog);
  const failed = recorded.split('\n').filter((l) => {
    try {
      return l.trim() !== '' && (JSON.parse(l) as { failed?: unknown }).failed === true;
    } catch {
      return false;
    }
  }).length;
  if (p.toolCalls.length !== delivered.length + failed) {
    throw new AgyRefused('transient', `agy recorded ${p.toolCalls.length} Senka call(s), ${delivered.length} were answered and ${failed} failed -- a call went unrecorded; refusing its answer`);
  }
  if (!ready && delivered.length === 0) throw new AgyRefused('fatal', "Senka's tool server (MCP) did not start in agy -- the model had no tools; refusing its answer");
  // Turned away and then no Senka call at all: the give-up "I cannot", never a finished turn.
  if ((p.turnedAway?.length ?? 0) > 0 && delivered.length === 0) {
    throw new AgyRefused('fatal', `agy reached for its own ${p.turnedAway!.join(', ')}, was turned away and called none of Senka's tools -- refusing its answer`);
  }
  if (code !== null && code !== 0) throw new AgyRefused(classifyAgy(stderr), `agy exited ${String(code)} after answering: ${stderr.trim().slice(-300)}`);
  if (p.text === '') throw new AgyRefused('transient', 'agy ended with no words and no call');
  return { text: p.text, toolCalls: [], model: p.model, ...(p.usage !== undefined ? { usage: p.usage } : {}) };
}

/** The live server in agy's mcp_config.json, its wait on one call lifted above Senka's park. */
export function agyLiveMcpConfig(toolTimeoutMs: number): string {
  return `${JSON.stringify({ mcpServers: { senka: { command: process.execPath, args: [CLAUDE_LIVE_SCRIPT], timeoutSeconds: Math.ceil(toolTimeoutMs / 1000) } } }, null, 2)}\n`;
}

/** One Gemini step through a LIVE agy process: resumes the parked run this conversation continues, or starts one. */
export async function agyLiveStep(
  model: string,
  rawSystem: string,
  messages: readonly Message[],
  tools: readonly ToolDefinition[],
  signal: AbortSignal | undefined,
  timeoutMs = CLI_STEP_TIMEOUT_MS,
  availability: AvailabilityService = cliAvailability,
): Promise<Turn> {
  const system = flatSystem(rawSystem);
  const bin = await checkedCommand('agy', availability);
  const task = agyInput(`${withPonytail(system)}\n\n${AGY_LIVE_TOOL_NOTE}\n\n${renderConversation(messages)}\n\nContinue the work from the latest message: use Senka's tools as you need them, and answer the person.\n`);
  let gateLog = '';
  let readyFile = '';
  const deps: LiveDeps = {
    offered: new Set(tools.map((t) => t.name)),
    prefix: SENKA_MCP_PREFIX,
    stream: agyStream(),
    kill: (pid) => killTree(pid),
    checkInit: (stdout) => {
      try {
        checkAgyInit(stdout);
      } catch (e) {
        throw failureFrom('agy', e, null, '', classifyAgy);
      }
    },
    final: ({ stdout, stderr, code, recorded, delivered }) => {
      try {
        let decisions = '';
        try {
          decisions = gateLog === '' ? '' : readFileSync(gateLog, 'utf8');
        } catch (e) {
          throw new AgyRefused('fatal', `the gate's log could not be read: ${String(e)}`);
        }
        return parseAgyLive(stdout, stderr, code, recorded, decisions, delivered, readyFile !== '' && existsSync(readyFile));
      } catch (e) {
        throw failureFrom('agy', e, code, stderr, classifyAgy);
      }
    },
    start: async ({ url, token, toolTimeoutMs }) => {
      let scratch: string;
      try {
        scratch = await mkdtemp(join(tmpdir(), 'senka-agy-live-'));
      } catch (e) {
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `agy CLI: could not create a scratch folder: ${String(e)}`);
      }
      const cleanup = () => removeScratch(scratch);
      const home = join(scratch, 'home');
      const work = join(scratch, 'work');
      const toolsFile = join(scratch, 'tools.json');
      const callsFile = join(scratch, 'calls.jsonl');
      gateLog = join(scratch, 'gate.jsonl');
      readyFile = join(scratch, 'mcp.ready');
      try {
        await mkdir(work);
        // No gate, no step: agy without its hook would run its own tools. Written in the availability worker, off the daemon's loop, as the shared profile is.
        await availability.prepareAgy(home);
        await writeFile(join(home, '.gemini', 'config', 'mcp_config.json'), agyLiveMcpConfig(toolTimeoutMs), 'utf8');
        await writeFile(toolsFile, JSON.stringify(mcpTools(tools)), 'utf8');
        await writeFile(callsFile, '', 'utf8');
        await writeFile(gateLog, '', 'utf8');
      } catch (e) {
        await cleanup();
        throw new ProviderFailure({ kind: 'transient', status: 503, reason: 'agy gate preparation failed', retryAfterMs: 15_000 }, `agy: could not prepare the live agy profile, not running without its gate: ${String(e)}`);
      }
      const env = agyEnv(model, home);
      // The MCP server inherits agy's environment (measured): its tool list, record and channel ride here.
      Object.assign(env, { SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: callsFile, SENKA_AGY_READY: readyFile, SENKA_AGY_GATE_LOG: gateLog, SENKA_AGY_MEDIA: '[]', SENKA_LIVE_URL: url, SENKA_LIVE_TOKEN: token });
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(bin.cmd, [...bin.pre, '--input-format', 'stream-json', '--output-format', 'stream-json', '--model', model, '--disable-slash-commands'], { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        lowerIfBackground(child);
      } catch (e) {
        await cleanup();
        const msg = `agy CLI could not start: ${String(e)}`;
        throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
      }
      child.stdin.on('error', () => undefined);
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
        console.error(`agy-live: a parked agy process could not carry on (${cannot}); starting the step fresh from the conversation`);
        await run.dispose();
        return null;
      }
      const r = await run.next(timeoutMs, signal);
      return turnOf(r.parsed);
    } catch (e) {
      await run.dispose();
      if (e instanceof LiveStopped) throw new Error('agy CLI step stopped by you');
      if (e instanceof LiveDied) {
        const k = classifyAgy(e.stderr);
        const tail = e.stderr.trim().slice(-300);
        if (k === 'rate_limit') throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, `agy CLI: ${e.message}: ${tail}`);
        if (k === 'auth') throw new ProviderFailure({ kind: 'auth' }, `agy CLI: ${e.message}: ${tail}`);
        console.error(`agy-live: ${e.message}${tail !== '' ? ` (stderr: ${tail})` : ''}; starting the step fresh from the conversation`);
        return null;
      }
      if (e instanceof LiveTimeout) throw new ProviderFailure({ kind: 'transient', status: 504 }, `agy CLI step timed out after ${timeoutMs} ms`);
      if (e instanceof ProviderFailure) throw e;
      throw failureFrom('agy', e, null, '', classifyAgy);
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
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `agy CLI: the live tool channel could not start: ${String(e)}`);
  }
  if (!run.feed(task)) {
    const why = run.exitNote();
    await run.dispose();
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `agy CLI ended before it started (${why})`);
  }
  const r = await drive(run, async () => null);
  if (r === null) throw new ProviderFailure({ kind: 'transient', status: 500 }, 'agy CLI: the live step ended without an answer');
  return r;
}

/**
 * Gemini's provider: a step WITH tools runs live on this computer's agy;
 * judges, namers, a conversation carrying media, SENKA_AGY_LIVE=0 and a step on
 * the team's hub (cli-provider agyRunsOnHub) stay the one-process-per-step call
 * they were, through `step`. shortcut: on the hub every step is a fresh agy; live there when it is measured to matter.
 */
export function withAgyLive(step: Provider, rebuild: (t: Tuning) => Provider, model: string, _effort: Effort | undefined, availability: AvailabilityService = cliAvailability): Provider {
  return {
    ...step,
    at: rebuild,
    async send(messages, tools, system, signal): Promise<Turn> {
      // A small model is refused in step.send (the no-small-models rule); it never reaches the live path.
      if (tools.length === 0 || liveText.getStore() !== undefined || !agyLiveEnabled() || isSmallModel(model) || messages.some((m) => (m.images?.length ?? 0) > 0) || agyRunsOnHub(availability)) return step.send(messages, tools, system, signal);
      return agyLiveStep(model, system, messages, tools, signal, CLI_STEP_TIMEOUT_MS, availability);
    },
  };
}
