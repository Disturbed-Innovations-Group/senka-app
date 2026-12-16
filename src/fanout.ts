/**
 * Ask several workers the same thing at once.
 *
 * Two modes, one mechanism, because they differ only in what a worker is
 * allowed to touch:
 *
 *   consensus -- the same question to N models, nobody writes anything, and the
 *                answers are laid side by side. Its value is DISAGREEMENT: when
 *                four models answer differently, the question was underspecified
 *                or the problem is genuinely hard, and both are worth knowing
 *                before any code is written.
 *
 *   fanout    -- the same TASK to N workers, each in its own git worktree, each
 *                free to write. Nothing is merged here. The human reads the
 *                branches and picks, and the existing merge queue does the rest.
 *
 * Three rules this module exists to enforce:
 *
 *   1. A worker that fails does NOT fail the run. The whole point of asking
 *      several is that one being down still leaves an answer. Every failure is
 *      reported by name with its reason, never silently dropped -- a consensus
 *      of two presented as a consensus of four is worse than no consensus.
 *
 *   2. Isolation is a capability, not an instruction. In fanout mode the policy
 *      context handed to each worker names ITS worktree as workDir, so a worker
 *      writing outside it is refused by the gate rather than trusted not to try.
 *
 *   3. Nothing here merges, promotes or deletes. The orchestrator this repo
 *      already defers to owns that, and a second path to the integration branch
 *      is exactly the thing the owner's rules forbid.
 */

import { runAgentLoop, type LoopEvent, type LoopOptions, type LoopOutcome } from './agent-loop.ts';
import { ProviderFailure, takeSpent, type Message, type Provider, type SpentUsage } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import type { McpRegistry } from './mcp.ts';
import type { WorkerWork } from './worktree.ts';
import type { ReplyLang } from './reply-lang.ts';
import { asBackgroundWorker } from './worker-priority.ts';

/**
 * How many writing workers (fanout, scatter) run at the same time.
 *
 * Measured 2026-10-11: six at once meant six `tsc --noEmit` at 1.4-1.7 GB
 * each plus their tests, the CPU at 91-99 %, and the panel timing out on
 * opening a session. The rest wait for a slot -- in scatter they were already
 * a queue, so this only bounds how much of it runs at once. Consensus is not
 * bounded: its workers only read, and their independence is the whole point.
 *
 * Five since 2026-10-23 (owner: "5-6 at once, yes"): a worker's proof is now
 * the fast one, and its typecheck and tests wait for one of the machine's two
 * test slots (scripts/proof.ps1, test-slot.ps1) -- the heavy part no longer
 * runs five at once, so the workers' thinking can.
 */
export const DEFAULT_MAX_PARALLEL = 5;

/**
 * A counting semaphore: `take` waits for a free slot, `give` hands it to the next waiter.
 * A bound that is not a finite number falls back to the default: NaN would
 * make every `take` wait forever and the run would never end, saying nothing.
 */
function slots(n: number): { take: () => Promise<void>; give: () => void } {
  let free = Number.isFinite(n) ? Math.max(1, Math.floor(n)) : DEFAULT_MAX_PARALLEL;
  const waiting: (() => void)[] = [];
  return {
    take: () => {
      if (free > 0) {
        free--;
        return Promise.resolve();
      }
      return new Promise<void>((r) => waiting.push(r));
    },
    give: () => {
      const next = waiting.shift();
      if (next !== undefined) next();
      else free++;
    },
  };
}

/** Scatter: which task a result belongs to, by number (1-based) and text. */
export interface TaskTag {
  readonly n: number;
  readonly text: string;
}

