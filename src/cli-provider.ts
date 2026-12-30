/**
 * Workers that run on the owner's SUBSCRIPTIONS, through the vendors' own CLIs.
 *
 * The owner pays for Claude and ChatGPT subscriptions and does not want work
 * billed per token through API keys (2026-09-24: "zašto bih koristio API ključ
 * kad imam subscription"). Only DeepSeek, which has no subscription, may use a
 * key; Kimi's key IS its subscription.
 *
 * WHY THE CLI IS USED AS AN ANSWER ENGINE, NOT AS AN AGENT
 *
 * Both CLIs are agents: left alone they read, write and run commands with their
 * own tools, which bypasses everything policy.ts enforces (secret patterns, the
 * worktree boundary, declared scope, irreversible-command detection) -- the
 * reason TODO -123 kept them out. So each call here:
 *
 *   - turns the CLI's own tools OFF (claude `--tools ""`, codex `--disable
 *     shell_tool`; measured 2026-09-24: no command ran, a canary file was not
 *     read);
 *   - hands it the conversation and Senka's tool list as text, and asks for a
 *     JSON answer through the CLI's structured-output option: what to say, and
 *     which of SENKA's tools to call;
 *   - returns that as an ordinary Turn. The agent loop then runs the tools
 *     through the same policy gate as every other worker.
 *
 * And it CHECKS each answer rather than trusting the flags (silent-failure
 * review, 2026-09-24): the Claude CLI reports its tool list, its billing source
 * and every tool call in `stream-json`, and Codex reports every item it ran; an
 * answer that shows a tool of its own, a key-billed session, a small model, or
 * nothing usable is refused, and the router moves on.
 *
 * One CLI process per model step: slower than an HTTP call (7-19 s measured for
 * a two-step task) and the whole conversation is re-sent each step -- the price
 * of keeping the policy gate in charge while paying nothing per token.
 *
 * Other rules, each measured:
 *   - API-key and endpoint-redirect variables are REMOVED from the child's
 *     environment: the Claude CLI prefers ANTHROPIC_API_KEY over the
 *     subscription when it is present.
 *   - The Claude CLI quietly runs a "small fast model" (Haiku) for side jobs;
 *     every Haiku slot is pointed at the main model. Measured: with the
 *     override, modelUsage lists only the requested model.
 *   - No machine context: `--setting-sources ""`, `--strict-mcp-config`,
 *     `--disable-slash-commands`, own system prompt. Without them one call
 *     loaded 117k tokens of this machine's rules and memories.
 *   - Runs in an empty scratch folder, never in the session's workDir.
 *   - Spawned as the real binary (claude.exe / node codex.js), never through a
 *     shell: `spawn(..., {shell: true})` with arguments has killed the parent
 *     here before. Output decoded as UTF-8 streams, so a č split across two
 *     chunks is not turned into two replacement characters.
 */

import { cliAvailability, type AvailabilityService, LOGIN_REFUSAL_TTL_MS } from './availability-service.ts';
import { cliUnavailableWhy, commandCandidate } from './cli-command.ts';
export { LOGIN_REFUSAL_TTL_MS } from './availability-service.ts';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lowerIfBackground } from './worker-priority.ts';
import { childScope } from './child-scope.ts';
import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ToolDefinition } from './tools.ts';
import { flatSystem, splitSystem } from './cache-boundary.ts';
import { AGY_CAPTURE_SCRIPT, AgyRefused, agyInput, classifyAgy, cleanupAgyStep, conversationIdOf, mcpTools, parseAgy } from './agy.ts';
import { fileURLToPath } from 'node:url';
import { planUsage } from './plan-usage.ts';
import { withPonytail } from './ponytail.ts';
import { claudeDelta, type DeltaBlocks, LiveDied, LiveRun, LiveStopped, LiveTimeout, findParked, liveText, keepSpare, releaseParked, sparesWanted, takeSpare, type LiveDeps } from './cli-live.ts';
import { HubChild, HubError, asChild, hubCodexLimits, hubTarget, runOnHub, startHubRun } from './hub-client.ts';
import { HUB_MEDIA_MARK, HUB_REVOKED_MARK, HUB_TURN_REVOKED, HUB_WHY_LOGIN, HUB_WHY_REVOKED } from './hub-protocol.ts';
import { LOCAL, loginWatch } from './login-watch.ts';

/**
 * A hub that refused or could not be reached, in the router's terms: a token
 * it does not know is a sign-in problem (another model takes the turn, the
 * owner is told); anything else is worth retrying.
 */
export function hubFailure(e: unknown, cli = 'claude'): ProviderFailure {
  if (e instanceof ProviderFailure) return e;
  const msg = `${cli} on the hub: ${e instanceof Error ? e.message : String(e)}`;
  // Before the sign-in case: a policy's 403 must stop the turn, not hand it on.
  // The hub sends a model it does not run with the same why (hub.ts decideRun): that is a refused
  // model, not a revoked account -- another model may take the turn (TODO -772).
  if (e instanceof HubError && e.why === HUB_WHY_REVOKED) return modelRefused(e.message) ? new ProviderFailure({ kind: 'fatal', message: msg }, msg) : revoked(e.message);
  // The hub's own CLI login is dead: a sign-in problem a person fixes on the hub, never a 15 s retry.
  if (e instanceof HubError && e.why === HUB_WHY_LOGIN) return new ProviderFailure({ kind: 'auth', reason: e.message.replace(/^the hub refused \(\d+\): /, '') }, msg);
  if (e instanceof HubError && (e.status === 401 || e.status === 403)) {
    // Named by its source: "auth failed" next to Claude read as a Claude login, measured 2026-10-26.
    const reason = e.cloudSignIn ? 'the team server refused your Senka Cloud sign-in; sign in to Senka Cloud again' : 'the hub does not know this computer\'s token (SENKA_HUB_TOKEN)';
    return new ProviderFailure({ kind: 'auth', reason }, msg);
  }
  if (e instanceof HubError && e.status === 504) return new ProviderFailure({ kind: 'transient', status: 504 }, msg);
  return new ProviderFailure({ kind: 'transient', status: e instanceof HubError && e.status >= 400 ? e.status : 503, reason: msg, retryAfterMs: 15_000 }, msg);
}

function revoked(reason: string): ProviderFailure {
  return new ProviderFailure({ kind: 'revoked', reason }, reason === '' ? HUB_TURN_REVOKED : `${HUB_TURN_REVOKED} (${reason})`);
}

/**
 * The hub ended this run because the team owner took the access away
 * (HubChild writes the mark on stderr). Checked before the step's output is
 * read at all: a revoked run's half answer or exit code must never become a
 * failure that another provider is allowed to retry.
 */
export function revokedOnHub(stderr: string): ProviderFailure | null {
  const at = stderr.lastIndexOf(HUB_REVOKED_MARK);
  if (at < 0) return null;
  return revoked(stderr.slice(at + HUB_REVOKED_MARK.length).split('\n')[0]!.trim());
}

/** The MCP server a live Claude step talks through (cli-live.ts). */
export const CLAUDE_LIVE_SCRIPT = join(fileURLToPath(new URL('.', import.meta.url)), 'claude-live-mcp.mjs');
import {
  ProviderFailure,
  isSmallModel,
  isVideo,
  modelRefused,
  type Attachment,
  type Effort,
  type Message,
  type Provider,
  type ProviderConfig,
  type RequestedTool,
  type Turn,
  type Tuning,
} from './providers.ts';

/** `kimi` is the Kimi Code CLI, run by kimi-live.ts for Kimi's tool-carrying steps; cliProvider never gets it. */
export type CliKind = 'claude' | 'codex' | 'agy' | 'kimi' | 'dsh';

/**
 * Told to the Claude CLI after Senka's own system prompt. That prompt describes
 * tools as if they were native, and the model then calls them natively -- into
 * a session that has none (measured 2026-09-24).
 */
export const CLI_TOOL_NOTE =
  'IMPORTANT: in this session you have NO native tools except StructuredOutput. Every tool named above is requested by listing it in the tool_calls field of your StructuredOutput answer; the system runs it and shows you the result on the next step. Never emit a tool_use block for any other tool.';

/**
 * Told to Codex, which reads Senka's tools as text (renderPrompt).
 *
 * Its own apply_patch cannot be switched off (`codex features list`, 0.153.4:
 * apply_patch_freeform is "removed"), so `-s read-only` is what stops it -- and
 * a model that runs into that sandbox concludes it cannot write at all.
 * Measured 2026-09-26: "filesystem je read-only, Senkini alati nisu dostupni",
 * on a turn where `edit` and `bash` were listed and had been working.
 */
export const CODEX_TOOL_NOTE =
  'IMPORTANT: your own tools (apply_patch, shell) are disabled in this session BY DESIGN, and your sandbox is read-only on purpose -- ' +
  'a rejection from them is expected and does NOT mean you cannot work. Every tool listed under TOOLS is Senka\'s, and it CAN write files ' +
  'and run commands: request it in the tool_calls field of your JSON answer (edit/write for files, bash for commands); the system runs it ' +
  'and shows you the result on the next step. Never tell the person that tools are unavailable or that the filesystem is read-only.';

/**
 * Told to the Claude CLI when Senka's tools reach it NATIVELY, over the capture
 * MCP server -- the way agy already gets them (agy.ts).
 *
 * Measured 2026-09-25 on the real CLI: given the tools only as text, the model
 * kept calling them natively into a session that had none, gave up, and the
 * turn was refused ("called plan, bash, rename_session, glob, list natively
 * twice"); asked for `read` as text it answered with its OWN tool shape
 * (`Read` + `file_path`). Given them over MCP it called `mcp__senka__read`
 * directly, the server recorded it, and the step ended with a proper answer.
 */
export const CLI_MCP_TOOL_NOTE =
  'TOOLS: your tools are Senka\'s, offered natively by the MCP server "senka" (named mcp__senka__<tool>). Call them directly, like any tool. ' +
  'Senka records each call and runs it after your turn; the result arrives in the next message -- never guess it. ' +
  'Request every tool you need now, then end the step with StructuredOutput: `text` is what you say to the person, and `tool_calls` stays empty ' +
  '(tools go through direct calls, not that field). When the task is finished, call Senka\'s `done` tool if it is offered.';

/** The MCP tool-name prefix under which the Claude CLI sees Senka's tools. */
export const SENKA_MCP_PREFIX = 'mcp__senka__';

/** How long one model step may take before it is abandoned. */
export const CLI_STEP_TIMEOUT_MS = 15 * 60_000;

export { cliUnavailableWhy } from './cli-command.ts';
export function cliCommand(kind: CliKind) { return cliAvailability.command(kind); }

/**
 * Anything in the environment that could make a CLI bill a key, or send the
 * call somewhere other than the vendor's subscription endpoint.
 */
// The GOOGLE_* names: agy can also authenticate through Application Default
// Credentials or a Cloud project (Vertex), both billed, not the AI Pro plan.
const KEY_OR_REDIRECT =
  /API_KEY|AUTH_TOKEN|ANTROPHIC|OPEN_AI|_BASE_URL$|^CLAUDE_CODE_USE_|BEDROCK|VERTEX|^AZURE_OPENAI|^GOOGLE_APPLICATION_CREDENTIALS$|^GOOGLE_CLOUD_|^GOOGLE_GENAI_|^CLOUDSDK_|^GCLOUD_/i;

export function childEnv(model: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) if (!KEY_OR_REDIRECT.test(k)) env[k] = v;
  // Every slot the Claude CLI would fill with Haiku runs the main model instead.
  env['ANTHROPIC_SMALL_FAST_MODEL'] = model;
  env['ANTHROPIC_DEFAULT_HAIKU_MODEL'] = model;
  env['CLAUDE_CODE_SUBAGENT_MODEL'] = model;
  return env;
}

/** The JSON shape every step must answer in. Input is a JSON string: strict schemas refuse free-form objects. */
export const ANSWER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'tool_calls'],
  properties: {
    text: { type: 'string' },
    tool_calls: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'input_json'],
        properties: { name: { type: 'string' }, input_json: { type: 'string' } },
      },
    },
  },
} as const;

/**
 * The conversation and the tools, as one text prompt.
 *
 * Tool calls and results are written with their ids so the model can follow
 * which result answers which call; the ids are Senka's own and never leave it.
 *
 * `seesImages`: the images travel beside this text (promptImages, in the same
 * order), so each message names which of them are its own. Without it the
 * model is told plainly that it cannot see them.
 */
export function renderPrompt(messages: readonly Message[], tools: readonly ToolDefinition[], seesImages = false): string {
  const out: string[] = [];
  let n = 0;
  const pics = (m: Message): string => {
    const k = m.images?.length ?? 0;
    if (k === 0) return '';
    if (!seesImages) return ` [${k} image(s) attached; you cannot see images on this worker]`;
    const ids = Array.from({ length: k }, () => ++n);
    return ` [attached: image ${ids.join(', image ')} -- shown to you above this conversation, in that order]`;
  };
  if (tools.length > 0) {
    out.push('TOOLS you may request. You do NOT run them -- the system runs them and shows you the result.');
    for (const t of tools) out.push(`- ${t.name}: ${t.description.replace(/\s+/g, ' ').slice(0, 600)}\n  input schema: ${JSON.stringify(t.parameters)}`);
    out.push('');
  }
  out.push('CONVERSATION SO FAR:');
  for (const m of messages) {
    if (m.role === 'user') {
      out.push(`[user]${pics(m)}\n${m.content}`);
    } else if (m.role === 'assistant') {
      out.push(`[you]\n${m.content}`);
      for (const c of m.toolCalls ?? []) out.push(`[you requested tool ${c.name} (call ${c.id})] ${JSON.stringify(c.input)}`);
    } else {
      out.push(`[tool result for call ${m.toolCallId ?? '?'}]${pics(m)}\n${m.content}`);
    }
  }
  out.push('');
  out.push(
    'Answer with the JSON object only: {"text": what you say to the person (may be empty), "tool_calls": [{"name": tool name, "input_json": the input as a JSON-encoded string}]}. ' +
      'Request tools when you need them; when the task is finished, request the `done` tool if it is offered.',
  );
  return out.join('\n');
}

/** Every image in the conversation, in the order renderPrompt numbers them. */
export function promptImages(messages: readonly Message[]): Attachment[] {
  return messages.flatMap((m) => [...(m.images ?? [])]);
}

/** Base64 characters of images one Claude request may carry (the hub's body limit is 24 MB). */
export const CLAUDE_IMAGE_BUDGET = 16 * 1024 * 1024;

/**
 * The Claude CLI's stdin: one stream-json user message, images first, then the
 * prompt. Measured 2026-09-25 against the real CLI run exactly as step() runs
 * it: the model read a pasted screenshot correctly (tools still only
 * StructuredOutput, apiKeySource "none"), and the same call without the image
 * answered "NO IMAGE". As plain text on stdin it could never see one.
 */
