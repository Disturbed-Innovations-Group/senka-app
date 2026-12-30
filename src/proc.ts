/**
 * Running a child process that is guaranteed to END.
 *
 * `spawn` plus `on('close')` has exactly one way out: the child exiting. A
 * command that waits on stdin, or starts a server in the foreground, never
 * does -- and the worker that asked for it hangs with it, forever, while the
 * Stop button only takes effect between steps.
 *
 * Three things end a run early here: a timeout, an AbortSignal (the Stop
 * button), and a shell that exited while something it started in the
 * background still holds its output open. Each one kills the WHOLE process
 * tree, not just the child. On Windows the child is `bash.exe`, and whatever it
 * started -- node, git, a test runner -- are its children; `child.kill()` ends
 * bash and leaves those running, holding the stdout pipe, so `close` would
 * still never fire.
 */

import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { findBash } from './shell.ts';
import { belowNormalNote, lowerIfBackground } from './worker-priority.ts';

export interface RunOptions {
  readonly cwd?: string;
  /** Absent or <= 0 means no timeout. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Written to stdin, which is then closed. Absent: stdin is closed at once. */
  readonly stdin?: string;
  /**
   * Asked at `timeoutMs`, before the kill: whoever takes the live process
   * (background.ts `adopt`) answers with its id, and this run ends with
   * `handedOver` while the process goes on. null: nobody took it, it is killed.
   */
  readonly handOver?: (p: HandedProcess) => string | null;
}

/** A process still running at its limit, with what it has printed so far. */
export interface HandedProcess {
  readonly child: ChildProcess;
  readonly runId: string;
  readonly startedAt: number;
  readonly text: string;
}

export type KillReason = 'timeout' | 'aborted' | 'orphan';

export interface RunResult {
  readonly code: number;
  readonly text: string;
  /** Set when the run was ended by us rather than by the process. */
  readonly killed?: KillReason;
  /** The id it goes on under, when `handOver` took it. */
  readonly handedOver?: string;
  /**
   * Pids that were still alive after the kill. Empty means the kill was
   * CONFIRMED, not merely attempted.
   */
  readonly survivors?: readonly number[];
  /** Raw stdout bytes, for callers that read binary output. */
  readonly stdout: Buffer;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Every process descended from `root`, found by ParentProcessId.
 *
 * `taskkill /T` walks the tree from a LIVE parent. When bash has already
 * exited -- `server &` with no `wait` -- there is no parent to walk from, yet
 * Windows still records the dead parent's pid on each child. Children created
 * before `since` are excluded, so a pid the system reused for an unrelated
 * process cannot drag that process's children in.
 */
/**
 * How long one tree lookup (WMI through powershell.exe, or a /proc scan
 * through bash) may take before it counts as failed -- and a failed lookup
 * makes the kill UNCONFIRMED. Measured 2026-09-29: at 15 s, a busy machine
 * (a full test run beside other sessions) routinely timed out just starting
 * powershell.exe, so a kill that had worked was reported as unconfirmed and
 * `bash-timeout.test.ts` failed on clean main 2 runs in 3.
 */
const LOOKUP_TIMEOUT_MS = 30_000;

function descendants(root: number, since: number): Promise<number[] | null> {
  const script =
    `$since=[DateTime]::FromFileTimeUtc(${BigInt(since) * 10_000n + 116_444_736_000_000_000n});` +
    `$all=@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate);` +
    `$want=@{${root}=1};$more=$true;` +
    `while($more){$more=$false;foreach($p in $all){` +
    `if($want.ContainsKey([int]$p.ParentProcessId) -and -not $want.ContainsKey([int]$p.ProcessId) -and $p.CreationDate.ToUniversalTime() -ge $since){` +
    `$want[[int]$p.ProcessId]=1;$more=$true}}};` +
    `($want.Keys | Where-Object { $_ -ne ${root} }) -join ','`;
  return new Promise((res) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: LOOKUP_TIMEOUT_MS },
      (err, stdout) => {
        // null, never []: a lookup that failed must not read as "nothing to kill".
        if (err !== null) return res(null);
        res(
          stdout
            .trim()
            .split(',')
            .map((s) => Number(s))
            .filter((n) => Number.isInteger(n) && n > 0),
        );
      },
    );
  });
}

/**
 * Windows pids of every msys process carrying this run's marker.
 *
 * The case ParentProcessId cannot reach: `node server.js &` under Git Bash
 * is launched through an msys fork that exits, so the server's recorded
 * parent is a pid that no longer exists and no walk from bash leads to it.
 * Measured 2026-09-24: the orphan's parent was 31428, which was gone. What
 * it does keep is the environment it inherited, and msys exposes that --
 * and the real Windows pid -- under /proc for every process it launched.
 */