export interface WorkerAnswer {
  readonly provider: string;
  readonly ok: true;
  readonly task?: TaskTag;
  readonly status: LoopOutcome['status'];
  readonly report: string;
  readonly steps: number;
  /** Set in fanout mode: where this worker's work actually is. */
  readonly branch?: string;
  readonly dir?: string;
  /**
   * Consensus: the worker stopped on a question to the person (ask_owner);
   * `report` is that question. Its conversation is kept in `messages` so the
   * answer resumes THIS worker where it stopped (answerQuestions).
   */
  readonly asked?: true;
  readonly messages?: readonly Message[];
  readonly usage?: LoopOutcome['usage'];
  /** What the proof said for this worker's branch, when one ran. */
  readonly proof?: LoopOutcome['proof'];
  /**
   * What this worker actually produced: files, lines, whether it committed.
   *
   * Measured from the worktree rather than reported by the worker, because a
   * worker that stops at its step limit never gets to say what it did. Run
   * mu9fjk8v: three workers reported `exhausted, 40 steps`, one of them having
   * written 356 lines across 8 files. Steps measure effort; this measures the
   * artefact.
   *
   * Absent in consensus mode, where nobody writes anything.
   */
  readonly work?: WorkerWork;
}

export interface WorkerFailure {
  readonly provider: string;
  readonly ok: false;
  readonly task?: TaskTag;
  /** Scatter: this attempt never really ran, and the task went back on the queue for another worker. */
  readonly retried?: boolean;
  /** What it spent before its vendor failed -- paid for, so it is charged. */
  readonly usage?: SpentUsage;
  /** Why this one is missing, in words. Never omitted, never summarised away. */
  readonly why: string;
  /**
   * Where it was working, when it got that far.
   *
   * A worker that failed AFTER writing files has a branch and a directory
   * holding real work. Omitting them here is how that work becomes invisible:
   * the report says the worker is missing, and the files sit in a folder
   * nothing mentions.
   */
  readonly branch?: string;
  readonly dir?: string;
  /** What it managed to write before it stopped. */
  readonly work?: WorkerWork;
}

export type WorkerResult = WorkerAnswer | WorkerFailure;

export interface FanoutRun {
  readonly mode: 'consensus' | 'fanout' | 'scatter';
  readonly question: string | readonly string[];
  readonly results: readonly WorkerResult[];
  /** How many were asked, so "3 of 5 answered" can be said rather than "3 answered". */
  readonly asked: number;
  readonly answered: number;
}

