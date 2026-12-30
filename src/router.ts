/**
 * Router: which worker runs this, and what happens when it cannot.
 *
 * This is the module the owner actually asked for: "if one stops working I move
 * to another and keep going." Everything else in this repo exists so that this
 * decision is possible without changing anything the human does.
 *
 * Two rules do the real work:
 *
 *   1. A rate limit or an auth failure DISABLES that provider for a while and
 *      the job moves. A task failure does NOT -- the task is retried on the same
 *      provider. Conflating them produces endless rotation on work that will
 *      never pass, which Fable flagged as the most likely way this system dies.
 *
 *   2. Capability is filtered BEFORE ranking. A job needing a shell never
 *      reaches a worker without one; instead of failing quietly halfway, it
 *      waits with a named reason.
 */

import {
  KNOWN_PROVIDERS,
  ProviderFailure,
  takeSpent,
  modelRefused,
  type Attachment,
  type Message,
  type Provider,
  type SpentUsage,
  type Tuning,
} from './providers.ts';
import { runAgentLoop, type LoopEvent, type LoopOutcome, type LoopOptions } from './agent-loop.ts';
import { turnState } from './work-probe.ts';
import type { ReplyLang } from './reply-lang.ts';
import type { PolicyContext } from './policy.ts';
import type { McpRegistry } from './mcp.ts';
import type { JobqConfig, MqFallback, MqRouteFor } from './jobq.ts';
import type { Agent } from './agents.ts';
import type { Plan } from './plan.ts';

export interface Cooldown {
  readonly providerId: string;
  readonly until: number;
  readonly why: string;
  /** Which failure rested it, when `why` is not one of the fixed phrases. */
  readonly result?: Attempt['result'];
  readonly model?: string;
  readonly place?: string;
}

