/**
 * Background processes: a dev server, a build, a watcher or a log tail that
 * keeps running while the worker does something else -- and tells someone when
 * something happens in it, even after the turn has ended.
 *
 * `bash` is the wrong tool for these. It waits for the command and kills the
 * whole tree at DEFAULT_BASH_TIMEOUT_MS (tools.ts), so `npm run dev` either
 * holds the turn for ten minutes or is started with `&` and becomes an orphan
 * nobody owns (proc.ts `orphan`).
 *
 * Here a process is a RECORD the daemon owns:
 *   - started through the SAME shell the bash tool uses (Git Bash, `-lc`), and
 *     judged by the SAME policy rules (policy.ts treats `bg_start` as a shell
 *     command: denied git verbs, destructive asks, irreversible asks);
 *   - its stdout and stderr interleaved, timestamped, written to
 *     `<stateRoot>/bg/<id>.log` (rotated at ~20 MB) and kept in memory as the
 *     last ~2000 lines;
 *   - belonging to ONE session: a worker sees, waits on and stops only its own
 *     session's processes;
 *   - killed as a TREE (taskkill /T /F, plus the run marker for children whose
 *     parent already exited -- proc.ts killTree), because killing the shell
 *     alone leaves the server it started running.
 *
 * Lifecycle, stated rather than implied: processes are killed when their
 * session is deleted and when the daemon shuts down. A RESTART ends only those
 * nobody waits for any more (restart-hold.ts procHold). The rest go on: each
 * bg_start runs under its own host process (bg-host.mjs) that outlives the
 * daemon, keeps the log and writes the exit code to `<id>.exit`; the next
 * daemon picks them up in `init`, their watches included. Until 2026-12-30
 * every restart killed them all: a job longer than the 10-minute drain could
 * never finish on a day with a release.
 *
 * A bash command that reached its limit is taken over here too (`adopt`),
 * still running. It hangs on this process's own pipes, so a restart ends it.
 *
 * A record left "running" whose process cannot be found again is marked
 * `lost` -- never shown as running.
 */

import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { knownSecretValues, redactKnown } from './providers.ts';
import { alive, killTree, RUN_ENV, runsWith, workerEnv, type HandedProcess } from './proc.ts';
import { findBash, NO_BASH } from './shell.ts';
import { lowerIfBackground } from './worker-priority.ts';
import { gate, type ToolDefinition, type ToolResult } from './tools.ts';
import type { PolicyContext, ToolCall } from './policy.ts';

// ---------------------------------------------------------------------------
// Tool definitions

export const BG_TOOL_DEFS: readonly ToolDefinition[] = [
  {
    name: 'bg_start',
    description:
      'Start a long-running shell command in the background (dev server, build, watcher, log tail) and return its id at once. ' +
      'Same shell and same policy as bash. There is no time limit: use it for anything that may take more than a few minutes. ' +
      'The process keeps running after this call and after your turn, and through a restart of Senka while this session is still at work or waiting for the person, or while a bg_watch is set on it. ' +
      'It is killed when the session is deleted, or by a restart once the session is finished. ' +
      'Use bg_wait to wait for a line such as "ready", bg_output to read it, bg_stop to end it, bg_watch to be told later.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string' },
        name: { type: 'string', description: 'Short label, e.g. "dev server"' },
        cwd: { type: 'string', description: 'Folder to run in, relative to the work directory (never a secret store)' },
      },
      required: ['command'],
    },
  },
  {
    name: 'bg_output',
    description: 'Read the recent output of a background process (stdout and stderr, interleaved, timestamped).',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        tail: { type: 'number', description: 'How many of the last lines (default 100, at most 2000)' },
        grep: { type: 'string', description: 'Only lines matching this regular expression' },
      },
      required: ['id'],
    },
  },
  {
    name: 'bg_list',
    description: "List this session's background processes: id, name, command, pid, running or exit code, age.",
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'bg_stop',
    description: 'Stop a background process of this session, killing its whole process tree.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'bg_wait',
    description:
      'Wait until a background process prints a line matching `pattern` (a regular expression; only output from now on counts), exits, or the timeout passes. Returns the matching lines. ' +
      'The wait also ends AT ONCE on the first line that reports a failure (✖, not ok, PROOF FAIL, error TS, npm ERR!) -- read it and fix while the rest still runs -- ' +
      'and when the process has printed nothing for 4 minutes. To wait for a proof or a test run, OMIT pattern: the exit code is the verdict, and a guessed verdict line can never match.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        pattern: { type: 'string', description: 'Regular expression, case-sensitive; absent waits for the process to exit (preferred for proofs and tests)' },
        timeoutSec: { type: 'number', description: 'At most 600 (default 60)' },
      },
      required: ['id'],
    },
  },
  {
    name: 'bg_watch',
    description:
      'Keep watching a background process after this turn ends: when `pattern` appears (or the process exits with an error), the owner is notified and the event is written to this session. ' +
      'With resume: true, this session is also sent a follow-up message with the matching lines, so you continue from there.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        pattern: { type: 'string', description: 'Regular expression' },
        message: { type: 'string', description: 'What to tell the owner when it fires (short)' },
        resume: { type: 'boolean' },
      },
      required: ['id', 'pattern'],
    },
  },
];

export const BG_TOOLS: ReadonlySet<string> = new Set(BG_TOOL_DEFS.map((t) => t.name));

// ---------------------------------------------------------------------------
// Records

export type BgState = 'running' | 'exited' | 'stopped' | 'lost';

export interface BgRecord {
  readonly id: string;
  readonly sessionId: string;
  /** Who started it (the turn's actor), so a follow-up turn runs as the same person. */
  readonly by?: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly pid: number | null;
  readonly startedAt: string;
  state: BgState;
  exitCode: number | null;
  endedAt: string | null;
  /** Set when the log file could not be written; the ring still holds the output. */
  logError?: string;
  /** Why a record is `lost`, or what a stop measured. */
  note?: string;
  /** Runs under bg-host.mjs, so a restart can leave it running and find it again. */
  readonly hosted?: true;
  /** The run marker its tree carries (proc.ts RUN_ENV), for a kill after a restart. */
  readonly runId?: string;
  /** How many bytes of the log this process had handled when it let the job go on without it. */
  logAt?: number;
  /** Its bg_watches, so they still fire after a restart. */
  watches?: readonly SavedWatch[];
}

export interface SavedWatch {
  readonly pattern: string;
  readonly message?: string;
  readonly resume: boolean;
  readonly by?: string;
}

export interface BgLine {
  readonly seq: number;
  readonly text: string;
}

/** What a watch reports. `ended` = exited 0 without the pattern: logged, not pushed. */
export interface WatchEvent {
  readonly kind: 'match' | 'exit' | 'ended';
  /** An exit with an error of a process no bg_watch was set on: written to the session, not pushed. */
  readonly unwatched?: true;
  readonly procId: string;
  readonly name: string;
  readonly sessionId: string;
  readonly by?: string;
  readonly pattern: string;
  readonly message?: string;
  readonly resume: boolean;
  readonly exitCode: number | null;
  readonly lines: readonly string[];
}

/**
 * Why a wait ended. `failure` and `quiet` exist so a wait never outlasts what
 * it is waiting for: on 2026-10-08 a session waited 600 s for a pattern that
 * the proof could never print (`proof: GREEN` against Senka's `PROOF GREEN`),
 * then waited again, and was flagged as stuck after 22 minutes.
 */
export type WaitWhy = 'match' | 'exit' | 'timeout' | 'aborted' | 'failure' | 'quiet';

