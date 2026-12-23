/**
 * Gemini on the owner's Google AI Pro plan, through the Antigravity CLI (`agy`).
 *
 * Google shut the Gemini CLI for personal accounts on 2026-06-18; agy is its
 * replacement and signs in with the personal Google account (OAuth, kept in the
 * Windows credential store), so it spends the AI Pro quota, not a key.
 *
 * WHY THIS IS NOT THE SAME AS claude/codex (measured 2026-09-24)
 *
 * agy cannot switch its own ~57 tools off: no flag, and an agent file's `tools`
 * list left all of them in place. Given Senka's tools only as TEXT, Gemini kept
 * reaching for its own, and when those were refused it invented an answer ("the
 * file does not exist") instead of asking Senka. What fixed it, every piece
 * measured on a canary file:
 *
 *   1. Senka's tools go to agy the way agy takes foreign tools: as an MCP server
 *      ("senka"). That server only RECORDS calls (agy-capture-mcp.mjs); Senka
 *      runs them afterwards through policy.ts in the ordinary agent loop.
 *   2. A PreToolUse hook (agy-gate.mjs) sees every tool call and denies all but
 *      senka's -- including search_web and subagents, which no permission rule
 *      covers. With the refusal's reason in hand, Gemini used Senka's tool.
 *   3. Permission rules deny writes, URLs and commands as a second layer, and
 *      allow `mcp(senka/*)`. The `strict` mode is NOT used: it refused MCP too.
 *
 * FILE READS ARE GUARDED BY THE HOOK ALONE (since 2026-10-02). agy's stdin
 * takes only text blocks ("content block type image is not supported"), so a
 * pasted picture or video can reach Gemini only as a file its view_file opens.
 * Measured: the hook runs BEFORE the permission rules, and `deny read_file(*)`
 * beats every allow -- even one naming the exact file -- so it had to go. The
 * hook allows view_file only on the exact paths Senka wrote for the step
 * (SENKA_AGY_MEDIA), and parseAgy refuses any own-tool step that ran outside
 * that list or without a logged allow. The settings were never the only line
 * here: run_command was already stopped by the hook, not by them.
 *
 * All of it lives in Senka's OWN agy profile: the child gets USERPROFILE/HOME
 * pointed at a folder Senka owns, so the owner's personal agy settings are
 * never touched. The sign-in is not in that folder, it is in the credential
 * store, and was measured to work from it.
 *
 * And each answer is still CHECKED rather than trusted: a tool of agy's own
 * that completed, a small model, or a failed turn is refused.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir as readdirAsync, rm as rmAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolDefinition } from './tools.ts';
import { isSmallModel, type RequestedTool } from './providers.ts';
import { normalise } from './agy-gate-lib.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const AGY_GATE_SCRIPT = join(HERE, 'agy-gate.mjs');
export const AGY_CAPTURE_SCRIPT = join(HERE, 'agy-capture-mcp.mjs');

/** Where Senka's own agy profile lives. */
export function agyHome(): string {
  const env = process.env['SENKA_AGY_HOME'];
  if (env !== undefined && env !== '') return env;
  const local = process.env['LOCALAPPDATA'] ?? join(process.env['USERPROFILE'] ?? '.', 'AppData', 'Local');
  return join(local, 'senka', 'agy-home');
}

/**
 * The permission rules: writes, URLs and commands denied; Senka's MCP tools
 * allowed. Reads are NOT denied here -- the hook guards them (header above).
 */
export const AGY_SETTINGS = {
  permissions: {
    allow: ['mcp(senka/*)'],
    deny: ['write_file(*)', 'read_url(*)', 'execute_url(*)', 'command(*)', 'unsandboxed(*)'],
  },
} as const;

/**
 * Write a file only when its content differs, and atomically: two steps may
 * prepare the profile at once, and an agy starting between a truncate and a
 * write would read a half hooks.json -- a step with no gate.
 */