export function claudeStdin(prompt: string, images: readonly Attachment[]): string {
  // The hub refuses a request over 24 MB (413, to-do 665): keep the NEWEST images
  // within the budget and name each dropped one, so the numbers still match.
  let room = CLAUDE_IMAGE_BUDGET;
  const keep = images.map(() => false);
  for (let i = images.length - 1; i >= 0; i--) {
    const n = images[i]!.base64.length;
    if (n > room) continue;
    room -= n;
    keep[i] = true;
  }
  const content: unknown[] = images.map((img, i) =>
    keep[i] ? { type: 'image', source: { type: 'base64', media_type: img.mime, data: img.base64 } } : { type: 'text', text: `[image ${i + 1} left out: the request was too large to carry it]` },
  );
  content.push({ type: 'text', text: prompt });
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

/** The file extension a CLI needs to recognise an image -- or, for agy, a video -- by its name. */
export function imageExt(mime: string): string {
  return (
    {
      'image/jpeg': 'jpg',
      'image/gif': 'gif',
      'image/webp': 'webp',
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
    } as Record<string, string>
  )[mime] ?? 'png';
}

/** Map our depth onto each CLI's own vocabulary. */
export function effortArgs(kind: CliKind, effort: Effort | undefined): string[] {
  if (effort === undefined) return [];
  // `high` is the CLI's own `high`, never `xhigh`: the depth is paid again on
  // EVERY step, and xhigh measured 211-461 s per step on 2026-10-08 (session
  // c9553308: 11 steps, 55 min, no edit) while the panel said `high`.
  // `xhigh` only when asked for by name: since 2026-10-13 the frontier class
  // runs Fable at xhigh rather than max -- the same score on Artificial
  // Analysis (53 = 53) for 37% fewer output tokens (docs/PLAN-effort.md).
  if (kind === 'claude') return ['--effort', { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' }[effort]];
  // agy: the depth is PART of the model id (gemini-3.1-pro-low / -high, the
  // only two it has), and `--effort` beside such an id is refused ("conflicts
  // with --effort=medium", measured 2026-09-24). The tier picks the id, so the
  // depth goes nowhere else; the id that ran is what the route line shows.
  if (kind === 'agy') return [];
  // kimi: the depth travels as KIMI_MODEL_THINKING_EFFORT in its environment (kimi-live.ts).
  if (kind === 'kimi') return [];
  // dsh: the depth is the route's reasoningEffort in its settings (dsh-live.ts).
  if (kind === 'dsh') return [];
  return ['-c', `model_reasoning_effort="${{ low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' }[effort]}"`];
}

/**
 * The Codex CLI's arguments for one Senka step: read-only, no shell, no config
 * of its own, the prompt on stdin (-). Exported for the hub, which builds them
 * itself so a computer can never choose them.
 */
export function codexArgs(model: string, effort: Effort | undefined, schemaFile: string, imageArgs: readonly string[]): string[] {
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--ignore-rules',
    '--ignore-user-config',
    '--skip-git-repo-check',
    '-s', 'read-only',
    '--disable', 'shell_tool',
    '-m', model,
    ...effortArgs('codex', effort),
    '--output-schema', schemaFile,
    ...imageArgs,
    '-',
  ];
}

/** Why an answer was not accepted, and how the router should treat it. */
export class Refused extends Error {
  readonly kind: 'fatal' | 'rate_limit' | 'auth' | 'transient';
  constructor(kind: 'fatal' | 'rate_limit' | 'auth' | 'transient', message: string) {
    super(message);
    this.kind = kind;
  }
}

interface Parsed {
  readonly text: string;
  readonly toolCalls: readonly RequestedTool[];
  readonly usage?: { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens?: number; thinkingTokens?: number };
  readonly model?: string;
  /** Tools the model reached for natively and the CLI (or its gate) turned away. */
  readonly turnedAway?: readonly string[];
  /** Senka calls the CLI refused on its own argument check, before they ran (agy). */
  readonly rejectedArgs?: readonly string[];
  /** Media files agy was given and never opened, and those it could not (agy.ts). */
  readonly unviewed?: readonly string[];
  readonly mediaErrors?: readonly string[];
  /** Part of the model step before (cli-live.ts SAME_STEP_MS). */
  readonly sameStep?: boolean;
  /** The step's reasoning text, where the CLI shows it (cli-live.ts LiveParsed). */
  readonly thinking?: string;
}

/**
 * The media numbers (1-based, promptImages order) that arrived with the turn
 * being answered -- after the last assistant message. agy starts every step
 * fresh, so an older picture it saw before need not be reopened; a NEW one it
 * skipped means it answered about something it never looked at.
 */
export function freshMediaMissed(messages: readonly Message[], unviewed: readonly string[]): number[] {
  let before = 0;
  let lastAssistant = -1;
  messages.forEach((m, i) => {
    if (m.role === 'assistant') lastAssistant = i;
  });
  for (const [i, m] of messages.entries()) if (i <= lastAssistant) before += m.images?.length ?? 0;
  return unviewed
    .map((p) => Number(/media-(\d+)\.[a-z0-9]+$/i.exec(p)?.[1] ?? NaN))
    .filter((n) => Number.isFinite(n) && n > before);
}

/** The correction for an agy answer given without opening the new media. */
export function mediaRetryNote(missed: readonly number[], errors: readonly string[]): string {
  return (
    `\n\nSYSTEM CORRECTION: you answered without opening attached media ${missed.join(', ')}. ` +
    'Open EACH listed file with your view_file tool (AbsolutePath exactly as written above) and only then answer. ' +
    (errors.length > 0 ? `These could not be opened last time: ${errors.join('; ')} -- if one fails again, say so to the person instead of guessing. ` : '') +
    'Never describe media you have not opened.'
  );
}

/**
 * The structured answer, validated strictly, as Senka tool calls with ids of
 * our own. Anything that is not the agreed shape -- or says nothing and asks
 * for nothing -- is refused: an empty answer must never read as a finished task.
 */
export function toCalls(raw: unknown, alsoRequested = false): { text: string; toolCalls: RequestedTool[] } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Refused('fatal', 'the answer is not a JSON object');
  const a = raw as { text?: unknown; tool_calls?: unknown };
  if (typeof a.text !== 'string') throw new Refused('fatal', 'the answer has no "text" string');
  if (!Array.isArray(a.tool_calls)) throw new Refused('fatal', 'the answer has no "tool_calls" list');
  const calls: RequestedTool[] = [];
  for (const [i, c] of a.tool_calls.entries()) {
    const asked = (c as { name?: unknown } | null)?.name;
    if (typeof asked !== 'string' || asked.trim() === '') throw new Refused('fatal', `tool call ${i} has no name`);
    // The name as the CLI showed it natively (`mcp__senka__<tool>`) is the same
    // tool as the bare one: Senka's capture server is the only `senka`. Measured
    // live 2026-09-28: Claude put `mcp__senka__mcp__stvorio__list_models` in
    // tool_calls, the loop knew only `mcp__stvorio__list_models`, and the turn
    // ended "unknown tool" -- for a tool that was offered. Built-ins too
    // (`mcp__senka__read`). Stripped once: a second prefix is part of the
    // real name. A server literally named senka DOES exist (Senka's own MCP
    // server in ~/.claude.json), so a strip can be wrong: offeredNames puts
    // the prefix back where the offered tools say so.
    const name = asked.startsWith(SENKA_MCP_PREFIX) ? asked.slice(SENKA_MCP_PREFIX.length) : asked;
    if (name.trim() === '') throw new Refused('fatal', `tool call ${i} has no name`);
    const src = (c as { input_json?: unknown }).input_json;
    let input: Record<string, unknown>;
    try {
      const parsed: unknown = typeof src === 'string' && src.trim() !== '' ? JSON.parse(src) : {};
      // Reported to the model as a tool error, like the HTTP wires do.
      input = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { __parse_error: String(src) };
    } catch {
      input = { __parse_error: String(src) };
    }
    calls.push({ id: `cli-${Date.now().toString(36)}-${i}`, name, input });
  }
  // `alsoRequested`: tools were requested another way (natively, over MCP), so
  // an empty structured answer is the end of a step that asked for them.
  if (a.text.trim() === '' && calls.length === 0 && !alsoRequested) throw new Refused('fatal', 'the answer says nothing and asks for nothing');
  return { text: a.text, toolCalls: calls };
}

/**
 * Undo toCalls' prefix strip where it named no offered tool and the name as
 * asked was one: Senka's own MCP server is registered as `senka`, so its tools
 * are offered as `mcp__senka__senka_status`. Measured 2026-11-03 (session
 * 5f137499): Codex asked for exactly that, the strip turned it into
 * `senka_status`, and the stall check ended the run on 8 "unknown tool".
 */
export function offeredNames(calls: readonly RequestedTool[], offered: ReadonlySet<string>): RequestedTool[] {
  return calls.map((c) => (offered.has(c.name) || !offered.has(`${SENKA_MCP_PREFIX}${c.name}`) ? c : { ...c, name: `${SENKA_MCP_PREFIX}${c.name}` }));
}

/**
 * The calls the capture MCP server recorded, checked against the native calls
 * the CLI's own stream shows. Each `mcp__senka__*` tool_use must have its line
 * in the record, in the same order: a call the model made that Senka never
 * received would otherwise vanish, and the model would wait on a result that
 * never comes while the loop reads the turn as finished.
 *
 * In ORDER because the Claude CLI runs these tools one at a time: mcpTools
 * gives them no `readOnlyHint`. Annotating them would let calls run in
 * parallel and land out of order, and this check would then refuse them.
 */
export function recordedCalls(recorded: string, seen: readonly string[]): (RequestedTool & { readonly failed?: true })[] {
  const out: (RequestedTool & { readonly failed?: true })[] = [];
  const lines = recorded.split(/\r?\n/).filter((l) => l.trim() !== '');
  for (const [i, line] of lines.entries()) {
    let c: { name?: unknown; arguments?: unknown; failed?: unknown };
    try {
      c = JSON.parse(line) as typeof c;
    } catch {
      throw new Refused('fatal', `recorded tool call ${i} is not JSON -- refusing the answer`);
    }
    const name = typeof c.name === 'string' ? c.name : '';
    const args = c.arguments;
    const input = args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    // `failed`: the live server could not hand it to Senka (claude-live-mcp.mjs)
    // and told the model so. It still counts for the order check below.
    out.push({ id: `cli-${Date.now().toString(36)}-m${i}`, name, input, ...(c.failed === true ? { failed: true as const } : {}) });
  }
  const names = out.map((c) => c.name);
  if (names.length !== seen.length || names.some((n, i) => n !== seen[i])) {
    throw new Refused(
      'fatal',
      `Senka's tool server recorded [${names.join(', ')}] but the model called [${seen.join(', ')}] -- a call went unrecorded; refusing the answer`,
    );
  }
  return out;
}

/**
 * A tool call's identity, independent of key order: the same call asked for
 * natively and as text can carry its keys in a different order, and must
 * still be recognised as one call.
 */
function callKey(c: Pick<RequestedTool, 'name' | 'input'>): string {
  const stable = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(stable)
      : v !== null && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]))
        : v;
  return `${c.name}\u0000${JSON.stringify(stable(c.input))}`;
}

/**
 * The CLI is too old for the model it was asked to run, in the owner's terms:
 * which version, which is needed, and the one command that fixes it. Null when
 * the message is something else.
 *
 * Measured 2026-10-02 (session 48c28c4a): "API Error: 400 Claude Code 2.1.269
 * does not support this model; version 2.1.280 or newer is required". The 400
 * made it `fatal` -- no cooldown, so every next task tried Claude again and
 * died the same way, and the owner read "unavailable" with no way to act.
 */
export function outdatedCli(kind: CliKind, msg: string): string | null {
  // Anchored on the CLI's own phrase. A bare "version X or newer is required"
  // is also what Node, git or a build prints -- inside a tool's error text,
  // which reaches here too -- and must stay whatever failure it really was.
  const m = OUTDATED_CLI.exec(msg);
  if (m === null) return null;
  const fix =
    kind === 'claude'
      ? 'update it: npm i -g @anthropic-ai/claude-code@latest'
      : kind === 'codex'
        ? 'update it: npm i -g @openai/codex@latest'
        : kind === 'kimi'
          ? 'update it: npm i -g @moonshot-ai/kimi-code@latest'
          : kind === 'dsh'
            ? 'update it: npm i @deepseek-ai/dsh@latest in its folder'
            : 'reinstall it from antigravity.google/cli';
  return `the installed ${kind} CLI${m[1] !== undefined ? ` (${m[1]})` : ''} is too old for this model, which needs ${m[2]} or newer -- ${fix}`;
}

const VERSION = String.raw`\d+\.\d+\.\d+[\w.+-]*`;
const OUTDATED_CLI = new RegExp(String.raw`(?:(${VERSION})\D{0,40})?does not support this model[^\n]{0,40}?version (${VERSION}) or newer is required`, 'i');

/**
 * How long an outdated CLI rests. The owner fixes it from a terminal, like a
 * sign-in, so it is re-tried as soon as one would be -- not after the hour a
 * bad key gets.
 */
export const OUTDATED_CLI_COOLDOWN_MS = LOGIN_REFUSAL_TTL_MS;

/**
 * A login the vendor will not renew: only a person signing in again fixes it.
 * Measured 2026-11-25: "Failed to authenticate: this login reached its time
 * limit and cannot be renewed. Run `claude auth login` to sign in again" read
 * as `transient` -- a 60 s rest, then "ready" again, for 21 hours.
 */
const LOGIN_GONE = /failed to authenticate|cannot be renewed|login (?:has )?expired/i;
/** The CLI's own words for "nobody is signed in here" (classifyMessage already reads them as `auth`). */
const SIGNED_OUT = /not logged in|please (?:run )?\/?login/i;

/**
 * Names a lost login by where it lives, so the owner is sent to the machine
 * that holds it: the hub's login and this computer's are two logins.
 */
export function loginGone(e: unknown, kind: CliKind, onHub: boolean): unknown {
  // Only what a RUN of the CLI said. The gate before a run (checkedCommand) refuses in its own words and rests for its own time.
  if (!(e instanceof ProviderFailure) || e.detail.kind !== 'auth' || e.detail.reason !== undefined || e.detail.cooldownMs !== undefined) return e;
  // Expired, or signed out: both are fixed by signing in on that machine, and both are told the same way.
  const what = LOGIN_GONE.test(e.message) ? 'login expired' : SIGNED_OUT.test(e.message) ? 'is not signed in' : null;
  if (what === null) return e;
  const cli = kind === 'codex' ? 'Codex' : kind === 'claude' ? 'Claude' : kind;
  const reason = onHub ? `the hub's ${cli} ${what}; sign in to ${kind} on the hub again` : `${cli} ${what} on this computer; sign in again`;
  return new ProviderFailure({ kind: 'auth', cooldownMs: LOGIN_REFUSAL_TTL_MS, reason }, e.message);
}

/**
 * Where one step ran, in the words of the router's cooldowns (daemon.ts
 * recoveryPlace). Written by the step itself: a parked process resumes on the
 * machine it started on, whatever is chosen for new ones.
 */
interface Ran {
  /** The provider id the verdict is kept under (login-watch.ts). */
  readonly id: string;
  place: string;
  resumed?: boolean;
  /** A sign-in probe: never falls back (providers.ts Tuning.probe). */
  readonly probe: boolean | typeof LOCAL;
}

const hostOf = (hub: NonNullable<ReturnType<typeof hubTarget>>): string => new URL(hub.url).host;

/**
 * The hub a NEW Claude step starts on, or null for this computer. The hub --
 * unless its own Claude sign-in was refused at its last real call while this
 * computer has a Claude that was not (owner, 2026-11-25: Claude stays the main
 * model while the hub waits for a sign-in). Only a real answer from the hub
 * turns steps back to it, and only a probe asks it meanwhile.
 */
function claudeHub(ran: Pick<Ran, 'id' | 'probe'>, availability: AvailabilityService): ReturnType<typeof hubTarget> {
  if (ran.probe === LOCAL) return null;
  const hub = hubTarget();
  if (hub === null || ran.probe || !loginWatch.down(ran.id, hostOf(hub))) return hub;
  // This computer's own sign-in refused too: the hub is where the work is meant to run. Only for a while --
  // the person may have signed in here since, and nothing else would ever ask this computer again.
  const here = loginWatch.get(ran.id, LOCAL);
  if (here?.ok === false && Date.now() - here.checkedAt < LOGIN_REFUSAL_TTL_MS) return hub;
  return (availability.command('claude') ?? commandCandidate('claude')) === null ? hub : null;
}

/** Where a new Claude step would run now: the hub's host, or this computer -- also while the hub waits for a sign-in. */
export function claudeRunsOn(id: string, availability = cliAvailability): string {
  const hub = claudeHub({ id, probe: false }, availability);
  return hub !== null ? hostOf(hub) : LOCAL;
}

