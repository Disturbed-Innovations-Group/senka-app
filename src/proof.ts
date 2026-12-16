/**
 * Run the repository's own proof, and judge by its EXIT CODE.
 *
 * The failure this exists against is the one the whole project exists against:
 * a worker that says "done" about work that does not build. Measured across
 * this session, three defects survived a green test run and were caught only
 * because a human re-ran the proof and read the output -- and a human is
 * exactly what this system is meant to stop needing.
 *
 * Three rules, each one a way a proof gate quietly becomes decoration:
 *
 *   1. The verdict is the EXIT CODE, never the text. A script that prints
 *      "PROOF GREEN" and exits 1 has failed; one that prints nothing and exits
 *      0 has passed. Measured on this machine: `npx` exits 255 over a
 *      SUCCESSFUL edge deploy, and a PowerShell script piped through the Bash
 *      tool exits 0 while never having run.
 *
 *   2. A repository with NO proof command reports 'unavailable', never 'pass'.
 *      Absence of a test suite is not evidence that the code works, and a gate
 *      that treats it as such is worse than no gate: it prints a green line.
 *
 *   3. It runs the project's OWN command. A gate that invents its own notion of
 *      correct tests something other than what the owner ships.
 */

import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { killTree, workerEnv } from './proc.ts';
import { limitWork, newWaitFile } from './proof-wait.ts';
import { belowNormalNote, lowerIfBackground } from './worker-priority.ts';

export type ProofResult =
  | {
      readonly kind: 'pass';
      readonly command: string;
      readonly output: string;
      readonly ms: number;
      /** Not run: a full proof seen in this turn already proves this tree (proof-reuse.ts). */
      readonly reused?: true;
    }
  | { readonly kind: 'fail'; readonly command: string; readonly exitCode: number; readonly output: string; readonly ms: number; /** Cut by this gate's own timeout. */ readonly timedOut?: true }
  | { readonly kind: 'unavailable'; readonly why: string };

/**
 * The gate's proof ended without saying anything about the code: the computer was busy, a
 * clock ran out, or it was cut. Neither proven nor failed -- the answer stands and says so.
 */
export interface UnverifiedProof {
  readonly kind: 'unverified';
  readonly why: 'busy' | 'timeout' | 'stopped' | 'message' | 'restart';
  /** The stage whose clock ran out, when the proof named it. */
  readonly step?: string;
  readonly output: string;
}

export type GateVerdict = ProofResult | UnverifiedProof;

export interface ProofOptions {
  readonly workDir: string;
  /** Milliseconds of work before the run is abandoned; waiting its turn in the computer's line does not count. */
  readonly timeoutMs?: number;
  /** Extra environment for the proof (e.g. CI=1 so vitest never writes snapshots). */
  readonly env?: Readonly<Record<string, string>>;
  /** Stop: the whole process tree is killed, as on a timeout, and the run says it was stopped. */
  readonly signal?: AbortSignal;
}

/**
 * Forty minutes: a wait for another session's proof to release the
 * repository's proof lock, plus the suite itself. Ten minutes, the old value,
 * was shorter than one queued proof: the gate would have cut a run that was
 * only waiting its turn and called it a failure.
 */
const DEFAULT_TIMEOUT_MS = 40 * 60 * 1000;

/**
 * What the suite itself may take once it has the lock. Measured 2026-10-01:
 * ~290 s on a quiet machine, 772 s under load; fifteen minutes covers both.
 */
const SUITE_BUDGET_MS = 15 * 60 * 1000;

/** What the typecheck stage may take before proof.ps1 kills it. */
const TYPECHECK_BUDGET_MS = 5 * 60 * 1000;

/** proof.ps1's own start, markdown pass and token write. */
const OVERHEAD_MS = 60 * 1000;

/**
 * How long scripts/proof.ps1 may wait for the lock, derived from the timeout
 * rather than kept as a second constant: a proof that took the lock late must
 * still finish before this gate kills it, or the run that waited longest is
 * the one that dies without a word. proof.ps1 gives up -- loudly, naming the
 * holder -- strictly before that.
 *
 * wait + typecheck limit + suite limit + overhead <= timeout, so each stage's
 * own wall clock in proof.ps1 (handed over as SENKA_PROOF_*_SEC) fires before
 * this gate does, and a hung stage fails by name rather than by our timeout.
 */
export function lockWaitSec(timeoutMs: number): number {
  return Math.max(0, Math.floor((timeoutMs - SUITE_BUDGET_MS - TYPECHECK_BUDGET_MS - OVERHEAD_MS) / 1000));
}