export interface RouteRequest {
  /** One budget for the whole turn, including retries and provider switches. */
  readonly maxSteps?: number;
  readonly deepSeekStandardSteps?: number;
  /** maxSteps is a share, given again while the work moves (agent-loop.ts stepBudget.growBy). */
  readonly growSteps?: boolean;
  readonly providerPlace?: (id: string) => string | undefined;
  readonly visual?: { readonly kind: 'image' | 'video'; readonly supports: (providerId: string) => boolean };
  readonly task: string;
  readonly ctx: PolicyContext;
  readonly system: string;
  /** The reply language of the person this turn answers (agent-loop.ts LoopOptions.replyLang). */
  readonly replyLang?: ReplyLang;
  /** The last answer the person got (agent-loop.ts LoopOptions.previousAnswer). */
  readonly previousAnswer?: string;
  readonly renderNext?: LoopOptions['renderNext'];
  /** The owner's reply language, for the owner's-files tools (agent-loop.ts LoopOptions.ownerLang). */
  readonly ownerLang?: ReplyLang;
  /** The supervisor's direction, still on its way (agent-loop.ts LoopOptions.gate). */
  readonly gate?: { readonly direction: Promise<string | null> };
  /** Capabilities the job needs, e.g. ['shell']. Filtered before ranking. */
  readonly requires?: readonly string[];
  /**
   * Images attached to THIS task.
   *
   * Separate from the history, because the loop appends the task as a fresh
   * user message: pictures living only on the history copy of that message
   * are never the last thing the model was given, and it answers the copy
   * without them.
   */
  readonly images?: readonly Attachment[];
  readonly history?: readonly Message[];
  /**
   * History built for a SPECIFIC provider, called once the worker is chosen.
   *
   * Preferred over `history` when both are given. A replayed tool call is only
   * valid for the provider that made it -- its id, and any opaque data like
   * Gemini's thought_signature, mean nothing to another vendor and are rejected
   * by some. Since this router exists precisely to fall through to a different
   * provider, the history cannot be fixed before that choice is made.
   */
  readonly historyFor?: (providerId: string) => readonly Message[] | Promise<readonly Message[]>;
  /**
   * A step list left open by a worker BEFORE this turn (a fix turn: fix-it.ts).
   * The first attempt inherits it; a later attempt inherits whatever list the
   * last failed attempt left, which may be this one, updated.
   */
  readonly inheritedPlan?: Plan;
  readonly approvedExecution?: boolean;
  /** Make every worker prove its work before `done` is accepted. */
  readonly proveBeforeDone?: boolean;
  /** Creative work (creative.ts): `done` is proven by a saved scene and a viewed render, not the code proof. */
  readonly creative?: boolean;
  /**
   * Lets the worker hand one focused sub-task to another worker.
   *
   * Built by the caller with the chosen provider in hand, so the sub-task runs
   * on a model the router picked rather than one the model asked for.
   */
  readonly delegateTo?: LoopOptions['delegateTo'];
  /** Passed straight through to the loop; see LoopOptions (write delegates). */
  readonly adopt?: LoopOptions['adopt'];
  /**
   * The box, when the daemon offers it (box-runner.ts). Passed straight
   * through. Measured 2026-10-03: it was missing here, so every routed turn
   * ran with the box silently absent although the daemon offered it.
   */
  readonly box?: LoopOptions['box'];
  readonly boxClis?: LoopOptions['boxClis'];
  readonly delegateParallel?: number;
  /**
   * Named agents the worker may choose between. Listed inside the delegate
   * tool, so an empty list is simply the anonymous worker it was before.
   */
  readonly agents?: readonly Agent[];
  /**
   * Lets the worker name the session it is running in. Supplying it is what
   * offers `rename_session`; passed straight through, like `delegateTo`.
   */
  readonly renameSession?: (
    title: string,
    task?: string,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** Commit turns only; passed straight through, see LoopOptions.scratch. */
  readonly scratch?: LoopOptions['scratch'];
  /** Passed straight through to the loop; see LoopOptions. */
  readonly recall?: LoopOptions['recall'];
  /** Passed straight through to the loop; see LoopOptions.sessionLog. */
  readonly sessionLog?: LoopOptions['sessionLog'];
  readonly copilotLog?: LoopOptions['copilotLog'];
  readonly sessionToolImages?: LoopOptions['sessionToolImages'];
  readonly askOwner?: boolean;
  readonly autoContinue?: boolean;
  readonly loop?: boolean;
  readonly journal?: LoopOptions['journal'];
  readonly todo?: LoopOptions['todo'];
  /** Passed straight through; see LoopOptions.roomReview. */
  readonly roomReview?: LoopOptions['roomReview'];
  /** Passed straight through to the loop; see LoopOptions.webResearch. */
  readonly webResearch?: LoopOptions['webResearch'];
  /** Passed straight through; see LoopOptions.hostTools. */
  readonly hostTools?: LoopOptions['hostTools'];
  // Passed straight through, like `recall`: the daemon is what decides WHICH
  // skills a kind of turn may see (plan item 2.6 narrows a Copilot turn's
  // set); the router only carries the decision.
  readonly skills?: LoopOptions['skills'];
  readonly createSkill?: LoopOptions['createSkill'];
  readonly pages?: LoopOptions['pages'];
  readonly background?: LoopOptions['background'];
  readonly browser?: LoopOptions['browser'];
  readonly approved?: ReadonlySet<string>;
  readonly onEvent?: (e: LoopEvent) => void;
  readonly onTouched?: LoopOptions['onTouched'];
  /** Passed straight through to the loop; see LoopOptions.branchFacts. */
  readonly branchFacts?: LoopOptions['branchFacts'];
  /**
   * Said when one attempt fails and the work moves to another worker.
   *
   * Live only, never stored: the attempts themselves are recorded with the
   * outcome, and this exists so the "who is working" line can show the
   * handover while it happens rather than read as a stall.
   */
  readonly onHandoff?: (failed: string, next: string, reason: string) => void;
  /**
   * The model the person picked for this session WHILE the turn runs, when it
   * differs from the one running (`runningModel` is the tuning's model, absent
   * for a provider run untuned); null when nothing is to change. Polled between
   * steps: a pick ends the running attempt and the same turn continues on the
   * picked worker at the returned tuning, with the steps so far handed over.
   */
  readonly switchTo?: (runningId: string, runningModel: string | undefined) => { readonly provider: string; readonly tuning?: Tuning } | null;
  /** Said the moment a switch is applied: what ran, and what the next request runs. */
  readonly onSwitch?: (from: string, fromModel: string | undefined, to: string, toModel: string | undefined) => void;
  /**
   * A provider failed AFTER spending: charge it. Called at the failure, once
   * per failed attempt (TODO -316). `Attempt.usage` is the record of it.
   */
  readonly onAttemptSpent?: (provider: string, spent: SpentUsage) => void;
  /** The provider's name as the panel shows it, so each worker is told which one it is. */
  readonly labelOf?: (id: string) => string;
  /**
   * The folder's measured state for a worker taking over: what is changed on
   * disk right now. Appended to the handover so the next worker continues from
   * the diff instead of re-reading files to rediscover it. Undefined (or a
   * throw) means there is nothing to add -- the step list still goes.
   */
  readonly stateNow?: () => Promise<string | undefined>;
  /** Provider to try first. Falls back to registry order. */
  readonly prefer?: string;
  /**
   * `prefer` was picked by the person: it runs first, and if it cannot run or
   * fails, exactly ONE other worker takes the task over -- never the rest.
   *
   * Measured 2026-09-27/28: a picked DeepSeek or GPT that failed was followed
   * by Claude, Gemini and the rest, each re-running the whole task -- one
   * message, four stacked answers from models nobody asked for. Then for a
   * while a failed pick ended the turn; measured 2026-09-30 that threw a
   * 26-step task away as "unavailable". One handover, said, is both.
   */
  readonly pin?: boolean;
  /**
   * Which model and reasoning depth each provider should run THIS turn at.
   *
   * Asked per provider, because a fallback to another vendor must use that
   * vendor's own rung for the same class -- Claude's hard rung is Opus, GPT's
   * is Sol. Null means this provider has nothing it may run (every model it
   * lists is small): it is skipped and the attempt says why.
   *
   * `takeover` is true when this worker only runs because another failed or
   * was unavailable (a Codex limit hit): the daemon then keeps frontier work
   * off Fable's own weekly allowance (measured 2026-10-18: 54% of Fable's
   * Senka tokens were work handed over from Astra).
   */
  readonly tune?: (providerId: string, takeover?: boolean, auto?: boolean) => Tuning | null | undefined;
  /**
   * A policy skip, checked before `tune`: a reason string means this provider
   * must not take THIS task at all -- recorded as an attempt and the work
   * moves on. Null/undefined: no skip.
   *
   * The heavy-work cap (owner's rule, 2026-10-31, generalized 2026-11-01):
   * AUTO routing keeps the hard and frontier classes on the main models --
   * those whose share (Settings → Spend) is at least MAIN_SHARE
   * (classify.ts heavyWorkSkip). A small-share model does fewer and lighter
   * jobs, so one heavy turn cannot burn its weekly limit; the old hard-coded
   * Codex cap was the special case, now it is the share rule. A task the
   * person explicitly sent passes no `skip`, so the person's pick still runs
   * -- an explicit choice beats the cap, as everywhere else.
   */
  readonly skip?: (providerId: string) => string | null | undefined;
  readonly mcp?: McpRegistry;
  /** LoopOptions.offerServer: the MCP server whose tools are all offered. */
  readonly offerServer?: string;
  readonly jobq?: JobqConfig;
  readonly mq?: MqFallback;
  /** Passed straight through; see LoopOptions.mqFor (submit_merge `repo`, another repository). */
  readonly mqFor?: MqRouteFor;
  readonly shouldStop?: () => boolean;
  readonly contextSink?: (s: import('./turn-context.ts').SentStats) => void;
  /** Messages the person sent while the turn runs (agent-loop.ts `takeInbox`). */
  readonly takeInbox?: () => Promise<readonly Message[]>;
  /** Passed straight through; see LoopOptions.messageWaiting. */
  readonly messageWaiting?: () => boolean;
}

export type RouteResult =
  | {
      readonly kind: 'completed';
      readonly provider: string;
      /** The model and depth it actually ran at, when a tuning was applied. */
      readonly tuning?: Tuning;
      readonly outcome: LoopOutcome;
      readonly stepCap?: number;
      readonly attempts: readonly Attempt[];
    }
  | { readonly kind: 'no_eligible_worker'; readonly requires: readonly string[]; readonly attempts: readonly Attempt[] }
  | { readonly kind: 'all_unavailable'; readonly attempts: readonly Attempt[] };

export interface Attempt {
  readonly provider: string;
  readonly result: 'completed' | 'rate_limit' | 'auth' | 'transient' | 'fatal';
  readonly detail: string;
  /**
   * A FAILED attempt's spend, when it got far enough to spend anything. The
   * turn's outcome carries only the provider that finished; without this a
   * fallback after 20 steps on the first vendor bills those 20 steps as free.
   */
  readonly usage?: SpentUsage;
}

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

/** Longest handover note; the oldest steps are dropped first, and that is said. */
const HANDOVER_MAX_CHARS = 16_000;

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/** One failed attempt's work: who, why, and each call WITH its result as one unit. */
export interface FailedAttempt {
  readonly header: string;
  readonly steps: string[];
  /** Who did these steps -- the next worker is told it worked here before. */
  readonly provider?: string;
}

/** The steps of the attempt now running; calls keyed by id so a result joins its own call. */
export interface StepLog {
  steps: string[];
  open: Map<string, number>;
}

/**
 * Records a real tool call and its result. Only events with a `callId` count:
 * the loop also emits its own checks as `tool` events (toolset, context fold,
 * stop-check, proof, stall-check) -- recorded, they would describe work that
 * never happened, e.g. a "toolset" line for a worker that failed on its first
 * request (silent-failure review, 2026-10-01).
 */
export function recordStep(log: StepLog, e: LoopEvent): void {
  if (e.callId === undefined) return;
  if (e.type === 'tool') {
    const input = e.input !== undefined ? JSON.stringify(e.input) : e.detail;
    log.open.set(e.callId, log.steps.length);
    log.steps.push(`- ${e.toolName ?? 'tool'} ${clip(input ?? '', 300)}`);
  } else if (e.type === 'result') {
    const at = log.open.get(e.callId);
    if (at === undefined) return;
    log.open.delete(e.callId);
    log.steps[at] += `\n  -> ${e.ok === false ? 'FAILED' : 'ok'}: ${clip((e.full ?? e.detail).replace(/\s+/g, ' ').trim(), 400)}`;
  }
}

/**
 * The person's own words, sent while an earlier worker ran this turn, for the
 * worker that takes over. Empty when nothing was added.
 */
export function addedMidTurn(delivered: readonly Message[]): string {
  if (delivered.length === 0) return '';
  const lines = delivered.map((m) => `- ${m.content}`).join('\n');
  return `\n\nTHE PERSON ADDED, while the earlier worker was running (act on these too):\n${lines}`;
}

/**
 * Appended to the task for a worker that takes over mid-turn. Over the cap,
 * the OLDEST steps go first, whole (a call never loses its result), and every
 * header -- who failed and why -- is kept.
 */
export function handoverNote(carried: readonly FailedAttempt[]): string {
  const kept = carried.map((a) => ({ header: a.header, steps: [...a.steps] }));
  let size = kept.reduce((n, a) => n + a.header.length + 1 + a.steps.reduce((m, s) => m + s.length + 1, 0), 0);
  let dropped = 0;
  for (const a of kept) {
    while (size > HANDOVER_MAX_CHARS && a.steps.length > 0) {
      size -= a.steps.shift()!.length + 1;
      dropped += 1;
    }
  }
  return (
    '\n\nHANDOVER: another worker started this task in this same turn and did not finish it (it failed, or the person switched the model to you). ' +
    'What it already did is below; any file changes it made are already on disk. Continue from where it stopped -- ' +
    'check the current state rather than redoing steps that succeeded, and do not mention the handover unless it matters.\n' +
    (dropped > 0 ? `(${dropped} earlier step(s) omitted)\n` : '') +
    kept.map((a) => [a.header, ...a.steps].join('\n')).join('\n')
  );
}

const RESTED_BECAUSE: Record<Exclude<Attempt['result'], 'completed' | 'fatal'>, string> = {
  rate_limit: 'rate limited',
  auth: 'cannot sign in or cannot run',
  transient: 'temporary error',
};

/**
 * Why no worker finished, each named with its own reason. "Every provider is
 * unavailable" used to be said even when a healthy worker only had one answer
 * refused (TODO -216: green lamp, a message saying the opposite) -- a refused
 * answer is a FAILURE, a cooldown is UNAVAILABLE, and the two are fixed
 * differently. `resting` names workers skipped because an earlier failure
 * rests them, so an empty attempt list is never reported as nothing.
 */
export const PLAN_WINDOW_FULL = 'plan window full';

/**
 * Rest every provider whose 5-hour or weekly plan window reads full, until it
 * resets (at most 24 h), and lift that rest once a fresh reading is below 100%
 * -- without the lift a limit hit once kept GPT out for a day at 0% (2026-11-02).
 * Returns the fullest window per provider id (codex reads as gpt).
 */
export function restByPlanWindows(
  router: Router,
  rows: readonly { provider: string; windows: readonly { key: string; usedPercent: number; resetsAt: number; expired: boolean }[] }[],
  now: number = Date.now(),
): Record<string, number> {
  const windows: Record<string, number> = {};
  for (const row of rows) {
    const id = row.provider === 'codex' ? 'gpt' : row.provider;
    let read = false;
    let full = false;
    // Both the 5-hour and the weekly window count: a full weekly plan (Gemini at 100%) must not be picked.
    for (const w of row.windows) {
      if (w.expired || (w.key !== 'five_hour' && w.key !== 'seven_day')) continue;
      read = true;
      windows[id] = Math.max(windows[id] ?? 0, w.usedPercent);
      // A full window rests the provider until it resets, so a handover cannot land on it either.
      if (w.usedPercent >= 100) {
        full = true;
        router.cooldown(id, Math.min(24 * 3600_000, Math.max(60_000, w.resetsAt * 1000 - now)), PLAN_WINDOW_FULL);
      }
    }
    if (read && !full) router.lift(id, PLAN_WINDOW_FULL);
  }
  return windows;
}

export function whyNoneFinished(attempts: readonly Attempt[], resting: readonly Cooldown[] = []): string {
  const tried = new Set(attempts.map((a) => a.provider));
  const parts = [
    ...attempts.map((a) =>
      a.result === 'fatal' || a.result === 'completed'
        ? `${a.provider} failed: ${a.detail}`
        : `${a.provider} is unavailable (${RESTED_BECAUSE[a.result]}): ${a.detail}`,
    ),
    ...resting.filter((c) => !tried.has(c.providerId)).map((c) => `${c.providerId} is resting: ${c.why}`),
  ];
  if (parts.length === 0) return 'no worker could take the task, and none said why';
  const anyFailed = attempts.some((a) => a.result === 'fatal' || a.result === 'completed');
  return `${anyFailed ? 'no worker finished the task' : 'every worker is unavailable'}: ${parts.join('; ')}`;
}

export class Router {
  private readonly providers: readonly Provider[];
  private readonly cooldowns = new Map<string, Cooldown>();
  private readonly now: () => number;