/**
 * What a failed step says about the login of the machine it ran on (login-watch.ts).
 * A refusal: the vendor's "login expired", or any unnamed sign-in failure of a CLI
 * that ran on the hub. On this computer an unnamed one may be "not installed", so
 * it is no verdict. A fault that is no sign-in problem only asks to be looked at again.
 */
function noteFailure(id: string, place: string, e: unknown): unknown {
  if (!(e instanceof ProviderFailure)) return e;
  const d = e.detail;
  if (d.kind === 'auth' && (d.reason === undefined ? place !== LOCAL : /login expired|is not signed in/.test(d.reason))) loginWatch.refused(id, place, d.reason ?? 'not signed in');
  else if (d.kind === 'transient') loginWatch.stumbled(id, place);
  return e;
}

/** Classify a failure message from structured fields first, stderr last. */
export function classifyMessage(msg: string): 'rate_limit' | 'auth' | 'fatal' | 'transient' {
  // First: "reached its time limit" must never be weighed as a usage limit.
  if (LOGIN_GONE.test(msg)) return 'auth';
  if (/usage limit|rate.?limit|too many requests|\b429\b|quota|limit reached|overloaded/i.test(msg)) return 'rate_limit';
  if (/not logged in|please (run )?\/?login|unauthori[sz]ed|\b401\b|invalid (api )?key|authentication/i.test(msg)) return 'auth';
  // Before the 400 test below: an outdated CLI arrives as a 400 too, but it is
  // a machine the owner must fix, not a request that can never succeed.
  if (OUTDATED_CLI.test(msg)) return 'auth';
  // A request the API rejected as malformed -- since Senka's tools reach the
  // Claude CLI as real tool definitions, an invalid input schema lands here.
  // Retrying it can never succeed.
  if (/unknown option|unexpected argument|unrecognized|invalid value for|error: .*--|\b400\b|invalid_request_error|input_schema/i.test(msg)) return 'fatal';
  return 'transient';
}

/**
 * Read `claude -p --output-format stream-json --verbose`.
 *
 * Refused unless: the session had no tool but the structured-output one; it
 * was billed to the subscription (`apiKeySource: "none"`, measured); every
 * tool call is that structured output; no web search or fetch ran; a model
 * list is present and has no small model; the result is not an error.
 */
export function parseClaude(
  stdout: string,
  requested: string,
  mcp?: {
    readonly recorded: string;
    readonly offered: readonly string[];
    readonly delivered?: readonly { readonly name: string; readonly input: Readonly<Record<string, unknown>> }[];
  },
): Parsed {
  // The plan-limit reading rides on every Claude stream; read before anything can refuse the run.
  planUsage.noteClaudeStream(stdout);
  // `mcp`: Senka's tools (`offered`) went over the capture MCP server, and
  // `recorded` is what it wrote down. Absent, the session may hold no tool.
  // `delivered`: the recorded calls a live run already answered (cli-live.ts).
  const viaMcp = mcp !== undefined;
  // Native calls to Senka's tools, by id, in order; and the ids the CLI turned
  // away as a name it does not have (never reached the server, ran nothing).
  const senkaById = new Map<string, string>();
  const senkaRejected = new Set<string>();
  let init: { tools?: unknown; apiKeySource?: unknown; mcp_servers?: unknown } | undefined;
  let result:
    | {
        is_error?: boolean;
        subtype?: string;
        result?: unknown;
        api_error_status?: unknown;
        structured_output?: unknown;
        usage?: Record<string, unknown>;
        modelUsage?: Record<string, unknown>;
      }
    | undefined;
  /**
   * Calls to anything but StructuredOutput, by id. A call the CLI itself turned
   * away as "No such tool available" ran nothing and is dropped; any other
   * foreign call still refuses the answer. Measured 2026-09-24: with Senka's
   * full system prompt the model reached for `list`, `bash` and `screenshot`
   * natively, the CLI answered each with that error, and the model then gave a
   * proper structured answer -- which the old rule threw away.
   */
  const foreignTools = new Map<string, string>();
  const turnedAway: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let e: {
      type?: string;
      subtype?: string;
      message?: { content?: { type?: string; name?: string; id?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }[] };
    } & Record<string, unknown>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === 'system' && e.subtype === 'init') init = e as { tools?: unknown; apiKeySource?: unknown; mcp_servers?: unknown };
    if (e.type === 'assistant') {
      for (const b of e.message?.content ?? []) {
        if (b.type !== 'tool_use' || b.name === 'StructuredOutput') continue;
        // Senka's own tool, reached natively: recorded by the capture server,
        // run by the loop. Proven against the record below, not trusted here.
        if (viaMcp && b.name?.startsWith(SENKA_MCP_PREFIX) === true) {
          const id = b.id ?? `?m${senkaById.size}`;
          if (senkaById.has(id)) throw new Refused('fatal', `claude CLI reused tool call id ${id} -- refusing its answer`);
          senkaById.set(id, b.name);
          continue;
        }
        const id = b.id ?? `?${foreignTools.size}`;
        // Two calls under one id could be cleared by one "missing tool" reply.
        if (foreignTools.has(id)) throw new Refused('fatal', `claude CLI reused tool call id ${id} -- refusing its answer`);
        foreignTools.set(id, b.name ?? '?');
      }
    }
    if (e.type === 'user') {
      for (const b of e.message?.content ?? []) {
        if (b.type !== 'tool_result' || b.is_error !== true || b.tool_use_id === undefined) continue;
        const senka = senkaById.get(b.tool_use_id);
        const name = senka ?? foreignTools.get(b.tool_use_id);
        if (name === undefined) continue;
        // The CLI's exact words for THIS call's tool, nothing looser: output
        // of a tool that did run could contain the phrase.
        const c = b.content as unknown;
        const text =
          typeof c === 'string'
            ? c
            : Array.isArray(c) && c.length === 1 && (c[0] as { type?: unknown })?.type === 'text'
              ? String((c[0] as { text?: unknown }).text)
              : null;
        if (text === `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`) {
          // A Senka-prefixed name Senka never offered (`mcp__senka__Read`): it
          // never reached the server, so it is a turned-away call -- retried
          // with a correction -- not a call that went unrecorded.
          if (senka !== undefined) senkaRejected.add(b.tool_use_id);
          else foreignTools.delete(b.tool_use_id);
          turnedAway.push(senka !== undefined ? senka.slice(SENKA_MCP_PREFIX.length) : name);
        }
      }
    }
    if (e.type === 'result') result = e as typeof result;
  }
  if (result === undefined) throw new Refused('transient', 'claude CLI printed no result');
  if (result.is_error === true) {
    const msg = `${String(result.result ?? '')} ${String(result.api_error_status ?? '')} ${result.subtype ?? ''}`;
    throw new Refused(classifyMessage(msg), `claude CLI reported an error: ${msg.trim().slice(0, 300)}`);
  }
  checkInit(init, mcp?.offered);
  if (foreignTools.size > 0) throw new Refused('fatal', `claude CLI called its own tool(s) ${[...foreignTools.values()].join(', ')} -- refusing its answer`);
  const stu = (result.usage?.['server_tool_use'] ?? {}) as Record<string, number>;
  if ((stu['web_search_requests'] ?? 0) > 0 || (stu['web_fetch_requests'] ?? 0) > 0) {
    throw new Refused('fatal', 'claude CLI searched or fetched the web on its own -- refusing its answer');
  }
  const models = Object.keys(result.modelUsage ?? {});
  if (models.length === 0) throw new Refused('fatal', 'claude CLI did not say which model answered -- cannot confirm no small model ran');
  const small = models.find((m) => isSmallModel(m));
  // The no-small-models rule, checked on what actually ran.
  if (small !== undefined) throw new Refused('fatal', `claude CLI used ${small} despite the override -- refusing its answer`);
  // A plan limit may quietly answer with another main model. Accepted -- it is
  // not small -- but REPORTED as what ran, so the downgrade shows on the
  // route line and the meter rather than hiding under the requested name.
  const ran = models.includes(requested) ? requested : models[0]!;
  const answer = result.structured_output;
  if (answer === undefined) throw new Refused('fatal', 'claude CLI returned no structured answer');
  const u = (result.usage ?? {}) as Record<string, number>;
  const thinking = Number((result.usage?.['output_tokens_details'] as Record<string, unknown> | undefined)?.['thinking_tokens'] ?? 0) || 0;
  const seen = [...senkaById].filter(([id]) => !senkaRejected.has(id)).map(([, n]) => n.slice(SENKA_MCP_PREFIX.length));
  const recordedList = mcp !== undefined ? recordedCalls(mcp.recorded, seen) : [];
  // Calls already answered live (cli-live.ts) ran in this process and are not
  // handed to the loop again -- matched by WHAT they are, one recorded line per
  // delivered call, never by a count: a line the live server marked `failed`
  // never ran, and counting it would shift every call after it. Without a
  // live run nothing was delivered and this is the recorded list as it was.
  const done = new Map<string, number>();
  for (const c of mcp?.delivered ?? []) done.set(callKey(c), (done.get(callKey(c)) ?? 0) + 1);
  const pending = recordedList.filter((c) => {
    if (c.failed === true) return false;
    const n = done.get(callKey(c)) ?? 0;
    if (n === 0) return true;
    done.set(callKey(c), n - 1);
    return false;
  });
  // One step never sees a result, so the same call twice in it is the model
  // re-asking after "Recorded", never intent: run once. Said, not silent.
  // Delivered calls are in `keys` too: a model that ran a commit live and then
  // ALSO lists it in tool_calls must not have it run a second time.
  const keys = new Set<string>((mcp?.delivered ?? []).map((c) => callKey(c)));
  const native = pending.filter((c) => !keys.has(callKey(c)) && keys.add(callKey(c)) !== undefined);
  if (native.length < pending.length) console.error(`cli-provider: dropped ${pending.length - native.length} repeated native tool call(s) in one Claude step`);
  const structured = toCalls(answer, recordedList.length > 0);
  // A call asked for BOTH ways is run once: the native (or live) one stands.
  const extra = structured.toolCalls.filter((c) => !keys.has(callKey(c)));
  if (extra.length < structured.toolCalls.length) {
    console.error(`cli-provider: dropped ${structured.toolCalls.length - extra.length} structured tool call(s) that already ran natively or live`);
  }
  return {
    text: structured.text,
    toolCalls: [...native, ...extra],
    usage: {
      inputTokens: (u['input_tokens'] ?? 0) + (u['cache_creation_input_tokens'] ?? 0) + (u['cache_read_input_tokens'] ?? 0),
      outputTokens: u['output_tokens'] ?? 0,
      cachedTokens: u['cache_read_input_tokens'] ?? 0,
      ...((u['cache_creation_input_tokens'] ?? 0) > 0 ? { cacheWriteTokens: u['cache_creation_input_tokens'] } : {}),
      ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
    },
    model: ran,
    ...(turnedAway.length > 0 ? { turnedAway } : {}),
  };
}

/** The `system/init` event of a Claude CLI stream, or undefined while none was printed. */
export function claudeInit(stdout: string): { tools?: unknown; apiKeySource?: unknown; mcp_servers?: unknown } | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes('"init"')) continue;
    try {
      const e = JSON.parse(line) as { type?: string; subtype?: string };
      if (e.type === 'system' && e.subtype === 'init') return e as { tools?: unknown; apiKeySource?: unknown; mcp_servers?: unknown };
    } catch {
      // A partial line: not the event yet.
    }
  }
  return undefined;
}

/**
 * The session a Claude CLI reported, checked: no tool of its own, Senka's tool
 * server connected and visible, billed to the subscription. Throws Refused.
 *
 * A function of its own so a LIVE run (cli-live.ts) can check it BEFORE the
 * first tool runs, not only once the process has answered: a call that ran in
 * a key-billed session has already happened.
 */
export function checkInit(init: { tools?: unknown; apiKeySource?: unknown; mcp_servers?: unknown } | undefined, offered?: readonly string[]): void {
  const viaMcp = offered !== undefined;
  if (init === undefined) throw new Refused('fatal', 'claude CLI did not report its session (no init event) -- cannot confirm tools or billing');
  const tools = Array.isArray(init.tools) ? (init.tools as unknown[]).map(String) : null;
  if (tools === null || tools.some((t) => t !== 'StructuredOutput' && !(viaMcp && t.startsWith(SENKA_MCP_PREFIX)))) {
    throw new Refused('fatal', `claude CLI session had tools of its own (${JSON.stringify(init.tools)}) -- refusing its answer`);
  }
  if (offered !== undefined) {
    // The server must have CONNECTED: without it the model had no tools at all
    // and "I could not" would pass as work. Read from the CLI's own report.
    const servers = Array.isArray(init.mcp_servers) ? (init.mcp_servers as { name?: unknown; status?: unknown }[]) : [];
    if (!servers.some((s) => s?.name === 'senka' && s.status === 'connected')) {
      throw new Refused('fatal', `Senka's tool server (MCP) did not connect in the Claude CLI (${JSON.stringify(init.mcp_servers)}) -- the model had no tools; refusing its answer`);
    }
    // Connected is not the same as the model SEEING the tools: the CLI can
    // drop a name it will not take. None of them visible is the toolless turn
    // again, and refused; some missing is said out loud in the daemon log --
    // refusing every turn over one unusable tool would cost the whole worker.
    const shown = new Set(tools.filter((t) => t.startsWith(SENKA_MCP_PREFIX)));
    const missing = offered.filter((n) => !shown.has(`${SENKA_MCP_PREFIX}${n}`));
    if (offered.length > 0 && missing.length === offered.length) {
      throw new Refused('fatal', `Senka's tool server connected but the Claude CLI showed the model none of its ${offered.length} tools -- refusing its answer`);
    }
    if (missing.length > 0) console.error(`cli-provider: the Claude CLI did not show the model ${missing.length} of Senka's tools: ${missing.join(', ')}`);
  }
  if (init.apiKeySource !== 'none') {
    throw new Refused('auth', `claude CLI billed an API key (apiKeySource ${JSON.stringify(init.apiKeySource)}), not the subscription -- refusing`);
  }
}

/**
 * Told to the Claude CLI when its previous attempt at this same step called
 * tools natively, had them turned away, and then answered with no tool_calls.
 *
 * Measured 2026-09-25: the model called `plan`, `bash` and `rename_session`
 * natively, got "No such tool available" for each, and concluded it had no
 * tools at all -- "U ovoj sesiji mi trenutno nijedan alat nije dostupan" --
 * which reached the owner as a finished turn. The tools WERE offered; only
 * the channel was wrong.
 *
 * Every CLI worker, not only Claude (2026-09-26): Codex ran into its read-only
 * sandbox with apply_patch, agy into Senka's gate with its own file tools, and
 * both gave up the same way. Each is told the channel IT has.
 */
export function cliRetryNote(names: readonly string[], kind: CliKind = 'claude'): string {
  const list = [...new Set(names)].join(', ');
  const how =
    kind === 'codex'
      ? 'Your own tools are disabled and your sandbox is read-only BY DESIGN; Senka\'s tools can write files and run commands. ' +
        'Request them in the tool_calls field of your JSON answer -- edit/write for files, bash for commands.'
      : kind === 'agy'
        ? 'Your own tools are denied BY DESIGN; Senka\'s tools can write files and run commands. ' +
          'Call them with call_mcp_tool on the MCP server "senka" -- edit/write for files, bash for commands.'
        : 'Call them as mcp__senka__<name> when they are offered that way; otherwise request them in the tool_calls field of your JSON answer.';
  return (
    `\n\nSYSTEM CORRECTION: on your previous attempt at this step you called ${list} as native tools. ` +
    'They were rejected ONLY because they are not the tools of this session -- Senka\'s tools ARE available. ' +
    `${how} ` +
    'Do not tell the person that tools are unavailable or that the filesystem is read-only.'
  );
}