/** The env that hands proof.ps1 its budgets; exported for the test that proves they fit. */
export function proofBudgetEnv(timeoutMs: number): Record<string, string> {
  return {
    SENKA_PROOF_LOCK_WAIT_SEC: String(lockWaitSec(timeoutMs)),
    SENKA_PROOF_TYPECHECK_SEC: String(TYPECHECK_BUDGET_MS / 1000),
    SENKA_PROOF_STAGE_SEC: String(SUITE_BUDGET_MS / 1000),
  };
}

/**
 * Asks scripts/proof.ps1 for the fast proof: only the tests the change can
 * reach. For proofs WHILE work is done (the done gate, a write delegate); the
 * merge queue runs the whole suite on the merged tree. A repository whose
 * proof does not know the variable runs as before.
 */
export const FAST_PROOF_ENV: Readonly<Record<string, string>> = { SENKA_PROOF_SCOPE: 'affected' };

/** How much of the output travels back to the model. Enough to act on, not a novel. */
const MAX_OUTPUT = 6000;

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Find the proof command this repository actually uses.
 *
 * In preference order, because the earlier ones are stricter: a repo-specific
 * gate knows about things a generic `npm test` does not -- this project's own
 * proof.ps1 also checks markdown encoding and writes a token bound to the exact
 * tree state.
 */
export async function findProof(
  workDir: string,
): Promise<{
  readonly cmd: string;
  readonly args: readonly string[];
  readonly shell?: boolean;
  /** Set when something that SHOULD name a proof could not be read. */
  readonly unreadable?: string;
} | null> {
  if (await exists(join(workDir, 'scripts', 'proof.ps1'))) {
    return { cmd: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(workDir, 'scripts', 'proof.ps1')] };
  }
  if (await exists(join(workDir, 'hooks', 'proof.ps1'))) {
    return { cmd: 'powershell', args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(workDir, 'hooks', 'proof.ps1')] };
  }

  // A package.json with a `proof` or `test` script, in that order.
  const pkg = join(workDir, 'package.json');
  if (await exists(pkg)) {
    try {
      const { readFile } = await import('node:fs/promises');
      // The BOM is stripped before parsing. JSON.parse throws on a leading
      // EF BB BF, and PowerShell's `Out-File -Encoding utf8` writes one -- so a
      // package.json created on this machine can be perfectly valid JSON that
      // this function reports as "no proof command". Measured live 2026-09-19:
      // a probe repo WITH a proof script was reported as having none, and the
      // gate said NOT VERIFIED while looking like it had worked.
      const text = (await readFile(pkg, 'utf8')).replace(/^﻿/, '');
      const parsed = JSON.parse(text) as { scripts?: Record<string, string> };
      for (const name of ['proof', 'test']) {
        if (typeof parsed.scripts?.[name] === 'string') {
          // Windows needs a shell here, and the reason is worth stating: `npm`
          // is npm.cmd, spawn() without a shell does not apply PATHEXT (ENOENT),
          // and spawning the .cmd directly is refused outright with EINVAL
          // since Node's CVE-2024-27980 fix. Measured 2026-09-19: both failures
          // presented as "no proof runner", so the gate would have reported
          // 'unavailable' forever while looking like it worked.
          //
          // Safe despite the shell: no part of this command line comes from a
          // model or a file -- it is a fixed string and a script NAME this
          // function chose from a fixed list.
          // On Windows the whole command is ONE string with no args array.
          // Node deprecated passing args alongside shell:true (DEP0190) because
          // they are concatenated unescaped -- and measured 2026-09-19, that
          // path also killed the host process silently, with nothing but the
          // deprecation warning printed. A single string avoids both.
          //
          // Safe: nothing here comes from a model or a file. `name` is one of
          // two literals this function chose.
          // No `--silent`: measured 2026-09-19, it swallowed the script's own
          // stdout and stderr through the shell, so a failing proof came back
          // with an EMPTY output. The worker was then told it had failed and
          // given nothing to act on -- a gate that blocks without explaining is
          // only half a gate.
          return process.platform === 'win32'
            ? { cmd: `npm run ${name}`, args: [], shell: true }
            : { cmd: 'npm', args: ['run', name] };
        }
      }
    } catch (e) {
      // A package.json that cannot be parsed is NOT the same as a repository
      // with no proof, and flattening the two is how a broken manifest turns
      // into a confident "nothing to verify". Reported as its own reason.
      return { cmd: '', args: [], unreadable: `package.json could not be read: ${(e as Error).message}` };
    }
  }
  return null;
}