  readonly rejectedAccess: Map<string, Cooldown>;

  constructor(providers: readonly Provider[], now: () => number = Date.now, rejectedAccess = new Map<string, Cooldown>()) {
    this.rejectedAccess = rejectedAccess;
    this.providers = providers;
    this.now = now;
  }

  /** Providers that satisfy the capabilities and are not cooling down. */
  eligible(requires: readonly string[]): readonly Provider[] {
    const t = this.now();
    return this.providers.filter((p) => {
      const cd = this.cooldowns.get(p.id);
      if (cd !== undefined && cd.until > t) return false;
      return requires.every((c) => p.capabilities.includes(c));
    });
  }

  /** Providers with the capabilities, ignoring cooldown. Distinguishes "none can" from "none free". */
  capable(requires: readonly string[]): readonly Provider[] {
    return this.providers.filter((p) => requires.every((c) => p.capabilities.includes(c)));
  }

  cooldown(providerId: string, ms: number, why: string, result?: Attempt['result'], model?: string, place?: string): void {
    const entry = { providerId, until: this.now() + ms, why, ...(result ? { result } : {}), ...(model ? { model } : {}), ...(place ? { place } : {}) };
    this.cooldowns.set(providerId, entry);
    // A timer makes another attempt eligible. Only a successful call proves account access.
    if (result === 'auth' && why !== 'CLI too old') this.rejectedAccess.set(providerId, entry);
  }