/** Codex items that do not act. Anything else -- a command, a patch, a search, a type added later -- is a bypass. */
const CODEX_INERT = new Set(['agent_message', 'reasoning', 'todo_list']);

/**
 * Codex's own tools that its sandbox turned away, read from STDERR.
 *
 * Measured 2026-09-26 on codex-cli 0.153.4 with step()'s exact flags: asked to
 * write a file, the model reached for its built-in apply_patch -- which no
 * flag can switch off -- and `-s read-only` rejected it. The JSON stream shows
 * nothing of it (two agent_message items, turn.completed); the only trace is
 * one stderr line:
 *
 *   ERROR codex_core::tools::router: error=patch rejected: writing is blocked by read-only sandbox; ...
 *
 * The model then told the owner "the filesystem is read-only, Senka's tools
 * are unavailable", and the turn passed as finished. Matched on the module
 * path only, not the sentence: the wording is Codex's to change. EVERY router
 * error counts -- any of them means a call of its own did not run, and one
 * that is merely logged lets the give-up after it pass as work (silent-failure
 * review, 2026-09-26). Colour codes are stripped first, so a CLI that starts
 * colouring piped stderr cannot quietly stop the match.
 */
export function codexTurnedAway(stderr: string): string[] {
  const out: string[] = [];
  // eslint-disable-next-line no-control-regex
  for (const line of stderr.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const m = /codex_core::tools::router:\s*error=(.*)$/.exec(line);
    if (m === null) {
      // Second net: the module path is Codex's to rename, and a rename must
      // degrade to a loud generic hit, never to silence (supervisor review).
      if (/\bERROR\b.*\brejected\b/i.test(line)) {
        console.error(`cli-provider: codex stderr rejection outside the tool router, counted as a turned-away call: ${line.trim().slice(0, 300)}`);
        out.push('its own tool');
      }
      continue;
    }
    const said = m[1]!.trim();
    const hit = /^(\S+)\s+rejected\b/i.exec(said);
    if (hit === null) console.error(`cli-provider: codex tool router error, counted as a turned-away call: ${said.slice(0, 300)}`);
    out.push(hit === null ? 'its own tool' : hit[1] === 'patch' ? 'apply_patch' : hit[1]!);
  }
  return out;
}

export function parseCodex(stdout: string, stderr = ''): Parsed {
  let last: string | undefined;
  let usage: Parsed['usage'];
  const acted: string[] = [];
  const errors: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let ev: { type?: string; item?: { type?: string; text?: string }; usage?: Record<string, number>; message?: unknown; error?: { message?: unknown } };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type?.startsWith('item.') === true && ev.item?.type !== undefined && !CODEX_INERT.has(ev.item.type)) acted.push(ev.item.type);
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') last = ev.item.text;
    if (ev.type === 'turn.failed' || ev.type === 'error') errors.push(String(ev.error?.message ?? ev.message ?? ev.type));
    if (ev.type === 'turn.completed' && ev.usage !== undefined) {
      usage = {
        inputTokens: ev.usage['input_tokens'] ?? 0,
        outputTokens: ev.usage['output_tokens'] ?? 0,
        cachedTokens: ev.usage['cached_input_tokens'] ?? 0,
        ...((ev.usage['reasoning_output_tokens'] ?? 0) > 0 ? { thinkingTokens: ev.usage['reasoning_output_tokens'] } : {}),
      };
    }
  }
  // A failed turn's partial answer is not an answer.
  if (errors.length > 0) throw new Refused(classifyMessage(errors.join(' ')), `codex CLI failed: ${errors.join('; ').slice(0, 300)}`);
  // Its own tools are supposed to be off. If anything acted anyway, the answer
  // is refused: work that bypassed the policy gate is not accepted.
  if (acted.length > 0) throw new Refused('fatal', `codex CLI ran its own tool(s) (${acted.join(', ')}) despite them being disabled -- refusing its answer`);
  if (last === undefined) throw new Refused('fatal', 'codex CLI returned no answer');
  let answer: unknown;
  try {
    answer = JSON.parse(last);
  } catch {
    throw new Refused('fatal', 'codex CLI answer is not JSON');
  }
  const turnedAway = codexTurnedAway(stderr);
  return { ...toCalls(answer), ...(usage !== undefined ? { usage } : {}), ...(turnedAway.length > 0 ? { turnedAway } : {}) };
}

/**
 * Is Codex signed in with the ChatGPT subscription (not an API key)?
 *
 * `codex login status` prints "Logged in using ChatGPT" (measured). Required
 * before every Codex step: a key-mode login would bill per token no matter
 * what this file strips from the environment. The answer is remembered (see
 * availability-service.ts), so a step reads a worker-owned verdict.
 */
/**
 * A sign-in check's answer. `transient` means the check itself did not answer
 * (timed out, could not start, crashed): that says nothing about the sign-in,
 * and it is never remembered as one.
 */
type LoginVerdict = { ok: true } | { ok: false; why: string; transient?: true };

/** After a kill, how long the child gets to close before it is abandoned. */
const KILL_GRACE_MS = 2_000;

/**
 * Run a short CLI command WITHOUT blocking the event loop, and ALWAYS settle.
 *
 * Measured 2026-09-28: these checks were spawnSync with 30 s and 60 s
 * timeouts, and while one ran the whole daemon stood still -- no page, no
 * status, no other session -- which read as "Senka will not open sessions".
 *
 * Settles on the first of: 'close'; 'exit' plus a grace (a grandchild such as
 * the native codex that `node codex.js` starts can hold the pipes open, and
 * 'close' then never comes); 'error'; or the hard deadline timeoutMs + grace
 * (a taskkill that fails leaves nothing else to end it). A promise that never
 * settles would hang every step that awaits the check, with no timeout, log
 * or fallback.
 */
export function runQuiet(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; timedOut: boolean; code: number | null; error?: string }> {
  return new Promise((done) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let code: number | null = null;
    let settled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let child: ReturnType<typeof spawn>;
    let processGroup: number | undefined;
    const finish = (error?: string): void => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      // Let go of pipes a grandchild may still hold, so nothing keeps them open.
      child?.stdout?.destroy();
      child?.stderr?.destroy();
      done({ stdout, stderr, timedOut, code, ...(error === undefined ? {} : { error }) });
    };
    try {
      // In a worker request the child is tracked and (POSIX) a group leader, so a terminated
      // worker lets the parent kill the group; otherwise a hanging check outlives it.
      const scope = childScope.getStore();
      const detached = scope !== undefined && process.platform !== 'win32';
      child = spawn(cmd, [...args], { env, windowsHide: true, detached, stdio: ['ignore', 'pipe', 'pipe'] });
      if (detached) processGroup = child.pid;
      scope?.track(child);
    } catch (e) {
      done({ stdout, stderr, timedOut, code, error: String(e) });
      return;
    }
    timers.push(
      setTimeout(() => {
        timedOut = true;
        // Not killTree: this must stay independent of the step path, and a
        // sign-in check has no tree worth waiting for -- a plain async taskkill.
        if (process.platform === 'win32' && child.pid !== undefined) {
          const tk = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          tk.on('error', () => child.kill());
        } else if (processGroup !== undefined) {
          // A detached check leads its own POSIX process group. Kill the group,
          // not only its parent: CLI launchers may leave their real child alive.
          try { process.kill(-processGroup, 'SIGKILL'); }
          catch { child.kill('SIGKILL'); }
        } else {
          child.kill('SIGKILL');
        }
      }, timeoutMs),
      setTimeout(() => {
        timedOut = true;
        finish(`did not end ${KILL_GRACE_MS} ms after it was killed`);
      }, timeoutMs + KILL_GRACE_MS),
    );
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (e) => finish(e.message));
    child.on('exit', (c) => {
      code = c;
      timers.push(setTimeout(() => finish(), KILL_GRACE_MS));
    });
    child.on('close', (c) => {
      code ??= c;
      finish();
    });
  });
}

/**
 * The sign-in checks' commands and bounds. The checks themselves run in the
 * availability worker (availability-worker.ts), which reads these, so the
 * "did not answer (N s)" message and the real bound cannot drift apart. The
 * cache and "maybe signed out" hint that lived here moved to
 * availability-service.ts.
 */
export const loginChecks = {
  codexArgs: ['login', 'status'] as readonly string[],
  agyArgs: ['models'] as readonly string[],
  codexTimeoutMs: 30_000,
  agyTimeoutMs: 60_000,
};

/** A check's own failure to answer, said as such -- never as a sign-in verdict. */
function didNotAnswer(what: string, r: { timedOut: boolean; code: number | null; error?: string; stdout: string; stderr: string }, timeoutMs: number): LoginVerdict {
  const how = r.timedOut
    ? `timed out after ${timeoutMs} ms`
    : r.error !== undefined
      ? r.error
      : `exit ${String(r.code)}: ${JSON.stringify(`${r.stdout}${r.stderr}`.trim().slice(0, 120))}`;
  return { ok: false, transient: true, why: `${what} did not answer (${how}) -- not a sign-in verdict; asked again on the next step` };
}

type CheckRun = { stdout: string; stderr: string; timedOut: boolean; code: number | null; error?: string };

/** What `codex login status` said, as a verdict. Pure, so every shape is testable. */
export function codexVerdict(r: CheckRun): LoginVerdict {
  // Measured 2026-09-28: a timeout printed nothing, the empty text failed
  // the /chatgpt/ test, and "codex is not signed in (it says: "")" was
  // cached until the next restart -- GPT gone for the day over one slow start.
  if (r.timedOut || r.error !== undefined) return didNotAnswer('codex login status', r, loginChecks.codexTimeoutMs);
  const text = `${r.stdout}${r.stderr}`.trim();
  if (/chatgpt/i.test(text)) return { ok: true };
  // A crash (config error, network) is not a sign-in answer. Only a clean
  // exit, or text that is about the sign-in, is believed as one.
  if (r.code !== 0 && !/log(ged)?\s*in|api\s*key|sign/i.test(text)) return didNotAnswer('codex login status', r, loginChecks.codexTimeoutMs);
  return { ok: false, why: `codex is not signed in with ChatGPT (it says: ${JSON.stringify(text.slice(0, 120))}) -- run \`codex login\`` };
}

/** What `agy models` said, as a verdict. */
export function agyVerdict(r: CheckRun): LoginVerdict {
  // Any listed Gemini model is a signed-in answer: the ids change every few
  // weeks (3.1-pro, 3.8-flash, 4-argon), the sign-in does not. Only a line
  // that STARTS with the id counts -- an error or a header that merely
  // mentions "gemini-" somewhere is not a model list.
  if (r.stdout.split(/\r?\n/).some((line) => line.trim().startsWith('gemini-'))) return { ok: true };
  // Measured 2026-09-28: "spawnSync agy.exe ETIMEDOUT" reported as "not
  // signed in", after the daemon had stood still for the whole minute.
  if (r.timedOut || r.error !== undefined) return didNotAnswer('agy models', r, loginChecks.agyTimeoutMs);
  const said = `${r.stdout}${r.stderr}`.trim();
  // A crash (network, a profile file another agy holds) is not a sign-in answer.
  if (r.code !== 0 && !/sign|log\s*in|auth|credential|account/i.test(said)) return didNotAnswer('agy models', r, loginChecks.agyTimeoutMs);
  return {
    ok: false,
    why: `agy is not signed in with the Google AI Pro account, or lists no Gemini model (it says: ${JSON.stringify(said.slice(0, 200) || `nothing, exit ${String(r.code)}`)}) -- run \`agy\` once and sign in`,
  };
}
/** The snapshot gate is shared by codex and agy; a timeout is not a refusal. */
export async function checkedCommand(kind: CliKind, availability: AvailabilityService) {
  const snap = await availability.beforeStep(kind);
  if (snap.state === 'unavailable') throw new ProviderFailure({ kind: 'auth', cooldownMs: LOGIN_REFUSAL_TTL_MS }, snap.why);
  // Its last real answer was "not signed in" and the re-check is only slow:
  // say THAT ("run `codex login`"), not "machine busy".
  const refused = availability.refusal(snap);
  if (refused !== null) throw new ProviderFailure({ kind: 'auth', cooldownMs: LOGIN_REFUSAL_TTL_MS }, refused);
  // Claude has no sign-in check and so no billing guess to make: the only
  // question is "is it installed", and the spawn itself answers that loudly.
  // Refusing it while the worker's first check is still out would send the
  // first turns after every restart to another model for no reason.
  if (kind === 'claude') {
    const bin = availability.command(kind) ?? commandCandidate(kind);
    if (bin !== null) return bin;
  }
  if (!availability.usable(snap)) {
    const reason = 'sign-in check did not answer (machine busy) -- not a verdict';
    throw new ProviderFailure({ kind: 'transient', status: 503, reason, retryAfterMs: 15_000 }, reason);
  }
  if (snap.state === 'unknown') console.log(`cli-provider: ${kind} runs with a stale sign-in verdict from ${new Date(snap.lastDefinitive!.at).toISOString()}: ${snap.why}`);
  const bin = availability.command(kind);
  if (bin === null) throw new ProviderFailure({ kind: 'auth' }, `${kind}: ${cliUnavailableWhy(kind)}`);
  return bin;
}

/** How long a step waits for its kill to finish before it rejects anyway. */
const KILL_WAIT_MS = 2_000;

/**
 * Kill a CLI and anything it started: `node codex.js` launches a native codex
 * that a plain kill leaves running.
 *
 * Not spawnSync: its wait held the WHOLE daemon while taskkill walked the
 * tree -- the same freeze runQuiet was written to avoid. Awaited instead, for
 * at most KILL_WAIT_MS, so the step still rejects AFTER the tree is dead and
 * its scratch folder (the CLI's cwd) can be removed. Never silent: taskkill
 * that cannot start, fails, or finds nothing is said, and the parent is killed
 * directly as a fallback. Never throws -- it runs inside a timer callback.
 */
export function killTree(pid: number | undefined): Promise<void> {
  if (pid === undefined) return Promise.resolve();
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    return Promise.resolve();
  }
  return new Promise<void>((done) => {
    const fallback = (why: string): void => {
      console.error(`cli-provider: taskkill /T for ${pid} ${why} -- killing it directly; a process it started may survive`);
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
    };
    let tk: ReturnType<typeof spawn>;
    try {
      tk = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch (e) {
      fallback(`could not start (${String(e)})`);
      done();
      return;
    }
    const cap = setTimeout(() => {
      fallback(`did not finish within ${KILL_WAIT_MS} ms`);
      done();
    }, KILL_WAIT_MS);
    cap.unref?.();
    tk.once('error', (e) => {
      clearTimeout(cap);
      fallback(`could not start (${String(e)})`);
      done();
    });
    tk.once('exit', (code) => {
      clearTimeout(cap);
      // 128: no such process -- the parent already exited, and a child it
      // started (the native codex) can no longer be found through it.
      if (code === 128) console.error(`cli-provider: taskkill found no process ${pid} (already gone; a process it started may survive)`);
      else if (code !== 0) fallback(`exited ${String(code)}`);
      done();
    });
  });
}

/** The Claude CLI's arguments for one Senka process: no own tools, no machine context. Exported for the hub (hub.ts), which builds them itself. */
export function claudeArgs(model: string, effort: Effort | undefined, systemFile: string, mcpArgs: readonly string[]): string[] {
  return [
    '-p',
    '--model', model,
    ...effortArgs('claude', effort),
    '--tools', '',
    '--strict-mcp-config',
    ...mcpArgs,
    '--setting-sources', '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--system-prompt-file', systemFile,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--json-schema', JSON.stringify(ANSWER_SCHEMA),
  ];
}