export async function runProof(opts: ProofOptions): Promise<ProofResult> {
  const found = await findProof(opts.workDir);
  if (found === null) {
    return {
      kind: 'unavailable',
      why: 'this repository has no proof command (no scripts/proof.ps1, and no proof or test script in package.json)',
    };
  }
  if (found.unreadable !== undefined) {
    // Named rather than folded into "no proof command": a manifest this cannot
    // read may well define one, and the honest report is that we do not know.
    return { kind: 'unavailable', why: found.unreadable };
  }

  const display = `${found.cmd} ${found.args.join(' ')}`;
  const started = Date.now();
  // The caller's own file when it counts the waiting too (a merge job).
  const given = opts.env?.['PROOF_WAIT_FILE'];
  const waitFile = given ?? newWaitFile();

  return new Promise<ProofResult>((settle) => {
    const resolve = (r: ProofResult): void => {
      if (given === undefined) rmSync(waitFile, { force: true });
      settle(r);
    };
    let child;
    try {
      child = spawn(found.cmd, [...found.args], {
        cwd: opts.workDir,
        // Without the daemon's own switches: a proof that inherited
        // SENKA_REAL_CLI ran the real-CLI tests and failed on a spent quota.
        env: { ...workerEnv(proofBudgetEnv(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)), ...(opts.env ?? {}), PROOF_WAIT_FILE: waitFile },
        windowsHide: true,
        ...(found.shell === true ? { shell: true } : {}),
        // The proof must not inherit a TTY it might wait on.
        stdio: ['ignore', 'pipe', 'pipe'],
        // NOT detached. It was added as a precaution against console events
        // reaching the daemon, and measured 2026-09-19 to swallow the child's
        // stdout and stderr entirely on Windows: same command, same exit code,
        // empty output. A gate that blocks a worker without telling it what
        // broke is only half a gate, so the precaution costs more than it is
        // worth. The silent crash it was guessing at had a different cause --
        // args passed alongside shell:true -- and that is fixed above.
      });
    } catch (e) {
      // spawn can throw SYNCHRONOUSLY -- EINVAL for a .cmd, EACCES for a
      // non-executable -- and those never reach the 'error' listener below. An
      // uncaught throw here would fail the whole turn rather than reporting
      // that the runner could not start.
      return resolve({ kind: 'unavailable', why: `could not run ${display}: ${(e as Error).message}` });
    }
    lowerIfBackground(child);

    let output = '';
    const take = (d: Buffer): void => {
      // Kept from the END: a failure's useful part is the last thing printed,
      // and a suite that passes 200 tests before failing would otherwise push
      // its own verdict out of the window.
      output = (output + d.toString()).slice(-MAX_OUTPUT);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);

    let timedOut = false;
    let cancelLimit = (): void => undefined;
    const end = (why: string, byClock = false): void => {
      if (timedOut) return;
      timedOut = true;
      cancelLimit();
      // The TREE, not the child: child.kill() ended only powershell.exe and
      // left npm and node --test running, still loading the machine the next
      // proof in line was about to use (supervisor finding, 2026-10-03). The
      // survivors are measured, as everywhere else a kill is reported.
      void killTree(child, started)
        .catch(() => undefined)
        .then((left) => {
          const kill =
            left === undefined
              ? 'process tree kill not confirmed'
              : left.length === 0
                ? 'process tree killed'
                : `KILL FAILED: still running: pid ${left.join(', ')}`;
          resolve({
            kind: 'fail',
            command: display,
            exitCode: -1,
            output: `${output}\n\n${why}; ${kill}`,
            ms: Date.now() - started,
            ...(byClock ? { timedOut: true as const } : {}),
          });
        });
    };
    cancelLimit = limitWork(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, waitFile, () => end(`TIMED OUT after ${opts.timeoutMs ?? DEFAULT_TIMEOUT_MS}ms${belowNormalNote()}`, true));
    if (opts.signal?.aborted === true) end('STOPPED before it ran');
    else opts.signal?.addEventListener('abort', () => end('STOPPED by the person'), { once: true });

    child.on('error', (e) => {
      cancelLimit();
      // Could not even start: reported as unavailable rather than failed. "The
      // proof runner is missing" and "the code is broken" are different facts
      // and must not read the same.
      resolve({ kind: 'unavailable', why: `could not run ${display}: ${e.message}` });
    });

    child.on('close', (code) => {
      cancelLimit();
      // Our own kill closed it: the timeout's verdict, with its kill outcome, stands.
      if (timedOut) return;
      const ms = Date.now() - started;
      // The exit code decides. Not the output, whatever it says.
      resolve(
        code === 0
          ? { kind: 'pass', command: display, output, ms }
          : { kind: 'fail', command: display, exitCode: code ?? -1, output, ms },
      );
    });
  });
}

