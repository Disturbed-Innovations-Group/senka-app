/**
 * Hooks: the owner's own checks, run beside the built-in gate.
 *
 * WHAT THIS IS NOT. It is not the guard layer. `policy.ts` is, and it exists
 * precisely because the hook layer it replaced could be walked around: those
 * hooks matched one vendor's tool names, so another tool loop never reached
 * them, and three one-command escapes from `git` defeated them outright.
 *
 * Four of the owner's fifteen hooks -- broad staging, secret reads, unqueued
 * merges, unproven commits -- are already built into `policy.ts` and the proof
 * gate, where a worker cannot get past them. Rebuilding those as hooks would
 * be a downgrade.
 *
 * What was missing is EXTENSION: a way to add a check without editing this
 * repository. That is what this module is, and its whole design follows from
 * one rule.
 *
 * A HOOK MAY ONLY TIGHTEN.
 *
 * The built-in decision is made first. A hook can turn `allow` into `ask` or
 * `deny`, and `ask` into `deny`. It can never turn `deny` into anything, and
 * never `ask` into `allow`. So a hook that is broken, hostile, or simply wrong
 * can stop work from happening -- which is visible and annoying -- but cannot
 * let through something the daemon had already refused, which would be
 * invisible.
 *
 * FAILING CLOSED, deliberately, and the opposite of the owner's Claude hooks.
 * Those fail open because they sit in front of every prompt in ten sessions
 * and a crash would silence all of them for the sake of a cosmetic nag. These
 * sit in front of EFFECTS. A hook that was meant to refuse something and
 * crashed instead must not be read as consent. Every failure -- a non-zero
 * exit nobody planned, a timeout, a script that is not there -- is a refusal
 * that names itself.
 *
 * Each hook is a program, not a module: it is given JSON on stdin and answers
 * with JSON on stdout. It runs in its own process, so it cannot reach into the
 * daemon, and it is killed at its timeout rather than being trusted to finish.
 */

import { spawn } from 'node:child_process';
import { readFile, access } from 'node:fs/promises';
import { constants as FS } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import type { Decision, ToolCall } from './policy.ts';

/** What a hook is asked about. Data, never a live object. */
export interface HookRequest {
  readonly event: 'before-tool';
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly workDir: string;
  readonly sessionId: string;
  /** What the built-in gate decided. A hook may tighten this and nothing else. */
  readonly decision: 'allow' | 'ask' | 'deny';
}

/**
 * What a hook may answer.
 *
 * `reason` is required for anything but `allow`, because a refusal nobody can
 * act on is a refusal that gets worked around rather than fixed.
 */
export interface HookReply {
  readonly decision: 'allow' | 'ask' | 'deny';
  readonly reason?: string;
}

/**
 * When a hook runs.
 *
 * `before-tool` is the gate described above: it may only tighten, and it fails
 * closed. The other two only ADD CONTEXT to the worker's prompt -- the owner's
 * Claude Code SessionStart and UserPromptSubmit hooks, which carry most of
 * their working rules (scope warning, vault map, router reminders). They
 * cannot allow or refuse anything, so there is nothing for them to fail
 * closed ON: a context hook that breaks costs the turn its text, and the
 * failure is put in the prompt and on the panel by name rather than dropped.
 */
export type HookEvent = 'before-tool' | 'session-start' | 'prompt-submit';
export const CONTEXT_EVENTS: readonly HookEvent[] = ['session-start', 'prompt-submit'];

export interface HookConfig {
  /** Shown in refusals, so the person knows WHICH check stopped them. */
  readonly name: string;
  /** Absent means `before-tool`, so every hooks file written before this field keeps meaning what it meant. */
  readonly event?: HookEvent;
  /** Absolute path to the program. Relative paths are refused -- see load(). */
  readonly command: string;
  readonly args?: readonly string[];
  /** Milliseconds. A hook that has not answered by then is a refusal. */
  readonly timeoutMs?: number;
  /** Tool names this hook cares about. Absent means all of them. */
  readonly tools?: readonly string[];
}

export const DEFAULT_TIMEOUT_MS = 5000;

/** One hook's verdict, with enough context to explain itself. */
export interface HookVerdict {
  readonly hook: string;
  readonly decision: 'allow' | 'ask' | 'deny';
  readonly reason: string;
}

const RANK: Record<'allow' | 'ask' | 'deny', number> = { allow: 0, ask: 1, deny: 2 };

/**
 * Load the hook list from a JSON file.
 *
 * Absent is not an error: most machines have no hooks, and a daemon that
 * refuses to start without a file nobody wrote is a daemon nobody runs. A file
 * that EXISTS and cannot be read is a different thing entirely -- someone
 * wrote checks and they are not running -- so that throws.
 */