/**
 * Told to the Claude CLI on a LIVE run (cli-live.ts): each call answers at
 * once, in this same process, so the model works the way Claude Code does --
 * one call, read the result, the next -- instead of guessing a whole batch.
 *
 * The whole answer goes in `done`'s report. Once `done` passes, the loop
 * returns and the parked process is disposed (agent-loop.ts, releaseParked),
 * so a StructuredOutput written after it is never read. Until 2026-10-12 this
 * note asked for exactly that: session 2916f4a2 ("Senka Copilot izveštaj")
 * handed `done` a five-line summary and wrote the report itself afterwards,
 * where it was lost -- the owner found only the plan's five steps.
 */
export const CLI_LIVE_TOOL_NOTE =
  'TOOLS: your tools are Senka\'s, offered natively by the MCP server "senka" (named mcp__senka__<tool>). Call them directly, like any tool: ' +
  'each one RUNS and returns its real result to you immediately. Work step by step -- read what you need, then act on it; do not re-read what you already have. Calls that do not depend on each other go out together in one step. ' +
  'When the task is finished, call Senka\'s `done` tool if it is offered, and put your WHOLE answer to the person in its `report` (the six points) and the proof in its `evidence` -- ' +
  'a report, analysis or plan they asked for goes there in full, never a summary of it: Senka ends this process once `done` is accepted, ' +
  'so nothing you write after that call is kept or shown. Without `done`, end with StructuredOutput: `text` is what you say to the person, ' +
  'and `tool_calls` stays empty (tools go through direct calls, not that field).';

/** Whether a Claude step with tools runs live (cli-live.ts). SENKA_CLAUDE_LIVE=0 turns it off. */
export function liveEnabled(): boolean {
  return process.env['SENKA_CLAUDE_LIVE'] !== '0';
}

/**
 * One Claude step through a LIVE process: resumes the parked run this
 * conversation continues, or starts one. Rejects with a ProviderFailure (or a
 * Stop error), exactly as step() does.
 */
async function liveStep(
  model: string,
  effort: Effort | undefined,
  system: string,
  messages: readonly Message[],
  prompt: string,
  tools: readonly ToolDefinition[],
  images: readonly Attachment[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  availability: AvailabilityService,
  /** The system prompt with its cache marker still in (cache-boundary.ts); `system` is it flattened. */
  rawSystem: string = system,
  ran: Ran = { id: 'claude', place: LOCAL, probe: false },
): Promise<Parsed> {
  const offered = tools.map((t) => t.name);
  // The process is started with the part of the instructions that is the same
  // on every message of the session, and the part chosen from THIS request --
  // memories and skills scored on its words (knowledge.ts buildContext), the
  // Obsidian map, anything appended per turn -- goes in with the prompt.
  // Otherwise every message asks for different instructions: no spare
  // (cli-live.ts) could ever be used, and, measured 2026-12-22 on the real CLI,
  // each new message wrote the whole system to the cache again (49,902 tokens
  // written, 7,417 read) instead of reading it.
  const wantSpare = sparesWanted();
  const split = splitSystem(rawSystem);
  // Ponytail goes in the stable part, so a spare started with it is still reused (ponytail.ts).
  const procSystem = withPonytail(split.stable);
  const turnPrompt = split.volatile === '' ? prompt : `${volatileContext(split.volatile)}\n\n${prompt}`;
  const toChat = liveText.getStore();
  const drive = async (run: LiveRun, first: () => Promise<string | null>): Promise<Parsed | null> => {
    run.onDelta = toChat;
    try {
      const cannot = await first();
      if (cannot !== null) {
        // Revoked while parked: the turn stops here -- a fresh step would ask the hub again.
        const stopped = revokedOnHub(run.errText);
        if (stopped !== null) throw stopped; // the catch below disposes the run
        if (classifyMessage(run.errText) === 'auth') throw new LiveDied(cannot, run.errText);
        console.error(`cli-provider: a parked Claude process could not carry on (${cannot}); starting the step fresh from the conversation`);
        await run.dispose();
        return null;
      }
      const r = await run.next(timeoutMs, signal);
      return r.parsed as Parsed;
    } catch (e) {
      await run.dispose();
      if (e instanceof LiveStopped) throw new Error('claude CLI step stopped by you');
      if (e instanceof LiveDied) {
        // Revoked: NOT "start the step fresh" -- that would run it again.
        const stopped = revokedOnHub(e.stderr);
        if (stopped !== null) throw stopped;
        // A usage limit or a lost sign-in kills the process the same way, and a
        // fresh one would only hit it again: that is the router's to decide.
        const k = classifyMessage(e.stderr);
        const tail = e.stderr.trim().slice(-300);
        if (k === 'rate_limit') throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, `claude CLI: ${e.message}: ${tail}`);
        if (k === 'auth') throw new ProviderFailure({ kind: 'auth' }, `claude CLI: ${e.message}: ${tail}`);
        console.error(`cli-provider: ${e.message}${tail !== '' ? ` (stderr: ${tail})` : ''}; starting the step fresh from the conversation`);
        return null;
      }
      if (e instanceof LiveTimeout) throw new ProviderFailure({ kind: 'transient', status: 504 }, `claude CLI step timed out after ${timeoutMs} ms`);
      if (e instanceof ProviderFailure) throw e;
      throw failureFrom('claude', e, null, '', classifyMessage);
    }
  };

  const found = findParked(messages);
  // New instructions (the supervisor's direction arrived): the parked process
  // has the old ones, so the step starts fresh with these.
  const resume = found !== null && found.run.system === system ? found : null;
  if (resume !== null) {
    // A parked process answers from where it was started -- that hub, even if another is set now -- not from where a new one would go.
    ran.place = resume.run.child instanceof HubChild ? resume.run.child.host : LOCAL;
    ran.resumed = true;
    const r = await drive(resume.run, () => resume.run.deliver(resume.answers, signal));
    if (r !== null) return r;
    ran.resumed = false;
  } else {
    // The conversation moved past a parked batch (a message arrived after its
    // results): that process can never be resumed, so it is let go now.
    await releaseParked(messages);
  }

  // On a hub (hub-client.ts) the process runs there: no CLI here to check.
  const hub = claudeHub(ran, availability);
  ran.place = hub !== null ? hostOf(hub) : LOCAL;
  const bin = hub !== null ? { cmd: `hub:${hub.url}`, pre: [] as string[] } : await checkedCommand('claude', availability);
  const deps: LiveDeps = {
    offered: new Set(offered),
    prefix: SENKA_MCP_PREFIX,
    kill: (pid, child) => (child instanceof HubChild ? child.stop() : killTree(pid)),
    checkInit: (stdout) => checkInit(claudeInit(stdout), offered),
    final: ({ stdout, stderr, code, recorded, delivered, early }) => {
      const stopped = revokedOnHub(stderr);
      if (stopped !== null) throw stopped;
      try {
        const parsed = parseClaude(stdout, model, { recorded, offered, delivered });
        // `early`: read off the result line while the process was still
        // exiting -- no exit code yet. A failed result is refused by
        // parseClaude above (`is_error`), so an error is never let through.
        if (!early && code !== 0) throw new Refused(classifyMessage(stderr), `claude CLI exited ${String(code)} after answering: ${stderr.trim().slice(-300)}`);
        return parsed as Parsed & Record<string, unknown>;
      } catch (e) {
        throw failureFrom('claude', e, code, stderr, classifyMessage);
      }
    },
    start: async ({ url, token, toolTimeoutMs }) => {
      let scratch: string;
      try {
        scratch = await mkdtemp(join(tmpdir(), 'senka-claude-'));
      } catch (e) {
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `claude CLI: could not create a scratch folder: ${String(e)}`);
      }
      const cleanup = () => removeScratch(scratch);
      const systemFile = join(scratch, 'system.md');
      const mcpFile = join(scratch, 'mcp.json');
      const callsFile = join(scratch, 'calls.jsonl');
      if (hub !== null) {
        // The hub builds the command line itself; it gets only what the step
        // needs, and its tool calls come back to `url` -- this run's server.
        try {
          await writeFile(callsFile, '', 'utf8');
          const remote = await startHubRun(hub, { mode: 'live', model, ...(effort !== undefined ? { effort } : {}), system: `${procSystem}\n\n${CLI_LIVE_TOOL_NOTE}`, tools: mcpTools(tools), toolTimeoutMs, ...(toChat !== undefined ? { stream: true } : {}) }, { url, token }, callsFile);
          return { child: asChild(remote), callsFile, cleanup };
        } catch (e) {
          await cleanup();
          throw hubFailure(e);
        }
      }
      try {
        const toolsFile = join(scratch, 'tools.json');
        await writeFile(systemFile, `${procSystem}\n\n${CLI_LIVE_TOOL_NOTE}`, 'utf8');
        await writeFile(toolsFile, JSON.stringify(mcpTools(tools)), 'utf8');
        await writeFile(callsFile, '', 'utf8');
        const env = { SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: callsFile, SENKA_AGY_READY: join(scratch, 'mcp.ready'), SENKA_LIVE_URL: url, SENKA_LIVE_TOKEN: token };
        await writeFile(mcpFile, JSON.stringify({ mcpServers: { senka: { command: process.execPath, args: [CLAUDE_LIVE_SCRIPT], env } } }), 'utf8');
      } catch (e) {
        await cleanup();
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `claude CLI: could not write the system prompt or the tool server config: ${String(e)}`);
      }
      // --include-partial-messages: each message's exact usage arrives as a
      // message_delta (cli-live.ts messageDeltaUsage), so a step that ends in
      // tool calls -- and a turn disposed after `done` -- carries its tokens.
      const args = [...claudeArgs(model, effort, systemFile, ['--mcp-config', mcpFile, '--allowedTools', 'mcp__senka']), '--include-partial-messages'];
      // The CLI's own wait on one tool call: longer than a park, so Senka --
      // never the CLI -- decides when a held call has waited too long.
      const env = { ...childEnv(model), MCP_TOOL_TIMEOUT: String(toolTimeoutMs) };
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(bin.cmd, [...bin.pre, ...args], { cwd: scratch, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
        lowerIfBackground(child);
      } catch (e) {
        await cleanup();
        const msg = `claude CLI could not start: ${String(e)}`;
        throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
      }
      child.stdin.on('error', () => undefined);
      // stdin stays open: the prompt goes in through LiveRun.feed(), so the
      // same start serves a spare process that is fed only later.
      return { child, callsFile, cleanup };
    },
  };
  /** A started, unfed process; disposed again when it cannot start. */
  const opened = async (): Promise<LiveRun> => {
    const run = new LiveRun(deps);
    run.system = system;
    try {
      await run.open();
    } catch (e) {
      await run.dispose();
      if (e instanceof ProviderFailure) throw e;
      throw new ProviderFailure({ kind: 'transient', status: 500 }, `claude CLI: the live tool channel could not start: ${String(e)}`);
    }
    return run;
  };
  const input = claudeStdin(turnPrompt, images);
  // Everything a process is started with. A spare under this key was started
  // with exactly these instructions, tools, model and effort.
  const key = wantSpare ? spareKey(bin, model, effort, procSystem, tools) : '';
  const spare = wantSpare ? takeSpare(key) : null;
  let r: Parsed | null = null;
  if (spare !== null) {
    // Started with the previous step's full instructions; a parked resume
    // compares against THIS step's (findParked above).
    spare.system = system;
    if (!spare.feed(input)) {
      console.error(`cli-provider: the spare Claude process could not take its prompt (${spare.exitNote()})`);
      await spare.dispose();
    } else if (!(await spare.initWithin(SPARE_INIT_MS, signal))) {
      // A started process reports its session within a second of its prompt
      // (0.3 s measured). One that does not is stuck; it must not hold the
      // step for the whole step limit and then hand the cold start another.
      console.error(`cli-provider: the spare Claude process did not report its session within ${SPARE_INIT_MS / 1000} s (${spare.exitNote()})`);
      await spare.dispose();
      if (signal?.aborted === true) throw new Error('claude CLI step stopped by you');
    } else {
      try {
        // drive() disposes the run itself on every way it can fail.
        r = await drive(spare, async () => null);
      } catch (e) {
        // A spare that failed BEFORE it reached the API (no init) is a process
        // problem, not an answer: the step starts cold, as it would have
        // without spares. Stop and any failure after init are the step's own.
        if (signal?.aborted === true || spare.reachedInit) throw e;
        console.error(`cli-provider: a spare Claude process failed before it reached the API (${e instanceof Error ? e.message : String(e)}; ${spare.exitNote()})`);
      }
    }
    console.log(r !== null ? 'cli-provider: Claude step answered by a spare process (no start wait)' : 'cli-provider: the spare Claude process could not answer -- this step starts cold');
  } else if (wantSpare) {
    console.log('cli-provider: no spare Claude process for this step (first one, or its instructions changed) -- starting cold');
  }
  if (r === null) {
    const run = await opened();
    if (!run.feed(input)) {
      const why = run.exitNote();
      await run.dispose();
      throw new ProviderFailure({ kind: 'transient', status: 500 }, `claude CLI ended before it took its prompt (${why})`);
    }
    r = await drive(run, async () => null);
  }
  // Ready for the next message, started now while the person reads this one.
  if (wantSpare) keepSpare(key, opened);
  // A fresh run that cannot go on has nothing to fall back to but itself.
  if (r === null) throw new ProviderFailure({ kind: 'transient', status: 500 }, 'claude CLI: the live step ended without an answer');
  return r;
}

/** How long a spare may take, once fed, to report its session before the step starts cold instead. */
const SPARE_INIT_MS = 8_000;

/**
 * The per-request part of the instructions, carried in front of the prompt
 * when the process was started with only the stable part (spares). Marked as
 * Senka's own, so it is not read as something the person wrote.
 */
function volatileContext(volatile: string): string {
  return `[Senka's instructions for this step -- part of your system instructions, chosen for this request]\n\n${volatile}\n\n[End of Senka's instructions for this step; the conversation follows]`;
}

/** The pool key for a spare (cli-live.ts): everything a Claude process is started with. */
function spareKey(bin: { cmd: string; pre: readonly string[] }, model: string, effort: Effort | undefined, system: string, tools: readonly ToolDefinition[]): string {
  return createHash('sha256').update(JSON.stringify([bin.cmd, bin.pre, model, effort ?? '', system, mcpTools(tools)])).digest('hex');
}

/**
 * Run one step. Resolves with the parsed answer or rejects with a
 * ProviderFailure, so the router treats a CLI exactly like any other vendor.
 */