  /** Ends a cooldown early, but only one set for this exact reason: a rate limit or a failed sign-in stands. */
  lift(providerId: string, why: string): void {
    if (this.cooldowns.get(providerId)?.why === why) this.cooldowns.delete(providerId);
  }

  status(): readonly Cooldown[] {
    const t = this.now();
    return [...this.cooldowns.values()].filter((c) => c.until > t);
  }

  async run(req: RouteRequest): Promise<RouteResult> {
    const requires = req.requires ?? [];
    const attempts: Attempt[] = [];

    const visual = req.visual;
    const canSee = (p: Provider): boolean => visual === undefined || visual.supports(p.id);
    const capable = this.capable(requires).filter(canSee);
    const eligible = () => this.eligible(requires).filter(canSee);
    const needs = visual === undefined ? requires : [...requires, `native ${visual.kind} input`];

    if (capable.length === 0) {
      // No worker can EVER do this, cooldowns aside. Loud and specific, because
      // a job that waits forever with no reason is how the owner ends up doing
      // the work by hand and the system becomes "Claude with extra steps".
      return { kind: 'no_eligible_worker', requires: needs, attempts };
    }

    const sorted = eligible().sort((a, b) => {
      if (req.prefer !== undefined) {
        if (a.id === req.prefer) return -1;
        if (b.id === req.prefer) return 1;
      }
      return 0;
    });
    const pinned = req.pin === true && req.prefer !== undefined;
    let order: Provider[] = [...sorted];
    if (pinned) {
      // The picked worker first, then exactly ONE other: the task gets done,
      // and a failed pick is never followed by every vendor in turn (the four
      // stacked answers of 2026-09-27/28). Measured 2026-09-30: a picked Gemini
      // failed on step 27, after 26 finished steps, and the task died as
      // "unavailable" -- the owner wants the work, not the reason.
      const picked = sorted.find((p) => p.id === req.prefer);
      const backup = sorted.find((p) => p.id !== req.prefer && req.tune?.(p.id) !== null);
      if (picked === undefined) {
        if (!this.providers.some((p) => p.id === req.prefer)) {
          // Not registered at all: left out at startup for a missing key or CLI.
          attempts.push({ provider: req.prefer as string, result: 'fatal', detail: 'not available on this machine (not configured, or no key)' });
          if (backup === undefined) return { kind: 'all_unavailable', attempts };
        } else if (!capable.some((p) => p.id === req.prefer)) {
          attempts.push({ provider: req.prefer as string, result: 'fatal', detail: `it lacks: ${needs.join(', ')}` });
          // Capable workers exist (checked above) -- they are only busy.
          if (backup === undefined) return { kind: 'all_unavailable', attempts };
        } else {
          // Cooling down: said, with its cause, and handed on.
          const cd = this.cooldowns.get(req.prefer as string);
          attempts.push({
            provider: req.prefer as string,
            result: cd?.result ?? (cd?.why === 'auth failed' ? 'auth' : cd?.why === 'rate limited' ? 'rate_limit' : 'transient'),
            detail: `cooling down${cd !== undefined ? `: ${cd.why}` : ''}`,
          });
          if (backup === undefined) return { kind: 'all_unavailable', attempts };
        }
        req.onHandoff?.(req.prefer as string, backup.id, attempts[attempts.length - 1]!.detail);
      }
      order = [picked, backup].filter((p): p is Provider => p !== undefined);
    }

    /** What failed workers did this turn, for whoever takes over. */
    const carried: FailedAttempt[] = [];
    /**
     * What the person added mid-turn and an earlier attempt already took.
     * Taking empties the inbox, and a takeover starts from the stored history
     * of BEFORE the turn -- so without this a worker that took over would
     * never see a message the failed one had been handed.
     */
    const delivered: Message[] = [];
    /**
     * The newest step list any attempt this turn stated, for whoever takes
     * over. Not per vendor: a handover from ANY worker to ANY other carries it,
     * because the panel shows one list per task and the owner reads it as the
     * task's, not as one model's (2026-10-11: GPT's "4 of 6" stood beside
     * Claude's finished answer).
     */
    const stepBudget: LoopOptions['stepBudget'] = req.maxSteps === undefined ? undefined : { limit: req.maxSteps, used: 0, ...(req.growSteps === true ? { growBy: req.maxSteps } : {}) };
    let lastPlan: Plan | undefined = req.inheritedPlan;
    const takeInbox =
      req.takeInbox === undefined
        ? undefined
        : async (): Promise<readonly Message[]> => {
            const got = await req.takeInbox!();
            delivered.push(...got);
            return got;
          };
    /** Providers whose manual model was refused as a model: their next attempt runs Auto. */
    const autoAfterRefusal = new Set<string>();
    /**
     * A manual pick refused AS A MODEL (modelRefused) is tried once more on the
     * same provider at the automatic rung, and that is said. Any other failure
     * -- sign-in, network, limits, a revoked seat -- goes on as before.
     */
    const retryOnAuto = (base: Provider, tuning: Tuning | undefined, why: string, log: StepLog): boolean => {
      if (tuning?.manual !== true || autoAfterRefusal.has(base.id) || !modelRefused(why)) return false;
      autoAfterRefusal.add(base.id);
      const detail = `your choice ${tuning.model} was refused (${why.slice(0, 200)}) -- running the automatic model instead`;
      attempts.push({ provider: base.id, result: 'fatal', detail });
      req.onEvent?.({ type: 'error', provider: base.id, detail });
      if (log.steps.length > 0) carried.push({ header: `${base.id} on ${tuning.model} (refused) did, in order:`, steps: log.steps, provider: base.id });
      order.splice(order.indexOf(base) + 1, 0, base);
      return true;
    };
    /** The tuning a mid-turn switch picked, for the attempt it put next in `order`. */
    let switchTuning: { readonly base: Provider; readonly tuning: Tuning | undefined } | undefined;
    /** The last pick this turn acted on -- applied, or not free: never acted on again, so a pick the tuner cannot run exactly (a small model) does not move the work every step. */
    let settled: string | undefined;
    const switchKey = (t: { provider: string; tuning?: Tuning }): string => `${t.provider}/${t.tuning?.model ?? ''}`;
    let pos = -1;
    // Once for the turn, before any worker: what the first one changed is still a change after a hand-over.
    const startState =
      req.proveBeforeDone === true && req.creative !== true
        ? turnState(((): string => { try { return req.ctx.workRoot?.() || req.ctx.workDir; } catch { return req.ctx.workDir; } })())
        : undefined;
    for (const base of order) {
      pos += 1;
      // Fresh per attempt and before anything that can throw, so no attempt
      // is ever credited with another's steps.
      const log: StepLog = { steps: [], open: new Map() };
      // A worker the person switched to is their choice: no policy skip, as for any explicit pick.
      const skipped = switchTuning?.base === base ? undefined : req.skip?.(base.id);
      if (skipped !== null && skipped !== undefined) {
        attempts.push({ provider: base.id, result: 'fatal', detail: skipped });
        const nxt = order[order.indexOf(base) + 1];
        if (nxt !== undefined) req.onHandoff?.(base.id, nxt.id, skipped);
        continue;
      }
      const switched = switchTuning?.base === base ? switchTuning : undefined;
      switchTuning = undefined;
      const tuning = switched !== undefined
        ? switched.tuning
        : req.tune?.(
            base.id,
            order.indexOf(base) > 0 || (pinned && order.length === 1 && order[0]?.id !== req.prefer),
            autoAfterRefusal.has(base.id),
          );
      if (tuning === null) {
        const detail = 'no model this provider may run (only small models listed)';
        attempts.push({ provider: base.id, result: 'fatal', detail });
        // Said like any other handover: a picked worker skipped here would
        // otherwise show its name while another does the whole task.
        const nxt = order[order.indexOf(base) + 1];
        if (nxt !== undefined) req.onHandoff?.(base.id, nxt.id, detail);
        continue;
      }
      // A double without `at` runs as it is -- the behaviour before tiers.
      const provider = tuning !== undefined && base.at !== undefined ? base.at(tuning) : base;
      const place = req.providerPlace?.(provider.id);
      const rejected = this.rejectedAccess.get(provider.id);
      try {
        // Resolved per attempt, not once: the second provider must not receive
        // the first one's tool calls in their structured form.
        const history = req.historyFor === undefined ? req.history : await req.historyFor(provider.id);

        const stateNow =
          carried.length > 0 && req.stateNow !== undefined
            ? await req.stateNow().catch((e: unknown) => {
                console.error(`handover to ${provider.id}: folder state not measured -- ${String(e)}`);
                return undefined;
              })
            : undefined;
        const clean = stateNow !== undefined && stateNow.includes('git status: nothing changed');
        // Only workers that actually did steps here -- not a preferred one that
        // could not start, which did no work to credit.
        const before = carried.flatMap((a) => (a.provider !== undefined && a.provider !== provider.id ? [req.labelOf?.(a.provider) ?? a.provider] : []));
        const outcome = await runAgentLoop({
          ...(stepBudget !== undefined ? { stepBudget } : {}),
          ...(provider.id === 'deepseek' && req.deepSeekStandardSteps !== undefined ? { extendStepBudgetTo: req.deepSeekStandardSteps } : {}),
          provider,
          ...(req.labelOf !== undefined ? { workerLabel: req.labelOf(provider.id) } : {}),
          ...(before.length > 0 ? { workedBefore: [...new Set(before)] } : {}),
          ctx: req.ctx,
          system: req.system,
          ...(req.replyLang !== undefined ? { replyLang: req.replyLang } : {}),
          ...(req.previousAnswer !== undefined ? { previousAnswer: req.previousAnswer } : {}),
          ...(req.renderNext !== undefined ? { renderNext: req.renderNext } : {}),
          ...(req.ownerLang !== undefined ? { ownerLang: req.ownerLang } : {}),
          ...(req.gate !== undefined ? { gate: req.gate } : {}),
          task:
            carried.length > 0
              ? `${req.task}${handoverNote(carried)}${
                  stateNow !== undefined && stateNow !== ''
                    ? `\n\nSTATE NOW (measured just before you started):\n${stateNow}\n${
                        clean
                          ? 'Nothing is changed on disk: the steps above left no edits behind.'
                          : 'These edits exist on disk. Do not re-read whole files to rediscover them -- continue from this state.'
                      }`
                    : ''
                }${addedMidTurn(delivered)}`
              : req.task,
          ...(takeInbox !== undefined ? { takeInbox } : {}),
          ...(req.messageWaiting !== undefined ? { messageWaiting: req.messageWaiting } : {}),
          ...(req.switchTo !== undefined
            ? {
                switchWanted: () => {
                  const t = req.switchTo!(base.id, tuning?.model);
                  return t !== null && switchKey(t) !== settled;
                },
              }
            : {}),
          // On the task, not only in the history: the loop appends the task as
          // a NEW user message, and a model answers the last thing it got.
          ...(req.images !== undefined && req.images.length > 0 ? { images: req.images } : {}),
          ...(history !== undefined ? { history } : {}),
          // Only a list with work left: a finished one has nothing to hand on,
          // and re-showing it would send a new worker to re-mark done steps.
          ...(lastPlan !== undefined && (req.approvedExecution === true || lastPlan.steps.some((s) => s.state !== 'done')) ? { inheritedPlan: lastPlan } : {}),
          ...(req.approvedExecution === true ? { approvedExecution: true } : {}),
          ...(req.approved !== undefined ? { approved: req.approved } : {}),
          onEvent: (e) => {
            recordStep(log, e);
            if (e.type === 'plan' && e.steps !== undefined && e.steps.length > 0) lastPlan = { steps: e.steps, at: new Date().toISOString() };
            req.onEvent?.(e);
          },
          ...(req.onTouched !== undefined ? { onTouched: req.onTouched } : {}),
          ...(req.branchFacts !== undefined ? { branchFacts: req.branchFacts } : {}),
          ...(req.mcp !== undefined ? { mcp: req.mcp } : {}),
          ...(req.offerServer !== undefined ? { offerServer: req.offerServer } : {}),
          ...(req.jobq !== undefined ? { jobq: req.jobq } : {}),
          ...(req.mq !== undefined ? { mq: req.mq } : {}),
          ...(req.mqFor !== undefined ? { mqFor: req.mqFor } : {}),
          ...(req.shouldStop !== undefined ? { shouldStop: req.shouldStop } : {}),
          ...(req.contextSink !== undefined ? { contextSink: req.contextSink } : {}),
          ...(req.proveBeforeDone !== undefined ? { proveBeforeDone: req.proveBeforeDone } : {}),
          ...(startState !== undefined ? { startState } : {}),
          ...(req.creative === true ? { creative: true } : {}),
          ...(req.delegateTo !== undefined ? { delegateTo: req.delegateTo } : {}),
          ...(req.adopt !== undefined ? { adopt: req.adopt } : {}),
          ...(req.box !== undefined ? { box: req.box } : {}),
          ...(req.boxClis !== undefined ? { boxClis: req.boxClis } : {}),
          ...(req.delegateParallel !== undefined ? { delegateParallel: req.delegateParallel } : {}),
          ...(req.agents !== undefined ? { agents: req.agents } : {}),
          ...(req.renameSession !== undefined ? { renameSession: req.renameSession } : {}),
          ...(req.scratch !== undefined ? { scratch: req.scratch } : {}),
          ...(req.recall !== undefined ? { recall: req.recall } : {}),
          ...(req.sessionLog !== undefined ? { sessionLog: req.sessionLog } : {}),
          ...(req.copilotLog !== undefined ? { copilotLog: req.copilotLog } : {}),
          ...(req.sessionToolImages !== undefined ? { sessionToolImages: req.sessionToolImages } : {}),
          ...(req.askOwner !== undefined ? { askOwner: req.askOwner } : {}),
          ...(req.autoContinue !== undefined ? { autoContinue: req.autoContinue } : {}),
          ...(req.loop !== undefined ? { loop: req.loop } : {}),
          ...(req.journal !== undefined ? { journal: req.journal } : {}),
          ...(req.todo !== undefined ? { todo: req.todo } : {}),
          ...(req.roomReview !== undefined ? { roomReview: req.roomReview } : {}),
          ...(req.webResearch !== undefined ? { webResearch: req.webResearch } : {}),
          ...(req.hostTools !== undefined ? { hostTools: req.hostTools } : {}),
          ...(req.skills !== undefined ? { skills: req.skills } : {}),
          ...(req.createSkill !== undefined ? { createSkill: req.createSkill } : {}),
          ...(req.pages !== undefined ? { pages: req.pages } : {}),
          ...(req.background !== undefined ? { background: req.background } : {}),
          ...(req.browser !== undefined ? { browser: req.browser } : {}),
        });

        // A revoked run comes back as a failed outcome (agent-loop.ts), so a hub's model refusal is caught here.
        if (outcome.status === 'failed' && retryOnAuto(base, tuning, outcome.report, log)) continue;
        if (outcome.switched === true && req.switchTo !== undefined) {
          // The person picked another model mid-turn: this attempt's spend is
          // charged now (the outcome carries only the one that finishes), its
          // steps are handed over as text, and the picked worker goes next.
          const u = outcome.usage;
          if (u !== undefined && u.inputTokens + u.outputTokens > 0) {
            req.onAttemptSpent?.(provider.id, { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedTokens: u.cachedTokens, model: u.model });
          }
          attempts.push({ provider: provider.id, result: 'completed', detail: 'model switched by the person' });
          if (log.steps.length > 0) carried.push({ header: `${provider.id}${tuning?.model !== undefined ? ` on ${tuning.model}` : ''} (stopped: the person switched the model) did, in order:`, steps: log.steps, provider: provider.id });
          const t = req.switchTo(base.id, tuning?.model);
          const target = t === null ? undefined : eligible().find((p) => p.id === t.provider);
          if (t === null || target === undefined) {
            // Picked back, or the picked worker is not free: the same worker goes on.
            if (t !== null) {
              settled = switchKey(t);
              req.onEvent?.({ type: 'error', provider: base.id, detail: `the model could not be switched to ${t.provider}${t.tuning?.model !== undefined ? ` / ${t.tuning.model}` : ''}: it is not available now -- ${base.id} goes on` });
            }
            order.splice(pos + 1, 0, base);
            switchTuning = { base, tuning };
            continue;
          }
          settled = switchKey(t);
          order.splice(pos + 1, 0, target);
          switchTuning = { base: target, tuning: t.tuning };
          req.onSwitch?.(base.id, tuning?.model, target.id, t.tuning?.model);
          continue;
        }
        if (outcome.status === 'done' && rejected && rejected.model === tuning?.model && rejected.place === place && this.rejectedAccess.get(provider.id) === rejected) {
          this.rejectedAccess.delete(provider.id);
        }
        attempts.push({ provider: provider.id, result: 'completed', detail: outcome.status });
        // Every non-provider outcome -- done, blocked, failed, exhausted -- is
        // returned as-is. A failing task is not a reason to wake another vendor.
        return {
          kind: 'completed',
          provider: provider.id,
          ...(tuning !== undefined && base.at !== undefined ? { tuning } : {}),
          outcome,
          ...(stepBudget !== undefined ? { stepCap: stepBudget.limit } : {}),
          attempts,
        };
      } catch (e) {
        if (!(e instanceof ProviderFailure)) {
          // Rethrown, but not before what it spent is charged: past this
          // throw nobody knows which provider it was (TODO -316).
          const spent = takeSpent(e);
          if (spent !== undefined) req.onAttemptSpent?.(provider.id, spent);
          attempts.push({ provider: provider.id, result: 'fatal', detail: (e as Error).message, ...(spent !== undefined ? { usage: spent } : {}) });
          throw e;
        }

        const d = e.detail;
        if (stepBudget?.exhausted === undefined && d.kind !== 'auth' && d.kind !== 'rate_limit' && d.kind !== 'revoked' && retryOnAuto(base, tuning, e.message, log)) {
          const spentHere = takeSpent(e);
          if (spentHere !== undefined) req.onAttemptSpent?.(provider.id, spentHere);
          continue;
        }
        let failed: Attempt;
        switch (d.kind) {
          case 'rate_limit':
            this.cooldown(provider.id, d.retryAfterMs ?? DEFAULT_COOLDOWN_MS, 'rate limited');
            failed = { provider: provider.id, result: 'rate_limit', detail: e.message };
            break;
          case 'auth': {
            const refusedAt = e.executionPlace ?? place;
            // A hub refusal can end this attempt while the next one can run locally.
            const canRunLocally = e.executionPlace !== undefined && e.executionPlace !== 'local' && req.providerPlace?.(provider.id) === 'local';
            if (!canRunLocally) this.cooldown(provider.id, d.cooldownMs ?? 60 * 60 * 1000, d.reason ?? 'auth failed', 'auth', tuning?.model, refusedAt);
            failed = { provider: provider.id, result: 'auth', detail: e.message };
            break;
          }
          case 'transient':
            this.cooldown(provider.id, d.retryAfterMs ?? 60_000, d.reason ?? `HTTP ${d.status}`, undefined, tuning?.model, place);
            failed = { provider: provider.id, result: 'transient', detail: e.message };
            break;
          case 'fatal':
            failed = { provider: provider.id, result: 'fatal', detail: d.message };
            break;
          case 'revoked': {
            // The team owner took server access away (plan D1). The agent loop
            // ends the turn itself; one that reaches here stops too -- never the
            // next provider, never a handoff: that would spend the member's own
            // accounts without them choosing it.
            const spentHere = takeSpent(e);
            if (spentHere !== undefined) req.onAttemptSpent?.(provider.id, spentHere);
            attempts.push({ provider: provider.id, result: 'fatal', detail: e.message, ...(spentHere !== undefined ? { usage: spentHere } : {}) });
            throw new Error(e.message);
          }
          default: {
            // A new failure kind must be handled here, not fall through unrecorded.
            const unhandled: never = d;
            throw new Error(`unhandled provider failure: ${JSON.stringify(unhandled)}`);
          }
        }
        // Charged NOW, as it fails, not after run() returns: a later attempt
        // that throws past the router would otherwise take this spend with it.
        const spent = takeSpent(e);
        if (spent !== undefined) req.onAttemptSpent?.(provider.id, spent);
        attempts.push(spent !== undefined ? { ...failed, usage: spent } : failed);
        if (stepBudget?.exhausted !== undefined) {
          return {
            kind: 'completed',
            provider: provider.id,
            ...(tuning !== undefined && base.at !== undefined ? { tuning } : {}),
            outcome: stepBudget.exhausted,
            stepCap: stepBudget.limit,
            attempts,
          };
        }
        // Fall through to the next provider. Earlier turns carry in
        // req.history; THIS turn's steps were only in the failed worker's own
        // messages, which die with it -- so they are carried as text (vendor-
        // neutral: another vendor rejects foreign structured tool calls).
        // Measured 2026-09-30: without this the takeover of a 26-step Gemini
        // task would start from the first step.
        if (log.steps.length > 0) carried.push({ header: `${provider.id} (failed: ${failed.detail.slice(0, 200)}) did, in order:`, steps: log.steps, provider: provider.id });
        const nxt = order[order.indexOf(base) + 1];
        if (nxt !== undefined) req.onHandoff?.(provider.id, nxt.id, this.cooldowns.get(provider.id)?.why ?? failed.detail);
      }
    }

    return { kind: 'all_unavailable', attempts };
  }
}