export async function load(path: string): Promise<readonly HookConfig[]> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new Error(`hooks file ${path} could not be read: ${String(e)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    // Loud. A hooks file with a trailing comma would otherwise mean every
    // check silently stops running, which is the worst possible reading of a
    // typo.
    throw new Error(`hooks file ${path} is not valid JSON: ${String(e)}`);
  }

  const list = Array.isArray(parsed) ? parsed : (parsed as { hooks?: unknown })?.hooks;
  if (!Array.isArray(list)) throw new Error(`hooks file ${path} must hold a list, or an object with a "hooks" list`);

  const configs = list.map((entry, i) => {
    if (typeof entry !== 'object' || entry === null) throw new Error(`hook ${i + 1} in ${path} is not an object`);
    const h = entry as Record<string, unknown>;

    const name = typeof h['name'] === 'string' ? h['name'].trim() : '';
    if (name === '') throw new Error(`hook ${i + 1} in ${path} has no name`);

    const command = typeof h['command'] === 'string' ? h['command'].trim() : '';
    if (command === '') throw new Error(`hook "${name}" has no command`);
    // Absolute only. A relative command resolves against the daemon's working
    // directory, which is not where the person was looking when they wrote it
    // -- and in a repository a worker can write to, a relative path is a hook
    // the worker can replace.
    if (!isAbsolute(command)) {
      throw new Error(`hook "${name}" needs an absolute command path, got "${command}"`);
    }

    const timeoutMs = typeof h['timeoutMs'] === 'number' && h['timeoutMs'] > 0 ? h['timeoutMs'] : DEFAULT_TIMEOUT_MS;
    const args = Array.isArray(h['args']) ? h['args'].filter((a): a is string => typeof a === 'string') : undefined;
    const tools = Array.isArray(h['tools']) ? h['tools'].filter((t): t is string => typeof t === 'string') : undefined;

    // An event nobody spelled right would otherwise be a hook that never runs
    // while startup prints its name -- the same failure as a typo'd path.
    const event = h['event'] === undefined ? undefined : h['event'];
    if (event !== undefined && event !== 'before-tool' && !CONTEXT_EVENTS.includes(event as HookEvent)) {
      throw new Error(`hook "${name}" has event "${String(event)}"; expected before-tool, session-start or prompt-submit`);
    }
    if (event !== undefined && event !== 'before-tool' && tools !== undefined) {
      throw new Error(`hook "${name}": "tools" applies to before-tool hooks only, and this one runs at ${String(event)}`);
    }

    return {
      name,
      ...(event !== undefined ? { event: event as HookEvent } : {}),
      command: resolve(command),
      timeoutMs,
      ...(args !== undefined ? { args } : {}),
      ...(tools !== undefined ? { tools } : {}),
    };
  });

  // The command must EXIST, checked once here rather than discovered on the
  // first call.
  //
  // Failing shut means a typo'd path would otherwise pass startup, print in
  // `hooks: <name>` as though it were guarding something, and then deny every
  // matching call with `spawn ENOENT` -- a run of mysterious refusals instead
  // of one clear line before anything started. The same argument the parse
  // errors above are written on: a check that cannot run is a check someone
  // believes is running.
  //
  // Not a guarantee it will run: the file can be deleted a second later, and
  // `runOne` still refuses if it is. This only moves the common case -- a
  // path typed wrong -- to where it is cheap to read.
  // F_OK, not X_OK. Windows has no execute bit, and `access(..., X_OK)` there
  // answers for the read permission instead -- so asking for it would either
  // mean nothing or reject a perfectly good `node.exe`. Existence is the part
  // that is portable, and it is the part that catches a typo.
  for (const h of configs) {
    try {
      await access(h.command, FS.F_OK);
    } catch {
      throw new Error(`hook "${h.name}" points at ${h.command}, which does not exist`);
    }
  }

  return configs;
}

/**
 * Run one hook and read its verdict.
 *
 * Never throws. Every way this can go wrong -- spawn failure, timeout, a
 * non-zero exit, unreadable output, an answer that is not one of the three
 * words -- becomes a `deny` that says which hook and why. A hook that cannot
 * answer has not said yes.
 */
export async function runOne(hook: HookConfig, req: HookRequest): Promise<HookVerdict> {
  const deny = (reason: string): HookVerdict => ({ hook: hook.name, decision: 'deny', reason });

  const x = await exchange(hook, req);
  if (!x.ok) return deny(x.why);

  const text = x.text.trim();
  if (text === '') {
    // A hook that said nothing AND could not be sent its request is a
    // hook that never saw the question. Saying which is the difference
    // between "fix your script" and "your payload was too big for it".
    return deny(x.writeFailed === null ? 'answered with nothing' : `answered with nothing after the request failed to send: ${x.writeFailed}`);
  }

  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    return deny(`answered with something that is not JSON: ${text.slice(0, 200)}`);
  }

  const d = (reply as HookReply)?.decision;
  if (d !== 'allow' && d !== 'ask' && d !== 'deny') {
    return deny(`answered with decision "${String(d)}"; expected allow, ask or deny`);
  }

  const reason = typeof (reply as HookReply).reason === 'string' ? (reply as HookReply).reason!.trim() : '';
  if (d !== 'allow' && reason === '') {
    // A refusal nobody can act on gets worked around rather than fixed.
    return deny(`answered "${d}" without saying why`);
  }

  return { hook: hook.name, decision: d, reason };
}

/** What came back from one hook process, before anyone reads it as a verdict or as context. */
type Exchange = { readonly ok: true; readonly text: string; readonly writeFailed: string | null } | { readonly ok: false; readonly why: string };

/**
 * Run one hook process: JSON in on stdin, its stdout back.
 *
 * Shared by the gate (`runOne`) and the context hooks (`contextFromHooks`),
 * because everything that can go wrong with a child process -- spawn failure,
 * a hang, a flood of output, a pipe closed mid-write -- goes wrong the same way
 * whatever the answer is for. Never throws; each failure comes back named.
 */
function exchange(hook: HookConfig, payload: unknown): Promise<Exchange> {
  const fail = (why: string): Exchange => ({ ok: false, why });

  return new Promise<Exchange>((done) => {
    let child;
    try {
      child = spawn(hook.command, [...(hook.args ?? [])], {
        stdio: ['pipe', 'pipe', 'pipe'],
        // No shell. The tool input reaches this process as JSON on stdin, not
        // as a command line, so nothing a model writes is ever parsed by a
        // shell on the way here.
        shell: false,
        // A hook runs on every tool call; without this a console hook (powershell)
        // opens a window that steals the owner's focus.
        windowsHide: true,
      });
    } catch (e) {
      return done(fail(`could not start ${hook.command}: ${String(e)}`));
    }

    let out = '';
    let err = '';
    let settled = false;
    /** Set by the stdin error listener below; consulted only if the hook said nothing. */
    let writeFailed: string | null = null;

    const finish = (v: Exchange): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(v);
    };

    const timer = setTimeout(() => {
      // Killed rather than waited for. A hook that hangs would otherwise hold
      // up every tool call in the session, and "the daemon froze" is a worse
      // failure than "your hook timed out".
      child.kill('SIGKILL');
      finish(fail(`did not answer within ${hook.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms`));
    }, hook.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    /**
     * Both buffers are CAPPED.
     *
     * A hook answers with one short JSON object, and only 300 characters of
     * its stderr are ever printed -- so accumulating without a limit is at
     * best pointless and at worst a way for a chatty hook to take the daemon
     * down with it. Concatenating strings has a hard ceiling in V8, and the
     * throw would happen inside this listener, where it is an
     * uncaughtException rather than a rejected promise: `runOne`'s "never
     * throws" guarantee would not cover it, and every session would stop at
     * once with a stack pointing at this file rather than at the hook.
     *
     * I could not reproduce that crash on this machine -- the children I
     * wrote to try it died on their own first -- so this is a cap written
     * from the shape of the risk, not from a failure I watched. Past the cap
     * the output is a refusal: a hook printing a megabyte is not one whose
     * answer should be trusted, and truncating silently could cut a valid
     * JSON reply in half and turn it into "answered with something that is
     * not JSON", which names the wrong problem.
     */
    const MAX_OUTPUT = 1_000_000;
    let flooded = false;

    child.stdout?.on('data', (d: Buffer) => {
      if (flooded) return;
      if (out.length + d.length > MAX_OUTPUT) {
        flooded = true;
        child.kill('SIGKILL');
        return finish(fail(`printed more than ${MAX_OUTPUT} bytes on stdout; a hook answers with one short JSON object`));
      }
      out += d.toString('utf8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      if (flooded) return;
      // Kept only up to the cap. Unlike stdout this is not fatal on its own --
      // a hook that answers correctly while being noisy has still answered --
      // so the extra is dropped rather than the hook refused.
      if (err.length < MAX_OUTPUT) err += d.toString('utf8');
    });

    child.on('error', (e) => finish(fail(`could not run ${hook.command}: ${e.message}`)));

    child.on('close', (code) => {
      if (code !== 0) {
        // stderr is carried into the reason: a hook that failed is a hook
        // someone has to fix, and the message it printed is how.
        const tail = err.trim().split('\n').slice(-3).join(' ').slice(0, 300);
        return finish(fail(`exited ${code}${tail !== '' ? `: ${tail}` : ''}`));
      }
      finish({ ok: true, text: out, writeFailed });
    });

    /**
     * The stdin error listener is attached BEFORE the write, and it is not
     * optional.
     *
     * `end()` returns immediately and the write drains asynchronously, so a
     * try/catch around it catches only a synchronous throw. When the child
     * has already exited -- because it read the first line and stopped, or
     * decided from the tool name alone, or was killed at the timeout mid-write
     * -- the stream raises EPIPE/EOF with nobody listening, and an unhandled
     * stream error is an uncaughtException that takes the DAEMON down.
     *
     * Measured 2026-09-20 on this machine: a hook that exits 50ms in, with a
     * request carrying a 20 MB `content` field, produced exactly
     * `UNCAUGHT: write EOF`.
     *
     * That payload size is not exotic. `req.input` is the whole tool input,
     * including everything a `write` is about to put on disk -- so this would
     * have looked intermittent, depending on file size against the pipe
     * buffer, which is the kind of thing that gets blamed on the model for a
     * week. And a crash mid-turn is not a refusal: the call simply never
     * resolves, and afterwards nobody knows whether the effect happened.
     */
    /**
     * Recorded, not acted on immediately.
     *
     * A hook that reads the first chunk, answers and exits is doing nothing
     * wrong, and it produces this error on every large payload. Refusing here
     * would turn a legitimate early-exit hook into a permanent denial --
     * measured: with an immediate `finish`, a hook that answered `allow`
     * correctly was refused for payloads of 5 MB and 20 MB and accepted at 10
     * bytes, which is a guard whose behaviour depends on file size.
     *
     * So the write failure only decides the outcome when nothing else does.
     * `close` fires afterwards and its answer, valid or not, is the real one.
     */
    child.stdin?.on('error', (e: Error) => {
      writeFailed = e.message;
    });

    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch (e) {
      finish(fail(`could not send the request: ${String(e)}`));
    }
  });
}

/** What a context hook is told. Data only; `prompt` is the person's message this turn. */
export interface ContextHookRequest {
  readonly event: 'session-start' | 'prompt-submit';
  readonly workDir: string;
  readonly sessionId: string;
  readonly prompt: string;
}

/** Per hook, so one chatty script cannot crowd the rules out of the window. */
export const MAX_CONTEXT_CHARS = 8000;

/**
 * Run the context hooks for these events, in file order, and collect what
 * they add.
 *
 * A hook answers `{ "context": "text" }`, or `{}` / nothing for "nothing to
 * add". Anything else -- a crash, a timeout, output that is not that shape --
 * is a FAILURE, returned by name: the daemon puts it in the prompt and on the
 * panel. The worker must not believe a check ran when it did not, and the
 * person must see that their hook is broken.
 */
export async function contextFromHooks(
  hooks: readonly HookConfig[],
  events: readonly ContextHookRequest['event'][],
  base: Omit<ContextHookRequest, 'event'>,
): Promise<{ readonly text: string; readonly failures: readonly string[] }> {
  const blocks: string[] = [];
  const failures: string[] = [];
  for (const event of events) {
    for (const h of hooks.filter((x) => x.event === event)) {
      const x = await exchange(h, { ...base, event } satisfies ContextHookRequest);
      if (!x.ok) {
        failures.push(`hook "${h.name}" (${event}) did not run: ${x.why}`);
        continue;
      }
      // A hook that never received its request has not judged this turn,
      // whatever it printed -- "{}" from it is not "nothing to add".
      if (x.writeFailed !== null) {
        failures.push(`hook "${h.name}" (${event}) did not receive its request: ${x.writeFailed}`);
        continue;
      }
      const raw = x.text.trim();
      if (raw === '') continue;
      let reply: unknown;
      try {
        reply = JSON.parse(raw);
      } catch {
        failures.push(`hook "${h.name}" (${event}) answered with something that is not JSON: ${raw.slice(0, 200)}`);
        continue;
      }
      // Exactly an object with at most `context`. `{"contxt": ...}`, `[]` or a
      // bare string would otherwise read as "nothing to add" -- a typo that
      // silently empties the hook.
      if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) {
        failures.push(`hook "${h.name}" (${event}) answered ${JSON.stringify(reply).slice(0, 80)}; expected an object like {"context": "..."}`);
        continue;
      }
      const extra = Object.keys(reply).filter((k) => k !== 'context');
      if (extra.length > 0) {
        failures.push(`hook "${h.name}" (${event}) answered unknown field${extra.length === 1 ? '' : 's'} ${extra.join(', ')}; the only field is "context"`);
        continue;
      }
      const ctx = (reply as { context?: unknown }).context;
      if (ctx === undefined || ctx === null || ctx === '') continue;
      if (typeof ctx !== 'string') {
        failures.push(`hook "${h.name}" (${event}) answered "context" that is not text`);
        continue;
      }
      const cut = ctx.length > MAX_CONTEXT_CHARS ? `${ctx.slice(0, MAX_CONTEXT_CHARS)}\n[cut at ${MAX_CONTEXT_CHARS} characters]` : ctx;
      blocks.push(`# From hook "${h.name}" (${event})\n\n${cut.trim()}`);
    }
  }
  if (failures.length > 0) {
    blocks.push(`# Hooks that did not run\n\n${failures.map((f) => `- ${f}`).join('\n')}\n\nWhat they would have said is missing from this prompt.`);
  }
  return { text: blocks.join('\n\n'), failures };
}