async function step(
  kind: CliKind,
  model: string,
  effort: Effort | undefined,
  system: string,
  prompt: string,
  timeoutMs: number,
  images: readonly Attachment[] = [],
  signal?: AbortSignal,
  mcp: readonly ToolDefinition[] = [],
  offersTools = false,
  availability = cliAvailability,
  ran: Ran = { id: kind, place: LOCAL, probe: false },
): Promise<Parsed> {
  if (kind === 'codex' && codexRunsOnHub(availability)) {
    const hub = hubTarget()!;
    ran.place = hostOf(hub);
    return hubCodexStep(hub, model, effort, codexInput(system, offersTools, prompt), timeoutMs, images, signal);
  }
  if (kind === 'claude') {
    const hub = claudeHub(ran, availability);
    if (hub !== null) {
      ran.place = hostOf(hub);
      return hubStep(hub, model, effort, system, prompt, timeoutMs, images, signal, mcp);
    }
  }
  const bin = await checkedCommand(kind, availability);
  // Chat (cli-live.ts liveText): the answer is passed on while it is written.
  const toChat = kind === 'claude' ? liveText.getStore() : undefined;

  let scratch: string;
  try {
    scratch = await mkdtemp(join(tmpdir(), `senka-${kind}-`));
  } catch (e) {
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `${kind} CLI: could not create a scratch folder: ${String(e)}`);
  }
  try {
    let args: string[];
    // Where the capture server writes Senka's tool calls (Claude with tools only).
    let callsFile: string | undefined;
    if (kind === 'claude') {
      // The system prompt goes through a file: as an argument it broke every
      // turn once it passed Windows' 32,767-character command line
      // ("spawn ENAMETOOLONG", measured 2026-09-24).
      const systemFile = join(scratch, 'system.md');
      // Senka's tools, offered natively over the capture MCP server (the
      // server's own env block names its files, so concurrent steps never
      // share one). `--tools ""` still keeps every built-in tool off.
      const mcpArgs: string[] = [];
      try {
        // Ponytail only for a worker with tools -- not for a toolless judge or namer (ponytail.ts).
        await writeFile(systemFile, mcp.length > 0 ? `${withPonytail(system)}\n\n${CLI_MCP_TOOL_NOTE}` : `${system}\n\n${CLI_TOOL_NOTE}`, 'utf8');
        if (mcp.length > 0) {
          const toolsFile = join(scratch, 'tools.json');
          const mcpFile = join(scratch, 'mcp.json');
          callsFile = join(scratch, 'calls.jsonl');
          await writeFile(toolsFile, JSON.stringify(mcpTools(mcp)), 'utf8');
          await writeFile(callsFile, '', 'utf8');
          const env = { SENKA_AGY_TOOLS: toolsFile, SENKA_AGY_CALLS: callsFile, SENKA_AGY_READY: join(scratch, 'mcp.ready') };
          await writeFile(mcpFile, JSON.stringify({ mcpServers: { senka: { command: process.execPath, args: [AGY_CAPTURE_SCRIPT], env } } }), 'utf8');
          mcpArgs.push('--mcp-config', mcpFile, '--allowedTools', 'mcp__senka');
        }
      } catch (e) {
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `claude CLI: could not write the system prompt or the tool server config: ${String(e)}`);
      }
      args = [...claudeArgs(model, effort, systemFile, mcpArgs), ...(toChat !== undefined ? ['--include-partial-messages'] : [])];
    } else {
      const schemaFile = join(scratch, 'answer.schema.json');
      // One file per image, in the order renderPrompt numbers them. Written as
      // `--image=<file>`: the flag takes several values, and a bare `--image a`
      // would swallow the `-` that tells Codex to read the prompt from stdin.
      const imageArgs: string[] = [];
      try {
        await writeFile(schemaFile, JSON.stringify(ANSWER_SCHEMA));
        // Images can be megabytes each: written without holding the loop.
        for (const [i, img] of images.entries()) {
          const file = join(scratch, `image-${i + 1}.${imageExt(img.mime)}`);
          await writeFile(file, Buffer.from(img.base64, 'base64'));
          imageArgs.push(`--image=${file}`);
        }
      } catch (e) {
        throw new ProviderFailure({ kind: 'transient', status: 500 }, `codex CLI: could not write the answer schema or an image: ${String(e)}`);
      }
      args = codexArgs(model, effort, schemaFile, imageArgs);
    }
    // codex has no system-prompt flag: the instructions lead the prompt instead.
    const input = kind === 'codex' ? codexInput(system, offersTools, prompt) : claudeStdin(prompt, images);

    const { code, stdout, stderr } = await runChild(kind, bin, args, scratch, childEnv(model), input, timeoutMs, signal, undefined, toChat === undefined ? undefined : chatLines(toChat));
    try {
      let recorded: string | undefined;
      if (callsFile !== undefined) {
        try {
          recorded = await readFile(callsFile, 'utf8');
        } catch (e) {
          throw new Refused('fatal', `the recorded tool calls could not be read: ${String(e)}`);
        }
      }
      const parsed =
        kind === 'claude'
          ? parseClaude(stdout, model, recorded !== undefined ? { recorded, offered: mcp.map((t) => t.name) } : undefined)
          : parseCodex(stdout, stderr);
      if (code !== 0) throw new Refused(classifyMessage(stderr), `${kind} CLI exited ${String(code)} after answering: ${stderr.trim().slice(-300)}`);
      return parsed;
    } catch (e) {
      throw failureFrom(kind, e, code, stderr, classifyMessage);
    }
  } finally {
    await removeScratch(scratch);
  }
}

/**
 * One Claude step without a live channel, run on the hub (hub-client.ts):
 * the same instructions, tool note and parsing as a local step, so the
 * router cannot tell the two apart except by speed.
 */
async function hubStep(
  hub: NonNullable<ReturnType<typeof hubTarget>>,
  model: string,
  effort: Effort | undefined,
  system: string,
  prompt: string,
  timeoutMs: number,
  images: readonly Attachment[],
  signal: AbortSignal | undefined,
  mcp: readonly ToolDefinition[],
): Promise<Parsed> {
  const withTools = mcp.length > 0;
  const toChat = liveText.getStore();
  let r: Awaited<ReturnType<typeof runOnHub>>;
  try {
    r = await runOnHub(
      hub,
      {
        mode: withTools ? 'capture' : 'plain',
        model,
        ...(effort !== undefined ? { effort } : {}),
        system: withTools ? `${withPonytail(system)}\n\n${CLI_MCP_TOOL_NOTE}` : `${system}\n\n${CLI_TOOL_NOTE}`,
        ...(withTools ? { tools: mcpTools(mcp) } : {}),
        ...(toChat !== undefined ? { stream: true } : {}),
      },
      claudeStdin(prompt, images),
      timeoutMs,
      signal,
      'claude',
      toChat === undefined ? undefined : chatLines(toChat),
    );
  } catch (e) {
    // Stop is the person's, not the hub's: it stays a Stop.
    if (e instanceof Error && !(e instanceof HubError) && e.message.includes('stopped by you')) throw e;
    throw hubFailure(e);
  }
  const stopped = revokedOnHub(r.stderr);
  if (stopped !== null) throw stopped;
  try {
    // No recorded calls is NOT "no calls": the hub could not read them.
    if (withTools && r.recorded === undefined) throw new Refused('transient', `the hub sent back no recorded tool calls: ${r.stderr.trim().slice(-300)}`);
    const parsed = parseClaude(r.stdout, model, r.recorded !== undefined ? { recorded: r.recorded, offered: mcp.map((t) => t.name) } : undefined);
    if (r.code !== 0) throw new Refused(classifyMessage(r.stderr), `claude CLI on the hub exited ${String(r.code)} after answering: ${r.stderr.trim().slice(-300)}`);
    return parsed;
  } catch (e) {
    throw failureFrom('claude', e, r.code, r.stderr, classifyMessage);
  }
}

/** codex has no system-prompt flag: the instructions lead the prompt instead. */
function codexInput(system: string, offersTools: boolean, prompt: string): string {
  return `SYSTEM INSTRUCTIONS:\n${system}\n\n${offersTools ? `${CODEX_TOOL_NOTE}\n\n` : ''}${prompt}`;
}

/**
 * Codex runs on the hub when this computer has a hub and no usable Codex of its
 * own -- none, or one not signed in (as Claude does, but only then: a computer
 * with a working local Codex keeps using it, it costs no round trip).
 */
export function codexRunsOnHub(availability = cliAvailability): boolean {
  return hubTarget() !== null && availability.unusable('codex');
}

/** One Codex step run on the hub (hub.ts): the same prompt and parsing as a local step. */
async function hubCodexStep(
  hub: NonNullable<ReturnType<typeof hubTarget>>,
  model: string,
  effort: Effort | undefined,
  input: string,
  timeoutMs: number,
  images: readonly Attachment[],
  signal: AbortSignal | undefined,
): Promise<Parsed> {
  let r: Awaited<ReturnType<typeof runOnHub>>;
  try {
    r = await runOnHub(
      hub,
      {
        cli: 'codex',
        mode: 'plain',
        model,
        ...(effort !== undefined ? { effort } : {}),
        system: '',
        ...(images.length > 0 ? { images: images.map((i) => ({ mime: i.mime, base64: i.base64 })) } : {}),
      },
      input,
      timeoutMs,
      signal,
      'codex',
    );
  } catch (e) {
    if (e instanceof Error && !(e instanceof HubError) && e.message.includes('stopped by you')) throw e;
    throw hubFailure(e, 'codex');
  }
  const stopped = revokedOnHub(r.stderr);
  if (stopped !== null) throw stopped;
  try {
    const parsed = parseCodex(r.stdout, r.stderr);
    if (r.code !== 0) throw new Refused(classifyMessage(r.stderr), `codex CLI on the hub exited ${String(r.code)} after answering: ${r.stderr.trim().slice(-300)}`);
    return parsed;
  } catch (e) {
    throw failureFrom('codex', e, r.code, r.stderr, classifyMessage);
  }
}

/** A leftover temp folder is harmless; replacing the real result with a cleanup error is not. Said, not thrown. */
export async function removeScratch(scratch: string): Promise<void> {
  try {
    // Retried: after a timeout the tree is killed asynchronously, and a CLI
    // still dying holds its files for a moment (EBUSY on Windows).
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    console.error(`cli-provider: could not remove ${scratch} (${(e as NodeJS.ErrnoException).code ?? String(e)})`);
  }
}

/** Reads Claude's stdout as it arrives and hands each new piece of the answer to `to`. */
function chatLines(to: (text: string) => void): (chunk: string) => void {
  const blocks: DeltaBlocks = new Map();
  let partial = '';
  return (chunk) => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) {
      const text = line.includes('"stream_event"') ? claudeDelta(line, blocks) : '';
      if (text !== '') to(text);
    }
  };
}

/** Chat's sink fed from agy's stream-json: the answer's `text_delta` pieces as they arrive. */
export function agyChatLines(to: (text: string) => void): (chunk: string) => void {
  let partial = '';
  return (chunk) => {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.includes('"text_delta"')) continue;
      try {
        const s = (JSON.parse(line) as { step_update?: { step_type?: unknown; text_delta?: unknown } }).step_update;
        if (s?.step_type === 'agent_response' && typeof s.text_delta === 'string' && s.text_delta !== '') to(s.text_delta);
      } catch {
        // Not a whole JSON line: nothing to pass on.
      }
    }
  };
}

/** Spawn one CLI step, feed it `input`, and collect its output -- killing its whole tree on timeout. */
function runChild(
  kind: CliKind,
  bin: { cmd: string; pre: readonly string[] },
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  input: string,
  timeoutMs: number,
  signal?: AbortSignal,
  /** Kept up to date with stdout as it arrives, so a caller still has it when the step is killed. */
  seen?: { stdout: string },
  onOut?: (chunk: string) => void,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    // Stop pressed before the step even started: nothing to spawn.
    if (signal?.aborted === true) {
      reject(new Error(`${kind} CLI step stopped by you before it started`));
      return;
    }
    // spawn() can throw SYNCHRONOUSLY (ENAMETOOLONG, EINVAL) -- that never
    // reaches p.on('error'), so it is caught here and put in the router's terms.
    let p: ChildProcessWithoutNullStreams;
    try {
      p = spawn(bin.cmd, [...bin.pre, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      lowerIfBackground(p);
    } catch (e) {
      const msg = `${kind} CLI could not start: ${String(e)}`;
      reject(new ProviderFailure({ kind: 'fatal', message: msg }, msg));
      return;
    }
    let out = '';
    let err = '';
    // Set the moment a timeout or Stop starts killing the tree: from then on
    // the step's verdict is THAT, never the 'close' of the process being killed
    // (which would otherwise resolve first, with no answer, and be classified
    // as a crash instead of a timeout -- measured in cli-step-async.test.ts).
    let killing = false;
    let exited = false;
    p.once('exit', () => (exited = true));
    /**
     * taskkill (or the direct kill it falls back to) returns once Windows has
     * been ASKED to end the process; the process is gone a moment later.
     * Seen in the full test suite under load (cli-step-async.test.ts, 7 times
     * by 2026-10-10): a step rejected while its CLI still answered
     * `process.kill(pid, 0)`. So the step waits for the child's own
     * exit as well -- bounded like the kill, and said when it does not come.
     */
    const exitAfterKill = (): Promise<void> =>
      exited ? Promise.resolve() : new Promise<void>((done) => {
        const cap = setTimeout(() => {
          console.error(`cli-provider: ${kind} CLI ${String(p.pid)} still running ${KILL_WAIT_MS} ms after its kill`);
          done();
        }, KILL_WAIT_MS);
        cap.unref?.();
        p.once('exit', () => { clearTimeout(cap); done(); });
      });
    const timer = setTimeout(() => {
      killing = true;
      // Rejected once the tree is dead (bounded), as before the kill went async.
      void killTree(p.pid).then(exitAfterKill).then(() =>
        reject(new ProviderFailure({ kind: 'transient', status: 504 }, `${kind} CLI step timed out after ${timeoutMs} ms`)),
      );
    }, timeoutMs);
    timer.unref?.();
    /**
     * Stop kills the whole tree, as a timeout does. Without it a stopped turn
     * left a CLI thinking -- and spending the subscription -- for minutes
     * after the panel said it had stopped. Rejected, not resolved: a killed
     * step has no answer, and the loop has already stopped waiting for one.
     */
    const onStop = (): void => {
      clearTimeout(timer);
      killing = true;
      void killTree(p.pid).then(exitAfterKill).then(() => reject(new Error(`${kind} CLI step stopped by you`)));
    };
    signal?.addEventListener('abort', onStop, { once: true });
    p.on('close', () => signal?.removeEventListener('abort', onStop));
    p.stdout.setEncoding('utf8');
    p.stderr.setEncoding('utf8');
    p.stdout.on('data', (d: string) => {
      out += d;
      if (seen !== undefined) seen.stdout = out;
      onOut?.(d);
    });
    p.stderr.on('data', (d: string) => (err += d));
    p.on('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // Not there at all is a setup problem (cool down long); anything else
      // -- too many open files, a busy system -- is worth retrying soon.
      reject(
        e.code === 'ENOENT'
          ? new ProviderFailure({ kind: 'auth' }, `${kind} CLI could not start: ${e.message}`)
          : new ProviderFailure({ kind: 'transient', status: 503 }, `${kind} CLI could not start: ${e.message}`),
      );
    });
    p.on('close', (c) => {
      clearTimeout(timer);
      if (killing) return;
      resolve({ code: c, stdout: out, stderr: err });
    });
    p.stdin.on('error', (e) => {
      // The child closed its input early; its exit code and stderr say why.
      err += `\n[stdin: ${e.message}]`;
    });
    p.stdin.end(input);
  });
}

/** Put a refusal or a crash in the router's terms. */
export function failureFrom(
  kind: CliKind,
  e: unknown,
  code: number | null,
  stderr: string,
  classify: (msg: string) => 'rate_limit' | 'auth' | 'fatal' | 'transient',
): ProviderFailure {
  if (e instanceof ProviderFailure) return e;
  // The Claude CLI reports it in its result event (the structured message).
  // Stderr is read for it only when the run died with no result: next to a
  // real refusal, a stray stderr line must never replace the real cause.
  // The original message is kept either way, so a wrong match is visible.
  const orig = e instanceof Error ? e.message : String(e);
  const diedSilent = code !== 0 && /no result|no answer|not report its session|printed no result/.test(orig);
  if (kind === 'dsh' && /insufficient balance/i.test(diedSilent ? stderr : orig)) {
    return new ProviderFailure({ kind: 'auth', reason: 'payment required' }, 'DeepSeek: insufficient account balance (HTTP 402)');
  }
  if (/\b(?:subscription|paid plan) (?:has |is )?(?:expired|inactive)|payment required|insufficient balance|\bHTTP 402\b/i.test(diedSilent ? stderr : orig)) {
    return new ProviderFailure({ kind: 'auth', reason: 'subscription expired' }, `${kind}: subscription requires renewal`);
  }
  const outdated = outdatedCli(kind, orig) ?? (diedSilent ? outdatedCli(kind, stderr) : null);
  if (outdated !== null) {
    return new ProviderFailure({ kind: 'auth', cooldownMs: OUTDATED_CLI_COOLDOWN_MS, reason: 'CLI too old' }, `${kind} CLI: ${outdated} (it said: ${orig.slice(0, 200)})`);
  }
  if (e instanceof Refused || e instanceof AgyRefused) {
    // A run that died WITHOUT a structured result: stderr is all there is,
    // and it is read before anything else -- "no result" says nothing about
    // WHY, while "usage limit" or "not logged in" on stderr does.
    if (code !== 0 && /no result|no answer|not report its session|printed no result/.test(e.message)) {
      const k = classify(stderr);
      const msg = `${kind} CLI exited ${String(code)}: ${stderr.trim().slice(-300)}`;
      if (k === 'rate_limit') return new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, msg);
      if (k === 'auth') return new ProviderFailure({ kind: 'auth' }, msg);
      if (k === 'fatal') return new ProviderFailure({ kind: 'fatal', message: msg }, msg);
      return new ProviderFailure({ kind: 'transient', status: 500 }, msg);
    }
    // A structured failure message, classified where it was read.
    if (e.kind === 'rate_limit') return new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, `${kind} CLI: ${e.message}`);
    if (e.kind === 'auth') return new ProviderFailure({ kind: 'auth' }, `${kind} CLI: ${e.message}`);
    if (e.kind === 'transient') return new ProviderFailure({ kind: 'transient', status: 500 }, `${kind} CLI: ${e.message}`);
    return new ProviderFailure({ kind: 'fatal', message: e.message }, `${kind} CLI: ${e.message}`);
  }
  return new ProviderFailure({ kind: 'fatal', message: String(e) }, `${kind} CLI: unreadable output: ${String(e)}`);
}