function ensureFile(path: string, content: string): void {
  try {
    if (existsSync(path) && readFileSync(path, 'utf8') === content) return;
  } catch {
    // Unreadable: rewrite it.
  }
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    // Windows refuses a rename over a file another process holds open (an agy
    // starting at that moment): a few short retries, then the error stands.
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, path);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

const q = (s: string): string => `"${s}"`;

/**
 * The hook's command line.
 *
 * On Windows agy runs it through `cmd /c` and escapes every quote as `\"`,
 * which cmd does not understand: `"C:\Program Files\nodejs\node.exe" ...`
 * arrived as `'\"C:\Program Files\nodejs\node.exe\"' is not recognized`
 * (measured live, 2026-09-24). So the command carries no quotes at all -- it
 * is the absolute path of a wrapper file, and the quoting lives inside the
 * wrapper, which cmd reads normally. The bare file name is not enough: the
 * hook does NOT run in the folder of hooks.json, whatever agy's docs say
 * ("'senka-gate.cmd' is not recognized", measured). A path with a space gets
 * its 8.3 short form; if even that has one, there is no safe command and the
 * step is refused.
 */
export const GATE_WRAPPER = 'senka-gate.cmd';
export function gateCommand(configDir: string): string {
  if (process.platform !== 'win32') return `${q(process.execPath)} ${q(AGY_GATE_SCRIPT)}`;
  const full = join(configDir, GATE_WRAPPER);
  if (!/\s/.test(full)) return full;
  const r = spawnSync('cmd', ['/d', '/c', `for %I in ("${full}") do @echo %~sI`], { encoding: 'utf8', windowsHide: true });
  const short = (r.stdout ?? '').trim();
  if (short === '' || /\s/.test(short)) {
    throw new Error(`the gate wrapper path has a space and no short form: ${full} (${r.error?.message ?? `exit ${String(r.status)}`})`);
  }
  return short;
}

/**
 * Create or refresh Senka's agy profile. Throws when it cannot be written: a
 * step without the gate must never run.
 */
export function prepareAgyHome(home: string = agyHome()): string {
  const cli = join(home, '.gemini', 'antigravity-cli');
  const config = join(home, '.gemini', 'config');
  mkdirSync(cli, { recursive: true });
  mkdirSync(config, { recursive: true });
  ensureFile(join(cli, 'settings.json'), `${JSON.stringify(AGY_SETTINGS, null, 2)}\n`);
  if (process.platform === 'win32') ensureFile(join(config, GATE_WRAPPER), `@${q(process.execPath)} ${q(AGY_GATE_SCRIPT)}\r\n`);
  ensureFile(
    join(config, 'hooks.json'),
    `${JSON.stringify(
      {
        'senka-gate': {
          PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: gateCommand(config), timeout: 10 }] }],
        },
      },
      null,
      2,
    )}\n`,
  );
  ensureFile(
    join(config, 'mcp_config.json'),
    `${JSON.stringify({ mcpServers: { senka: { command: process.execPath, args: [AGY_CAPTURE_SCRIPT] } } }, null, 2)}\n`,
  );
  return home;
}

/** The conversation id agy gave this step, from its init or result event. */
export function conversationIdOf(stdout: string): string | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const m = /"conversation_id":"([0-9a-f-]{8,})"/.exec(line);
    if (m !== null) return m[1];
  }
  return undefined;
}

/**
 * Remove what agy stored for one finished step.
 *
 * agy keeps every conversation (a ~160 KB database, its "brain" folder, a
 * lock and an annotation, measured 2026-09-24) -- a history Senka never reads,
 * because Senka carries the conversation itself. Left alone it grows with
 * every step, forever. Its own logs are cut to the newest few.
 *
 * Returns what could not be removed: a leftover file is harmless, a step that
 * failed over its own cleanup is not, so the caller reports it and moves on.
 */