export interface FanoutOptions {
  readonly mode: 'consensus' | 'fanout' | 'scatter';
  readonly task?: string;
  readonly tasks?: readonly string[];
  readonly system: string;
  /** The reply language of the person the answers go to (agent-loop.ts LoopOptions.replyLang). */
  readonly replyLang?: ReplyLang;
  readonly providers: readonly Provider[];
  readonly ctx: PolicyContext;
  readonly mcp?: McpRegistry;
  /**
   * The session's conversation before this message. Without it every worker
   * saw only the newest line, and "go back to the original task" meant
   * nothing to any of them (owner, 2026-11-01).
   */
  readonly history?: readonly Message[];
  /**
   * Writing modes only: the session's sub-agents, so a worker can hand its own
   * reads and pieces out in parallel like an ordinary turn (agent-loop.ts).
   */
  readonly delegates?: Pick<LoopOptions, 'delegateTo' | 'adopt' | 'box' | 'boxClis' | 'delegateParallel'>;
  readonly maxSteps?: number;
  /**
   * Per-worker isolation, required in fanout mode. Given a worker id -- the
   * provider id, or `<provider>-<task number>` when a scatter has more tasks
   * than workers and one worker runs several -- it returns the directory that
   * worker may write to, and the branch its work lands on. Injected rather
   * than implemented here so the git mechanics are testable without a repo.
   */
  readonly isolate?: (providerId: string) => Promise<{ dir: string; branch: string }>;
  /**
   * Measure what one worker left in its directory, once it has stopped.
   *
   * Injected for the same reason `isolate` is: the git mechanics stay out of
   * this module and can be tested without a repository. Called for every
   * worker that got a directory, including ones that failed mid-task -- a
   * worker which wrote 300 lines and then crashed has still produced 300
   * lines, and that is exactly the case a step count hides.
   */
  readonly measure?: (dir: string) => Promise<WorkerWork | null>;
  readonly onEvent?: (providerId: string, e: LoopEvent) => void;
  /**
   * Called the moment ONE worker settles, however it settled.
   *
   * Without it a finished worker is indistinguishable from a thinking one:
   * `Promise.all` below resolves only when the slowest has finished, so every
   * result arrives at the same instant no matter how long ago each was
   * produced. Watching five workers, the human could see output stop and had
   * no way to tell "done" from "stuck" -- which is the question they were
   * actually asking.
   *
   * Every exit from the per-worker body calls it, including the two failures.
   * A worker that could not get a worktree has settled too, and it is the one
   * the human most needs told about.
   */
  readonly onWorkerSettled?: (result: WorkerResult) => void;
  /**
   * Scatter only: a worker has taken task `n` of `of` off the queue.
   *
   * One worker now runs several tasks in turn, so "settled" is no longer the
   * end of its lane -- this is what tells the watcher it moved on rather than
   * finished.
   */
  readonly onTaskStart?: (providerId: string, n: number, of: number, task: string) => void;
  /**
   * Checked between steps by every worker. Without it the Stop button is a
   * button that does nothing during the longest-running thing this system does,
   * which is worse than not offering it.
   */
  readonly shouldStop?: () => boolean;
  /**
   * Make every worker prove its work before `done`.
   *
   * It matters most here. A fan-out produces several branches and the human
   * picks one; a worker whose branch does not build, presented beside three
   * that do, is the most expensive way for this to be wrong.
   */
  readonly proveBeforeDone?: boolean;
  /** Writing modes only: how many workers run at once (DEFAULT_MAX_PARALLEL when absent). */
  readonly maxParallel?: number;
}

/**
 * The instruction a consensus worker gets on top of the question.
 *
 * It exists because a model asked a question while holding tools will start
 * working instead of answering, and N models all editing the same files at once
 * is the opposite of what consensus is for.
 */
export const CONSENSUS_SYSTEM = [
  'ASK ALL: you are one of several independent workers given the SAME task; a supervisor will compare your result with the others.',
  'The task is the whole conversation above, not only the newest message: when the newest message refers to an earlier one ("the original task", "that"), read it there and work on it.',
  'Do not write, edit or delete any file, and run no command that changes state. Reading, searching and checking are expected.',
  'Do the work fully. Your final answer must CONTAIN the result itself -- the whole plan, research or analysis, written out -- never only a statement that you made one.',
  'If the task names a tool or source to use (for example a search service), say in your answer whether you used it and what it returned, or that it was unavailable and why.',
  'If you cannot go on because something essential is unclear or missing, call ask_owner (kind "ambiguous-intent") with one precise question: the person answers it and you continue from here.',
  'Say plainly where you are uncertain -- a confident wrong answer is worse than a hedged one here.',
].join(' ');

/** A consensus worker's status as the person reads it: finished, waiting on a question, or failed. */
export function workerStatus(r: WorkerResult): 'done' | 'question' | 'failed' {
  if (!r.ok) return 'failed';
  if (r.asked === true) return 'question';
  return r.status === 'done' ? 'done' : 'failed';
}