/**
 * The conversation for agy. Unlike renderPrompt, no tool list and no JSON
 * format: agy gets Senka's tools natively, over MCP (agy.ts explains why).
 */
export function renderAgyPrompt(system: string, messages: readonly Message[], mediaPaths: readonly string[] = []): string {
  const out: string[] = ['SYSTEM INSTRUCTIONS:', system, '', AGY_TOOL_NOTE, '', 'CONVERSATION SO FAR:'];
  // `mediaPaths` follow promptImages(messages): one file per attachment, in
  // order, user and tool turns alike. agy's stdin is text only (measured
  // 2026-10-02), so the model opens each with view_file -- the one own tool
  // the gate lets through, and only on these exact paths.
  let n = 0;
  const pics = (m: Message): string => {
    const list = m.images ?? [];
    if (list.length === 0) return '';
    const named = list.map((img) => {
      const path = mediaPaths[n];
      n += 1;
      return path === undefined ? null : `${isVideo(img.mime) ? 'video' : 'image'} ${n} at ${path}`;
    });
    if (named.some((x) => x === null)) return ` [${list.length} attachment(s) could not be given to you on this worker; you cannot see them -- say so if they matter]`;
    return ` [attached: ${named.join('; ')} -- open each with your view_file tool, AbsolutePath exactly as written, to see it before you answer]`;
  };
  for (const m of messages) {
    if (m.role === 'user') {
      out.push(`[user]${pics(m)}\n${m.content}`);
    } else if (m.role === 'assistant') {
      // pics() here too: promptImages counts every role, and a skipped one
      // would put every later "image N at <path>" on the wrong file.
      out.push(`[you]${pics(m)}\n${m.content}`);
      for (const c of m.toolCalls ?? []) out.push(`[you requested tool ${c.name} (call ${c.id})] ${JSON.stringify(c.input)}`);
    } else {
      out.push(`[tool result for call ${m.toolCallId ?? '?'}]${pics(m)}\n${m.content}`);
    }
  }
  return out.join('\n');
}

/**
 * Write each attachment into agy's scratch folder, returning the absolute,
 * long-form paths in promptImages order: the paths the prompt names and the
 * gate allows (SENKA_AGY_MEDIA). Long form because tmpdir() is often 8.3
 * (KORISN~1) and agy's permission check, measured, reports the long one.
 */
export async function writeAgyMedia(scratch: string, messages: readonly Message[]): Promise<{ paths: string[]; forms: string[][] }> {
  const paths: string[] = [];
  for (const [i, img] of promptImages(messages).entries()) {
    const file = join(scratch, `media-${i + 1}.${imageExt(img.mime)}`);
    await writeFile(file, Buffer.from(img.base64, 'base64'));
    paths.push(await realpath(file));
  }
  // Every spelling of each file the gate should accept, worked out HERE --
  // where touching the filesystem is safe -- so the hook can stay a string
  // compare. agy was measured sending the 8.3 form (C:\Users\KORISN~1\...)
  // when that is what it was shown.
  const shorts = await shortForms(paths);
  return { paths, forms: paths.map((p, i) => [...new Set([p, shorts[i] ?? p])]) };
}

/**
 * The 8.3 short form of each path (Windows), or the path itself where there
 * is none. Async: a spawnSync here would hold the daemon's loop (see the
 * availability checks above, moved off spawnSync for that reason).
 */
export function shortForms(paths: readonly string[]): Promise<string[]> {
  if (process.platform !== 'win32' || paths.length === 0) return Promise.resolve([...paths]);
  return new Promise((resolve) => {
    let out = '';
    // Verbatim: Node otherwise escapes the quotes as \" and cmd echoes garbage
    // like C:\"C:\...\" (measured) -- which would then have been listed.
    const child = spawn('cmd', ['/d', '/c', `for %I in (${paths.map((p) => `"${p}"`).join(' ')}) do @echo %~sI`], { windowsHide: true, windowsVerbatimArguments: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    // No short form is not an error: the long one is always listed.
    child.on('error', () => resolve([...paths]));
    child.on('close', () => {
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '');
      // One plain local path per input, in order -- or none trusted at all.
      const plain = lines.length === paths.length && lines.every((l) => /^[A-Za-z]:\\[^"<>|*?]*$/.test(l));
      resolve(plain ? lines : [...paths]);
    });
  });
}

export const AGY_TOOL_NOTE =
  'TOOLS: your own tools are all disabled BY DESIGN -- a denial of one is expected and does NOT mean you cannot work. ' +
  'The only tools are Senka\'s, offered by the MCP server "senka" (call them with call_mcp_tool); they can write files and run commands. ' +
  'There is no tool named mcp__senka__<name> here, whatever earlier steps show: always call_mcp_tool with ServerName "senka" and ToolName <name>. ' +
  'Senka records each request and runs it after your turn; the result arrives in the next message. Request what you need, then end your turn. ' +
  'Never state a result you have not received. When the task is finished, call Senka\'s `done` tool if it is offered.';

/**
 * The environment agy runs in: no key, and Senka's own profile.
 *
 * USERPROFILE/HOME point at Senka's agy home, so agy reads Senka's settings,
 * hook and MCP server -- never the owner's. CLOUDSDK_CONFIG points at an empty
 * folder there: Google's libraries find Application Default Credentials
 * through it (%APPDATA%\gcloud otherwise), and ADC bills a Cloud project, not
 * the AI Pro plan.
 */
export function agyEnv(model: string, home: string, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = childEnv(model, source);
  env['USERPROFILE'] = home;
  env['HOME'] = home;
  env['CLOUDSDK_CONFIG'] = join(home, 'no-gcloud');
  // agy's own update check starts a DETACHED updater whose `agy --version` gets a
  // fresh console: a Windows Terminal window that steals the owner's focus
  // (measured 2026-10-23). Senka updates agy itself, hidden: updateAgyHidden.
  // Only "true" works -- "1" was measured to be ignored.
  env['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true';
  return env;
}

let agyUpdatedAt = 0;
const AGY_UPDATE_EVERY_MS = 6 * 3_600_000;

/**
 * `agy update` as an ordinary child of a hidden one: its own children share that
 * hidden console, so no window opens (measured, 1.4.5 -> 1.4.6 beside a /usage
 * probe). At most every 6 hours, not awaited.
 */
export function updateAgyHidden(bin: { cmd: string; pre: readonly string[] }, home: string, now = Date.now(), run = runQuiet): boolean {
  if (now - agyUpdatedAt < AGY_UPDATE_EVERY_MS) return false;
  agyUpdatedAt = now;
  void run(bin.cmd, [...bin.pre, 'update'], agyEnv('gemini-3.8-flash-high', home), 300_000).then(async (r) => {
    if (r.timedOut || r.error !== undefined || r.code !== 0) {
      console.error(`agy update failed (${r.timedOut ? 'timed out' : r.error ?? `exit ${String(r.code)}`}): ${`${r.stdout}${r.stderr}`.trim().slice(-200)}`);
      return;
    }
    await removeOldAgy(bin.cmd);
  });
  return true;
}

/**
 * `agy update` renames the running exe to `agy.exe.<n>.old` (~200 MB) and only agy's
 * own updater, now off, cleared it (measured: it stayed after `agy update`).
 */
export async function removeOldAgy(exe: string): Promise<void> {
  const dir = dirname(exe);
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const n of names.filter((x) => x.startsWith(`${basename(exe)}.`) && x.endsWith('.old'))) {
    // A step still running the old exe holds it locked; it goes on the next update.
    await rm(join(dir, n), { force: true }).catch((e: unknown) => console.error(`agy: could not remove ${n} yet: ${String(e)}`));
  }
}

/**
 * What agy's `/usage` prints for the AI Pro plan (plan-usage.ts parses it);
 * null when agy is not installed. A slash command, not a model turn -- measured
 * 2026-10-11 at ~4 s with no conversation spent -- but it still runs in Senka's
 * profile with the gate prepared, as every agy start does, so an agy that one
 * day read "/usage" as a prompt would meet the same denials as a step.
 */
export async function agyUsageText(availability = cliAvailability, timeoutMs = 30_000): Promise<string | null> {
  const bin = availability.command('agy');
  if (bin === null) return null;
  const home = await availability.prepareAgy();
  // Rides on this periodic probe because agy's own updater is switched off (agyEnv).
  updateAgyHidden(bin, home);
  // The same env builder the sign-in check uses (availability-worker.ts).
  const r = await runQuiet(bin.cmd, [...bin.pre, '-p', '/usage'], agyEnv('gemini-3.8-flash-high', home), timeoutMs);
  if (r.timedOut || r.error !== undefined || r.code !== 0) {
    throw new Error(`agy /usage ${r.timedOut ? `timed out after ${timeoutMs} ms` : r.error ?? `exited ${String(r.code)}`}: ${r.stderr.trim().slice(-200)}`);
  }
  return r.stdout;
}

/**
 * Codex's own answer to `account/rateLimits/read` (plan-usage.ts parses it),
 * as JSON; null when codex is not on this machine (or runs on the hub). One
 * short `codex app-server` over stdio -- no model turn, measured 2026-10-21 at
 * ~0.8 s -- and Codex reads its own sign-in; Senka never opens auth.json.
 */
export async function codexRateLimitsText(availability: Pick<typeof cliAvailability, 'command'> = cliAvailability, timeoutMs = 20_000, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const bin = availability.command('codex');
  if (bin === null) return null;
  return new Promise((resolve, reject) => {
    let settled = false;
    let out = '';
    let err = '';
    const child = spawn(bin.cmd, [...bin.pre, 'app-server'], { env: childEnv('codex', env), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const end = (e: Error | null, value: string | null = null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void killTree(child.pid);
      if (e !== null) reject(e);
      else resolve(value);
    };
    const timer = setTimeout(() => end(new Error(`codex app-server did not answer within ${timeoutMs} ms: ${err.trim().slice(-200)}`)), timeoutMs);
    child.on('error', (e) => end(new Error(`codex app-server could not start: ${String(e)}`)));
    child.on('exit', (code) => end(new Error(`codex app-server exited ${String(code)} before answering: ${err.trim().slice(-200)}`)));
    child.stderr.on('data', (d: Buffer) => (err = (err + d.toString()).slice(-4000)));
    child.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      let i: number;
      while ((i = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, i);
        out = out.slice(i + 1);
        let m: { id?: unknown; result?: unknown; error?: { message?: unknown } };
        try {
          m = JSON.parse(line) as typeof m;
        } catch {
          continue;
        }
        if (m.id !== 2) continue;
        if (m.error !== undefined) end(new Error(`codex account/rateLimits/read refused: ${String(m.error?.message ?? JSON.stringify(m.error))}`));
        else end(null, JSON.stringify(m.result ?? null));
      }
    });
    child.stdin.on('error', () => {}); // a child that died first is reported by 'exit'
    const send = (o: object): boolean => child.stdin.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'senka', version: '0.1.0' } } });
    send({ jsonrpc: '2.0', method: 'initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read' });
  });
}

/**
 * Codex's limits where this computer's Codex steps run: the hub's sign-in when
 * they go there (a member with no Codex of their own had an empty OpenAI row
 * although Codex worked), this computer's otherwise.
 */
export async function codexUsageText(availability = cliAvailability): Promise<string | null> {
  const hub = hubTarget();
  return hub !== null && codexRunsOnHub(availability) ? hubCodexLimits(hub) : codexRateLimitsText(availability);
}

/** agy's arguments for one step. Exported for the hub (hub.ts), which builds them itself. */
export function agyArgs(model: string, effort: Effort | undefined): string[] {
  return ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', model, ...effortArgs('agy', effort), '--disable-slash-commands'];
}

/**
 * Gemini runs on the hub when this computer has a hub and no usable agy of its
 * own -- none, or one not signed in (as Codex: a working local agy stays local).
 */
export function agyRunsOnHub(availability = cliAvailability): boolean {
  return hubTarget() !== null && availability.unusable('agy');
}