interface Waiter {
  readonly fromSeq: number;
  readonly re: RegExp | null;
  readonly failFast: boolean;
  readonly done: (r: { why: WaitWhy; lines: string[] }) => void;
}

/**
 * A line that reports a failure in the tools this machine runs: node:test
 * (`✖ name`, TAP `not ok 3`), both proof scripts, tsc, npm. Anchored at the
 * start of the line so a test NAMED "a failing proof ..." is not a failure.
 */
export const FAIL_LINE = /^\s*(?:✖ |not ok \d|PROOF FAIL|proof: FAIL|npm ERR!|error TS\d+:)|^\S+\(\d+,\d+\): error TS\d+:/;

/** A running process that printed nothing for this long is reported, not waited on. */
export const QUIET_MS = 240_000;

interface Watch {
  readonly id: string;
  readonly re: RegExp;
  readonly pattern: string;
  readonly message?: string;
  readonly resume: boolean;
  readonly by?: string;
}

interface Live {
  readonly rec: BgRecord;
  /** What a kill needs. For a job found again after a restart there is only its pid. */
  readonly child: Pick<ChildProcess, 'pid' | 'kill' | 'exitCode' | 'signalCode'>;
  /** Found again after a restart: its host writes the log, and this reads it. */
  readonly tail: { at: number; rest: string; timer?: ReturnType<typeof setTimeout> } | null;
  readonly runId: string;
  readonly startedMs: number;
  readonly ring: BgLine[];
  seq: number;
  /** When the process last printed anything; a wait uses it to tell slow from silent. */
  lastLineMs: number;
  partial: { out: string; err: string };
  readonly waiters: Set<Waiter>;
  readonly watches: Map<string, Watch>;
  pending: string;
  logBytes: number;
  flushing: Promise<void>;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  stopRequested: boolean;
  /** This process let it go on alone (a restart); nothing more is read here. */
  released: boolean;
  closed: Promise<void>;
  readonly setClosed: () => void;
}

const HOST = fileURLToPath(new URL('./bg-host.mjs', import.meta.url));
/** How often the log of a job found again after a restart is read. */
const TAIL_MS = 500;
/** How much of that log's past goes back into the ring. */
const TAIL_BACK = 1024 * 1024;

export interface BackgroundOptions {
  /** `<stateRoot>/bg`. */
  readonly dir: string;
  readonly maxPerSession?: number;
  readonly maxTotal?: number;
  readonly ringLines?: number;
  /** The log is rotated to `<id>.log.1` past this many bytes. */
  readonly logCapBytes?: number;
  /** How long bg_start waits for an immediate failure before answering. */
  readonly startGraceMs?: number;
  /** Told when a watch fires. Errors thrown here are logged, never propagated. */
  readonly onWatch?: (e: WatchEvent) => void | Promise<void>;
  readonly onStop?: (proc: BgRecord, reason: 'stop' | 'restart') => void | Promise<void>;
  /** For `resume: true`: whether the session is idle, and how to send it a turn. */
  readonly resume?: {
    readonly isIdle: (sessionId: string) => boolean;
    readonly send: (sessionId: string, text: string, by?: string) => Promise<void>;
  };
  readonly log?: (line: string) => void;
  /** Testing seam: the shell. Default Git Bash `-lc`, exactly as the bash tool. */
  readonly shell?: { readonly file: string; readonly args: (command: string) => readonly string[] } | null;
  /** Testing seam: the tree kill (proc.ts killTree). `undefined` from it means the lookup failed -- kill not confirmed. */
  readonly killTree?: typeof killTree;
}

export const DEFAULT_MAX_PER_SESSION = 8;
export const DEFAULT_MAX_TOTAL = 16;
const DEFAULT_RING = 2000;
const DEFAULT_LOG_CAP = 20 * 1024 * 1024;
const MAX_LINE = 4000;
const MAX_OUTPUT = 60_000;
export const MAX_WAIT_SEC = 600;
const RESUME_POLL_MS = 3_000;
/** Finished records kept in the index; their log files stay on disk. */
const KEEP_FINISHED = 100;

const clip = (s: string): string =>
  s.length <= MAX_OUTPUT ? s : `[${s.length - MAX_OUTPUT} earlier characters cut]\n${s.slice(-MAX_OUTPUT)}`;

function age(fromIso: string, toIso: string | null, now = Date.now()): string {
  const ms = (toIso === null ? now : Date.parse(toIso)) - Date.parse(fromIso);
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

/**
 * `text` cut at line ends into pieces of at most `cap` UTF-8 bytes, so log
 * rotation can happen inside one large flush. A single line longer than the
 * cap stays whole -- a line is never split across two files.
 */
function piecesOf(text: string, cap: number): string[] {
  if (Buffer.byteLength(text, 'utf8') <= cap) return [text];
  const out: string[] = [];
  let cur = '';
  let curBytes = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const b = Buffer.byteLength(line, 'utf8');
    if (curBytes > 0 && curBytes + b > cap) {
      out.push(cur);
      cur = '';
      curBytes = 0;
    }
    cur += line;
    curBytes += b;
  }
  if (cur !== '') out.push(cur);
  return out;
}

function compile(pattern: string): RegExp | { error: string } {
  try {
    return new RegExp(pattern);
  } catch (e) {
    return { error: `bad pattern: ${(e as Error).message}` };
  }
}

export class BackgroundProcs {
  private readonly opts: BackgroundOptions;
  private readonly live = new Map<string, Live>();
  /** Every record, including finished and lost ones; persisted. */
  private readonly records = new Map<string, BgRecord>();
  private saving: Promise<void> = Promise.resolve();
  private readonly pendingResume = new Map<string, { sessionId: string; text: string; by?: string }>();
  private resumeTimer: ReturnType<typeof setInterval> | undefined;
  private shuttingDown = false;

  constructor(opts: BackgroundOptions) {
    this.opts = opts;
  }

  get startGraceMs(): number {
    return this.opts.startGraceMs ?? 1_500;
  }

  private get indexFile(): string {
    return join(this.opts.dir, 'records.json');
  }

  logFile(id: string): string {
    return join(this.opts.dir, `${id}.log`);
  }

  private exitFile(id: string): string {
    return join(this.opts.dir, `${id}.exit`);
  }

  private say(line: string): void {
    (this.opts.log ?? ((l: string) => console.log(l)))(line);
  }