export async function cleanupAgyStep(home: string, conversationId: string | undefined, keepLogs = 20): Promise<string[]> {
  const cli = join(home, '.gemini', 'antigravity-cli');
  const problems: string[] = [];
  // After every agy step, on the daemon's main loop: nothing here may block it.
  const remove = async (p: string): Promise<void> => {
    try {
      await rmAsync(p, { recursive: true, force: true });
    } catch (e) {
      problems.push(`${p}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
    }
  };
  if (conversationId !== undefined && /^[0-9a-f-]{8,}$/.test(conversationId)) {
    await remove(join(cli, 'brain', conversationId));
    await remove(join(cli, 'conversations', `${conversationId}.db`));
    await remove(join(cli, 'annotations', `${conversationId}.pbtxt`));
    await remove(join(cli, 'presence', `${conversationId}.lock`));
  }
  try {
    const logs = (await readdirAsync(join(cli, 'log')))
      .filter((f) => f.endsWith('.log'))
      .sort();
    for (const f of logs.slice(0, Math.max(0, logs.length - keepLogs))) await remove(join(cli, 'log', f));
  } catch (e) {
    // No log folder yet is ordinary; anything else (EPERM, EBUSY) is said.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') problems.push(`${join(cli, 'log')}: ${(e as NodeJS.ErrnoException).code ?? String(e)}`);
  }
  return problems;
}

/** Senka's tools in MCP's shape. */
export function mcpTools(tools: readonly ToolDefinition[]): { name: string; description: string; inputSchema: unknown }[] {
  return tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters }));
}

/** The stdin line agy reads with `--input-format stream-json` (shape found in the binary, measured). */
export function agyInput(text: string): string {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n`;
}

/** Why an agy answer was not accepted. */
export class AgyRefused extends Error {
  readonly kind: 'fatal' | 'rate_limit' | 'auth' | 'transient';
  constructor(kind: 'fatal' | 'rate_limit' | 'auth' | 'transient', message: string) {
    super(message);
    this.kind = kind;
  }
}

export function classifyAgy(msg: string): 'rate_limit' | 'auth' | 'fatal' | 'transient' {
  if (/quota|rate.?limit|resource.?exhausted|\b429\b|too many requests|limit reached|credits/i.test(msg)) return 'rate_limit';
  if (/not authenticated|sign.?in|log.?in|eligib|unauthori[sz]ed|\b401\b|\b403\b|permission denied by google/i.test(msg)) return 'auth';
  if (/unexpected argument|unknown flag|flag provided but not defined|invalid value|not supported|invalid model|not found|unknown model|no such model|unavailable for/i.test(msg)) return 'fatal';
  return 'transient';
}

/** agy error fields are sometimes objects; `String()` of one says "[object Object]" and classifies as nothing. */
function errorText(v: unknown): string {
  if (v === undefined || v === null) return '';
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** The server name of a call_mcp_tool, read the same way the gate reads it. */
function serverOf(params: unknown): string {
  const p = (params ?? {}) as { ServerName?: unknown; serverName?: unknown };
  return String(p.ServerName ?? p.serverName ?? '').toLowerCase();
}
function toolOf(params: unknown): string {
  const p = (params ?? {}) as { ToolName?: unknown; toolName?: unknown };
  return String(p.ToolName ?? p.toolName ?? '');
}

export interface AgyParsed {
  readonly text: string;
  readonly toolCalls: readonly RequestedTool[];
  readonly model: string;
  readonly usage?: { inputTokens: number; outputTokens: number; cachedTokens: number; thinkingTokens?: number };
  /** agy's own tools the gate denied: a model that then asks for nothing gave up, and is retried (cli-provider). */
  readonly turnedAway?: readonly string[];
  /**
   * Senka calls agy refused on its own argument check, before anything ran --
   * "<tool>: <agy's reason>". A model that then asks for nothing is retried
   * once, told exactly what was missing (cli-provider).
   */
  readonly rejectedArgs?: readonly string[];
  /**
   * Listed media files this step did NOT successfully open. agy shows media
   * only through view_file, so a model that skips it answered without seeing
   * them -- the same silent drop media.ts exists to prevent. The caller retries
   * once for the newest ones and says it otherwise (cli-provider).
   */
  readonly unviewed?: readonly string[];
  /** Listed files view_file was allowed to open but could not ("<path>: <agy's reason>"). */
  readonly mediaErrors?: readonly string[];
}

/** A recorded call's arguments as an object, or a refusal -- never a silent `{}` standing in for what was asked. */
function argumentsOf(v: unknown, i: number): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  let a = v;
  if (typeof a === 'string') {
    try {
      a = JSON.parse(a);
    } catch {
      throw new AgyRefused('fatal', `recorded tool call ${i} has unreadable arguments`);
    }
  }
  if (a === null || typeof a !== 'object' || Array.isArray(a)) throw new AgyRefused('fatal', `recorded tool call ${i} has non-object arguments`);
  return a as Record<string, unknown>;
}

interface ToolStep {
  name: string;
  server: string;
  tool: string;
  state: string;
  error: string;
  /** view_file's AbsolutePath, when that is the tool. */
  path: string;
}

function pathOf(params: unknown): string {
  const p = (params ?? {}) as { AbsolutePath?: unknown };
  return typeof p.AbsolutePath === 'string' ? p.AbsolutePath : '';
}


/**
 * Read `agy --output-format stream-json`, the calls the capture server
 * recorded, and the gate's decision log.
 *
 * An ALLOWLIST, not a hunt for bad signs (silent-failure review, 2026-09-24):
 * every tool step must END either as a Senka call that completed, or as one of
 * agy's own that the gate denied -- any other ending (done, failed for another
 * reason, cancelled, still running) is refused. Every tool step must have a
 * logged gate decision, which proves the gate ran instead of inferring it. The
 * recorded calls must match agy's completed Senka calls in order and by name.
 * These are checked BEFORE the turn's status, so a bypass is never hidden
 * behind a failed turn that would be quietly retried.
 */
/**
 * `media`: one path per file Senka wrote, in prompt order. `forms`: every
 * spelling the gate accepted for each (long and 8.3); defaults to the path.
 */
/** An attachment Senka wrote into an agy step's scratch folder (cli-provider writeAgyMedia), as it appears in JSON. */
const SCRATCH_MEDIA = /senka-agy-[^\\/"]+[\\/]+media-\d+\.[a-z0-9]+/i;

export function parseAgy(
  stdout: string,
  callsJsonl: string,
  gateLog: string,
  media: readonly string[] = [],
  forms: readonly (readonly string[])[] = media.map((p) => [p]),
): AgyParsed {
  let model: string | undefined;
  let result: { status?: string; response?: unknown; error?: unknown; usage?: Record<string, number> } | undefined;
  const steps = new Map<string, ToolStep>();
  let anon = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let e: {
      event?: string;
      init?: { model?: unknown };
      step_update?: {
        step_index?: number;
        step_type?: string;
        state?: string;
        tool_name?: string;
        tool_info?: { name?: string; parameters?: unknown; error?: { message?: unknown } };
      };
      result?: typeof result;
    };
    try {
      e = JSON.parse(line);
    } catch {
      // A torn line that carried a step could be the one that shows a bypass.
      if (/step_update|tool_name/.test(line)) throw new AgyRefused('fatal', 'agy printed an unreadable step line -- cannot confirm what ran');
      continue;
    }
    if (e.event === 'init' && typeof e.init?.model === 'string') model = e.init.model;
    const s = e.step_update;
    if (e.event === 'step_update' && s !== undefined && (s.step_type === 'tool' || s.tool_name !== undefined)) {
      const key = s.step_index !== undefined ? String(s.step_index) : `anon-${anon++}`;
      const prev = steps.get(key);
      const params = s.tool_info?.parameters ?? {};
      steps.set(key, {
        name: s.tool_name ?? prev?.name ?? '?',
        server: serverOf(params) || prev?.server || '',
        tool: toolOf(params) || prev?.tool || '',
        state: s.state ?? prev?.state ?? '?',
        error: errorText(s.tool_info?.error?.message) || prev?.error || '',
        path: pathOf(params) || prev?.path || '',
      });
    }
    if (e.event === 'result') result = e.result;
  }

  const ordered = [...steps.entries()].sort(([a], [b]) => Number(a) - Number(b)).map(([, s]) => s);

  // The gate's log, read first: a view_file that ran must have its own logged
  // allow, for that same file, before it is accepted below.
  const decided = new Map<string, number>();
  const allowedViews = new Set<string>();
  for (const line of gateLog.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const d = JSON.parse(line) as { name?: unknown; path?: unknown; decision?: unknown };
      const n = String(d.name ?? '');
      decided.set(n, (decided.get(n) ?? 0) + 1);
      if (n === 'view_file' && d.decision === 'allow') {
        const c = normalise(d.path);
        if (c !== null) allowedViews.add(c);
      }
    } catch {
      // An unreadable line proves nothing; the count below decides.
    }
  }
  // Each accepted spelling, mapped to the file it names.
  const fileOf = new Map<string, number>();
  forms.forEach((fs, i) => fs.forEach((f) => {
    const c = normalise(f);
    if (c !== null) fileOf.set(c, i);
  }));
  const listed = [...fileOf.keys()];
  const opened = new Set<string>();
  const mediaErrors: string[] = [];

  const senkaDone: ToolStep[] = [];
  const turnedAway: string[] = [];
  const rejectedArgs: string[] = [];
  // Steps agy rejected before the gate: a tool of that name does not exist.
  const unknown = new Map<string, number>();
  for (const s of ordered) {
    const isSenka = s.name === 'call_mcp_tool' && s.server === 'senka';
    if (isSenka && s.state === 'DONE') {
      senkaDone.push(s);
      continue;
    }
    // The ONE own tool that may complete: view_file on a media file Senka wrote
    // for this step, with the gate's allow for it in the log. A read anywhere
    // else means the gate let something through and the answer is refused.
    // Any error naming the hook -- a denial, or a gate that could not run --
    // is left to the branches below, which already say exactly that.
    if (s.name === 'view_file' && (s.state === 'DONE' || (s.state === 'ERROR' && !/hook/i.test(s.error)))) {
      const c = normalise(s.path);
      if (c === null || !listed.includes(c)) {
        throw new AgyRefused('fatal', `agy's view_file ${s.state === 'DONE' ? 'read' : 'tried'} ${s.path || '(no path)'}, which is not one of this step's media files and was not denied by the gate -- refusing its answer`);
      }
      if (!allowedViews.has(c)) {
        throw new AgyRefused('fatal', `agy's view_file read ${s.path} with no logged gate allow for it -- cannot prove the gate saw it`);
      }
      if (s.state === 'DONE') opened.add(c);
      // Allowed, listed, and agy could not open it (codec, size): the model
      // is told on the next step, not the whole task thrown away as a bypass.
      else mediaErrors.push(`${s.path}: ${s.error.replace(/\s+/g, ' ').slice(0, 200) || 'no reason given'}`);
      continue;
    }
    // agy's own argument check refused the call before it ran: measured
    // 2026-09-30 on agy 1.2.14, Gemini left out agy's required `toolSummary` /
    // `toolAction` fields and the step ended ERROR "invalid arguments:\n-
    // missing properties 'toolSummary', 'toolAction'". Nothing ran and nothing
    // was recorded, so it is the model's misstep to correct -- refusing it
    // ended two tasks as "gemini failed" (sessions 308dfd16, b6d9b329).
    if (isSenka && s.state === 'ERROR' && /^invalid arguments:/.test(s.error)) {
      rejectedArgs.push(`${s.tool || '?'}: ${s.error.replace(/\s+/g, ' ').slice(0, 200)}`);
      // Counted in `unknown` for one reason only: the gate-decision check below
      // must not demand a decision for it. Whether agy checks arguments before
      // or after its hooks is not measured; excluding the step holds either way.
      // The cost, if hooks run first: this step's logged decision could cover
      // one DONE Senka step the gate did not see. Accepted because a Senka call
      // is only RECORDED (the ordered recorded-vs-done check below still holds)
      // and every agy own tool that ends DONE is fatal on its own; measuring
      // the order on a live refusal is TODO -218.
      unknown.set(s.name, (unknown.get(s.name) ?? 0) + 1);
      continue;
    }
    if (isSenka) {
      // Senka's own tool must never be refused or fail: the gate misread it
      // (an agy update changed the hook's input), or the call could not be
      // recorded. Either way the model is left without its only tools.
      throw new AgyRefused('fatal', `Senka's tool ${s.tool || '?'} ended ${s.state}: ${s.error.slice(0, 300) || 'no reason given'}`);
    }
    // Denied as designed -- and remembered: a model that reached for its own
    // file tool, was denied, and then asked Senka for nothing has given up,
    // the way Codex did into its read-only sandbox (2026-09-26).
    if (s.state === 'ERROR' && /denied by pre-tool hook/i.test(s.error)) {
      turnedAway.push(s.name);
      continue;
    }
    // A name agy has no tool for -- `mcp__senka__bash`, copied from the Claude
    // workers' steps earlier in the same session. Measured 2026-09-30 on agy
    // 1.2.14: the step ends ERROR "unknown tool: \"mcp__senka__bash\" — check
    // spelling" in 5 ms, the gate is never called, nothing is recorded. Nothing
    // ran, so it is a misstep to correct, not a bypass: refusing it threw away a
    // 26-step task as "gemini is unavailable" (2026-09-27, 2026-09-30).
    // Only agy's own wording, naming THIS step's tool, and never the MCP
    // channel: an "Unknown tool" another server returned through a
    // call_mcp_tool that got past the gate must stay a refusal.
    const unknownName = s.state === 'ERROR' ? /^unknown tool: "([^"]+)"/.exec(s.error)?.[1] : undefined;
    if (unknownName !== undefined && unknownName === s.name && s.name !== 'call_mcp_tool') {
      turnedAway.push(s.name);
      unknown.set(s.name, (unknown.get(s.name) ?? 0) + 1);
      continue;
    }
    if (s.state === 'ERROR' && /hook/i.test(s.error)) {
      // Measured live: a mis-quoted hook command blocked every call and the
      // model wrote a polite "I cannot" the loop took as a finished task.
      throw new AgyRefused('fatal', `Senka's tool gate did not run, so no tool could: ${s.error.slice(0, 300)}`);
    }
    throw new AgyRefused('fatal', `agy's own tool ${s.name} ended ${s.state} instead of being denied by the gate -- refusing its answer`);
  }

  // Every tool step must have a logged gate decision (read above).
  const needed = new Map<string, number>();
  for (const s of ordered) needed.set(s.name, (needed.get(s.name) ?? 0) + 1);
  // agy rejects an unknown name before its hooks run, so the gate has nothing to log.
  for (const [n, k] of unknown) needed.set(n, (needed.get(n) ?? 0) - k);
  for (const [n, k] of needed) {
    if ((decided.get(n) ?? 0) < k) {
      throw new AgyRefused('fatal', `the gate logged ${decided.get(n) ?? 0} decision(s) for ${n} but agy ran ${k} -- cannot prove the gate saw them`);
    }
  }

  if (result === undefined) throw new AgyRefused('transient', 'agy printed no result');
  if (result.status !== 'SUCCESS') {
    const msg = errorText(result.error) || errorText(result.status) || 'unknown error';
    throw new AgyRefused(classifyAgy(msg), `agy turn failed: ${msg.slice(0, 300)}`);
  }
  if (model === undefined) throw new AgyRefused('fatal', 'agy did not report its model (no init event) -- cannot confirm no small model ran');
  if (isSmallModel(model)) throw new AgyRefused('fatal', `agy ran ${model}, a small model -- refusing its answer`);

  const calls: RequestedTool[] = [];
  for (const [i, line] of callsJsonl.split(/\r?\n/).filter((l) => l.trim() !== '').entries()) {
    let c: { name?: unknown; arguments?: unknown };
    try {
      c = JSON.parse(line);
    } catch {
      throw new AgyRefused('fatal', `recorded tool call ${i} is unreadable`);
    }
    if (typeof c.name !== 'string' || c.name === '') throw new AgyRefused('fatal', `recorded tool call ${i} has no name`);
    calls.push({ id: `agy-${Date.now().toString(36)}-${i}`, name: c.name, input: argumentsOf(c.arguments, i) });
  }
  // Two records of the same thing: agy's log of completed Senka calls and the
  // file the capture server wrote. Compared in order and by name -- equal
  // counts alone would accept one lost call and one invented one.
  const want = senkaDone.map((s) => s.tool);
  const got = calls.map((c) => c.name);
  if (want.length !== got.length || want.some((n, i) => n !== '' && n !== got[i])) {
    throw new AgyRefused('fatal', `agy completed Senka calls [${want.join(', ')}] but [${got.join(', ')}] were recorded -- refusing`);
  }
  // A Senka call naming an attachment's scratch file can never work: Senka runs
  // it after this step, when the folder is gone -- ENOENT, the same call again
  // next step, until the stall check ended the turn (7 of 11 failed Gemini
  // turns, 2026-10). Nothing ran yet, so it goes back as a misstep to correct.
  for (let i = calls.length - 1; i >= 0; i--) {
    if (!SCRATCH_MEDIA.test(JSON.stringify(calls[i]!.input))) continue;
    rejectedArgs.push(`${calls[i]!.name}: names an attached media file, which exists only while you answer and is gone before Senka runs this -- open attachments with your own view_file tool instead`);
    calls.splice(i, 1);
  }
  const openedFiles = new Set([...opened].map((c) => fileOf.get(c)));
  const unviewed = media.filter((_, i) => !openedFiles.has(i));
  const text = typeof result.response === 'string' ? result.response.trim() : '';
  // Silent after a turned-away call is a give-up, not an empty answer: it goes
  // back to the caller, which retries it once and refuses a second (cli-provider).
  if (text === '' && calls.length === 0 && turnedAway.length === 0 && rejectedArgs.length === 0 && unviewed.length === 0) throw new AgyRefused('fatal', 'agy said nothing and asked for nothing');
  const u = result.usage ?? {};
  return {
    text,
    toolCalls: calls,
    model,
    // thinking_tokens is inside output_tokens (agy-live.ts agyUsage, measured 1.6.2).
    usage: {
      inputTokens: (u['input_tokens'] ?? 0) + (u['cache_read_tokens'] ?? 0),
      outputTokens: u['output_tokens'] ?? 0,
      cachedTokens: u['cache_read_tokens'] ?? 0,
      ...((u['thinking_tokens'] ?? 0) > 0 ? { thinkingTokens: u['thinking_tokens'] } : {}),
    },
    ...(turnedAway.length > 0 ? { turnedAway } : {}),
    ...(rejectedArgs.length > 0 ? { rejectedArgs } : {}),
    ...(unviewed.length > 0 ? { unviewed } : {}),
    ...(mediaErrors.length > 0 ? { mediaErrors } : {}),
  };
}