function marked(runId: string): Promise<number[] | null> {
  const bash = findBash();
  // No Git Bash means no msys process can exist to be found: a real empty.
  if (bash === null) return Promise.resolve([]);
  const script =
    'for p in /proc/[0-9]*; do ' +
    `if tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qx '${RUN_ENV}=${runId}'; then cat "$p/winpid" 2>/dev/null; fi; ` +
    'done';
  return new Promise((res) => {
    execFile(bash, ['--noprofile', '--norc', '-c', script], { windowsHide: true, timeout: LOOKUP_TIMEOUT_MS }, (err, stdout) => {
      if (err !== null && stdout === '') return res(null);
      res(
        stdout
          .split(/\s+/)
          .map((s) => Number(s))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    });
  });
}

/**
 * Whether `pid` is a process whose command line holds `word`; null when the
 * system did not answer. A pid alone proves nothing: Windows hands it out again.
 */
export async function runsWith(pid: number, word: string): Promise<boolean | null> {
  if (!alive(pid)) return false;
  if (process.platform === 'linux') {
    return await readFile(`/proc/${pid}/cmdline`, 'utf8').then((s) => s.includes(word), () => false);
  }
  const [file, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`]] as const
    : ['ps', ['-o', 'command=', '-p', String(pid)]] as const;
  return await new Promise((res) => {
    execFile(file, [...args], { windowsHide: true, timeout: LOOKUP_TIMEOUT_MS }, (err, stdout) => res(err !== null ? null : stdout.includes(word)));
  });
}

/** Set in every run's environment, so its processes can be found without their parents. */
export const RUN_ENV = 'SENKA_RUN';

/**
 * Variables the DAEMON needs and a worker's own commands must not inherit.
 *
 * `SENKA_REAL_CLI=1` (run-daemon.ps1) lets this process start the
 * subscription CLIs. Inherited by a worker's `npm test`, it switched on the
 * tests that call the REAL Codex: on 2026-10-01, with that quota spent, every
 * proof run from a Senka session failed on tiers.test.ts and blocked the
 * commit eight times in an hour, while the same proof from a terminal passed.
 */
const DAEMON_ONLY_ENV: readonly string[] = ['SENKA_REAL_CLI'];

/**
 * The environment for a command a worker runs: this process's, without the
 * daemon-only switches, plus `extra`.
 */
export function workerEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of DAEMON_ONLY_ENV) delete env[name];
  return { ...env, ...extra };
}

function taskkill(pid: number): Promise<void> {
  return new Promise((res) => {
    const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    k.on('error', () => res());
    k.on('close', () => res());
  });
}

/**
 * Kill a process and every descendant, and say which pids SURVIVED.
 *
 * Never throws: it runs on the way OUT of a failure, and an exception here
 * would replace the error the caller is about to report with one about
 * cleanup. The survivors are returned instead, so "killed" is a measurement
 * rather than an intention. `undefined` means the kill could not be
 * measured -- a lookup failed -- and is reported as unconfirmed.
 *
 * `rootExited`: the root pid is NOT touched once the root has exited. By the
 * time an orphan is noticed Windows may have handed that pid to an unrelated
 * process, and `taskkill /T` on it would kill that process and its whole
 * tree. Only the run's own marker is trusted then.
 */
export async function killTree(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  startedAt: number,
  runId?: string,
  rootExited = false,
): Promise<number[] | undefined> {
  const pid = child.pid;
  if (pid === undefined) return [];

  if (process.platform === 'win32') {
    // Enumerate FIRST, while the tree is intact: once the root dies, taskkill
    // can no longer walk from it, but the recorded parent pids still can.
    // A second of slack for clock granularity between Node and WMI.
    const [byParent, byMarker] = await Promise.all([
      rootExited ? Promise.resolve([] as number[]) : descendants(pid, startedAt - 1_000),
      runId === undefined ? Promise.resolve([] as number[]) : marked(runId),
    ]);
    const found = [...new Set([...(byParent ?? []), ...(byMarker ?? [])])].filter((p) => p !== pid);
    if (!rootExited) await taskkill(pid);
    for (const d of found) if (alive(d)) await taskkill(d);
    // Give the kernel a moment to reap before measuring.
    await new Promise((r) => setTimeout(r, 150));
    const left = (rootExited ? found : [pid, ...found]).filter(alive);
    // Something survived: that is measured and named. Nothing survived but a
    // lookup failed: that is NOT a confirmed kill.
    if (left.length > 0) return left;
    return byParent === null || byMarker === null ? undefined : [];
  }

  // Spawned with `detached: true`, so the child leads its own process group
  // and a negative pid addresses all of it.
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
  await new Promise((r) => setTimeout(r, 50));
  return alive(pid) ? [pid] : [];
}

/**
 * How long to wait for `close` once the run is being ended. The pipes normally
 * close at once; if something outside our reach still holds one, the run
 * returns anyway rather than inheriting that process's lifetime. Started
 * BEFORE the kill, so a kill that itself hangs cannot hold the run open.
 * Longer than one tree lookup: were it shorter, a slow but successful kill
 * would be cut off and blamed on "a process outside the kill".
 */
const CLOSE_GRACE_MS = LOOKUP_TIMEOUT_MS + 10_000;

/**
 * How long a shell may be gone while its output stays open. Longer than any
 * pipe takes to drain; short enough that `server &` without redirection is
 * noticed at once instead of at the timeout.
 */
const ORPHAN_WAIT_MS = 2_000;

export function runProcess(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolveRun) => {
    let settled = false;
    let killed: KillReason | undefined;
    let survivors: number[] | undefined;
    const chunks: Buffer[] = [];
    let text = '';
    const startedAt = Date.now();
    const runId = randomUUID();

    const child = spawn(file, [...args], {
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      env: workerEnv({ [RUN_ENV]: runId }),
      windowsHide: true,
      // Its own process group off Windows, so killTree can reach the group.
      detached: process.platform !== 'win32',
    });
    lowerIfBackground(child);

    const timers: NodeJS.Timeout[] = [];
    let exitCode: number | null = null;

    const finish = (code: number, extra = '', handedOver?: string): void => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      opts.signal?.removeEventListener('abort', onAbort);
      resolveRun({
        code,
        text: text + extra,
        stdout: Buffer.concat(chunks),
        ...(killed !== undefined ? { killed } : {}),
        ...(handedOver !== undefined ? { handedOver } : {}),
        ...(survivors !== undefined ? { survivors } : {}),
      });
    };

    const stop = (why: KillReason): void => {
      if (settled || killed !== undefined) return;
      // A timeout racing a command that already exited on its own is not a
      // timeout: the exit code is the truth, and the pipes will close.
      if (why !== 'orphan' && exitCode !== null) return;
      killed = why;
      timers.push(
        setTimeout(() => {
          // Reaching here means `close` never came: something outside the
          // kill's reach still holds the output. Whatever the kill measured,
          // it is NOT confirmed.
          survivors = undefined;
          finish(exitCode ?? -1, '\n[a process outside the kill still holds the output]');
        }, CLOSE_GRACE_MS),
      );
      killing = killTree(child, startedAt, runId, exitCode !== null)
        .then((left) => {
          survivors = left;
          // Survivors hold the pipes, so `close` will not come: end now.
          if (left !== undefined && left.length > 0) finish(exitCode ?? -1);
        })
        // killTree is written not to throw; if it ever does, the rejection
        // must not crash the daemon, and the kill is simply unconfirmed.
        .catch(() => {
          survivors = undefined;
        });
    };
    // `close` usually arrives while the kill is still measuring survivors;
    // finishing then would report the kill as unconfirmed when it succeeded.
    let killing: Promise<void> | undefined;

    const onAbort = (): void => stop('aborted');

    const onOut = (d: Buffer): void => { chunks.push(d); text += d.toString('utf8'); };
    const onErr = (d: Buffer): void => { text += d.toString('utf8'); };
    child.stdout?.on('data', onOut);
    child.stderr?.on('data', onErr);
    child.on('error', (e) => finish(127, `\n${e.message}`));
    child.on('exit', (code) => {
      if (settled) return;
      exitCode = code ?? -1;
      // The shell is gone. If `close` does not follow, something it started
      // is holding its output open.
      timers.push(setTimeout(() => stop('orphan'), ORPHAN_WAIT_MS));
    });
    child.on('close', (code) => {
      const c = code ?? exitCode ?? (killed !== undefined ? -1 : 0);
      if (killing === undefined) finish(c);
      else void killing.then(() => finish(c));
    });

    if (opts.stdin !== undefined) child.stdin?.end(opts.stdin, 'utf8');
    else child.stdin?.end();
    // A child that exits before reading stdin makes the write fail with EPIPE;
    // that is the child's exit to report, not a crash of the daemon.
    child.stdin?.on('error', () => {});

    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timers.push(setTimeout(() => {
        const id = !settled && killed === undefined && exitCode === null ? (opts.handOver?.({ child, runId, startedAt, text }) ?? null) : null;
        if (id === null) return stop('timeout');
        child.stdout?.off('data', onOut);
        child.stderr?.off('data', onErr);
        finish(-1, '', id);
      }, opts.timeoutMs));
    }
    if (opts.signal !== undefined) {
      if (opts.signal.aborted) stop('aborted');
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** The message a worker gets when its command was ended by us. Never silence. */
export function killedMessage(r: RunResult, timeoutMs: number | undefined): string | null {
  if (r.killed === undefined) return null;
  const what =
    r.killed === 'timeout'
      ? `timed out after ${timeoutMs} ms${belowNormalNote()}`
      : r.killed === 'aborted'
        ? 'stopped by you'
        : `the command exited (code ${r.code}) but left a background process holding its output; ` +
          'redirect a long-running process (`cmd > log 2>&1 &`) if it is meant to outlive the command';
  const outcome =
    r.survivors === undefined
      ? 'process tree kill not confirmed'
      : r.survivors.length === 0
        ? 'process tree killed'
        : `KILL FAILED: still running: pid ${r.survivors.join(', ')}`;
  return `${what}; ${outcome}`;
}