/**
 * Ask every hook that cares about this tool, and combine the answers.
 *
 * Sequential rather than parallel. These run before an effect, several times a
 * turn, and the common case is zero or one hook; the ordering also means a
 * refusal names the FIRST check that refused rather than whichever process
 * happened to finish first, which is what a person would expect when they
 * wrote them in an order.
 *
 * The result can only be the same as, or stricter than, the built-in decision.
 */
export async function consult(
  hooks: readonly HookConfig[],
  call: ToolCall,
  base: Decision,
  context: {
    readonly workDir: string;
    readonly sessionId: string;
    /**
     * Told about every verdict, including the allows.
     *
     * Without it a hook that RAN and abstained is indistinguishable from one
     * that never ran -- a `tools` list with a typo in it filters the hook out
     * silently, and startup prints its name either way. Absence of a refusal
     * would be read as presence of a check, which is the measurement mistake
     * this project keeps finding in other places.
     */
    readonly onVerdict?: (v: HookVerdict) => void;
  },
): Promise<{ readonly decision: Decision; readonly verdicts: readonly HookVerdict[] }> {
  // A denial is final. Nothing a hook says can widen it, so there is nothing
  // to ask about -- and running them anyway would let a hook's timeout delay
  // a refusal that was already decided.
  if (base.kind === 'deny' || hooks.length === 0) return { decision: base, verdicts: [] };

  const applicable = hooks.filter((h) => (h.event ?? 'before-tool') === 'before-tool' && (h.tools === undefined || h.tools.includes(call.tool)));
  if (applicable.length === 0) return { decision: base, verdicts: [] };

  const req: HookRequest = {
    event: 'before-tool',
    tool: call.tool,
    input: call.input,
    workDir: context.workDir,
    sessionId: context.sessionId,
    decision: base.kind,
  };

  const verdicts: HookVerdict[] = [];
  let worst: Decision = base;

  for (const h of applicable) {
    const v = await runOne(h, req);
    verdicts.push(v);
    context.onVerdict?.(v);

    // Only ever tightens. `allow` from a hook is not an override, it is an
    // abstention -- which is why the rank comparison is one-directional.
    if (RANK[v.decision] <= RANK[worst.kind]) continue;

    worst =
      v.decision === 'deny'
        ? { kind: 'deny', reason: `hook "${v.hook}": ${v.reason}` }
        : {
            kind: 'ask',
            reason: `hook "${v.hook}": ${v.reason}`,
            // The fingerprint binds an approval to this exact call, so a yes
            // here cannot be replayed onto a different one. Reused from the
            // base decision when there is one, because that is the same call.
            fingerprint: base.kind === 'ask' ? base.fingerprint : fingerprintOf(call, v.hook),
          };

    // A deny cannot be made worse, and continuing would run hooks whose answer
    // could not change anything.
    if (worst.kind === 'deny') break;
  }

  return { decision: worst, verdicts };
}

/**
 * A stable id for "this hook asked about this call".
 *
 * Built from the tool, its input and the hook's name, so approving one hook's
 * question does not silently approve another's about the same call.
 */
function fingerprintOf(call: ToolCall, hook: string): string {
  const basis = `hook:${hook}:${call.tool}:${JSON.stringify(call.input)}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < basis.length; i++) {
    h ^= basis.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `h${h.toString(16).padStart(8, '0')}`;
}