/** The failures proof.ps1 lists under its PROOF FAIL line; none when it printed no such line. */
function listedFailures(output: string): readonly string[] {
  const lines = output.split(/\r?\n/);
  const summary = lines.findLastIndex((line) => line.trim() === 'PROOF FAIL');
  return summary === -1 ? [] : lines.slice(summary + 1).filter((line) => /^\s*- /.test(line)).map((line) => line.trim());
}

/**
 * A FAIL whose every listed failure is proof.ps1's "no room in this computer's
 * check budget": nothing ran, so it says nothing about the code (session
 * 99ad8c83, 2026-11-28: reported as "The last proof FAILED").
 */
export function proofFoundNoRoom(r: ProofResult): boolean {
  if (r.kind !== 'fail') return false;
  const failures = listedFailures(r.output);
  if (failures.length > 0) return failures.every((line) => line.startsWith("- no room in this computer's check budget within the wait"));
  // Killed before its summary (2026-12-14, exit 4294967295): the FAIL lines it got to print decide.
  const said = r.output.split(/\r?\n/).filter((line) => /^FAIL\s/.test(line));
  return said.length > 0 && said.every((line) => line.startsWith('FAIL  no room in the check budget'));
}

/**
 * A FAIL that is only a clock running out -- this gate's, or proof.ps1's own on a stage:
 * the checks were cut before a verdict (session f7d0e798, 2026-12-13: 285 test files beside
 * other sessions' suites, cut at 40 min and reported as "The last proof FAILED").
 */
export function proofUnfinished(r: ProofResult): boolean {
  if (r.kind !== 'fail') return false;
  const failures = listedFailures(r.output);
  return failures.length > 0 ? failures.every((line) => /^- npm run \S+ did not finish in \d+ s\b/.test(line)) : r.timedOut === true;
}

/** What a finished run says about the code: a red that judged nothing is 'unverified', never 'fail'. */
export function gateVerdict(r: ProofResult): GateVerdict {
  if (r.kind !== 'fail') return r;
  if (proofFoundNoRoom(r)) return { kind: 'unverified', why: 'busy', output: r.output };
  if (!proofUnfinished(r)) return r;
  const step = /^\s*- npm run (\S+) did not finish/m.exec(r.output)?.[1];
  return { kind: 'unverified', why: 'timeout', ...(step !== undefined ? { step } : {}), output: r.output };
}

/** The step a red proof died in, for the line under the answer: its first listed failure, else its last FAIL line. */
export function failedStep(output: string): string {
  const line = listedFailures(output)[0] ?? output.split(/\r?\n/).findLast((l) => /\bFAIL(ED)?\b/.test(l)) ?? '';
  return line.trim().replace(/^(- |proof: )/, '').slice(0, 160);
}

/**
 * What the model is told when it tries to finish.
 *
 * Written to be acted on, not just read: a failing proof returns the output so
 * the next step can fix the actual error, and an unavailable one says plainly
 * that nothing was verified rather than implying everything is fine.
 */
export function proofMessage(said: GateVerdict): string {
  const r = said.kind === 'unverified' ? said : gateVerdict(said);
  switch (r.kind) {
    case 'unverified':
      return [
        r.why === 'busy'
          ? "PROOF DID NOT RUN: no room in this computer's check budget -- other checks hold it."
          : r.why === 'timeout'
            ? 'PROOF DID NOT FINISH: it was cut at its time limit before it gave a verdict.'
            : 'PROOF STOPPED by the person before it gave a verdict.',
        'This says nothing about your code: it is not confirmed, and not failed. Your answer stands and says so.',
        '',
        r.output.trim(),
      ].join('\n');
    case 'pass':
      if (r.reused === true) return 'PROOF PASSED (not re-run: the full proof you ran in this turn already proves this exact tree). You may finish.';
      return `PROOF PASSED (${r.command}, ${Math.round(r.ms / 1000)}s). You may finish.`;
    case 'fail':
      return [
        `PROOF FAILED: ${r.command} exited ${r.exitCode}.`,
        'You are NOT done. Fix this and call done again -- the proof runs every time.',
        '',
        r.output.trim(),
      ].join('\n');
    case 'unavailable':
      return [
        `NOT VERIFIED: ${r.why}.`,
        'Say so in your report rather than claiming the work is proven.',
      ].join('\n');
  }
}