/** An ask_owner card as plain words: the panel's hidden marks and form dropped. */
export function questionText(card: string): string {
  return card.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Everything a worker handed back: the report, and the plan and evidence its
 * `done` carried. The answer shape sends a plan to `plan` and the proof to
 * `evidence`; reading only `report` gave "we made a plan" with no plan.
 */
function fullReport(o: Pick<LoopOutcome, 'report' | 'plan' | 'evidence'>): string {
  return [o.report, o.plan, o.evidence !== undefined ? `Evidence:\n${o.evidence}` : undefined]
    .filter((s): s is string => s !== undefined && s.trim() !== '')
    .join('\n\n');
}

/**
 * Consensus, after the questions: each worker that asked is resumed from its
 * own conversation with the person's answer. One answer goes to every asker,
 * and each is told its own question, so an answer naming several workers
 * reaches each of them without anyone splitting it by hand.
 */
export async function answerQuestions(opts: FanoutOptions, askers: readonly WorkerAnswer[], answer: string): Promise<WorkerResult[]> {
  return Promise.all(
    askers.map(async (a) => {
      const p = opts.providers.find((x) => x.id === a.provider);
      if (p === undefined) {
        const r: WorkerFailure = { provider: a.provider, ok: false, why: 'its provider is no longer available to take the answer' };
        try {
          opts.onWorkerSettled?.(r);
        } catch {
          // Same as settle() in runOne: no second channel to report a broken notification channel on.
        }
        return r;
      }
      const task =
        `The person answered the question(s) from this ask-all run. Your question was:\n${questionText(a.report)}\n\n` +
        `Their answer (it may also address other workers; take what is meant for you, or for everyone):\n${answer}\n\n` +
        'Continue the original task with this and give your full result.';
      return (await runOne(opts, p, task, p.id, undefined, false, a.messages ?? [])).result;
    }),
  );
}

export async function fanout(opts: FanoutOptions): Promise<FanoutRun> {
  const workers = opts.providers;

  if (workers.length === 0) {
    return { mode: opts.mode, question: opts.mode === 'scatter' ? (opts.tasks ?? []) : (opts.task ?? ''), results: [], asked: 0, answered: 0 };
  }

  if ((opts.mode === 'fanout' || opts.mode === 'scatter') && opts.isolate === undefined) {
    // Refused rather than defaulted to the session directory: N writers in one
    // folder would overwrite each other and the damage would look like a model
    // being bad at its job.
    throw new Error(`${opts.mode} mode needs isolate(): workers must not share a directory`);
  }

  if (opts.mode === 'scatter') {
    if (opts.tasks === undefined || opts.tasks.length === 0) {
      throw new Error('scatter mode requires a tasks array');
    }
    return scatterPool(opts, opts.tasks);
  }

  if (opts.task === undefined || opts.task === '') {
    throw new Error('consensus/fanout mode requires a task');
  }
  const task = opts.task;

  // They do not see each other -- that independence is the only thing that
  // makes agreement mean anything. Consensus asks all at once; fanout writes
  // and builds, so at most maxParallel of its workers run at a time.
  const slot = opts.mode === 'fanout' ? slots(opts.maxParallel ?? DEFAULT_MAX_PARALLEL) : null;
  const settled = await Promise.all(
    workers.map(async (p) => {
      if (slot === null) return (await runOne(opts, p, task, p.id)).result;
      await slot.take();
      // Stop pressed while this worker waited: it never started, and must not
      // make a worktree only to stop in it.
      if (opts.shouldStop?.() === true) {
        slot.give();
        const r: WorkerFailure = { provider: p.id, ok: false, why: 'never started (stopped while waiting for a free worker slot)' };
        try {
          opts.onWorkerSettled?.(r);
        } catch {
          // Same as settle() in runOne: no second channel to report a broken notification channel on.
        }
        return r;
      }
      try {
        return (await runOne(opts, p, task, p.id)).result;
      } finally {
        slot.give();
      }
    }),
  );

  return {
    mode: opts.mode,
    question: task,
    results: settled,
    asked: workers.length,
    answered: settled.filter((r) => r.ok).length,
  };
}

/**
 * Scatter: a queue of tasks, worked through by every worker until it is empty.
 *
 * It used to hand out one task per worker and stop -- twenty to-do entries and
 * five models meant five done and fifteen recorded but never started, which is
 * the owner asking for twenty and getting a quarter. Now a worker that finishes
 * takes the next task, so all of them run, each in a worktree of its own.
 *
 * A task goes back on the queue, once, when it never really ran: the
 * worker's VENDOR is down (rate limit, auth, outage) or its worktree could not
 * be made. That worker is then retired, so it cannot take and fail the rest of
 * the queue in milliseconds while the healthy ones are busy for minutes. A
 * worker whose tasks fail twice in a row before doing anything (one step or
 * none) is retired the same way. A `fatal` vendor error is about the TASK
 * (a 400 on that input), so that task fails and the worker carries on.
 *
 * An ordinary failure is an answer -- the task was attempted -- and is not
 * retried. A task nobody was left to take is reported as such, never dropped.
 */
async function scatterPool(opts: FanoutOptions, tasks: readonly string[]): Promise<FanoutRun> {
  const queue: { n: number; task: string; requeued: boolean }[] = tasks.map((task, i) => ({ n: i + 1, task, requeued: false }));
  const results: WorkerResult[] = [];
  let inFlight = 0;
  // Woken whenever a task finishes: an idle worker waits on it while others
  // still hold tasks that a failure could put back on the queue.
  let wake: () => void = () => {};
  let changed = new Promise<void>((r) => { wake = r; });
  const notify = (): void => {
    const w = wake;
    changed = new Promise<void>((r) => { wake = r; });
    w();
  };

  // One task per provider only when there is no surplus: the branch is then
  // named after the worker alone, exactly as before. A requeued task is
  // always named by its number -- the worker taking it over may already have
  // a branch under its own name, and git refuses a second one.
  const oneEach = tasks.length <= opts.providers.length;
  // Taken BEFORE a task leaves the queue, so a worker waiting for a slot holds
  // no task and onTaskStart never announces one that is only waiting.
  const slot = slots(opts.maxParallel ?? DEFAULT_MAX_PARALLEL);

  await Promise.all(
    opts.providers.map(async (p) => {
      // The task this worker failed instantly just before, if any: when a
      // second instant failure retires the worker, that one goes back too --
      // it was the worker failing, not the task.
      let lastInstant: { n: number; task: string; requeued: boolean } | null = null;
      for (;;) {
        if (opts.shouldStop?.() === true) return;
        await slot.take();
        // Stop may have been pressed while this worker waited for the slot.
        if (opts.shouldStop?.() === true) {
          slot.give();
          return;
        }
        const next = queue.shift();
        if (next === undefined) {
          slot.give();
          if (inFlight === 0) return;
          await changed;
          continue;
        }
        inFlight++;
        let retire = false;
        try {
          // A throwing listener must not cost the task, same as onWorkerSettled.
          try {
            opts.onTaskStart?.(p.id, next.n, tasks.length, next.task);
          } catch {
            // No second channel to report a broken notification channel on.
          }
          const id = oneEach && !next.requeued ? p.id : `${p.id}-${next.n}`;
          const ran = await runOne(opts, p, next.task, id, { n: next.n, text: next.task }, !next.requeued);
          const r = ran.result;
          const instant = ran.failure === 'none' && r.ok && r.status === 'failed' && r.steps <= 1;
          const brokenWorker = instant && lastInstant !== null;
          const neverRan = ran.failure === 'vendor' || ran.failure === 'setup' || brokenWorker;
          if (neverRan && !next.requeued) queue.push({ ...next, requeued: true });
          if (brokenWorker && lastInstant !== null && !lastInstant.requeued) queue.push({ ...lastInstant, requeued: true });
          lastInstant = instant ? next : null;
          retire = neverRan;
          results.push(r);
        } finally {
          inFlight--;
          slot.give();
          notify();
        }
        // This worker cannot work: the rest of the queue goes to the others.
        if (retire) return;
      }
    }),
  );

  // Whatever is still queued was never started -- every worker retired, or
  // Stop was pressed. Named, so "18 of 20" cannot read as "done".
  for (const left of queue) {
    results.push({
      provider: '-',
      ok: false,
      why: `task ${left.n} never started (${opts.shouldStop?.() === true ? 'stopped' : 'no worker left to take it'}): ${left.task}`,
      task: { n: left.n, text: left.task },
    });
  }

  // A task retried after a failure has two results; count each task once,
  // by whether any attempt at it answered.
  const done = new Set(results.filter((r) => r.ok && r.task !== undefined).map((r) => r.task!.n));
  return {
    mode: 'scatter',
    question: tasks,
    results,
    asked: tasks.length,
    answered: done.size,
  };
}

type RunOneResult = { result: WorkerResult; failure: 'none' | 'setup' | 'vendor' | 'fatal' };

/**
 * One worker on one task, in its own worktree when the mode writes.
 *
 * Run as a background worker (worker-priority.ts): every process it starts --
 * its CLI, its shell commands, its proof -- runs below the daemon, so a
 * fan-out cannot take the CPU the panel needs to answer.
 */
function runOne(
  opts: FanoutOptions,
  p: Provider,
  assignedTask: string,
  isolateId: string,
  /** Scatter: which task this is, carried on the result so 20 of them stay tellable apart. */
  taskTag?: { readonly n: number; readonly text: string },
  /** Scatter: a task that never really ran will be retried by another worker (said on the result). */
  mayRetry = false,
  /** Consensus, answering a question: this worker's own conversation, which replaces the session history. */
  resume?: readonly Message[],
): Promise<RunOneResult> {
  return asBackgroundWorker(() => runOneBody(opts, p, assignedTask, isolateId, taskTag, mayRetry, resume));
}

async function runOneBody(
  opts: FanoutOptions,
  p: Provider,
  assignedTask: string,
  isolateId: string,
  taskTag: { readonly n: number; readonly text: string } | undefined,
  mayRetry: boolean,
  resume?: readonly Message[],
): Promise<RunOneResult> {
  const tag = taskTag !== undefined ? { task: taskTag } : {};
  let ctx: PolicyContext = opts.ctx;
  let place: { dir: string; branch: string } | undefined;

  /**
   * One announcement point for every way out of this body.
   *
   * Three returns below, two of them failures. Calling the callback at each
   * one separately is how the failure paths end up silently not announcing:
   * the happy path is the one anybody tests by hand. Routing all three
   * through here makes forgetting impossible.
   */
  /**
   * Measure, never letting the measurement break the run.
   *
   * A git command that fails here must not turn a worker that produced
   * real work into a failure. Losing the measurement costs a line in a
   * report; losing the result costs the work itself.
   */
  const measured = async (dir: string): Promise<WorkerWork | null> => {
    if (opts.measure === undefined) return null;
    try {
      return await opts.measure(dir);
    } catch {
      return null;
    }
  };

  const settle = (r: WorkerResult): WorkerResult => {
    // A throwing listener must not turn one worker's completion into the
    // whole run's failure -- the point of a fan-out is that workers are
    // independent.
    try {
      opts.onWorkerSettled?.(r);
    } catch {
      // Reported nowhere on purpose: this is the notification channel
      // itself failing, and there is no second channel to report it on.
    }
    return r;
  };

  if (opts.mode === 'fanout' || opts.mode === 'scatter') {
    try {
      place = await opts.isolate!(isolateId);
    } catch (e) {
      return {
        result: settle({ provider: p.id, ok: false, why: `could not prepare a worktree: ${(e as Error).message}`, ...tag, ...(mayRetry && taskTag !== undefined ? { retried: true } : {}) }),
        failure: 'setup',
      };
    }
    // The gate, not a prompt, is what keeps this worker inside its own copy.
    ctx = { ...opts.ctx, workDir: place.dir };
  }

  // In consensus, the gate enforces what the prompt asks for.
  //
  // `CONSENSUS_SYSTEM` says "do not write, edit or delete any file", and
  // until now that was the only thing stopping it. Measured 2026-09-20: a
  // worker that simply called `write` wrote the file, five times over,
  // while the run reported "3 of 3 answered" -- N advisors editing the
  // same directory at once is the exact opposite of what consensus is
  // for, and nothing in the output said it had happened.
  //
  // Plan mode refuses every effectful tool, so the request is now a rule.
  // The prompt stays: a worker told why it cannot write asks a better
  // question than one that just gets refused.
  if (opts.mode === 'consensus') ctx = { ...ctx, planOnly: true };

  try {
    const outcome = await runAgentLoop({
      provider: p,
      ctx,
      system: opts.mode === 'consensus' ? `${opts.system}\n\n${CONSENSUS_SYSTEM}` : opts.system,
      ...(opts.replyLang !== undefined ? { replyLang: opts.replyLang } : {}),
      task: assignedTask,
      ...(resume !== undefined ? { history: resume } : opts.history !== undefined ? { history: opts.history } : {}),
      // Consensus workers may ask the person; the daemon holds the run until the answer.
      ...(opts.mode === 'consensus' ? { askOwner: true, fullAnswer: true } : {}),
      ...(opts.maxSteps !== undefined ? { maxSteps: opts.maxSteps } : {}),
      ...(opts.mcp !== undefined ? { mcp: opts.mcp } : {}),
      ...((opts.mode === 'fanout' || opts.mode === 'scatter') && opts.delegates !== undefined ? opts.delegates : {}),
      ...(opts.shouldStop !== undefined ? { shouldStop: opts.shouldStop } : {}),
      // Consensus never proves: nobody writes anything, so there is nothing
      // to build and a test run per advisor would be pure cost.
      ...((opts.mode === 'fanout' || opts.mode === 'scatter') && opts.proveBeforeDone === true ? { proveBeforeDone: true } : {}),
      // A lane shows its answer when the worker is done; 'answer' and 'check' belong to a single worker's turn.
      ...(opts.onEvent !== undefined ? { onEvent: (e: LoopEvent) => { if (e.type !== 'answer' && e.type !== 'check') opts.onEvent!(p.id, e); } } : {}),
    });

    // AFTER the loop, so it sees everything the worker wrote, including
    // whatever it produced in the step that hit the limit.
    const work = place === undefined ? null : await measured(place.dir);

    return {
      result: settle({
        provider: p.id,
        ok: true,
        ...tag,
        status: outcome.status,
        report: fullReport(outcome),
        steps: outcome.steps,
        ...(outcome.asked === true ? { asked: true as const, messages: outcome.messages } : {}),
        ...(place !== undefined ? { branch: place.branch, dir: place.dir } : {}),
        ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
        ...(outcome.proof !== undefined ? { proof: outcome.proof } : {}),
        ...(work !== null ? { work } : {}),
      }),
      failure: 'none',
    };
  } catch (e) {
    // A provider being rate limited here is NOT put on cooldown: this is a
    // parallel burst, and one worker hitting a limit says nothing about
    // whether the next ordinary turn should avoid that vendor.
    const why = e instanceof ProviderFailure ? `${e.detail.kind}: ${e.message}` : (e as Error).message;

    // Measured here too, and this is the case that matters most: a worker
    // which wrote 300 lines and then hit a rate limit has still written
    // 300 lines. Reporting only `why` throws that away and leaves the
    // files sitting in a directory nothing mentions.
    const work = place === undefined ? null : await measured(place.dir);

    // `fatal` is about this input (a 400 on the prompt), not about the vendor
    // being reachable: the task fails, the worker keeps working.
    // `revoked` (the team owner took server access away) is never retried on another vendor either.
    const failure = e instanceof ProviderFailure ? (e.detail.kind === 'fatal' || e.detail.kind === 'revoked' ? 'fatal' : 'vendor') : 'fatal';
    const spent = takeSpent(e);
    return {
      result: settle({
        provider: p.id,
        ok: false,
        why,
        ...tag,
        ...(mayRetry && failure === 'vendor' && taskTag !== undefined ? { retried: true } : {}),
        ...(place !== undefined ? { branch: place.branch, dir: place.dir } : {}),
        ...(work !== null ? { work } : {}),
        ...(spent !== undefined ? { usage: spent } : {}),
      }),
      failure,
    };
  }
}

/**
 * A one-line-per-worker summary, in the shape the human actually reads.
 *
 * The missing workers are listed FIRST and by name. A report that leads with
 * three good answers and mentions the two failures at the bottom reads as
 * agreement, which is the exact misreading this whole module is meant to avoid.
 */
export function summarise(run: FanoutRun): string {
  const missing = run.results.filter((r): r is WorkerFailure => !r.ok);
  const got = run.results.filter((r): r is WorkerAnswer => r.ok);

  const lines: string[] = [`${run.answered} of ${run.asked} answered`];

  for (const m of missing) {
    // A failed worker that still WROTE something is not the same as one that
    // never started, and the difference decides whether there is anything to
    // go and look at.
    const which = m.task !== undefined ? ` task ${m.task.n}` : '';
    // A first attempt handed on to another worker is not lost work.
    const label = m.retried === true ? `RETRIED${which} (${m.provider})` : `MISSING ${m.provider}${which}`;
    lines.push(`  ${label}: ${m.why}${describeWork(m.work)}`);
  }

  for (const g of got) {
    const where = g.branch !== undefined ? ` [${g.branch}]` : '';
    // A branch that builds and one nobody checked must not read the same when
    // the human is choosing which to merge.
    const proof =
      g.proof === undefined ? '' : g.proof.kind === 'pass' ? ', PROVEN' : ', NOT VERIFIED';
    const which = g.task !== undefined ? ` task ${g.task.n}` : '';
    if (g.asked === true) {
      lines.push(`  QUESTION from ${g.provider}: ${questionText(g.report).split('\n').pop()}`);
      continue;
    }
    lines.push(`  ${g.provider}${which}${where}: ${describeStatus(g)}${proof}${describeWork(g.work)}`);
  }
  return lines.join('\n');
}

/**
 * What happened to this worker, in words rather than in vocabulary.
 *
 * `exhausted` is the one that cost a week: it means the worker used all its
 * steps, and it READS as failure. On run mu9fjk8v three workers were reported
 * that way and one of them had written more than anyone else in the run. The
 * status is kept -- it is what the record says -- but it is spelled out.
 */
function describeStatus(g: WorkerAnswer): string {
  const steps = `${g.steps} step${g.steps === 1 ? '' : 's'}`;
  switch (g.status) {
    case 'done':
      return `finished in ${steps}`;
    case 'exhausted':
      return `stopped at its ${steps} limit, not finished`;
    case 'stopped':
      return `stopped on request after ${steps}`;
    case 'blocked':
      return `blocked after ${steps}, waiting on a human`;
    case 'review':
      return `waiting for a human to accept its change, after ${steps}`;
    case 'failed':
      return `failed after ${steps}`;
    default:
      // Unreachable while LoopOutcome['status'] has six members. Kept so a
      // seventh prints something rather than nothing, which is how a new
      // status becomes invisible.
      return `${g.status}, ${steps}`;
  }
}

/** The artefact, appended to a worker's line when there is one. */
function describeWork(w: WorkerWork | undefined): string {
  if (w === undefined || w.files.length === 0) return '';

  const files = `${w.files.length} file${w.files.length === 1 ? '' : 's'}`;
  const lines = `${w.added} line${w.added === 1 ? '' : 's'}`;
  // Uncommitted is the state that needs a human: it means the work exists only
  // in a directory, and nothing but this line says so.
  const where = w.committed > 0
    ? `, ${w.committed} commit${w.committed === 1 ? '' : 's'}`
    : w.uncommitted
      ? ', UNCOMMITTED'
      : '';

  return ` — ${lines} in ${files}${where}`;
}