  /**
   * Load the index the previous process wrote. A job it left running under its
   * own host is picked up again (`found`), whether it still runs or ended
   * meanwhile; any other is marked `lost`: this process never saw those
   * children and reads none of their output. Returns the ids so the daemon can
   * say so at startup.
   */
  async init(): Promise<{ lost: string[]; found?: string[]; problem?: string }> {
    await mkdir(this.opts.dir, { recursive: true });
    let raw: string;
    try {
      raw = await readFile(this.indexFile, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { lost: [] };
      return { lost: [], problem: `background process index unreadable: ${String(e)}` };
    }
    let list: unknown;
    try {
      list = JSON.parse(raw);
    } catch (e) {
      return { lost: [], problem: `background process index is not JSON (${String(e)}); previous records ignored` };
    }
    if (!Array.isArray(list)) return { lost: [], problem: 'background process index is not a list; previous records ignored' };
    const lost: string[] = [];
    const found: string[] = [];
    const at = new Date().toISOString();
    const records = (list as BgRecord[]).filter((r) => typeof r?.id === 'string' && typeof r.sessionId === 'string');
    const here = await Promise.all(records.map(async (r) => {
      if (r.state !== 'running' || r.hosted !== true || r.pid === null) return false;
      if ((await stat(this.exitFile(r.id)).catch(() => null)) !== null) return true;
      // Asked twice when the system does not answer: a wrong "gone" would leave a working job with no owner.
      return ((await runsWith(r.pid, r.id)) ?? (await runsWith(r.pid, r.id))) === true || (await stat(this.exitFile(r.id)).catch(() => null)) !== null;
    }));
    for (const [i, r] of records.entries()) {
      const rec: BgRecord = { ...r };
      if (here[i] === true) {
        await this.pickUp(rec);
        found.push(rec.id);
      } else if (rec.state === 'running') {
        rec.state = 'lost';
        rec.endedAt = at;
        // Not killed: the pid may since belong to an unrelated process, and
        // taskkill /T on it would take that process's tree with it.
        rec.note = `lost at restart: Senka restarted while this ran${rec.pid !== null ? ` (pid ${rec.pid} was not killed -- the number may belong to another process by now)` : ''}`;
        lost.push(rec.id);
      }
      this.records.set(rec.id, rec);
    }
    if (lost.length > 0) await this.save();
    return { lost, ...(found.length > 0 ? { found } : {}) };
  }

  /** A job of the previous process, read from its log from now on. */
  private async pickUp(rec: BgRecord): Promise<void> {
    const pid = rec.pid as number;
    const l = this.track(rec, { pid, kill: (s) => process.kill(pid, s), exitCode: null, signalCode: null }, rec.runId ?? '', Date.parse(rec.startedAt), { at: rec.logAt ?? 0, rest: '' });
    for (const w of rec.watches ?? []) {
      const re = compile(w.pattern);
      if (!('error' in re)) {
        const id = randomBytes(3).toString('hex');
        l.watches.set(id, { id, re, ...w });
      }
    }
    // What it printed before the restart: shown again, never matched again.
    const back = Math.max(0, (rec.logAt ?? 0) - TAIL_BACK);
    const past = await readFrom(this.logFile(rec.id), back, rec.logAt ?? 0).catch(() => '');
    for (const t of past.split('\n').slice(back > 0 ? 1 : 0)) if (LOG_LINE.test(t)) this.keep(l, t);
    this.follow(l);
  }

  /** Read what the host has written since, then its exit; again until the job has ended. */
  private follow(l: Live): void {
    const tail = l.tail!;
    tail.timer = setTimeout(() => {
      void (async () => {
        if (l.released || l.rec.state !== 'running') return;
        // Both asked BEFORE the log is read, so the last lines are never missed.
        const gone = !alive(l.rec.pid as number);
        const exit = await readFile(this.exitFile(l.rec.id), 'utf8').then((t) => JSON.parse(t) as { code: number }, () => null);
        try {
          const file = this.logFile(l.rec.id);
          const st = await stat(file);
          if (st.size < tail.at) {
            // Rotated: the end of the old file first.
            this.readLines(l, await readFrom(`${file}.1`, tail.at).catch(() => ''));
            tail.at = 0;
          }
          l.lastLineMs = Math.max(l.lastLineMs, st.mtimeMs);
          const text = await readFrom(file, tail.at, st.size);
          tail.at = st.size;
          this.readLines(l, text);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') l.rec.logError = String(e);
        }
        if (l.released) return;
        if (exit !== null) this.ended(l, exit.code);
        else if (gone) this.ended(l, -1, l.stopRequested ? undefined : '[it is gone and left no exit code: something outside Senka ended it]');
        else this.follow(l);
      })().catch((e: unknown) => {
        this.say(`bg: ${l.rec.id} could not be followed: ${String(e)}`);
        this.follow(l);
      });
    }, TAIL_MS);
  }

  private readLines(l: Live, text: string): void {
    const parts = (l.tail!.rest + text).split('\n');
    l.tail!.rest = parts.pop() ?? '';
    for (const t of parts) if (LOG_LINE.test(t)) this.took(l, t);
  }

  private save(): Promise<void> {
    const run = async (): Promise<void> => {
      const all = [...this.records.values()];
      const running = all.filter((r) => r.state === 'running');
      const finished = all.filter((r) => r.state !== 'running').slice(-KEEP_FINISHED);
      for (const r of all) if (r.state !== 'running' && !finished.includes(r)) this.records.delete(r.id);
      await mkdir(this.opts.dir, { recursive: true });
      const tmp = `${this.indexFile}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify([...running, ...finished], null, 1), 'utf8');
      await rename(tmp, this.indexFile);
    };
    this.saving = this.saving.then(run).catch((e: unknown) => {
      // Said, not swallowed: without the index a restart cannot mark these lost.
      this.say(`bg: process index NOT written: ${String(e)}`);
    });
    return this.saving;
  }

  runningCount(sessionId?: string): number {
    let n = 0;
    for (const l of this.live.values()) if (l.rec.state === 'running' && (sessionId === undefined || l.rec.sessionId === sessionId)) n++;
    return n;
  }

  /** Includes the final log and index writes after the process closes. */
  async settled(sessionId: string): Promise<void> {
    await Promise.all([...this.live.values()].filter((p) => p.rec.sessionId === sessionId).map((p) => p.closed));
  }

  /** The running ones, each with whether a bg_watch still waits on it: what a restart would kill (restart-hold.ts). */
  running(): readonly { readonly rec: BgRecord; readonly watched: boolean }[] {
    return [...this.live.values()].filter((l) => l.rec.state === 'running').map((l) => ({ rec: l.rec, watched: l.watches.size > 0 }));
  }

  summary(): { running: number; bySession: Record<string, number>; limits: { perSession: number; total: number } } {
    const bySession: Record<string, number> = {};
    for (const l of this.live.values()) if (l.rec.state === 'running') bySession[l.rec.sessionId] = (bySession[l.rec.sessionId] ?? 0) + 1;
    return {
      running: this.runningCount(),
      bySession,
      limits: { perSession: this.opts.maxPerSession ?? DEFAULT_MAX_PER_SESSION, total: this.opts.maxTotal ?? DEFAULT_MAX_TOTAL },
    };
  }

  get(id: string): BgRecord | undefined {
    return this.records.get(id);
  }

  list(sessionId?: string): readonly (BgRecord & { age: string })[] {
    return [...this.records.values()]
      .filter((r) => sessionId === undefined || r.sessionId === sessionId)
      .map((r) => ({ ...r, age: age(r.startedAt, r.endedAt) }));
  }

  /** Start one. Refused with the reason at the limits, never queued silently. */
  start(req: { sessionId: string; command: string; cwd: string; name?: string; by?: string }): { ok: true; rec: BgRecord } | { ok: false; error: string } {
    if (this.shuttingDown) return { ok: false, error: 'Senka is shutting down; nothing new is started' };
    const perSession = this.opts.maxPerSession ?? DEFAULT_MAX_PER_SESSION;
    const total = this.opts.maxTotal ?? DEFAULT_MAX_TOTAL;
    if (this.runningCount(req.sessionId) >= perSession) {
      return { ok: false, error: `this session already runs ${perSession} background processes (the limit); stop one with bg_stop first` };
    }
    if (this.runningCount() >= total) {
      return { ok: false, error: `${total} background processes are running across all sessions (the limit); stop one first` };
    }
    const shell =
      this.opts.shell === undefined
        ? (() => {
            const b = findBash();
            return b === null ? null : { file: b, args: (c: string) => ['-lc', c] };
          })()
        : this.opts.shell;
    if (shell === null) return { ok: false, error: NO_BASH };

    const id = `bg-${randomBytes(4).toString('hex')}`;
    const runId = randomUUID();
    const startedMs = Date.now();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(process.execPath, [HOST, id], {
        cwd: req.cwd,
        env: workerEnv({ [RUN_ENV]: runId }),
        windowsHide: true,
        // Pipes this process drains: an inherited handle would tie the child's
        // lifetime to whoever started the daemon (background-server memory).
        stdio: ['pipe', 'pipe', 'pipe'],
        // On Windows too: a child that is not detached dies with this process (bg-host.mjs).
        detached: true,
      });
    } catch (e) {
      return { ok: false, error: `could not start: ${(e as Error).message}` };
    }
    lowerIfBackground(child);
    // A host that could not start is said by its own 'error' or exit.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({
      file: shell.file,
      args: shell.args(req.command),
      log: this.logFile(id),
      exit: this.exitFile(id),
      capBytes: this.opts.logCapBytes ?? DEFAULT_LOG_CAP,
      maxLine: MAX_LINE,
      secrets: knownSecretValues(),
    }));

    const l = this.attach(this.newRecord({ ...req, id, runId, hosted: true, pid: child.pid ?? null, startedMs }), child, runId, startedMs);
    return { ok: true, rec: l.rec };
  }

  /**
   * Take over a bash command that reached its foreground limit, still running
   * (proc.ts handOver). Past the session limits too: the process is already
   * there, and refusing it would be the kill this exists to avoid. null only
   * while Senka is going down.
   */
  adopt(req: { sessionId: string; command: string; cwd: string; by?: string }, p: HandedProcess): BgRecord | null {
    if (this.shuttingDown) return null;
    const id = `bg-${randomBytes(4).toString('hex')}`;
    const l = this.attach(this.newRecord({ ...req, id, runId: p.runId, pid: p.child.pid ?? null, startedMs: p.startedAt }), p.child, p.runId, p.startedAt);
    this.ingest(l, 'out', p.text);
    return l.rec;
  }

  /** A job of this session already running this very command there: what a worker should wait for instead of starting it again. */
  twin(sessionId: string, command: string, cwd: string): BgRecord | undefined {
    return [...this.live.values()].find((l) => l.rec.state === 'running' && l.rec.sessionId === sessionId && l.rec.command === command && l.rec.cwd === cwd)?.rec;
  }

  private newRecord(req: { id: string; sessionId: string; command: string; cwd: string; name?: string; by?: string; runId: string; hosted?: true; pid: number | null; startedMs: number }): BgRecord {
    return {
      id: req.id,
      sessionId: req.sessionId,
      ...(req.by !== undefined ? { by: req.by } : {}),
      name: (req.name ?? '').trim().slice(0, 80) || req.command.slice(0, 60),
      command: req.command,
      cwd: req.cwd,
      pid: req.pid,
      startedAt: new Date(req.startedMs).toISOString(),
      state: 'running',
      exitCode: null,
      endedAt: null,
      runId: req.runId,
      ...(req.hosted === true ? { hosted: true as const } : {}),
    };
  }

  private track(rec: BgRecord, child: Live['child'], runId: string, startedMs: number, tail: Live['tail']): Live {
    let setClosed!: () => void;
    const closed = new Promise<void>((r) => (setClosed = r));
    const l: Live = {
      rec,
      child,
      tail,
      runId,
      startedMs,
      ring: [],
      seq: 0,
      lastLineMs: startedMs,
      partial: { out: '', err: '' },
      waiters: new Set(),
      watches: new Map(),
      pending: tail !== null ? '' : `# ${rec.startedAt} ${rec.id} started in ${rec.cwd}: ${redactKnown(rec.command)}\n`,
      logBytes: 0,
      flushing: Promise.resolve(),
      flushTimer: undefined,
      stopRequested: false,
      released: false,
      closed,
      setClosed,
    };
    this.live.set(rec.id, l);
    this.records.set(rec.id, rec);
    return l;
  }

  /** A process on this daemon's own pipes: read until it closes. */
  private attach(rec: BgRecord, child: ChildProcess, runId: string, startedMs: number): Live {
    const l = this.track(rec, child, runId, startedMs, null);
    void this.save();
    this.scheduleFlush(l);

    child.stdout?.on('data', (d: Buffer) => this.ingest(l, 'out', d.toString('utf8')));
    child.stderr?.on('data', (d: Buffer) => this.ingest(l, 'err', d.toString('utf8')));
    child.on('error', (e) => this.ended(l, 127, `[could not run: ${e.message}]`));
    // `close`, not `exit`: the output is complete only when the pipes are.
    // A shell that exits while a child it started still holds them stays
    // `running` -- which is the truth: something is still producing output.
    child.on('close', (code) => this.ended(l, code ?? -1));
    return l;
  }

  private ended(l: Live, code: number, why?: string): void {
    const rec = l.rec;
    if (rec.state !== 'running' || l.released) return;
    for (const k of ['out', 'err'] as const) {
      if (l.partial[k] !== '') this.line(l, k, l.partial[k]);
      l.partial[k] = '';
    }
    if (why !== undefined) this.line(l, 'err', why);
    rec.exitCode = code;
    rec.endedAt = new Date().toISOString();
    rec.state = l.stopRequested ? 'stopped' : 'exited';
    if (l.tail === null) l.pending += `# ${rec.endedAt} ${rec.state} (exit ${code})\n`;
    this.scheduleFlush(l, true);
    for (const w of l.waiters) w.done({ why: 'exit', lines: this.since(l, w.fromSeq).slice(-50) });
    l.waiters.clear();
    this.fireOnExit(l);
    // The record holds the exit code now; the file only after the record is on disk.
    void Promise.all([l.flushing, this.save()])
      .then(() => rm(this.exitFile(rec.id), { force: true }))
      .catch((e: unknown) => this.say(`bg: exit file of ${rec.id} not removed: ${String(e)}`))
      .then(() => l.setClosed());
  }

  private ingest(l: Live, k: 'out' | 'err', chunk: string): void {
    // Any output is life, a progress bar with no newline included.
    l.lastLineMs = Date.now();
    const parts = (l.partial[k] + chunk).split(/\r\n|\n|\r/);
    l.partial[k] = parts.pop() ?? '';
    for (const p of parts) this.line(l, k, p);
    // A line that never ends (a progress bar) is still output.
    if (l.partial[k].length > MAX_LINE) {
      this.line(l, k, l.partial[k]);
      l.partial[k] = '';
    }
  }

  private line(l: Live, k: 'out' | 'err', rawIn: string): void {
    // A key a command printed must not reach the ring or the log file on disk (TODO -406).
    const raw = redactKnown(rawIn);
    const text = `${new Date().toISOString().slice(11, 23)}${k === 'err' ? ' !' : '  '} ${raw.length > MAX_LINE ? `${raw.slice(0, MAX_LINE)}…` : raw}`;
    if (l.tail === null) {
      l.pending += `${text}\n`;
      this.scheduleFlush(l);
    }
    l.lastLineMs = Date.now();
    this.took(l, text);
  }

  private keep(l: Live, text: string): void {
    l.ring.push({ seq: ++l.seq, text });
    const cap = this.opts.ringLines ?? DEFAULT_RING;
    if (l.ring.length > cap) l.ring.splice(0, l.ring.length - cap);
  }

  /** A new line, in the log's own format: kept, then shown to every wait and watch. */
  private took(l: Live, text: string): void {
    this.keep(l, text);
    const raw = text.slice(15);

    for (const w of [...l.waiters]) {
      if (w.re !== null && w.re.test(raw)) {
        l.waiters.delete(w);
        w.done({ why: 'match', lines: this.since(l, w.fromSeq).filter((x) => w.re?.test(x.slice(15)) === true) });
      } else if (w.failFast && FAIL_LINE.test(raw)) {
        // The first failure ends the wait while the process keeps running: the
        // model can read the error now instead of after the whole suite.
        l.waiters.delete(w);
        w.done({ why: 'failure', lines: this.since(l, w.fromSeq).slice(-30) });
      }
    }
    for (const w of [...l.watches.values()]) {
      if (!w.re.test(raw)) continue;
      this.unwatch(l, w.id);
      this.fire(l, w, 'match', this.since(l, 0).slice(-5));
    }
  }

  private since(l: Live, fromSeq: number): string[] {
    return l.ring.filter((x) => x.seq > fromSeq).map((x) => x.text);
  }

  // --- log file -----------------------------------------------------------

  private scheduleFlush(l: Live, now = false): void {
    if (now || l.pending.length > 64 * 1024) {
      if (l.flushTimer !== undefined) clearTimeout(l.flushTimer);
      l.flushTimer = undefined;
      this.flush(l);
      return;
    }
    if (l.flushTimer !== undefined) return;
    l.flushTimer = setTimeout(() => {
      l.flushTimer = undefined;
      this.flush(l);
    }, 200);
    l.flushTimer.unref?.();
  }

  private flush(l: Live): Promise<void> {
    const text = l.pending;
    l.pending = '';
    if (text === '') return l.flushing;
    const file = this.logFile(l.rec.id);
    const cap = this.opts.logCapBytes ?? DEFAULT_LOG_CAP;
    l.flushing = l.flushing
      .then(async () => {
        // One burst can be larger than the cap (a build dumping 20 MB between
        // two flush timers). Checking once per flush let that burst grow the
        // file past the cap untouched, so the text is written in line-aligned
        // pieces no bigger than the cap and the cap is checked between them.
        for (const piece of piecesOf(text, cap)) {
          const bytes = Buffer.byteLength(piece, 'utf8');
          if (l.logBytes > 0 && l.logBytes + bytes > cap) {
            await rm(`${file}.1`, { force: true });
            await rename(file, `${file}.1`);
            l.logBytes = 0;
          }
          await appendFile(file, piece, 'utf8');
          l.logBytes += bytes;
        }
      })
      .catch((e: unknown) => {
        if (l.rec.logError === undefined) this.say(`bg: log of ${l.rec.id} not written: ${String(e)}`);
        l.rec.logError = String(e);
      });
    return l.flushing;
  }

  /** Every pending write of one process, done. For tests and shutdown. */
  async flushed(id: string): Promise<void> {
    const l = this.live.get(id);
    if (l === undefined) return;
    if (l.flushTimer !== undefined) clearTimeout(l.flushTimer);
    l.flushTimer = undefined;
    await this.flush(l);
  }

  // --- reading ------------------------------------------------------------

  output(id: string, o: { tail?: number; grep?: string } = {}): { ok: true; text: string; rec: BgRecord } | { ok: false; error: string } {
    const rec = this.records.get(id);
    if (rec === undefined) return { ok: false, error: `no background process ${id}` };
    const l = this.live.get(id);
    if (l === undefined) {
      return { ok: false, error: `${id} is from before the last restart (${rec.state}); its output is only in ${this.logFile(id)}` };
    }
    let lines = l.ring.map((x) => x.text);
    if (o.grep !== undefined && o.grep !== '') {
      const re = compile(o.grep);
      if ('error' in re) return { ok: false, error: re.error };
      lines = lines.filter((x) => re.test(x.slice(15)));
    }
    const n = Math.max(1, Math.min(this.opts.ringLines ?? DEFAULT_RING, Math.floor(o.tail ?? 100)));
    const shown = lines.slice(-n);
    const head = `${rec.id} "${rec.name}" ${stateWords(rec)}; ${shown.length} of ${lines.length} line(s)${o.grep ? ` matching /${o.grep}/` : ''}` +
      (l.ring.length > 0 && l.ring[0]!.seq > 1 ? `; older output is in ${this.logFile(id)}` : '') +
      (rec.logError !== undefined ? `; LOG FILE NOT WRITTEN: ${rec.logError}` : '');
    return { ok: true, rec, text: clip(`${head}\n${shown.join('\n') || '(no output yet)'}`) };
  }

  /**
   * Resolve when `pattern` matches output printed AFTER this call, when the
   * process ends, or at the timeout. Never rejects.
   */
  wait(
    id: string,
    o: { pattern?: string; timeoutMs: number; signal?: AbortSignal; failFast?: boolean; quietMs?: number },
  ): Promise<{ ok: true; why: WaitWhy; lines: string[]; rec: BgRecord } | { ok: false; error: string }> {
    const rec = this.records.get(id);
    if (rec === undefined) return Promise.resolve({ ok: false, error: `no background process ${id}` });
    const l = this.live.get(id);
    if (l === undefined) return Promise.resolve({ ok: false, error: `${id} is from before the last restart (${rec.state}); nothing is running to wait for` });
    let re: RegExp | null = null;
    if (o.pattern !== undefined && o.pattern !== '') {
      const c = compile(o.pattern);
      if ('error' in c) return Promise.resolve({ ok: false, error: c.error });
      re = c;
    }
    if (rec.state !== 'running') {
      return Promise.resolve({ ok: true, why: 'exit', lines: l.ring.slice(-20).map((x) => x.text), rec });
    }
    return new Promise((res) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let quiet: ReturnType<typeof setInterval> | undefined;
      const onAbort = (): void => finish({ why: 'aborted', lines: this.since(l, w.fromSeq).slice(-20) });
      const finish = (r: { why: WaitWhy; lines: string[] }): void => {
        if (timer !== undefined) clearTimeout(timer);
        if (quiet !== undefined) clearInterval(quiet);
        o.signal?.removeEventListener('abort', onAbort);
        l.waiters.delete(w);
        res({ ok: true, ...r, rec });
      };
      const w: Waiter = { fromSeq: l.seq, re, failFast: o.failFast === true, done: finish };
      l.waiters.add(w);
      timer = setTimeout(() => finish({ why: 'timeout', lines: this.since(l, w.fromSeq).slice(-20) }), Math.max(0, o.timeoutMs));
      const quietMs = o.quietMs;
      if (quietMs !== undefined && quietMs < o.timeoutMs) {
        // Silence is measured from the last line ever printed, not from this
        // call: a process already silent for a while is reported sooner. But
        // one ALREADY reported quiet is measured from this call: measured
        // 2026-11-07 (session cb9327ac), the second bg_wait on a proof waiting
        // for a test slot came back in 5 s, so the worker polled bg_output instead.
        const from = Date.now() - l.lastLineMs >= quietMs ? Date.now() : 0;
        quiet = setInterval(() => {
          if (Date.now() - Math.max(l.lastLineMs, from) >= quietMs) finish({ why: 'quiet', lines: l.ring.slice(-5).map((x) => x.text) });
        }, Math.min(5_000, quietMs));
      }
      if (o.signal !== undefined) {
        if (o.signal.aborted) onAbort();
        else o.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  // --- stopping -----------------------------------------------------------

  /**
   * Kill the whole tree and say what was measured. A record that already
   * exited is still swept by its run marker: `server &` leaves a child whose
   * shell is gone.
   */
  async stop(id: string, reason: 'stop' | 'restart' | 'delete' = 'stop'): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
    const rec = this.records.get(id);
    if (rec === undefined) return { ok: false, error: `no background process ${id}` };
    const l = this.live.get(id);
    if (l === undefined) return { ok: false, error: `${id} is from before the last restart (${rec.state}); Senka holds no handle to it` };
    const wasRunning = rec.state === 'running';
    l.stopRequested = true;
    const rootExited = l.child.exitCode !== null || l.child.signalCode !== null || (l.tail !== null && !wasRunning);
    const left = await (this.opts.killTree ?? killTree)(l.child, l.startedMs, l.runId, rootExited);
    // `close` follows the kill; bounded so a handle held elsewhere cannot hang this.
    await Promise.race([l.closed, new Promise((r) => setTimeout(r, 5_000).unref?.())]);
    const outcome =
      left === undefined ? 'process tree kill NOT confirmed (a lookup failed)' : left.length === 0 ? 'process tree killed' : `KILL FAILED: still running: pid ${left.join(', ')}`;
    rec.note = outcome;
    void this.save();
    // Unconfirmed is not stopped: a lookup that failed says nothing about
    // whether the tree is gone, and ok: true would let the model start a
    // second server on a port the first may still hold.
    if (left === undefined || left.length > 0) return { ok: false, error: `${id}: ${outcome}` };
    if (wasRunning && reason !== 'delete') {
      try {
        await this.opts.onStop?.(rec, reason);
      } catch (e) {
        this.say(`bg: stop notice not written for ${id}: ${String(e)}`);
      }
    }
    return { ok: true, text: `${id} "${rec.name}" ${wasRunning ? 'stopped' : `had already ${rec.state === 'stopped' ? 'been stopped' : 'exited'}`}; ${outcome}` };
  }

  /** Session deleted: its processes go with it, and so do its watches. */
  async killSession(sessionId: string): Promise<string[]> {
    const mine = [...this.live.values()].filter((l) => l.rec.sessionId === sessionId);
    for (const [k, p] of this.pendingResume) if (p.sessionId === sessionId) this.pendingResume.delete(k);
    for (const l of mine) l.watches.clear();
    const out: string[] = [];
    for (const l of mine) {
      if (l.rec.state !== 'running') continue;
      const r = await this.stop(l.rec.id, 'delete');
      out.push(r.ok ? r.text : r.error);
    }
    return out;
  }

  /**
   * Daemon going down: every tree killed, the index written. `keep`: jobs a
   * restart leaves running under their own hosts, for the next daemon's `init`.
   */
  async shutdown(keep: ReadonlySet<string> = new Set()): Promise<string[]> {
    this.shuttingDown = true;
    if (this.resumeTimer !== undefined) clearInterval(this.resumeTimer);
    this.resumeTimer = undefined;
    this.pendingResume.clear();
    // Nothing was ever started here: nothing to kill, nothing new to write.
    // Kept free of I/O so an exit for restart is not delayed by it.
    if (this.live.size === 0) return [];
    const out: string[] = [];
    for (const l of this.live.values()) {
      if (l.rec.state === 'running' && l.rec.hosted === true && keep.has(l.rec.id)) {
        await this.release(l);
        out.push(`${l.rec.id} "${l.rec.name}" goes on without Senka`);
        continue;
      }
      l.watches.clear();
      if (l.rec.state !== 'running') continue;
      const r = await this.stop(l.rec.id, 'restart');
      out.push(r.ok ? r.text : r.error);
    }
    await Promise.all([...this.live.values()].map((l) => this.flush(l)));
    await this.save();
    return out;
  }

  /** Let go of a job without ending it: from here its host writes the log. */
  private async release(l: Live): Promise<void> {
    l.released = true;
    if (l.tail !== null) {
      clearTimeout(l.tail.timer);
      l.rec.logAt = l.tail.at - Buffer.byteLength(l.tail.rest, 'utf8');
      return;
    }
    const child = l.child as ChildProcess;
    for (const k of ['out', 'err'] as const) {
      if (l.partial[k] !== '') this.line(l, k, l.partial[k]);
      l.partial[k] = '';
    }
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
    await this.flushed(l.rec.id);
    l.rec.logAt = l.logBytes;
  }

  // --- watches ------------------------------------------------------------

  /** The record carries the watches, so a restart keeps them. */
  private saveWatches(l: Live): void {
    l.rec.watches = [...l.watches.values()].map(({ pattern, message, resume, by }) => ({
      pattern, resume, ...(message !== undefined ? { message } : {}), ...(by !== undefined ? { by } : {}),
    }));
    void this.save();
  }

  private unwatch(l: Live, id: string): void {
    l.watches.delete(id);
    this.saveWatches(l);
  }

  addWatch(id: string, o: { pattern: string; message?: string; resume?: boolean; by?: string }): { ok: true; text: string } | { ok: false; error: string } {
    const rec = this.records.get(id);
    if (rec === undefined) return { ok: false, error: `no background process ${id}` };
    const l = this.live.get(id);
    if (l === undefined || rec.state !== 'running') return { ok: false, error: `${id} is not running (${rec.state}); there is nothing to watch` };
    const re = compile(o.pattern);
    if ('error' in re) return { ok: false, error: re.error };
    if (l.watches.size >= 8) return { ok: false, error: `${id} already has 8 watches` };
    const wid = randomBytes(3).toString('hex');
    const message = o.message?.trim().slice(0, 120);
    l.watches.set(wid, {
      id: wid,
      re,
      pattern: o.pattern,
      resume: o.resume === true,
      ...(message !== undefined && message !== '' ? { message } : {}),
      ...(o.by !== undefined ? { by: o.by } : {}),
    });
    this.saveWatches(l);
    return {
      ok: true,
      text:
        `watching ${id} "${rec.name}" for /${o.pattern}/ (or an exit with an error); ` +
        `the owner is notified${o.resume === true ? ' and this session gets a follow-up message with the matching lines' : ''}. ` +
        `It fires once. It ends if the process is stopped or the session is deleted${rec.hosted === true ? '; a restart of Senka keeps it' : ', or Senka restarts'}.`,
    };
  }

  private fireOnExit(l: Live): void {
    if (l.stopRequested) {
      // Stopped on purpose: nobody is told about the exit they caused.
      l.watches.clear();
      return;
    }
    const code = l.rec.exitCode;
    // A long job nobody watches must not fail unseen (owner, 2026-11-21): said in its session, never pushed.
    if (l.watches.size === 0 && code !== 0) {
      this.fire(l, { id: 'exit', re: /$^/, pattern: '', resume: false, ...(l.rec.by !== undefined ? { by: l.rec.by } : {}) }, 'exit', l.ring.slice(-10).map((x) => x.text), true);
    }
    for (const w of [...l.watches.values()]) {
      this.unwatch(l, w.id);
      this.fire(l, w, code !== 0 ? 'exit' : 'ended', l.ring.slice(-10).map((x) => x.text));
    }
  }

  private fire(l: Live, w: Watch, kind: WatchEvent['kind'], lines: string[], unwatched = false): void {
    const e: WatchEvent = {
      kind,
      ...(unwatched ? { unwatched: true } : {}),
      procId: l.rec.id,
      name: l.rec.name,
      sessionId: l.rec.sessionId,
      ...(w.by !== undefined ? { by: w.by } : {}),
      pattern: w.pattern,
      ...(w.message !== undefined ? { message: w.message } : {}),
      resume: w.resume,
      exitCode: l.rec.exitCode,
      lines,
    };
    try {
      const p = this.opts.onWatch?.(e);
      if (p instanceof Promise) p.catch((err: unknown) => this.say(`bg: watch handler failed for ${l.rec.id}: ${String(err)}`));
    } catch (err) {
      this.say(`bg: watch handler failed for ${l.rec.id}: ${String(err)}`);
    }
    if (w.resume && kind !== 'ended' && this.opts.resume !== undefined) {
      const what = kind === 'match' ? `printed a line matching /${w.pattern}/` : `exited with code ${String(l.rec.exitCode)}`;
      const text =
        `[Senka, background watch] ${l.rec.id} "${l.rec.name}" ${what}.` +
        (w.message !== undefined ? ` Your note: ${w.message}.` : '') +
        `\nLast lines:\n${lines.join('\n')}\n\nContinue the work this was waiting for.`;
      this.pendingResume.set(`${l.rec.id}:${w.id}`, { sessionId: l.rec.sessionId, text, ...(w.by !== undefined ? { by: w.by } : {}) });
      this.deliverResumes();
    }
  }

  /** Send queued follow-ups to sessions that are idle; the rest wait for the next poll. */
  private deliverResumes(): void {
    const r = this.opts.resume;
    if (r === undefined) return;
    for (const [k, p] of this.pendingResume) {
      let idle: boolean;
      try {
        idle = r.isIdle(p.sessionId);
      } catch {
        idle = false;
      }
      if (!idle) continue;
      this.pendingResume.delete(k);
      r.send(p.sessionId, p.text, p.by).catch((e: unknown) => {
        const msg = String(e);
        // Lost a race with a turn that just started: queued again, once.
        if (/already running a turn/.test(msg) && !this.shuttingDown) this.pendingResume.set(k, p);
        else this.say(`bg: follow-up to session ${p.sessionId} not delivered: ${msg}`);
      });
    }
    if (this.pendingResume.size > 0 && this.resumeTimer === undefined && !this.shuttingDown) {
      this.resumeTimer = setInterval(() => this.deliverResumes(), RESUME_POLL_MS);
      this.resumeTimer.unref?.();
    } else if (this.pendingResume.size === 0 && this.resumeTimer !== undefined) {
      clearInterval(this.resumeTimer);
      this.resumeTimer = undefined;
    }
  }

  pendingResumes(sessionId?: string): number {
    if (sessionId === undefined) return this.pendingResume.size;
    return [...this.pendingResume.values()].filter((p) => p.sessionId === sessionId).length;
  }
}

/**
 * Said beside a timeout that waited for a pattern: whether the pattern could
 * EVER have matched. A pattern guessed from another repository's proof
 * (`proof: GREEN` for Senka's `PROOF GREEN`) times out forever and looks
 * exactly like a slow process; this tells the two apart on the first timeout.
 */
export function patternHint(out: { ok: true; text: string } | { ok: false; error: string }, pattern: string): string {
  if (!out.ok) return '';
  const lines = out.text.split('\n').slice(1);
  let loose: RegExp;
  try {
    loose = new RegExp(pattern, 'i');
  } catch {
    return '';
  }
  const near = lines.find((x) => loose.test(x));
  if (near !== undefined) return `. Your pattern is case-sensitive and matches this line only ignoring case: ${near.trim()}`;
  return '. Your pattern matched NO line printed so far. If you are waiting for the run to end, call bg_wait WITHOUT pattern: the exit code is the verdict';
}

/** A line of a job's log, as `line` and bg-host.mjs write it; `#` lines are the log's own. */
const LOG_LINE = /^\d\d:\d\d:\d\d\.\d{3}(?:  | !) /;

async function readFrom(file: string, from: number, to?: number): Promise<string> {
  const f = await open(file, 'r');
  try {
    const n = Math.max(0, (to ?? (await f.stat()).size) - from);
    const buf = Buffer.alloc(n);
    const { bytesRead } = await f.read(buf, 0, n, from);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await f.close();
  }
}

function stateWords(r: BgRecord): string {
  switch (r.state) {
    case 'running':
      return `running (pid ${r.pid ?? '?'})`;
    case 'exited':
      return `exited with code ${r.exitCode}`;
    case 'stopped':
      return 'stopped';
    case 'lost':
      return 'lost at restart';
  }
}

function listText(rows: readonly (BgRecord & { age: string })[]): string {
  if (rows.length === 0) return 'no background processes in this session';
  return rows
    .map(
      (r) =>
        `${r.id}  ${stateWords(r)}  age ${r.age}  "${r.name}"\n    ${r.command.length > 200 ? `${r.command.slice(0, 200)}…` : r.command}` +
        (r.note !== undefined ? `\n    ${r.note}` : ''),
    )
    .join('\n');
}

// ---------------------------------------------------------------------------
// The tool runner the agent loop calls, AFTER the same gate every tool passes.

export interface BgBinding {
  readonly procs: BackgroundProcs;
  readonly sessionId: string;
  /** The turn's actor, carried onto records and watches. */
  readonly by?: string;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * One background tool call. Policy is consulted HERE, immediately before the
 * effect -- the same `gate` (built-in decision, commit gate, owner hooks) that
 * `execute` uses, with the same handling of an unanswered `ask`.
 */
/**
 * The file a command sends its own output to (`> f`, `>> f`, `1> f`, `&> f`),
 * or null. Measured 2026-11-29, session 944a6769: a render written to a log
 * left bg_wait with "(no new output)"; the worker followed the log with bash,
 * a charged step each, and the 60-step turn ended while the render still ran.
 * shortcut: a ` > x` inside a quoted argument reads as a redirect too; the cost is one extra sentence.
 */
export function redirectedOutput(command: string): string | null {
  for (const m of command.matchAll(/(?:^|\s)[&1]?>>?\s*(?!&)([^\s;&|<>()'"]+)/g)) {
    if (m[1] !== '/dev/null' && m[1]!.toLowerCase() !== 'nul') return m[1]!;
  }
  return null;
}

export const alreadyRuns = (r: BgRecord): string =>
  `Not started: this same command already runs in this folder as ${r.id} (since ${r.startedAt}). Wait for it with bg_wait, or end it with bg_stop first.`;

export async function runBgTool(call: ToolCall, ctx: PolicyContext, bg: BgBinding, signal?: AbortSignal): Promise<ToolResult> {
  const verdict = await gate(call, ctx);
  if (verdict.kind === 'deny') return { ok: false, error: `Refused by policy: ${verdict.reason}` };
  if (verdict.kind === 'ask' && ctx.approved?.has(verdict.fingerprint) !== true) {
    return { ok: false, needsApproval: true, reason: verdict.reason, fingerprint: verdict.fingerprint };
  }

  const inp = call.input;
  const id = str(inp['id']);
  // A worker reaches only its own session's processes. Answered as "no such"
  // rather than "not yours": another session's ids are not this one's business.
  const own = (): string | null => {
    const r = bg.procs.get(id);
    return r === undefined || r.sessionId !== bg.sessionId ? `no background process ${id} in this session` : null;
  };

  try {
    switch (call.tool) {
      case 'bg_start': {
        const command = str(inp['command']);
        if (command.trim() === '') return { ok: false, error: 'command must not be empty' };
        const cwd = resolve(ctx.workDir, str(inp['cwd']) === '' ? '.' : str(inp['cwd']));
        const st = await stat(cwd).catch(() => null);
        if (st === null || !st.isDirectory()) return { ok: false, error: `no such folder: ${cwd}` };
        const twin = bg.procs.twin(bg.sessionId, command, cwd);
        if (twin !== undefined) return { ok: false, error: alreadyRuns(twin) };
        const name = str(inp['name']);
        const r = bg.procs.start({ sessionId: bg.sessionId, command, cwd, ...(name !== '' ? { name } : {}), ...(bg.by !== undefined ? { by: bg.by } : {}) });
        if (!r.ok) return { ok: false, error: r.error };
        // A command that dies at once (typo, missing script) is said NOW, with
        // its output, rather than reported as a running server.
        const early = await bg.procs.wait(r.rec.id, { timeoutMs: bg.procs.startGraceMs });
        const out = bg.procs.output(r.rec.id, { tail: 30 });
        const shown = out.ok ? out.text : '';
        if (early.ok && early.why === 'exit' && r.rec.exitCode !== 0) {
          return { ok: false, error: `${r.rec.id} exited at once with code ${r.rec.exitCode}\n${shown}` };
        }
        // Code 0 within the grace is a command that finished, not a server that
        // is up: it used to be reported as "keeps running after this turn".
        if (early.ok && early.why === 'exit') {
          return {
            ok: true,
            content: `${r.rec.id} "${r.rec.name}" exited at once with code 0 -- nothing is left running. If it was meant to stay up, it did not.\n${shown}`,
          };
        }
        const file = redirectedOutput(command);
        return {
          ok: true,
          content:
            `started ${r.rec.id} "${r.rec.name}" (pid ${r.rec.pid ?? '?'}) in ${cwd}. ` +
            'It keeps running after this turn, with no time limit, and through a restart of Senka while this session still waits for it. ' +
            `Use bg_wait / bg_output / bg_stop with id ${r.rec.id}.` +
            (file === null
              ? ''
              : ` Its output goes to ${file}, so bg_output and bg_wait will not show its progress. Wait for it with bg_wait (no pattern, timeoutSec up to 600): ` +
                `a wait on a process that is still running is not charged to a step-capped turn, while every bash look at ${file} is one step. Read the file once it has ended.`) +
            `\n${shown}`,
        };
      }

      case 'bg_list':
        return { ok: true, content: listText(bg.procs.list(bg.sessionId)) };

      case 'bg_output': {
        const bad = own();
        if (bad !== null) return { ok: false, error: bad };
        const tail = num(inp['tail']);
        const grep = str(inp['grep']);
        const r = bg.procs.output(id, { ...(tail !== undefined ? { tail } : {}), ...(grep !== '' ? { grep } : {}) });
        if (!r.ok) return { ok: false, error: r.error };
        // A run that already ended non-zero is said FIRST, in the same words
        // bg_wait uses, so a run read through bg_output is counted as failed
        // too (stall-guard failedRunKey, TODO -312): a session that followed a
        // red proof with bg_output never got a failed call, and only the
        // 20-minute stall notice ever fired.
        const failed = r.rec.state === 'exited' && r.rec.exitCode !== null && r.rec.exitCode !== 0;
        return { ok: true, content: failed ? `${id}: the process ended: ${stateWords(r.rec)}\n${r.text}` : r.text };
      }

      case 'bg_wait': {
        const bad = own();
        if (bad !== null) return { ok: false, error: bad };
        const sec = Math.max(1, Math.min(MAX_WAIT_SEC, num(inp['timeoutSec']) ?? 60));
        const pattern = str(inp['pattern']);
        const r = await bg.procs.wait(id, {
          timeoutMs: sec * 1000,
          failFast: true,
          quietMs: QUIET_MS,
          ...(pattern !== '' ? { pattern } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        if (!r.ok) return { ok: false, error: r.error };
        const head =
          r.why === 'match'
            ? `matched /${pattern}/; ${r.rec.state === 'running' ? 'still ' : ''}${stateWords(r.rec)}`
            : r.why === 'exit'
              ? `the process ended: ${stateWords(r.rec)}`
              : r.why === 'aborted'
                ? 'stopped by you'
                : r.why === 'failure'
                  ? `a FAILURE was printed; the process is still ${stateWords(r.rec)}. Read the error below and fix it now -- do not wait for the rest`
                  : r.why === 'quiet'
                    ? `no output at all for ${Math.round(QUIET_MS / 60_000)} min; still ${stateWords(r.rec)}. Silent is not the same as hung -- a build can be quiet: read bg_output, then decide whether to wait again or stop it`
                    : `timed out after ${sec} s${pattern !== '' ? ` without /${pattern}/` : ''}; still ${stateWords(r.rec)}` +
                      (pattern !== '' ? patternHint(bg.procs.output(id, { tail: 400 }), pattern) : '');
        const text = `${id}: ${head}\n${r.lines.join('\n') || '(no new output)'}`;
        // A timeout or an exit is not a failure of the call; the model reads the head.
        // A printed FAILURE is: returned as ok, the stall check never counted it,
        // and a proof that failed twice read as "no failed calls" (2026-10-10).
        // A pattern such as `PROOF` also matches `PROOF FAIL`: a match whose lines
        // carry a failure is a failure, or the stall check is blind to it again.
        const failed =
          r.why === 'failure' ||
          (r.why === 'match' && r.lines.some((x) => FAIL_LINE.test(x.slice(15)))) ||
          (r.why === 'exit' && r.rec.exitCode !== 0 && r.rec.state === 'exited');
        return failed ? { ok: false, error: clip(text) } : { ok: true, content: clip(text) };
      }

      case 'bg_stop': {
        const bad = own();
        if (bad !== null) return { ok: false, error: bad };
        const r = await bg.procs.stop(id);
        return r.ok ? { ok: true, content: r.text } : { ok: false, error: r.error };
      }

      case 'bg_watch': {
        const bad = own();
        if (bad !== null) return { ok: false, error: bad };
        const pattern = str(inp['pattern']);
        if (pattern === '') return { ok: false, error: 'pattern must not be empty' };
        const message = str(inp['message']);
        const r = bg.procs.addWatch(id, {
          pattern,
          ...(message !== '' ? { message } : {}),
          resume: inp['resume'] === true,
          ...(bg.by !== undefined ? { by: bg.by } : {}),
        });
        return r.ok ? { ok: true, content: r.text } : { ok: false, error: r.error };
      }

      default:
        return { ok: false, error: `unknown tool: ${call.tool}` };
    }
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

// ---------------------------------------------------------------------------
// HTTP: the owner's "Procesi" list. Owner-only; the daemon checks before calling.

export async function bgRoute(
  procs: BackgroundProcs,
  method: string,
  path: string,
  query: URLSearchParams,
): Promise<{ status: number; body: unknown }> {
  if (path === '/api/bg' && method === 'GET') {
    return { status: 200, body: { ok: true, ...procs.summary(), processes: procs.list() } };
  }
  const m = /^\/api\/bg\/(bg-[0-9a-f]+)\/(output|stop)$/.exec(path);
  if (m === null) return { status: 404, body: { ok: false, error: 'not found' } };
  const [, id, action] = m as unknown as [string, string, string];
  if (action === 'output' && method === 'GET') {
    const tail = Number(query.get('tail') ?? 200);
    const grep = query.get('grep') ?? '';
    const r = procs.output(id, { tail: Number.isFinite(tail) ? tail : 200, ...(grep !== '' ? { grep } : {}) });
    return r.ok ? { status: 200, body: { ok: true, text: r.text, record: r.rec } } : { status: 404, body: { ok: false, error: r.error } };
  }
  if (action === 'stop' && method === 'POST') {
    const r = await procs.stop(id);
    return r.ok ? { status: 200, body: { ok: true, text: r.text } } : { status: 409, body: { ok: false, error: r.error } };
  }
  return { status: 405, body: { ok: false, error: 'method not allowed' } };
}