/** One agy step run on the hub (hub.ts): the same prompt and the same checks as a local step. */
async function hubAgyStep(
  hub: NonNullable<ReturnType<typeof hubTarget>>,
  model: string,
  effort: Effort | undefined,
  system: string,
  messages: readonly Message[],
  tools: readonly ToolDefinition[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  note: string,
): Promise<Parsed> {
  const images = promptImages(messages);
  // Named under the hub's mark; the hub writes them in its own folder and allows exactly those (hub-protocol HUB_MEDIA_MARK).
  const media = images.map((img, i) => `${HUB_MEDIA_MARK}/media-${i + 1}.${imageExt(img.mime)}`);
  const withTools = tools.length > 0;
  const toChat = liveText.getStore();
  let r: Awaited<ReturnType<typeof runOnHub>>;
  try {
    r = await runOnHub(
      hub,
      {
        cli: 'agy',
        mode: withTools ? 'capture' : 'plain',
        model,
        ...(effort !== undefined ? { effort } : {}),
        system: '',
        ...(withTools ? { tools: mcpTools(tools) } : {}),
        ...(images.length > 0 ? { images: images.map((i) => ({ mime: i.mime, base64: i.base64 })) } : {}),
      },
      agyInput(renderAgyPrompt(system, messages, media) + note),
      timeoutMs,
      signal,
      'agy',
      toChat === undefined ? undefined : agyChatLines(toChat),
    );
  } catch (e) {
    if (e instanceof Error && !(e instanceof HubError) && e.message.includes('stopped by you')) throw e;
    throw hubFailure(e, 'agy');
  }
  const stopped = revokedOnHub(r.stderr);
  if (stopped !== null) throw stopped;
  try {
    // No recorded calls or gate log is NOT "no calls": the hub could not read them, or its tool server never started.
    if ((withTools && r.recorded === undefined) || r.gate === undefined) throw new AgyRefused('fatal', `the hub sent back no recorded tool calls or gate log: ${r.stderr.trim().slice(-300)}`);
    const parsed = parseAgy(r.stdout, r.recorded ?? '', r.gate, media);
    if (r.code !== 0) throw new AgyRefused(classifyAgy(r.stderr), `agy on the hub exited ${String(r.code)} after answering: ${r.stderr.trim().slice(-300)}`);
    return parsed;
  } catch (e) {
    throw failureFrom('agy', e, r.code, r.stderr, classifyAgy);
  }
}

/** One agy step: Senka's own agy profile, Senka's tools over MCP, the answer checked (agy.ts). */
async function stepAgy(
  model: string,
  effort: Effort | undefined,
  system: string,
  messages: readonly Message[],
  tools: readonly ToolDefinition[],
  timeoutMs: number,
  signal?: AbortSignal,
  note = '',
  availability = cliAvailability,
): Promise<Parsed> {
  if (agyRunsOnHub(availability)) return hubAgyStep(hubTarget()!, model, effort, system, messages, tools, timeoutMs, signal, note);
  let home: string;
  try {
    home = await availability.prepareAgy();
  } catch (e) {
    // No gate, no step: agy without its hook would run its own tools. Transient,
    // not fatal: the likely cause is a file another agy held open for a moment.
    throw new ProviderFailure({ kind: 'transient', status: 503, reason: 'agy gate preparation failed', retryAfterMs: 15_000 }, `agy: could not prepare Senka's agy profile, not running without its gate: ${String(e)}`);
  }
  const bin = await checkedCommand('agy', availability);
  let scratch: string;
  try {
    scratch = await mkdtemp(join(tmpdir(), 'senka-agy-'));
  } catch (e) {
    throw new ProviderFailure({ kind: 'transient', status: 500 }, `agy CLI: could not create a scratch folder: ${String(e)}`);
  }
  try {
    const toolsFile = join(scratch, 'tools.json');
    const callsFile = join(scratch, 'calls.jsonl');
    const gateLog = join(scratch, 'gate.jsonl');
    const readyFile = join(scratch, 'mcp.ready');
    try {
      await writeFile(toolsFile, JSON.stringify(mcpTools(tools)), 'utf8');
      await writeFile(callsFile, '', 'utf8');
      await writeFile(gateLog, '', 'utf8');
    } catch (e) {
      throw new ProviderFailure({ kind: 'transient', status: 500 }, `agy CLI: could not write the tool list: ${String(e)}`);
    }
    let media: string[];
    let forms: string[][];
    try {
      ({ paths: media, forms } = await writeAgyMedia(scratch, messages));
    } catch (e) {
      // Not sent without them: the prompt would name files that are not there.
      throw new ProviderFailure({ kind: 'transient', status: 500 }, `agy CLI: could not write an attached image or video: ${String(e)}`);
    }
    const env = agyEnv(model, home);
    env['SENKA_AGY_TOOLS'] = toolsFile;
    env['SENKA_AGY_CALLS'] = callsFile;
    env['SENKA_AGY_GATE_LOG'] = gateLog;
    env['SENKA_AGY_READY'] = readyFile;
    // Always set, empty when there is nothing: the gate allows no read then.
    env['SENKA_AGY_MEDIA'] = JSON.stringify(forms.flat());
    const args = agyArgs(model, effort);
    const seen = { stdout: '' };
    let ran: { code: number | null; stdout: string; stderr: string };
    try {
      const toChat = liveText.getStore();
      ran = await runChild('agy', bin, args, scratch, env, agyInput(renderAgyPrompt(system, messages, media) + note), timeoutMs, signal, seen, toChat === undefined ? undefined : agyChatLines(toChat));
    } finally {
      // agy's own copy of this conversation is never read again: removed now,
      // whatever the step's outcome -- a timeout and a Stop included, from the
      // stdout that arrived before the kill -- or it grows with every step (agy.ts).
      const leftover = await cleanupAgyStep(home, conversationIdOf(seen.stdout)).catch((e: unknown) => [String(e)]);
      if (leftover.length > 0) console.error(`agy: could not remove this step's history: ${leftover.join('; ')}`);
    }
    const { code, stdout, stderr } = ran;
    try {
      let recorded: string;
      let decisions: string;
      try {
        recorded = await readFile(callsFile, 'utf8');
        decisions = await readFile(gateLog, 'utf8');
      } catch (e) {
        throw new AgyRefused('fatal', `the recorded tool calls could not be read: ${String(e)}`);
      }
      const parsed = parseAgy(stdout, recorded, decisions, media, forms);
      // Senka's tool server must have RUN whenever tools were offered: without
      // it the model had no tools at all and "I could not" would pass as work.
      if (tools.length > 0 && !(await access(readyFile).then(() => true, () => false))) {
        throw new AgyRefused('fatal', "Senka's tool server (MCP) did not start in agy -- the model had no tools; refusing its answer");
      }
      if (code !== 0) throw new AgyRefused(classifyAgy(stderr), `agy exited ${String(code)} after answering: ${stderr.trim().slice(-300)}`);
      return parsed;
    } catch (e) {
      throw failureFrom('agy', e, code, stderr, classifyAgy);
    }
  } finally {
    await removeScratch(scratch);
  }
}

/**
 * Tools were offered, the model reached for some natively, and its answer
 * requested none -- or only `done`. A `done` straight after a denied call of its
 * own is how a give-up ends on agy, whose note says to call `done` when
 * finished: "tools are unavailable" as the report closed the task (silent-
 * failure review, 2026-09-26). It gets the one retry; its second `done` stands.
 */
function gaveUp(r: Parsed, tools: readonly ToolDefinition[]): boolean {
  const missed = (r.turnedAway?.length ?? 0) + (r.rejectedArgs?.length ?? 0);
  return tools.length > 0 && missed > 0 && r.toolCalls.every((c) => c.name === 'done');
}

/**
 * The correction for a call agy refused on its own argument check. Not the
 * "native tool" note: the model DID use Senka's channel, it only left out
 * fields agy itself requires -- told that, it can send the same call again.
 */
export function argsRetryNote(rejected: readonly string[]): string {
  return (
    `\n\nSYSTEM CORRECTION: on your previous attempt at this step agy refused your call_mcp_tool call before it ran -- ${[...new Set(rejected)].join('; ')}. ` +
    'NONE of the calls from that attempt ran, the others included. Send every call again, fixing exactly what agy named above ' +
    '(when it names toolSummary and toolAction: a short description of the call and of the action, alongside ServerName "senka", ToolName and Arguments). ' +
    'Do not tell the person that tools are unavailable.'
  );
}

function retryNote(r: Parsed, kind: CliKind): string {
  return (
    ((r.turnedAway?.length ?? 0) > 0 ? cliRetryNote(r.turnedAway!, kind) : '') +
    ((r.rejectedArgs?.length ?? 0) > 0 ? argsRetryNote(r.rejectedArgs!) : '')
  );
}

/** A Provider backed by a subscription CLI. */
export function cliProvider(cfg: ProviderConfig, kind: CliKind, model: string, effort: Effort | undefined, timeoutMs = CLI_STEP_TIMEOUT_MS, availability = cliAvailability, probe: boolean | typeof LOCAL = false): Provider {
  return {
    id: cfg.id,
    label: cfg.label,
    capabilities: cfg.capabilities,
    at: (t: Tuning) => cliProvider(cfg, kind, t.model, t.effort, timeoutMs, availability, t.probe ?? probe),
    async send(messages, tools, rawSystem, signal): Promise<Turn> {
      const ran: Ran = { id: cfg.id, place: LOCAL, probe };
      // Every CLI caches the prompt prefix itself; it needs the order kept
      // (stable first, see cache-boundary.ts) and the marker gone, nothing more.
      const system = flatSystem(rawSystem);
      if (isSmallModel(model)) {
        throw new ProviderFailure({ kind: 'fatal', message: `${model} is a small model` }, `${cfg.id}: refused to call ${model}`);
      }
      let attempt: (note: string) => Promise<Parsed>;
      /** The next uncorrected attempt runs live (set where Claude has tools). */
      let live = false;
      if (kind === 'agy') {
        attempt = (note) => stepAgy(model, effort, system, messages, tools, timeoutMs, signal, note, availability);
      } else {
        // Both CLIs see images: Claude as blocks on its stream-json stdin, Codex
        // as `--image` files. Measured 2026-09-25: Codex told "you cannot see
        // images" asked to screenshot the desktop for a picture already pasted
        // into the session; given the file with the same flags, it read it.
        const sees = kind === 'claude' || kind === 'codex';
        const images = sees ? promptImages(messages) : [];
        // Claude gets Senka's tools natively, over MCP (CLI_MCP_TOOL_NOTE), so
        // they are not listed a second time as text; Codex still reads them.
        const mcp = kind === 'claude' ? tools : [];
        const prompt = renderPrompt(messages, mcp.length > 0 ? [] : tools, sees);
        attempt = (note) => step(kind, model, effort, system, prompt + note, timeoutMs, images, signal, mcp, kind === 'codex' && tools.length > 0, availability, ran);
        // Claude with tools runs LIVE: one process across the tool calls of a
        // turn (cli-live.ts). The retry below stays a fresh process -- it
        // carries a correction the live one never saw.
        if (mcp.length > 0 && liveEnabled()) {
          const fresh = attempt;
          live = true;
          attempt = (note) => {
            if (!live || note !== '') return fresh(note);
            live = false;
            return liveStep(model, effort, system, messages, prompt, mcp, images, timeoutMs, signal, availability, rawSystem, ran);
          };
        }
      }
      const tried = attempt;
      attempt = async (note) => {
        ran.place = LOCAL;
        ran.resumed = false;
        try {
          const r = await tried(note);
          loginWatch.answered(cfg.id, ran.place);
          return r;
        } catch (e) {
          const failure = loginGone(e, kind, ran.place !== LOCAL);
          if (kind === 'claude' && failure instanceof ProviderFailure) failure.executionPlace = ran.place;
          throw noteFailure(cfg.id, ran.place, failure);
        }
      };
      let r: Parsed;
      const wasLive = live;
      try {
        r = await attempt('');
      } catch (e) {
        // The hub refused its own Claude sign-in. A refused sign-in never reached a
        // model, so the step did nothing and runs once more -- on this computer's
        // Claude. Any other failure, and a step that began working, is never repeated.
        const refusedOnHub = e instanceof ProviderFailure && e.detail.kind === 'auth' && ran.place !== LOCAL && loginWatch.down(cfg.id, ran.place);
        if (kind !== 'claude' || probe || ran.resumed || !refusedOnHub || claudeHub(ran, availability) !== null) throw e;
        console.log(`${cfg.id}: the hub's Claude sign-in was refused (${ran.place}); this step runs on this computer's Claude`);
        // The same step, the same way: it is still this step's first run, so it is live again where it was.
        live = wasLive;
        r = await attempt('');
      }
      // It wanted tools, was turned away natively, and gave up: one more try,
      // told why. Every CLI worker, not only Claude: Codex (apply_patch into
      // its read-only sandbox) and agy (its own file tools into Senka's gate)
      // gave up the same way (2026-09-26).
      // A call agy refused on its argument check is retried even beside calls
      // that went through: agy's capture server only RECORDS calls, Senka runs
      // them after this returns, so the discarded attempt ran nothing and the
      // retry cannot run anything twice. Not retried, the refused call would
      // simply vanish -- the model gets no result for it and never learns why.
      const missed = kind === 'agy' ? freshMediaMissed(messages, r.unviewed ?? []) : [];
      if (gaveUp(r, tools) || (kind === 'agy' && tools.length > 0 && (r.rejectedArgs?.length ?? 0) > 0) || missed.length > 0) {
        const first = r;
        r = await attempt(retryNote(first, kind) + (missed.length > 0 ? mediaRetryNote(missed, first.mediaErrors ?? []) : ''));
        const still = kind === 'agy' ? freshMediaMissed(messages, r.unviewed ?? []) : [];
        if (still.length > 0) {
          // Twice told and still not opened: the answer stands, but it is not
          // passed off as having seen them -- said where the owner reads it.
          console.error(`${cfg.id}: answered without opening attached media ${still.join(', ')} even after a correction`);
          r = { ...r, text: `${r.text}\n\n[Senka: this answer was given WITHOUT opening attached media ${still.join(', ')}${(r.mediaErrors?.length ?? 0) > 0 ? ` (could not open: ${r.mediaErrors!.join('; ')})` : ''}.]` };
        }
        // Both attempts ran; the meter counts both -- and keeps the first when
        // the second reports none, rather than dropping a run that happened.
        if (first.usage !== undefined) {
          r = {
            ...r,
            usage:
              r.usage === undefined
                ? first.usage
                : {
                    inputTokens: first.usage.inputTokens + r.usage.inputTokens,
                    outputTokens: first.usage.outputTokens + r.usage.outputTokens,
                    cachedTokens: first.usage.cachedTokens + r.usage.cachedTokens,
                    cacheWriteTokens: (first.usage.cacheWriteTokens ?? 0) + (r.usage.cacheWriteTokens ?? 0),
                    thinkingTokens: (first.usage.thinkingTokens ?? 0) + (r.usage.thinkingTokens ?? 0),
                  },
          };
        }
        // Told plainly that its tools are there, it still asked for nothing:
        // refused, never passed on as a finished turn -- "I have no tools" is
        // not work. Judged on the answer, not on whether it reached natively
        // AGAIN: a model that heeds "do not use your own tools" and gives up in
        // prose anyway is the same give-up (silent-failure review, 2026-09-26).
        // A `done` here is its considered answer and stands.
        const firstRefused = first.rejectedArgs ?? [];
        const againRefused = r.rejectedArgs ?? [];
        // Every refusal reason, from both attempts, rides on whatever is said
        // next -- a message that drops them sends debugging the wrong way.
        const reasons = [...new Set([...firstRefused, ...againRefused])].join('; ');
        const refusedNote = reasons !== '' ? `; agy refused on its argument check: ${reasons}` : '';
        if (firstRefused.length > 0) {
          console.error(`${cfg.id}: retried a step agy refused on its argument check (${firstRefused.join('; ')})`);
        }
        // Refused AGAIN and then closed with `done` (or nothing): the same
        // give-up as "tools are unavailable" -- never a finished turn
        // (silent-failure review, 2026-10-01).
        if (againRefused.length > 0 && r.toolCalls.every((c) => c.name === 'done')) {
          const msg = `${cfg.id}: agy refused the model's call twice on its own argument check (${reasons}) -- refusing its answer`;
          throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
        }
        if (r.toolCalls.length === 0 && (first.turnedAway?.length ?? 0) === 0) {
          // Retried for an argument refusal; not refused again, yet asked for nothing.
          const msg = `${cfg.id}: the model was told what agy requires and still requested no tool${refusedNote} -- refusing its answer`;
          throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
        }
        if (r.toolCalls.length === 0) {
          const list = [...new Set(first.turnedAway)].join(', ');
          const msg =
            (r.turnedAway !== undefined && r.turnedAway.length > 0
              ? `${cfg.id}: the model called ${list} natively twice and never requested a tool through its own channel`
              : `${cfg.id}: the model called ${list} natively, was told Senka's tools are available, and still requested none`) +
            `${refusedNote} -- refusing its answer`;
          throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
        }
      }
      // Refused again beside calls that did go through on the retry: those
      // carry on, and the refused one is never dropped without a trace.
      if (r.rejectedArgs !== undefined && r.rejectedArgs.length > 0 && r.toolCalls.some((c) => c.name !== 'done')) {
        console.error(`${cfg.id}: agy refused ${r.rejectedArgs.length} call(s) on its own argument check beside ${r.toolCalls.length} that ran: ${r.rejectedArgs.join('; ')}`);
      }
      // agy hands back a silent turned-away turn for the retry above; with no
      // tools offered there was none, and silence is still no answer.
      if (kind === 'agy' && r.text === '' && r.toolCalls.length === 0) {
        const msg = `${cfg.id}: the model said nothing and asked for nothing -- refusing its answer`;
        throw new ProviderFailure({ kind: 'fatal', message: msg }, msg);
      }
      const toolCalls = offeredNames(r.toolCalls, new Set(tools.map((t) => t.name)));
      return {
        text: r.text,
        toolCalls,
        stop: toolCalls.length > 0 ? 'tools' : 'end',
        model: r.model ?? model,
        ...(r.usage !== undefined ? { usage: r.usage } : {}),
        ...(r.thinking !== undefined ? { thinking: r.thinking } : {}),
        ...(r.sameStep === true ? { sameStep: true } : {}),
      };
    },
  };
}
