/**
 * State: the conversation belongs to the daemon, not to any model.
 *
 * This is what makes a provider swap free. If the transcript lived inside a
 * vendor session, handing work to another vendor would mean migrating between
 * incompatible formats; because it lives here as plain records, the second
 * provider is simply handed the same history.
 *
 * JSONL, one file per session. Conversation records are appended, while the
 * current production measurement is replaced atomically in its existing slot.
 * Chosen over a database because the
 * failure mode matters more than the query power: a torn write at the end of a
 * line loses ONE record and the rest still replays, whereas a half-written
 * database page can lose everything. Recovery is therefore explicit -- an
 * unparseable trailing line is dropped and counted, never guessed at.
 */

import { constants } from 'node:fs';
import { appendFile, readFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { mapLimited } from './worktree.ts';
import { renameWithRetry } from './owner-file.ts';
import { sessionTags } from './session-tags.ts';
import type { Message } from './providers.ts';
import type { TaskClass } from './classify.ts';
import type { SessionContract } from './session-contract.ts';
import type { ResultSchema } from './playbook-result.ts';
import { linksOf, type GithubLink } from './github-ref.ts';
import { isTurnNote } from './session-state.ts';
import { firstSaid } from './session-title.ts';
import { worstState, type BranchState } from './branch-state.ts';
import type { OwnershipFacts } from './main-senka.ts';
import type { Step } from './plan.ts';
import { forModel } from './toolset.ts';

/**
 * How one turn was routed: who classified it and what each said, which model
 * got it, and whether a supervisor was due. Drawn as the strip at the top of
 * the task, live and on reopen.
 */
export interface RouteInfo {
  readonly provider: string;
  /**
   * The provider's human-facing name ("Claude (subscription)"), carried on the
   * record so the panel's "who is working" line can name it without a lookup
   * of its own. Absent on records written before this field existed.
   */
  readonly workerLabel?: string;
  /**
   * Always set since 2026-09-26, named model or not. Absent only on records
   * written before that, when a named model skipped classification.
   */
  readonly klass?: TaskClass;
  readonly model?: string;
  readonly effort?: string;
  /** The old one-line reason, kept for older clients and for search. */
  readonly reason: string;
  /** The person named the worker's vendor; the class still chose its model and depth. */
  readonly explicit?: boolean;
  readonly keyword?: { readonly klass: TaskClass; readonly reason: string };
  /** Null when Laya was not asked (a fix round, Laya off; a named model on old records). */
  readonly laya: {
    readonly klass?: TaskClass;
    readonly ms?: number;
    readonly error?: string;
    readonly raised?: boolean;
    readonly lowered?: boolean;
    /** Laya raised, but the judges answered and decided instead (daemon.ts). */
    readonly outvoted?: boolean;
  } | null;
  /** Every judge, asked or not: `skipped` ones were never asked and say why in `error`. */
  readonly judges: readonly { readonly id: string; readonly model?: string; readonly klass?: TaskClass; readonly reason?: string; readonly error?: string; readonly skipped?: boolean; readonly ms: number }[];
  readonly supervised: boolean;
  /** No worker was available: the turn was classified, then had nobody to run it. */
  readonly noWorker?: boolean;
  readonly fixRound?: number;
}

/** The worker the person pinned to a session: it runs every turn until they change it (`mode` record, `pick`). */
export interface ModelPick {
  readonly provider: string;
  readonly model?: string;
  readonly effort?: string;
}

export interface DeliveryProof {
  readonly status: boolean | null;
  readonly source: string;
}

/** Each delivery claim keeps its measured answer and where that answer came from. */
export interface DeliveryEvidence {
  readonly development: DeliveryProof;
  readonly productionBranch: DeliveryProof;
  readonly liveSite: DeliveryProof;
  readonly edge: DeliveryProof;
}

export interface AnswerPick {
  readonly t: 'pick';
  readonly at: string;
  readonly fanoutAt: string;
  readonly provider: string;
  readonly by?: string;
  readonly uncommittedLeft?: number | null;
  readonly leftFrom?: 'worker' | 'previous';
}

export type Record_ =
  /** Never replayed to a model: it is about the routing, not the conversation. */
  | ({ readonly t: 'route'; readonly at: string } & RouteInfo)
  /** A side question asked while a turn ran (docs/PLAN-usputno-pitanje.md): shown, never replayed to any worker. */
  | { readonly t: 'aside'; readonly at: string; readonly question: string; readonly answer: string; readonly provider: string; readonly tokens: number; readonly failed?: true }
  /**
   * A line spoken in voice mode while this session was open on screen (owner, 2026-12-31): shown in the
   * session and found by search, never replayed to any worker (toMessages) and never shared (share-redact.ts).
   * `talk`, `turn`, `role` and `part` name the line: one is written once (daemon.ts, the `voice` action).
   */
  | { readonly t: 'voice'; readonly at: string; readonly role: 'user' | 'assistant'; readonly text: string; readonly talk: string; readonly turn: number; readonly part?: number; readonly interrupted?: true }
  | {
      readonly t: 'session';
      readonly at: string;
      readonly id: string;
      readonly title: string;
      readonly workDir: string;
      readonly scope: readonly string[];
      /** Explicit work definition for sessions created after the contract gate. Absent on legacy logs. */
      readonly contract?: SessionContract;
      readonly reviewWrites?: boolean;
      readonly autoApprove?: boolean;
      readonly proveBeforeDone?: boolean;
      readonly planOnly?: true;
      readonly chatSession?: boolean;
      /** Opened through the panel: by the authenticated owner (true) or by someone else (false). Legacy, imported and Senka's own sessions have no mark. */
      readonly localOwner?: boolean;
      /** The colleague who opened it with their own key (main-senka.ts isSessionOf). Absent on the owner's. */
      readonly openedBy?: string;
      /**
       * The Playbook this session was opened from, if any -- see `playbooks.ts`.
       *
       * `playbookBrief`/`playbookPath`/`playbookSkills`/`playbookMemories` are a
       * FALLBACK, not the source of truth: the daemon re-resolves the live
       * Playbook by `playbookId` on every turn (context must not go stale
       * mid-session the way a cached CLAUDE.md would). They exist only for the
       * moment the Playbook itself has since been deleted -- a session must
       * not lose its context because someone tidied up the rail.
       */
      readonly playbookId?: string;
      readonly playbookPath?: string;
      readonly playbookBrief?: string;
      readonly playbookSkills?: readonly string[];
      readonly playbookMemories?: readonly string[];
      /** The values the run's form was filled with, and the result format, both fixed at creation (docs/PLAN-playbook-obrazac-i-format.md). */
      readonly playbookParams?: Readonly<Record<string, string>>;
      readonly playbookResult?: ResultSchema;
      /**
       * Set when this session was imported from a teammate's share (Senka
       * Cloud session_shares): which share, and who sent it. Absent on every
       * session started here.
       */
      readonly origin?: { readonly shareId: string; readonly fromUser: string };
      /** The session that opened this one as its sub-session (subsessions.ts). Absent: a main session. */
      readonly parent?: string;
    }
  | {
      readonly t: 'user';
      readonly voiceOrder?: string;
      readonly at: string;
      readonly text: string;
      /**
       * Who asked. Absent on every record written before this daemon knew
       * about people, and on any loopback turn -- so it reads as "unattributed"
       * rather than being invented as the owner after the fact.
       */
      readonly by?: string;
      /**
       * Images pasted with this message, by id.
       *
       * IDS, never the bytes. A screenshot is commonly a megabyte and base64
       * makes it a third larger; this log is read whole on every session open
       * and rewritten by compaction, and it is meant to stay readable by eye.
       * The bytes live under `images/<session>/<id>`.
       */
      readonly images?: readonly { readonly id: string; readonly mime: string; readonly bytes: number; readonly name?: string }[];
      /**
       * Sent while a turn of this session was already running (daemon.ts
       * inbox): handed to that turn at its next step, not the start of a new
       * one -- unless the turn ended first, and then it starts the next turn
       * itself without being written again (daemon.ts flushInbox).
       */
      readonly midTurn?: true;
      /** The proposal this turn is authorized to execute, by its outcome timestamp. */
      readonly approvedPlanAt?: string;
      /**
       * What the panel draws instead of `text`: a Copilot turn's `text` is the
       * whole brief the worker reads (rules, model lists, state), `shown` is
       * only what the person typed in the app (owner, 2026-11-09).
       */
      readonly shown?: string;
    }
  | {
      /**
       * A turn began for `midTurn` messages that arrived after the previous
       * turn's last step (daemon.ts flushInbox). Those messages are already in
       * the log, before the previous turn's outcome, so without this marker
       * nothing would say a turn is open: a daemon that died during it would
       * leave the session looking finished (closeInterrupted, unfinished).
       * Counts as a turn's start wherever a user record does; never replayed
       * to a model and never drawn -- the messages it names already are.
       */
      readonly t: 'flush';
      readonly at: string;
      /** The `at` of each `midTurn` user record this turn runs. */
      readonly ats: readonly string[];
      readonly approvedPlanAt?: string;
    }
  | {
      /**
       * Stop dropped these `midTurn` messages before any step handed them to
       * the worker (daemon.ts stop). They stay in the log -- the person wrote
       * them and sees that they were not delivered -- but no model is ever
       * handed them: `toMessages` leaves out every user record named here, in
       * this turn and every later one. Order-free on purpose: the user record
       * is appended asynchronously and may land after this one.
       */
      readonly t: 'dropped';
      readonly at: string;
      /** The `at` of each `midTurn` user record that was not handed over. */
      readonly ats: readonly string[];
    }
  /** `round`: a note about one several-model run (its comparison, its questions), by that run's `fanout` time. */
  | { readonly t: 'assistant'; readonly at: string; readonly provider: string; readonly text: string; readonly round?: string }
  | AnswerPick
  | {
      readonly t: 'tool';
      readonly at: string;
      readonly provider: string;
      readonly name: string;
      readonly input: unknown;
      /**
       * The vendor's own id for this call, and whatever opaque data it attached.
       *
       * Both optional because records written before 2026-09-19 have neither,
       * and a replay that assumed them would break every existing session. When
       * they are absent the replay falls back to prose, exactly as before.
       */
      readonly callId?: string;
      readonly signature?: string;
    }
  | {
      readonly t: 'result';
      readonly at: string;
      readonly ok: boolean;
      readonly detail: string;
      /** Which call this answers. Without it a result cannot be paired on replay. */
      readonly callId?: string;
      readonly toolImageIds?: readonly string[];
      readonly toolImagesMissing?: number;
      /** An isolated MCP App resource and the structured data it received. */
      readonly app?: { readonly uri: string; readonly html: string; readonly data: unknown };
    }
  | {
      readonly t: 'approval';
      readonly at: string;
      readonly fingerprint: string;
      readonly reason: string;
      readonly granted: boolean;
      /** The asked call's own key (`tool:JSON(input)`); on the ask only, absent on older records. */
      readonly call?: string;
    }
  | {
      /** The finished answer, written when its proof STARTS: what is on screen while the proof runs (agent-loop.ts gateProof). */
      readonly t: 'answer';
      readonly at: string;
      readonly provider: string;
      readonly report: string;
      readonly plan?: string;
    }
  | {
      readonly t: 'outcome';
      readonly at: string;
      readonly provider: string;
      readonly status: string;
      readonly report: string;
      /** Position in replay for a production measurement updated in an earlier log slot. */
      readonly productionAfter?: number;
      /** A Chat-mode answer: the panel draws no redo button and no Workflow strip under it. */
      readonly chat?: true;
      readonly chatChild?: string;
      readonly chatPlanAt?: string;
      /** Where the turn's wall time went (turn-timing.ts). Absent before 2026-10-23. */
      readonly timing?: import('./turn-timing.ts').TurnTiming;
      /**
       * Set when status is 'review'. Recorded because a client that missed the
       * SSE frame -- a reload, a reconnect, the browser closed -- would otherwise
       * have no way to find the held diff, and the session would look stuck with
       * no way forward.
       */
      readonly proposalId?: string;
      readonly proposalPath?: string;
      /**
       * What the proof said, when one ran: 'pass', 'unavailable', or 'unverified'
       * (it gave no verdict; proofWhy says why). A 'fail' never reaches an
       * outcome -- the loop keeps working instead.
       *
       * Absent means no proof was run at all, which is a THIRD state and must
       * not be read as either of the others.
       */
      readonly proof?: string;
      readonly proofWhy?: string;
      readonly proofStep?: string;
      /**
       * Plan steps still open when the run ended after its automatic continues.
       * Carried onto the outcome record itself (not just the in-memory result)
       * so `Store.list()` -- and therefore the rail's icon -- can tell "done"
       * from "done, but the plan is not finished" after a reload.
       */
      readonly openSteps?: readonly string[];
      /**
       * For the compass on replay (owner, 2026-10-01: every stop says what it
       * cost). The session's token total (input + output) when this turn
       * ended; null when the ledger held nothing. Absent on records written
       * before. The compass shows both null and absent as "not measured".
       */
      readonly tokens?: number | null;
      /**
       * Whether `report` is a second copy of text already in this log.
       *
       * A model that answers in prose has its words stored as an `assistant`
       * record while they stream, and the same words arrive here as the turn's
       * report. Replaying BOTH hands the model its own answer twice -- measured
       * 2026-09-22, and the shape a model learns from a history that repeats
       * itself is a history that repeats itself.
       */
      readonly reportWasStreamed?: boolean;
      /**
       * The turn's compass, as measured when it ended. Absent on records
       * written before 2026-09-24, which is "not recorded", never "nothing
       * changed" -- the replay draws no compass for those.
       */
      readonly branch?: string | null;
      /**
       * The model that actually answered, when the provider said. Read back on
       * replay so a session reopened mid-turn can name who is working; absent
       * on records from before 2026-10-14.
       */
      readonly model?: string;
      /**
       * The class an AUTO turn ran at. Absent on explicit turns and on records
       * from before 2026-09-24. Read back to climb one class after two failures
       * in a row at the same class (classify.ts `escalateAfterFailures`).
       */
      readonly klass?: string;
      /**
       * The auto turn ran on the plan rung (classify.ts `planShaped`): its
       * failures count one class lower, so two of them climb to hard in full,
       * not to frontier. Absent on records from before 2026-10-13.
       */
      readonly planShaped?: boolean;
      /**
       * What the turn did, in one or two sentences, for the compass's OVAJ
       * POTEZ row (owner, 2026-10-02). The WORKER's words -- its "URAĐENO:"
       * line ('marker') or the opening of its answer ('derived'), see
       * turn-summary.ts -- never a measurement. Only on 'done'; absent on
       * records from before, which draw the row as they always did.
       */
      readonly summary?: string;
      readonly summarySource?: 'points' | 'marker' | 'derived';
      /**
       * The proof behind a `done` report (the tool's `evidence`): ids, files,
       * commands. Shown on the session page only, never in the chat (owner,
       * 2026-10-14); absent when the worker gave none and on older records.
       */
      readonly evidence?: string;
      /** What this turn's context was made of and which instructions applied (turn-context.ts). Never replayed. */
      readonly turnContext?: import('./turn-context.ts').TurnContextSnapshot;
      /** A Playbook run's result in its format, and the field still wrong when it was accepted incomplete. */
      readonly result?: unknown;
      readonly resultProblem?: { readonly path: string; readonly why: string };
      /**
       * The plan the person asked for, handed in apart from the report
       * (`done`'s `plan`, owner 2026-10-16): the chat shows it under the
       * report, the session's Plan page shows it alone. Absent when the turn
       * was not a plan, and on older records.
       */
      readonly plan?: string;
      /**
       * The files the app (Stvorio) finished in this turn, drawn as a gallery
       * under the report (app-mirror.ts turnMedia, owner 2026-11-12). Absent
       * when the turn made none, and on older records.
       */
      readonly media?: readonly { readonly url: string; readonly kind: 'image' | 'video' | 'audio' | 'file' | 'model' | 'page' | 'link'; readonly title?: string; readonly prompt?: string; readonly model?: string; readonly poster?: string; readonly gallery?: true }[];
      /** Interactive MCP Apps that belong to this outcome. */
      readonly apps?: readonly { readonly uri: string; readonly html: string; readonly data: unknown }[];
      /**
       * Five sentences above the choice when the reviewer's last word is
       * "no" (reject-brief.ts, owner 2026-10-18): what was done, the core of
       * the problem, why it was rejected, a proposal, the question. Only on
       * 'rejected'; absent on older records, which draw the card as before.
       */
      readonly brief?: {
        readonly done: string;
        readonly problem: string;
        readonly why: string;
        readonly proposal: string;
        readonly question: string;
        readonly source: 'model' | 'fallback';
        readonly by?: string;
      };
      readonly work?: {
        readonly files: number;
        readonly added: number;
        readonly removed: number;
        readonly committed: number;
        readonly uncommitted: boolean;
        readonly names: readonly string[];
      } | null;
    }
  | {
      readonly t: 'provider';
      readonly at: string;
      readonly id: string;
      readonly event: 'selected' | 'failed' | 'cooldown' | 'handoff' | 'switch';
      readonly detail: string;
      /** `handoff`/`switch` only: why it moved, who took over, and both display names. */
      readonly reason?: string;
      readonly next?: string;
      readonly label?: string;
      readonly nextLabel?: string;
      /** `switch` only: the model that ran, and the one the next request runs. */
      readonly model?: string;
      readonly nextModel?: string;
    }
  /**
   * What the supervisor said -- direction, verdict, or that it could not say
   * anything. Stored, not only broadcast: the owner keeps ten sessions open and
   * reads them later, and after a reload "nobody reviewed this" must not look
   * the same as "reviewed and passed". Never replayed to the worker model; its
   * instructions reach the model as the fix-round message instead.
   */
  | {
      readonly t: 'supervisor';
      readonly at: string;
      readonly stage: 'gate' | 'review' | 'escalated';
      readonly verdict: string;
      readonly round?: number;
      /** Who judged: the supervisor's vendor and model. */
      readonly provider?: string;
      readonly model?: string;
      /** Who did the work being judged -- a review names both, never only the reviewer. */
      readonly worker?: string;
      readonly text: string;
    }
  /**
   * The session was given a new name.
   *
   * A record rather than an edit to the `session` line. This log is
   * append-only and torn-line tolerant, and rewriting its first line would
   * mean holding the whole file in memory, truncating it, and writing it back
   * -- three chances to lose a transcript in order to change a label.
   *
   * The last one wins, so renaming twice is two records and the second is
   * simply read later.
   */
  | {
      readonly t: 'rename';
      readonly at: string;
      readonly title: string;
      readonly by?: string;
      /**
       * A one-line description of the work itself, written alongside the name.
       *
       * The name is what the rail is scanned by ("Topaz refund"); the task is
       * what the header shows next to it ("vrati novac za neisporučeni model").
       * Optional: records written before this field existed carry no task, and
       * a rename through the panel's pencil carries none either -- a person
       * typing a name is not asked to type a second line.
       */
      readonly task?: string;
      readonly autoTags?: readonly string[];
    }
  /**
   * Plan mode was turned on or off.
   *
   * A record rather than a field on the session, because it is toggled during
   * the work: you read a proposal, you agree, you turn it off. The last one
   * wins, exactly like a rename.
   *
   * Stored at all -- rather than kept in the daemon's memory -- so a restart
   * does not silently take the guard off. A worker that comes back from a
   * reboot able to write, in a session the person left in plan mode, is the
   * failure this whole mode exists to prevent.
   *
   * Since 2026-09-26 the same record carries the commit switch, `autoCommit`,
   * and since 2026-09-27 the merge switch, `autoMerge`. Each field is optional
   * and read on its own -- the last record that CARRIES a field decides it --
   * so turning auto-commit off never touches plan mode.
   */
  | { readonly t: 'mode'; readonly at: string; readonly chatSession?: boolean; readonly planOnly?: boolean; readonly autoCommit?: boolean; readonly autoMerge?: boolean; readonly loop?: boolean; readonly creative?: boolean; readonly pick?: ModelPick | null; readonly by?: string }
  /**
   * The desktop switch: auto-approve the desktop hands for this session.
   *
   * Stored for the same reason as `mode` -- a restart must not change it.
   * Since 2026-10-11 the switch is ON by default and has no end: the owner
   * asked for it to stay on until they turn it off. `until` survives only on
   * records written before that, by the old 30-minute timer; `reason` says
   * why it went off, so the log tells an expiry from a person pressing the
   * button.
   */
  | {
      readonly t: 'desktop';
      readonly at: string;
      readonly on: boolean;
      readonly until?: string;
      readonly reason?: 'manual' | 'expired' | 'trail-failed';
      readonly by?: string;
    }
  /**
   * One desktop action taken while the switch was on, with the screen before
   * and after (image ids in this session's image store). With nobody clicking
   * "allow", this is the only record of what the worker did on the screen --
   * a model that can click can click "Send" or "Pay".
   */
  | {
      readonly t: 'desktop-action';
      readonly at: string;
      readonly tool: string;
      readonly input: Readonly<Record<string, unknown>>;
      readonly ok: boolean;
      readonly detail: string;
      readonly before?: string;
      readonly after?: string;
    }
  /**
   * The session moved into a different folder, on a different branch.
   *
   * A session's `workDir` is decided when it is created and never changes --
   * but the WORK does move. The owner's rules say a substantial task gets its
   * own worktree and its own branch, so a model following them leaves the
   * session pointing at the main checkout while everything it does happens in a
   * sibling folder.
   *
   * Measured 2026-09-23: a session whose work was committed on
   * `feat/compact-work` in `senka-wt/feat-compact-work` reported "main,
   * 9 files" -- stale scratch files nobody had cleaned up -- because the merge
   * pill and the compass both read the folder the session was created in.
   *
   * A record rather than a field, and the last one wins, like a rename: work
   * can move more than once in a session, and the log is what a reopened
   * session rebuilds from.
   */
  | { readonly t: 'moved'; readonly at: string; readonly workDir: string; readonly branch: string; readonly choice?: AnswerPick }
  /** A GitHub pull request or issue linked to the session. */
  | ({ readonly t: 'github'; readonly at: string } & GithubLink)
  /**
   * This session is a copy of another's conversation up to one message
   * (docs/PLAN-grananje-razgovora.md): where it came from and the code it
   * starts from, shown before the first message. A fact about the session.
   */
  | {
      readonly t: 'copied';
      readonly at: string;
      readonly fromSession: string;
      readonly fromAt: string;
      readonly startRef: string;
      readonly startSha: string;
      readonly startWhy: string;
      /** Uncommitted files of the original NOT carried over; null when git could not say. */
      readonly uncommittedLeft: number | null;
    }
  /**
   * The session now BELONGS to another repository (transfer, 2026-11-20): the
   * last one replaces the `workDir` it was created with, so everything that
   * asks "which repository" (MCP, memories, the merge queue) asks the new one.
   */
  | { readonly t: 'home'; readonly at: string; readonly workDir: string }
  /**
   * Subtasks (daemon.ts splitInto, owner 2026-11-19), on the task that split:
   * `split` names its subtasks and the branch their commits come back to,
   * `split-end` one subtask that finished, `split-done` the summary handed
   * over (or the tree stopped). A restart rebuilds an unfinished split from these.
   */
  | {
      readonly t: 'split';
      readonly at: string;
      readonly children: readonly string[];
      readonly titles: readonly string[];
      readonly base: string;
      readonly homeDir: string;
      readonly homeBranch: string | null;
      readonly by?: string;
    }
  | { readonly t: 'split-end'; readonly at: string; readonly child: string }
  | { readonly t: 'split-done'; readonly at: string; readonly stopped?: boolean }
  /** A fixed, serial worker handoff. Restart never resumes it silently (daemon.ts). */
  | { readonly t: 'handoff'; readonly at: string; readonly children: readonly string[]; readonly goal: string; readonly steps: readonly { readonly role: string; readonly instruction: string }[]; readonly by?: string }
  | { readonly t: 'handoff-end'; readonly at: string; readonly child: string; readonly report: string; readonly status: string }
  | { readonly t: 'handoff-done'; readonly at: string; readonly stopped?: boolean }
  /**
   * On a subtask: whether its task's branch `into` holds every commit of the
   * subtask's branch at `tip` (daemon.ts measureAdoption, `git cherry`) -- after
   * the automatic pick at the end of a split or a pick by hand alike. While it
   * holds (adoptionHolds), the rail shows the task's delivery (Store.list).
   */
  | { readonly t: 'adopted'; readonly at: string; readonly tip: string; readonly into: string; readonly complete: boolean; readonly missing?: readonly string[] }
  /**
   * Potvrđeni privremeni fajl — radnik ga je u commit potezu izričito označio
   * kao "scratch" (probni kadar, json odgovor), ili putanja odgovara pravilu
   * (.gitignore, tmp-frames, .cdp-). Owner 2026-10-24: "1 fajl" koji je stajao
   * pored "sve je šipovano" bio je folder tmp-frames sa 106 fajlova — radnik
   * ih je s pravom ostavio, a Senka ih je brojala kao nezavršen rad.
   *
   * Otisak sadržaja: ako se fajl promeni, više nije isti scratch — opet je rad.
   * Necommitovan izvorni fajl (src, web, .ts) NIKAD nije scratch; on ostaje
   * upozorenje.
   */
  | {
      readonly t: 'scratch';
      readonly at: string;
      readonly path: string;
      readonly hash: string | null;
      readonly reason: string;
    }
  /**
   * Auto-commit potez završio, a pravi rad (ne scratch) i dalje stoji.
   * Isti mehanizam kao baseline: otisak skupa. Novi potez kreće tek kad se
   * otisak promeni — bez toga bi svaki prazan potez ponovo pokretao novi.
   */
  | {
      readonly t: 'commit-left';
      readonly at: string;
      readonly files: readonly { readonly path: string; readonly hash: string | null }[];
      readonly reason: string;
    }
  /**
   * A SECOND repository of this session's task (repo-request.ts, made by a
   * transfer): `repo` is its main checkout, `dir` the worktree Senka made for
   * the session beside it, `branch` the branch that worktree holds. Written
   * only after the worktree exists -- like `moved`, the record follows git.
   */
  | { readonly t: 'repo'; readonly at: string; readonly repo: string; readonly dir: string; readonly branch: string }
  /**
   * Mereno stanje grane: gde je rad, prijavljeno u razgovor kad se stanje
   * promeni. Vlasnik 2026-10-26: "trebalo bi da znam gde je u svakom
   * trenutku". Ide u log da bi i ponovo učitana sesija imala istu priču.
   */
  | {
      readonly t: 'branch-state';
      readonly at: string;
      readonly state: string;
      readonly text: string;
      readonly branch?: string | null;
      readonly measuredAt?: string;
      readonly evidence?: DeliveryEvidence;
      /** Repositories of the task are at different stages: not green (branch-state.ts taskState). */
      readonly partial?: boolean;
    }
  /** A background process's watch fired (background.ts). Informational; never replayed to a model. */
  | { readonly t: 'bg'; readonly at: string; readonly id: string; readonly event: 'match' | 'exit' | 'ended'; readonly detail: string }
  /** Something the daemon did for the session after its turn went wrong (e.g. the report to the app was refused). Informational; never replayed to a model. */
  | { readonly t: 'notice'; readonly at: string; readonly source: string; readonly detail: string }
  /**
   * One model step's own count, the same shape for all five vendors: tokens,
   * cache and reasoning (owner, 2026-12-22 -- until then only the turn's total
   * was kept, and the reasoning text of every model was thrown away).
   * `inputTokens` includes the cache read and write. The token fields are
   * absent when the vendor's tool reported no usage for the step, which is
   * not the same as zero. `thinking` is redacted and capped (cli-live.ts
   * THINKING_CAP). Informational; never replayed to a model, never shared.
   */
  | {
      readonly t: 'step';
      readonly at: string;
      readonly provider: string;
      readonly model?: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly cachedTokens?: number;
      readonly cacheWriteTokens?: number;
      readonly thinkingTokens?: number;
      readonly thinking?: string;
    }
  /**
   * The done flag: this session is finished and tucked out of the active list.
   *
   * Stored on the daemon, in the log, for the same reason `mode` is: it is a
   * fact about the session, not about one browser. Before this record the flag
   * lived in localStorage, so each origin (127.0.0.1 vs localhost vs a phone)
   * kept its own copy and one daemon showed a different rail per device --
   * measured 2026-09-27 (TODO -167). Last record wins on replay.
   */
  | { readonly t: 'done'; readonly at: string; readonly done: boolean; readonly by?: string }
  /** The colour label the person gave the session in the rail (a palette name; '' clears it). Last record wins. */
  | { readonly t: 'color'; readonly at: string; readonly color: string; readonly by?: string }
  /** Linked under a main session (session-links.ts); `main` empty undoes it. Last record wins. */
  | { readonly t: 'link'; readonly at: string; readonly main: string; readonly by?: string }
  /**
   * The conversation was taken back to before the user turn at `toAt`.
   *
   * Appended, never a rewrite: the log stays append-only, and `load` drops the
   * conversation records between that turn and this record (`applyRewinds`).
   * Files are put back separately, by checkpoints.ts; `restored`/`removed`
   * say what that did, so reopening the session shows it.
   */
  | {
      readonly t: 'rewind';
      readonly at: string;
      readonly toAt: string;
      readonly restored: readonly string[];
      readonly removed: readonly string[];
      readonly forced?: readonly string[];
      readonly by?: string;
      /** What went back (docs/PLAN-selektivno-vracanje.md); absent on older records means both. */
      readonly mode?: RewindMode;
    }
  /**
   * What was already uncommitted in the session's folder when its first turn
   * began -- the owner's own work, or scratch left by earlier sessions.
   *
   * Written ONCE, before the first turn runs, and never replaced: it is the
   * line between "was here before this session" and "this session wrote it".
   * Measured 2026-09-25: a brand-new session showed "commit 19" and offered to
   * commit "the 19 changed files that belong to this task" -- nineteen stray
   * patch scripts from other sessions, before this one had written anything.
   *
   * A content hash per file, not only line counts: an edit that rewrites a
   * line, touches a binary, or reverts a leftover leaves the counts unchanged,
   * and would be filed as "was here before". `hash` is null for a file that
   * could not be read (deleted, locked) -- compared as such, never guessed.
   *
   * `toMessages` ignores it; it is about the folder, not the conversation.
   */
  | {
      readonly t: 'baseline';
      readonly at: string;
      readonly workDir: string;
      readonly files: readonly {
        readonly path: string;
        readonly added: number;
        readonly removed: number;
        readonly hash?: string | null;
      }[];
    }
  /**
   * The worker's step list, as it stood at this moment.
   *
   * Written on every update rather than diffed, because the interesting
   * question afterwards is not "what changed" but "what did it claim to be
   * doing when it said it was done". A turn that finishes with a step still
   * pending is the failure worth being able to find later, and that is only
   * findable if the last list is stored whole.
   *
   * `toMessages` ignores it -- the model is handed what is OUTSTANDING at the
   * moment it calls the tool, not a history of its own lists.
   */
  | {
      readonly t: 'plan';
      readonly at: string;
      readonly provider: string;
      readonly steps: readonly Step[];
    }
  /**
   * A parallel run began: who was asked, and what each was asked.
   *
   * Without this record a reopened session can only GUESS which turns belonged
   * to one run, by looking for a stretch of output from several providers. That
   * inference misfiles the moment an ordinary turn sits between two runs, so
   * the run is recorded rather than reconstructed.
   */
  | {
      readonly t: 'fanout';
      readonly at: string;
      /** 'scatter' is only READ, from sessions before 2026-12-19: Scatter was merged into Subtasks and nothing writes it. */
      readonly mode: 'consensus' | 'fanout' | 'scatter';
      readonly providers: readonly string[];
      /** An older Scatter run, where each worker got a different task. */
      readonly tasks?: readonly string[];
      /** The `at` of the run this one carries on (workers resumed after their questions, or a later round). */
      readonly continues?: string;
      /** Consensus: the model kept back to judge the run. It is not among `providers`. */
      readonly judge?: string;
      /** Consensus: which later round this record opens -- the challenge, or one worker's try to break an agreement. */
      readonly round?: 'challenge' | 'break';
    }
  /**
   * ONE worker settled. Written when it happens, not when the run ends.
   *
   * This is what makes "who finished, who stopped" answerable at all -- both
   * live and on reopening. `ok: false` carries `why`, because a worker that
   * never started is the case the human most needs to see and the one that
   * leaves no other trace in the log.
   */
  | {
      readonly t: 'worker';
      readonly at: string;
      readonly provider: string;
      readonly ok: boolean;
      readonly status?: string;
      readonly why?: string;
      readonly branch?: string;
      readonly steps?: number;
      /** The worker's whole answer, kept so it can be picked as the one to go on from. */
      readonly report?: string;
      /**
       * What this worker actually produced, measured from its worktree.
       *
       * Recorded rather than recomputed on reopening, because by then the
       * worktree may be gone: a run cleans up folders that were never touched,
       * and a human may have removed the rest. The number of steps a worker
       * spent says nothing about what it made, which is the whole reason these
       * four fields exist.
       */
      readonly files?: number;
      readonly added?: number;
      readonly committed?: number;
      readonly uncommitted?: boolean;
    };

export interface SessionSnapshot {
  readonly chatSession?: boolean;
  readonly id: string;
  readonly localOwner?: boolean;
  readonly title: string;
  /**
   * What the session is doing, in one line, when a rename record carried it.
   *
   * Read from the LAST rename that HAS a `task` -- not necessarily the last
   * rename overall: the panel's pencil sets a name only, and that must not
   * erase a description the worker stored earlier. Absent for sessions renamed
   * before the field existed and for sessions never renamed at all; the client
   * falls back to deriving a line from the transcript.
   */
  readonly task?: string;
  /** The repository this session belongs to. Fixed when it was created. */
  readonly workDir: string;
  /**
   * Where the work moved, when it did: a worktree and the branch it holds.
   *
   * Absent for a session that never left its original folder, which is most of
   * them. Present, it is what "this session's branch" means -- the merge pill
   * and the compass both read it, because the folder a session was CREATED in
   * is not where a model following the owner's rules does its work.
   */
  readonly movedTo?: { readonly dir: string; readonly branch: string };
  /**
   * The OTHER repositories of this session's task, with the worktree Senka
   * made in each (repo-request.ts): every `repo` record, in
   * order, one per worktree. Empty for nearly every session.
   */
  readonly repos: readonly { readonly repo: string; readonly dir: string; readonly branch: string }[];
  readonly scope: readonly string[];
  /** Goal, finish line and explicit folder; absent only on sessions created before the contract gate. */
  readonly contract?: SessionContract;
  /** Writes are proposed for review rather than applied. Set by the editor client. */
  readonly reviewWrites: boolean;
  /**
   * Recoverable destruction runs without asking. Irreversible destruction still
   * stops, whatever this says -- see PolicyContext.autoApprove.
   */
  readonly autoApprove: boolean;
  /**
   * Run the repository's proof before accepting a worker's `done`.
   *
   * On by default for a session with a work directory: a claim nobody checked
   * is the failure this whole project is against.
   */
  readonly proveBeforeDone: boolean;
  /**
   * Plan mode: the worker may look and may not touch. Read from the LAST
   * `mode` record, so it survives a restart -- a session left in plan mode
   * must not come back from a reboot able to write.
   */
  readonly planOnly: boolean;
  /**
   * Commit this session's work by itself when a turn ends with files loose.
   *
   * ON unless the last `mode` record carrying it says off -- including for
   * sessions written before it existed. Asked for by the owner 2026-09-26:
   * work that is never committed is never merged, and the owner was the one
   * pressing the button every time.
   */
  readonly autoCommit: boolean;
  /**
   * Put this session's branch in the merge queue by itself once its work is
   * committed. ON unless the last `mode` record carrying it says off --
   * including for sessions written before it existed. Asked for 2026-09-27 as
   * an opt-in; turned into the default 2026-10-02 by the owner: branches exist
   * to keep parallel work apart and to order the merges, not to hold work back,
   * so finished work flows into the integration branch unless switched off.
   */
  readonly autoMerge: boolean;
  /**
   * The Loop switch: carry a task to the end -- check, redo, check -- and only
   * then answer; stop early only for a question (ask_owner). ON unless the
   * last `mode` record carrying it says off (asked for by the owner 2026-09-28,
   * "selektovano po defaultu"). See agent-loop.ts `opts.loop`.
   */
  readonly loop: boolean;
  /**
   * Creative work without code (Cinema 4D, Blender): reviewer only on request,
   * the strong model, and a scene-and-render proof instead of the code proof.
   * OFF unless the last `mode` record carrying it says on -- and only a
   * person's `/creative on` (a click on Senka's proposal) writes that record.
   * The daemon still drops it when the folder holds code (daemon.ts creativeNow).
   */
  readonly creative: boolean;
  /** The pinned worker, last `mode` record carrying `pick` wins; absent = auto. */
  readonly pinned?: ModelPick;
  /**
   * Finished and tucked out of the active list, last `done` record wins.
   * Server-side so every device reading this daemon sees the same rail.
   */
  readonly done: boolean;
  /** The rail colour label, absent when none was given. */
  readonly color?: string;
  /**
   * Whether the desktop switch is on. ON unless the owner turned it off in
   * this session (see `desktopSwitch` for how the log is read).
   */
  readonly desktopOn?: boolean;
  /**
   * When a TIMED switch ends, as an ISO time; null when off or when on with
   * no end -- which is the default since 2026-10-11.
   */
  readonly desktopAutoUntil?: string | null;
  /**
   * The Playbook this session was opened from, and its fallback context.
   * See `playbooks.ts`: the daemon re-resolves the LIVE Playbook by
   * `playbookId` on every turn, and falls back to these pinned copies only
   * if the Playbook has since been deleted.
   */
  readonly playbookId?: string;
  readonly playbookPath?: string;
  readonly playbookBrief?: string;
  readonly playbookSkills?: readonly string[];
  readonly playbookMemories?: readonly string[];
  readonly playbookParams?: Readonly<Record<string, string>>;
  readonly playbookResult?: ResultSchema;
  /** The session that opened this one as its sub-session. */
  readonly parent?: string;
  /** The main session this one is linked to (session-links.ts). */
  readonly linkedTo?: string;
  readonly records: readonly Record_[];
  /**
   * Each record's number in the log file (`Store.allRecords` index), parallel
   * to `records`. Absent on a snapshot built by hand: then the index is used.
   */
  readonly recordNos?: readonly number[];
  /** Fingerprints the human granted. Rebuilt from the log, never from a model. */
  readonly approved: ReadonlySet<string>;
  /**
   * Potvrđeni privremeni fajlovi — poslednji `scratch` zapis po putanji.
   * Pročitano iz loga, kao i sve ostalo; otisak se upoređuje sa stanjem na
   * disku pre nego što se fajl izuzme iz "necommitovano".
   */
  readonly scratch: ReadonlyMap<string, { readonly hash: string | null; readonly reason: string }>;
  /**
   * Poslednji `commit-left` zapis — fajlovi koje je auto-commit potez ostavio.
   * Razlikuje "radnik namerno nije commitovao" od "commit potez nije ni prošao".
   */
  readonly commitLeft: { readonly files: readonly { readonly path: string; readonly hash: string | null }[]; readonly reason: string } | null;
  /** Records that could not be parsed on replay. Surfaced, never hidden. */
  readonly corrupt: number;
}

/**
 * The desktop switch as the log leaves it.
 *
 * ON by default (owner, 2026-10-11): a session with no `desktop` record, or
 * whose last word on it came from the CLOCK rather than a person -- an
 * `expired` off, or a timed on whose end has passed -- is on, with no end.
 * Only a person's off (`manual`) or a failed trail (`trail-failed`, the
 * switch protecting itself) turns it off, and that holds until they turn it
 * on again.
 */
export function desktopSwitch(records: readonly Record_[]): { on: boolean; until: string | null } {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t !== 'desktop') continue;
    // An expiry ended an ON, so anything older is already overruled by that
    // ON: the default applies, not whatever came before it.
    if (!r.on) return r.reason === 'expired' ? { on: true, until: null } : { on: false, until: null };
    if (typeof r.until !== 'string') return { on: true, until: null };
    const end = Date.parse(r.until);
    return Number.isFinite(end) && end > Date.now() ? { on: true, until: r.until } : { on: true, until: null };
  }
  return { on: true, until: null };
}

export class Store {
  readonly root: string;

  /**
   * One write at a time per session, in the order the appends were made.
   *
   * `append` awaits twice -- once for mkdir, once for the write -- so two
   * calls that are not awaited by their caller interleave, and the SECOND can
   * reach the file first. The daemon persists events fire-and-forget on
   * purpose (a slow disk must not stall a turn), so this is the normal case,
   * not an edge one.
   *
   * Measured 2026-09-20: a worker sent two plan updates in one turn and the
   * log held them in the wrong order, so reopening the session showed the
   * FIRST list as the latest state -- steps that had been finished appearing
   * pending again. It reproduced in roughly one full-suite run in three and
   * never when the file ran alone, which is the shape of a bug that gets
   * dismissed as a flaky test.
   *
   * The consequence is wider than plans: this log is replayed into the
   * model's conversation, where a tool_result landing before its tool_use is
   * a malformed exchange.
   *
   * A promise chain per session id rather than a mutex: the ordering wanted is
   * exactly the order the calls were made in, which is what chaining gives.
   */
  private readonly writes = new Map<string, Promise<void>>();

  /**
   * Told after every write that landed: the record's kind, or 'delete'. The
   * daemon's status snapshot uses it to tell a change the rail must show on
   * the very next read (a session created, renamed, finished, deleted) from
   * the dozens of tool and assistant records a running turn appends.
   */
  private readonly onChange: (kind: string, id: string) => void;

  constructor(root: string, onChange: (kind: string, id: string) => void = () => undefined) {
    this.root = root;
    this.onChange = onChange;
  }

  private path(id: string): string {
    return join(this.root, 'sessions', `${id}.jsonl`);
  }

  /** The listener can never change whether a write or delete succeeded. */
  private notify(kind: string, id: string): void {
    try {
      this.onChange(kind, id);
    } catch (e) {
      console.error(`store: change listener failed after a ${kind} -- ${String(e)}`);
    }
  }

  async create(
    title: string,
    workDir: string,
    scope: readonly string[],
    reviewWrites = false,
    autoApprove = false,
    proveBeforeDone = false,
    /** The Playbook this session was opened from, if any. See `playbooks.ts`. */
    playbook?: {
      readonly id: string;
      readonly path: string;
      readonly brief: string;
      readonly skills: readonly string[];
      readonly memories: readonly string[];
      readonly params?: Readonly<Record<string, string>>;
      readonly result?: ResultSchema;
    },
    /** A session imported from a teammate's share. See the `origin` field on the session record. */
    origin?: { readonly shareId: string; readonly fromUser: string },
    /** New interactive sessions pass this; omitted only by legacy/internal creators. */
    contract?: SessionContract,
    /** The session this one is a sub-session of. */
    parent?: string,
    planOnly?: true,
    localOwner?: boolean,
    chatSession?: boolean,
    openedBy?: string,
  ): Promise<string> {
    const id = randomUUID();
    await this.append(id, {
      t: 'session',
      at: new Date().toISOString(),
      id,
      title,
      workDir,
      scope,
      ...(contract === undefined ? {} : { contract }),
      reviewWrites,
      autoApprove,
      proveBeforeDone,
      ...(planOnly === true ? { planOnly } : {}),
      ...(chatSession !== undefined ? { chatSession } : {}),
      ...(localOwner !== undefined && origin === undefined ? { localOwner } : {}),
      ...(openedBy !== undefined ? { openedBy } : {}),
      ...(playbook === undefined
        ? {}
        : {
            playbookId: playbook.id,
            playbookPath: playbook.path,
            playbookBrief: playbook.brief,
            playbookSkills: playbook.skills,
            playbookMemories: playbook.memories,
            ...(playbook.params === undefined ? {} : { playbookParams: playbook.params }),
            ...(playbook.result === undefined ? {} : { playbookResult: playbook.result }),
          }),
      ...(origin === undefined ? {} : { origin }),
      ...(parent === undefined ? {} : { parent }),
    });
    return id;
  }

  append(id: string, rec: Record_): Promise<void> {
    return this.queueRecord(id, rec);
  }

  appendAfter(id: string, prepare: () => Promise<Record_>): Promise<void> {
    return this.queueRecord(id, prepare);
  }

  private async queueRecord(id: string, rec: Record_ | (() => Promise<Record_>)): Promise<void> {
    // Take the snapshot now. A factory reserves its place before preparing its record.
    const serialized = typeof rec === 'function' ? undefined : JSON.stringify(rec);
    return this.queueWrite(id, async () => {
      const record = typeof rec === 'function' ? await rec() : rec;
      const p = this.path(id);
      if (isProductionLine(record)) {
        await this.writeProductionLine(p, serialized ?? JSON.stringify(record));
        this.parsed.delete(id);
      } else {
        // Only the header can create a log. A late event queued after remove must fail
        // at open time, even if another process removed the file in the meantime.
        if (record.t === 'session') await mkdir(dirname(p), { recursive: true });
        const flag = record.t === 'session' ? 'a' : constants.O_WRONLY | constants.O_APPEND;
        await appendFile(p, `${serialized ?? JSON.stringify(record)}\n`, { flag });
      }
      this.notify(record.t, id);
    });
  }

  private queueWrite<T>(id: string, write: () => Promise<T>): Promise<T> {
    const previous = this.writes.get(id) ?? Promise.resolve();
    const mine = previous.then(write);
    // A failed write reaches its caller and the next write can still go ahead.
    const tail = mine.then(() => {}, () => {});
    this.writes.set(id, tail);

    // Dropped once nothing is queued behind it, so the map does not grow one
    // settled promise per session for the life of the process. Guarded by the
    // identity check: if a later append has already replaced this entry, that
    // one is the tail and removing it would unchain the queue.
    void tail.then(() => {
      if (this.writes.get(id) === tail) this.writes.delete(id);
    });

    return mine;
  }

  private async writeProductionLine(file: string, serialized: string): Promise<void> {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file));
    const lines = raw.split('\n');
    let slot = -1;
    let lastRecord = -1;
    for (const [index, line] of lines.entries()) {
      let record: Record_ | null;
      try {
        record = JSON.parse(line);
      } catch {
        continue; // Keep malformed and blank lines byte-for-byte.
      }
      lastRecord++;
      if (record && isProductionLine(record)) slot = index;
    }
    // The anchor belongs to this file, including when a session is copied.
    const updated = JSON.stringify({ ...JSON.parse(serialized), productionAfter: slot === -1 ? undefined : lastRecord });
    if (slot === -1) {
      await appendFile(file, `${raw === '' || raw.endsWith('\n') ? '' : '\n'}${updated}\n`, 'utf8');
      return;
    }
    // Replacing in the same slot keeps the record numbers cited by history.
    lines[slot] = lines[slot]?.endsWith('\r') ? `${updated}\r` : updated;
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, lines.join('\n'), { encoding: 'utf8', flush: true });
      await renameWithRetry(temp, file);
    } finally {
      await rm(temp, { force: true });
    }
  }

  /**
   * The parsed log of each session, until its file changes.
   *
   * Every route that names a session loads it, and the rail's status poll
   * loads EVERY session twice (the listing, and the storage report built on
   * it). Measured 2026-09-26: 5.5 MB across nine logs, read and parsed in full
   * on every poll and every click. The file identity also changes after an atomic replacement.
   *
   * Only the parse is kept. Everything `load` derives from the records is
   * derived again each time, because some of it (the desktop switch's expiry)
   * is judged against the clock at load.
   */
  private readonly parsed = new Map<string, { size: number; mtimeMs: number; ino: number; records: readonly Record_[]; corrupt: number }>();

  private async readRecords(id: string, strict = false): Promise<{ records: Record_[]; corrupt: number } | null> {
    // Measured BEFORE the read: an append landing between the two leaves a
    // key older than the bytes, which only costs one extra parse next time.
    // The other order could file old bytes under a new key, for good.
    let st: { size: number; mtimeMs: number; ino: number };
    try {
      st = await stat(this.path(id));
    } catch (e) {
      this.parsed.delete(id);
      if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return null;
    }
    const hit = this.parsed.get(id);
    if (hit !== undefined && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) {
      // A fresh array each time, so no caller can change another's copy.
      return { records: hit.records.slice(), corrupt: hit.corrupt };
    }

    let raw: string;
    try {
      raw = await readFile(this.path(id), 'utf8');
    } catch (e) {
      this.parsed.delete(id);
      if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return null;
    }

    const records: Record_[] = [];
    let corrupt = 0;
    for (const line of raw.split('\n')) {
      if (line.trim() === '') continue;
      try {
        // Frozen: the same record objects are now handed to every caller
        // until the file changes, so one caller editing a record would edit
        // it for all of them. Frozen, that attempt throws where it happens
        // (this is a module, so strict) instead of leaking between requests.
        records.push(Object.freeze(JSON.parse(line)) as Record_);
      } catch {
        // A torn final line is the expected shape of a crash. It is counted and
        // reported rather than silently skipped: "the log looked fine" is how a
        // lost record becomes invisible.
        corrupt++;
      }
    }
    this.parsed.set(id, { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, records, corrupt });
    return { records: records.slice(), corrupt };
  }

  /**
   * The log as the conversation reads it (rewinds applied), without the
   * snapshot `load` derives from it: the conversation search reads every
   * session per query, and measured 2026-12-05 this is half of `load`'s cost.
   */
  /** The log's size and time: they change with every write, so a copy kept elsewhere (search-index.ts) knows it is behind. */
  async stamp(id: string): Promise<string | null> {
    const st = await stat(this.path(id)).catch(() => null);
    return st === null ? null : `${st.size}:${st.mtimeMs}:${st.ino}`;
  }

  async conversation(id: string): Promise<readonly Record_[] | null> {
    const read = await this.readRecords(id);
    return read === null ? null : lastProductionLine(applyRewinds(productionWriteOrder(read.records)));
  }

  async load(id: string, strict = false): Promise<SessionSnapshot | null> {
    const read = await this.readRecords(id, strict);
    if (read === null) return null;
    const records = lastProductionLine(applyRewinds(productionWriteOrder(read.records)));
    const rawNo = new Map(read.records.map((r, i) => [r, i] as const));
    const { corrupt } = read;

    // A grant also covers the asked call's own key: a hook's ask, create_skill
    // and the desktop look are approved under other fingerprints, and the
    // supervisor direction gate looks the call up by its key -- without it the
    // approved call was answered NOT RUN (TODO -317, session 2c6c5315).
    const approved = new Set<string>();
    const askedCall = new Map<string, string>();
    for (const rec of records) {
      if (rec.t !== 'approval') continue;
      if (!rec.granted && rec.call !== undefined) askedCall.set(rec.fingerprint, rec.call);
      if (rec.granted) {
        approved.add(rec.fingerprint);
        const call = askedCall.get(rec.fingerprint);
        if (call !== undefined) approved.add(call);
      }
    }

    const head = records.find((r) => r.t === 'session');
    if (head === undefined || head.t !== 'session') return null;
    // Nobody's ownership can be read from such a log: it is left out, never a reason to refuse the rest.
    if (strict && (head.id !== id || typeof head.title !== 'string' || typeof head.workDir !== 'string')) return null;

    // The LAST rename wins. Searched from the end rather than reduced over the
    // whole log: a session renamed once has one record and a session renamed
    // five times still answers in one step.
    let renamed: string | null = null;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'rename') {
        renamed = r.title;
        break;
      }
    }

    // The task line rides the rename record, but is NOT the same lookup:
    // a pencil rename carries no task and must not erase one a worker stored
    // earlier, so this reads the last rename that HAS one.
    let taskLine: string | undefined;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'rename' && typeof r.task === 'string' && r.task.trim() !== '') {
        taskLine = r.task;
        break;
      }
    }

    // Plan mode is toggled DURING a session, so the last toggle wins -- same
    // shape as the rename above. Absent means off: a session written before
    // this field existed must not gain a mode by replay, in either direction.
    // Each field of `mode` is read from the last record that carries it: a
    // record that only flips auto-commit must not turn plan mode off.
    let chatSession = head?.chatSession;
    for (const r of records) {
      if (r.t === 'mode' && typeof r.chatSession === 'boolean') chatSession = r.chatSession;
    }
    let planOnly = head?.planOnly === true;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'mode' && typeof r.planOnly === 'boolean') {
        planOnly = r.planOnly;
        break;
      }
    }
    let autoCommit = true;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'mode' && typeof r.autoCommit === 'boolean') {
        autoCommit = r.autoCommit;
        break;
      }
    }
    let autoMerge = true;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'mode' && typeof r.autoMerge === 'boolean') {
        autoMerge = r.autoMerge;
        break;
      }
    }
    let loop = true;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'mode' && typeof r.loop === 'boolean') {
        loop = r.loop;
        break;
      }
    }
    let creative = false;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'mode' && typeof r.creative === 'boolean') {
        creative = r.creative;
        break;
      }
    }

    let pinned: ModelPick | undefined;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'mode' && r.pick !== undefined) {
        if (r.pick !== null) pinned = r.pick;
        break;
      }
    }

    const { on: desktopOn, until: desktopAutoUntil } = desktopSwitch(records);

    /**
     * Where the work IS, which is not always where the session started.
     *
     * The last `moved` record wins. A session that never moved keeps the folder
     * it was created in, so nothing about an ordinary session changes.
     *
     * Kept apart from `workDir` rather than overwriting it: the original folder
     * is the repository this session belongs to, and a worktree is one checkout
     * of it. Collapsing the two would lose which repo a session is about the
     * moment its worktree is cleaned up.
     */
    // The done flag, last record wins -- same shape as the rename above. Absent
    // means not done: a session written before this existed must not gain it by
    // replay.
    let done = false;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'done' && typeof r.done === 'boolean') {
        done = r.done;
        break;
      }
    }

    let color = '';
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'color') {
        color = r.color;
        break;
      }
    }

    const linkedTo = records.findLast((r) => r.t === 'link')?.main ?? '';

    let movedTo: { dir: string; branch: string } | null = null;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'moved') {
        movedTo = { dir: r.workDir, branch: r.branch };
        break;
      }
    }
    // A move back into the folder the session started in is no move at all:
    // Repair writes one when the worktree the session had moved into was
    // deleted (TODO -321), and the session must then read exactly like one
    // that never left -- isolate() makes it a fresh worktree at its next write.
    const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
    let home = head.workDir;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'home' && r.workDir !== '') {
        home = r.workDir;
        break;
      }
    }
    if (movedTo !== null && home !== '' && norm(movedTo.dir) === norm(home)) movedTo = null;

    // Every approved second repository, one entry per worktree (the same
    // worktree recorded twice is one folder).
    const repos: { repo: string; dir: string; branch: string }[] = [];
    for (const r of records) {
      if (r?.t !== 'repo' || typeof r.dir !== 'string' || r.dir === '') continue;
      if (repos.some((x) => norm(x.dir) === norm(r.dir))) continue;
      repos.push({ repo: r.repo, dir: r.dir, branch: r.branch });
    }

    // Potvrđeni scratch fajlovi: poslednji zapis po putanji pobeđuje.
    const scratch = new Map<string, { hash: string | null; reason: string }>();
    for (const r of records) {
      if (r?.t === 'scratch') scratch.set(r.path, { hash: r.hash, reason: r.reason });
    }
    // Poslednji commit-left zapis.
    let commitLeft: SessionSnapshot['commitLeft'] = null;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (r?.t === 'commit-left') {
        commitLeft = { files: r.files, reason: r.reason };
        break;
      }
    }

    return {
      id: head.id,
      title: renamed ?? head.title,
      ...(taskLine !== undefined ? { task: taskLine } : {}),
      workDir: home,
      ...(movedTo !== null ? { movedTo } : {}),
      repos,
      scope: head.scope,
      ...(head.contract !== undefined ? { contract: head.contract } : {}),
      reviewWrites: head.reviewWrites === true,
      // Absent means off. A session written before this field existed must not
      // silently gain auto-approval by replay.
      autoApprove: head.autoApprove === true,
      proveBeforeDone: head.proveBeforeDone === true,
      planOnly,
      autoCommit,
      autoMerge,
      loop,
      creative,
      ...(pinned !== undefined ? { pinned } : {}),
      done,
      ...(color !== '' ? { color } : {}),
      desktopOn,
      desktopAutoUntil,
      ...(head.playbookId === undefined
        ? {}
        : {
            playbookId: head.playbookId,
            ...(head.playbookPath === undefined ? {} : { playbookPath: head.playbookPath }),
            ...(head.playbookBrief === undefined ? {} : { playbookBrief: head.playbookBrief }),
            ...(head.playbookSkills === undefined ? {} : { playbookSkills: head.playbookSkills }),
            ...(head.playbookMemories === undefined ? {} : { playbookMemories: head.playbookMemories }),
            ...(head.playbookParams === undefined ? {} : { playbookParams: head.playbookParams }),
            ...(head.playbookResult === undefined ? {} : { playbookResult: head.playbookResult }),
          }),
      ...(typeof head.parent === 'string' && head.parent !== '' ? { parent: head.parent } : {}),
      ...(linkedTo !== '' ? { linkedTo } : {}),
      ...(chatSession !== undefined ? { chatSession } : {}),
      ...(typeof head.localOwner === 'boolean' && head.origin === undefined ? { localOwner: head.localOwner } : {}),
      records,
      // Each record's number in the log as read, so a rewind never renumbers
      // what a fold summary already cited ("#137"). applyRewinds keeps the
      // same objects, so identity finds them.
      recordNos: records.map((r) => rawNo.get(r) ?? -1),
      approved,
      // Potvrđeni scratch fajlovi: poslednji zapis po putanji pobeđuje.
      scratch,
      // Poslednji commit-left zapis.
      commitLeft,
      corrupt,
    };
  }

  /**
   * The log as written, every record in order -- rewound turns included.
   * The index of a record here is its number in `recordNos` and in a fold
   * summary; the `history` tool reads this.
   */
  async allRecords(id: string): Promise<readonly Record_[] | null> {
    await this.writes.get(id);
    return (await this.readRecords(id))?.records ?? null;
  }

  /**
   * Delete a session's log.
   *
   * The transcript is the only thing removed: files the session wrote stay on
   * disk, and merges it submitted stay in the queue. Deleting a conversation is
   * not a way to undo work, and pretending otherwise would be the more dangerous
   * of the two possible surprises.
   */
  remove(id: string): Promise<boolean> {
    return this.queueWrite(id, async () => {
      try {
        await rm(this.path(id));
        this.parsed.delete(id);
        this.notify('delete', id);
        return true;
      } catch {
        return false;
      }
    });
  }

  /**
   * Every session, newest first.
   *
   * `firstMessage` is carried because the caller cannot get it without reading
   * the whole log a second time, and this method has already read it. It is
   * the raw text, not a name: deciding whether a session needs one is a
   * presentation rule and lives outside this file, which stays a faithful
   * reading of what the log says.
   */
  async list(strict = false): Promise<readonly SessionListing[]> {
    let files: string[];
    try {
      files = await readdir(join(this.root, 'sessions'));
    } catch (e) {
      if (strict && (e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      return [];
    }
    const out: SessionListing[] = [];
    const adopted = new Set<string>();
    for (const f of files) {
      if (!f.endsWith('.jsonl')) continue;
      const snap = await this.load(f.slice(0, -6), strict);
      if (snap === null) continue;
      const head = snap.records.find((r) => r.t === 'session');
      const first = snap.records.find((r) => r.t === 'user');
      const said = firstSaid(snap.records);
      // The newest outcome, for the rail's state icon. Searched from the end,
      // like the rename above. A user message AFTER it means a turn began and
      // has not ended -- that is either running (the daemon knows) or was
      // closed by closeInterrupted on startup, so it is not reported here.
      let lastOutcome: SessionListing['lastOutcome'];
      const pendingApproval = waitingApproval(snap.records);
      for (let i = snap.records.length - 1; i >= 0; i--) {
        const r = snap.records[i];
        if (r?.t === 'user' || r?.t === 'flush') break;
        if (r?.t === 'outcome' && !isTurnNote(r.status)) {
          lastOutcome = {
            status: r.status,
            report: r.report,
            at: r.at,
            ...(r.openSteps !== undefined ? { openSteps: r.openSteps } : {}),
            // A plan handed in while the session is still in plan mode waits for the owner's OK.
            ...((snap.planOnly || snap.chatSession) && typeof r.plan === 'string' && r.plan.trim() !== '' ? { planWaits: true } : {}),
          };
          break;
        }
      }
      const delivery = [...snap.records].reverse().find((r) => r.t === 'branch-state');
      if (snap.parent !== undefined && adoptionHolds(snap.records)) adopted.add(snap.id);
      const copied = snap.records.findLast((r) => r.t === 'copied');
      out.push({
        ...ownershipFacts(snap),
        ...(snap.chatSession !== undefined ? { chatSession: snap.chatSession } : {}),
        id: snap.id,
        title: snap.title,
        autoTags: sessionTags(snap.records, snap.title, snap.task),
        at: head?.at ?? '',
        // The done flag rides the row, so the rail hides the same sessions on
        // every device without a per-browser localStorage copy.
        ...(snap.done ? { done: true } : {}),
        ...(snap.color !== undefined ? { color: snap.color } : {}),
        ...(snap.linkedTo !== undefined ? { linkedTo: snap.linkedTo } : {}),
        // The repository this session belongs to. Carried here so the panel can
        // group and filter by it WITHOUT a request per row: this loop already
        // loaded the whole snapshot above, so the field costs payload bytes and
        // no extra disk read. Before this it was dropped right here, which is
        // why a repository filter was impossible without N fetches.
        workDir: snap.workDir,
        // The worktree it moved into, when it did: the folder a merge handed in
        // from a shell names (session-merge.ts attributeShellMerges).
        ...(snap.movedTo !== undefined ? { workingIn: snap.movedTo.dir } : {}),
        // The branch it works on, as last recorded: the move into a worktree, or a later measurement there.
        ...((r) => (r?.t === 'moved' || r?.t === 'branch-state') && r.branch ? { branch: r.branch } : {})(
          snap.records.findLast((r) => r.t === 'moved' || (r.t === 'branch-state' && typeof r.branch === 'string')),
        ),
        ...(snap.repos.length > 0 ? { repoWorktrees: snap.repos.map((repo) => repo.dir) } : {}),
        // Typed, else spoken: a session a talk opened is named after its first sentence and marked Voice.
        ...(said !== undefined ? { firstMessage: said } : {}),
        ...((first?.t === 'user' ? first.voiceOrder !== undefined : said !== undefined) ? { voice: true as const } : {}),
        ...(lastOutcome !== undefined ? { lastOutcome } : {}),
        ...(pendingApproval !== undefined ? { pendingApproval } : {}),
        ...(snap.playbookId !== undefined ? { playbookId: snap.playbookId } : {}),
        ...(snap.playbookPath !== undefined ? { playbookPath: snap.playbookPath } : {}),
        ...(snap.playbookParams !== undefined ? { playbookParams: snap.playbookParams } : {}),
        ...((g) => (g.length > 0 ? { github: g } : {}))(
          linksOf(snap.records, resolve(snap.workDir) === resolve(this.root, 'cloud-results') ? snap.title : undefined),
        ),
        ...(copied === undefined ? {} : { copiedFrom: copied.fromSession }),
        contractDefined: snap.contract !== undefined,
        ...(delivery?.t === 'branch-state'
          ? {
              delivery: {
                at: delivery.measuredAt ?? delivery.at,
                state: delivery.state,
                text: delivery.text,
                partial: delivery.partial === true,
                ...(delivery.evidence === undefined ? {} : { evidence: delivery.evidence }),
              },
            }
          : {}),
      });
    }
    // A subtask whose work its task holds shows the task's delivery, when that is further along than its own.
    const byId = new Map(out.map((r) => [r.id, r] as const));
    for (const [i, row] of out.entries()) {
      if (row.parent === undefined || !adopted.has(row.id)) continue;
      const theirs = byId.get(row.parent)?.delivery;
      if (theirs === undefined || theirs.partial) continue;
      const own = row.delivery?.state as BranchState | undefined;
      if (own !== undefined && (own === theirs.state || worstState([own, theirs.state as BranchState]) !== own)) continue;
      out[i] = { ...row, delivery: { ...theirs, inheritedFrom: row.parent } };
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }
}

/** Whose a session is, as its own log says it (main-senka.ts isOwnersSession). */
export function ownershipFacts(snap: SessionSnapshot): OwnershipFacts {
  const head = snap.records.find((r) => r.t === 'session');
  const firstBy = snap.records.find((r) => r.t === 'user')?.by;
  return {
    id: snap.id,
    workDir: snap.workDir,
    ...(snap.localOwner !== undefined ? { localOwner: snap.localOwner } : {}),
    ...(head?.t === 'session' && head.origin !== undefined ? { imported: true as const } : {}),
    ...(head?.t === 'session' && head.openedBy !== undefined ? { openedBy: head.openedBy } : {}),
    ...(firstBy !== undefined && firstBy !== '' ? { firstBy } : {}),
    ...(snap.parent !== undefined ? { parent: snap.parent } : {}),
  };
}

/** The latest adoption still covers the subtask: it found all of its work, and no message came after it (new work ends it). */
export function adoptionHolds(records: readonly Record_[]): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t === 'user') return false;
    if (r?.t === 'adopted') return r.complete;
  }
  return false;
}

/**
 * Is the stop `stopId` (an outcome's `at`, or an approval's fingerprint) still
 * waiting? False once a user or flush record follows it, or when it is not in
 * the log at all -- a reply to an unknown stop is never sent.
 */
export function stopStillOpen(records: readonly Record_[], stopId: string): boolean {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r === undefined) continue;
    if (r.t === 'user' || r.t === 'flush') return false;
    if ((r.t === 'outcome' && r.at === stopId) || (r.t === 'approval' && r.fingerprint === stopId)) return true;
  }
  return false;
}

/** One row of `Store.list()`. */
/**
 * The approval a blocked turn still waits for: the newest approval record written after the turn's
 * blocked outcome, unless it was granted or a newer message began another turn. One rule for the
 * rail row and for the spoken "odobri", which is granted only while this still names its request.
 */
export function waitingApproval(records: readonly Record_[]): { readonly fingerprint: string; readonly reason: string } | undefined {
  let newest: { fingerprint: string; reason: string; granted: boolean } | undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t === 'user' || r?.t === 'flush') return undefined;
    if (r?.t === 'approval') newest ??= r;
    if (r?.t === 'outcome' && !isTurnNote(r.status)) {
      return r.status === 'blocked' && newest !== undefined && !newest.granted ? { fingerprint: newest.fingerprint, reason: newest.reason } : undefined;
    }
  }
  return undefined;
}

export interface SessionListing {
  /** Opened by a spoken order: its first message came through the voice (voice-jobs.ts). */
  readonly voice?: true;
  readonly chatSession?: boolean;
  readonly copiedFrom?: string;
  readonly localOwner?: boolean;
  /** The colleague who opened it with their own key. */
  readonly openedBy?: string;
  /** Imported from a teammate's share. */
  readonly imported?: true;
  /** Who wrote the first message. */
  readonly firstBy?: string;
  readonly id: string;
  readonly title: string;
  readonly at: string;
  readonly workDir: string;
  /** False only for legacy sessions; new work sessions are rejected without a contract. */
  readonly contractDefined?: boolean;
  /** Latest measured delivery state, persisted by the branch watcher. */
  readonly delivery?: { readonly at: string; readonly state: string; readonly text: string; readonly partial: boolean; readonly evidence?: DeliveryEvidence; readonly inheritedFrom?: string };
  /** The worktree the session moved into, when it moved; absent: it works in `workDir`. */
  readonly workingIn?: string;
  /** The branch it works on, as last recorded; absent until one was. */
  readonly branch?: string;
  readonly repoWorktrees?: readonly string[];
  readonly firstMessage?: string;
  readonly autoTags?: readonly string[];
  /** Finished and tucked out of the active list (server-side, per daemon). */
  readonly done?: boolean;
  /** The rail colour label. */
  readonly color?: string;
  /** The newest outcome, unless a newer user message has started a turn since. */
  readonly lastOutcome?: { readonly status: string; readonly report: string; readonly at?: string; readonly openSteps?: readonly string[]; readonly planWaits?: boolean };
  /** A blocked turn's approval nobody has granted yet: what the rail row approves inline. */
  readonly pendingApproval?: { readonly fingerprint: string; readonly reason: string };
  /** The Playbook this session was opened from, when any. */
  readonly playbookId?: string;
  /** "Marketing > TikTok sadržaj", when this session was opened from a Playbook. */
  readonly playbookPath?: string;
  /** The values its form was filled with: a bare second click reuses an unused row only for the same ones. */
  readonly playbookParams?: Readonly<Record<string, string>>;
  /** GitHub pull requests and issues it is linked to (github-ref.ts). */
  readonly github?: readonly GithubLink[];
  /** The session this one is a sub-session of. */
  readonly parent?: string;
  /** The main session this one is linked to (session-links.ts). */
  readonly linkedTo?: string;
}

/**
 * Did this session's last message ever get an answer?
 *
 * A turn writes the user's message first and its outcome last. A daemon that
 * dies in between leaves the first without the second -- and nothing afterwards
 * ever says so. The log then reads as a question the system is still working
 * on, forever, and the UI renders exactly that.
 *
 * Deciding by RECORD ORDER rather than timestamps: `at` is an ISO string
 * generated per record and two records in the same millisecond compare equal,
 * so a timestamp comparison would call a completed turn interrupted roughly
 * whenever the model answered instantly.
 */
export function unfinished(snap: SessionSnapshot): boolean {
  let sawUser = false;
  for (const r of snap.records) {
    if (r.t === 'user' || r.t === 'flush') sawUser = true;
    else if (r.t === 'outcome') sawUser = false;
  }
  return sawUser;
}

/** The answer whose proof was still running when the log ends, or null. Anything the worker did after it means the proof had ended. */
export function answerBeingProven(records: readonly Record_[]): Extract<Record_, { t: 'answer' }> | null {
  let answer: Extract<Record_, { t: 'answer' }> | null = null;
  for (const r of records) {
    if (r.t === 'answer') answer = r;
    else if (r.t === 'tool' || r.t === 'result' || r.t === 'assistant' || r.t === 'outcome' || r.t === 'flush' || (r.t === 'user' && r.midTurn !== true)) answer = null;
  }
  return answer;
}

/**
 * Has the turn begun by the user record stamped `at` ended -- its outcome
 * written, or a later turn begun? Asked when a detached `/send` fails after it
 * answered (daemon.ts): an ended turn keeps its own outcome and the failure
 * belongs to what ran after it (auto-commit, auto-merge, a fix round). Judged
 * from THAT turn's record, never from the newest one: an inbox flush may have
 * started a turn in between, and calling that live turn failed would give it
 * two outcomes. A message added mid-turn (`midTurn`) is the same turn. A record
 * that cannot be found counts as ended -- nothing is written onto a turn this
 * cannot name.
 */
export function turnEnded(records: readonly Record_[], at: string): boolean {
  let start = -1;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i]!;
    if (r.t === 'user' && r.midTurn !== true && r.at === at) {
      start = i;
      break;
    }
  }
  if (start < 0) return true;
  for (const r of records.slice(start + 1)) {
    if (r.t === 'outcome' || r.t === 'flush') return true;
    if (r.t === 'user' && r.midTurn !== true) return true;
  }
  return false;
}

/**
 * Close out every turn a dead daemon left open.
 *
 * Run once at startup, before any client can connect. Each interrupted session
 * gets a real outcome saying what happened, so:
 *
 *   - the UI stops showing a spinner that will never resolve,
 *   - the model, on resume, is told its last turn was cut off rather than
 *     silently resuming as if it had answered,
 *   - and the human can see WHICH work died, instead of finding out by noticing
 *     something never landed.
 *
 * What it deliberately does NOT do is retry. A turn that was interrupted may
 * have already written files, already submitted a merge, already spent money.
 * Re-running it unattended would repeat whichever part completed. Saying so
 * plainly and letting the human resend is the honest option.
 */
/**
 * How much the session log has grown, and which ones are the weight.
 *
 * Reported rather than enforced: a session log is the only record of what was
 * done, and an automatic reaper that deletes the one conversation someone
 * needed is a worse outcome than a directory that got large. Measured
 * 2026-09-19: 59 sessions, the largest 192 KB, growing with no ceiling and
 * nothing that mentions it.
 *
 * `oldest` is deliberately by LAST WRITE, not by creation: a long-running
 * conversation started weeks ago is live, and a three-minute probe from this
 * morning is not.
 */
export async function storageReport(store: Store, sessions?: readonly SessionListing[]): Promise<{
  readonly sessions: number;
  readonly bytes: number;
  readonly largest: readonly { id: string; title: string; bytes: number }[];
  readonly idleDays: number;
  /** Files that exist but could not be stat'ed (EPERM/EBUSY): counted, named in the log, never fatal. */
  readonly unreadable?: number;
}> {
  const { stat } = await import('node:fs/promises');
  const rows: { id: string; title: string; bytes: number; at: number }[] = [];
  let bytes = 0;
  let newest = 0;
  let unreadable = 0;

  await mapLimited(sessions ?? await store.list(), 4, async ({ id, title }) => {
    // A session that vanished between listing and stat is ordinary, not an
    // error: another process may be deleting one right now. Any other failure
    // (antivirus holding the file) costs that one file its size, not the
    // whole report -- and is said.
    const s = await stat(join(store.root, 'sessions', `${id}.jsonl`)).catch((e: unknown) => {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        unreadable++;
        console.error(`storage report: session ${id} not measured -- ${String(e)}`);
      }
      return null;
    });
    if (s === null) return;
    bytes += s.size;
    newest = Math.max(newest, s.mtimeMs);
    rows.push({ id, title, bytes: s.size, at: s.mtimeMs });
  });

  rows.sort((a, b) => b.bytes - a.bytes);
  const oldest = rows.length === 0 ? 0 : Math.min(...rows.map((r) => r.at));

  return {
    sessions: rows.length,
    bytes,
    largest: rows.slice(0, 5).map(({ id, title, bytes: b }) => ({ id, title, bytes: b })),
    idleDays: oldest === 0 ? 0 : Math.round((newest - oldest) / 86_400_000),
    ...(unreadable === 0 ? {} : { unreadable }),
  };
}

export async function closeInterrupted(store: Store): Promise<readonly string[]> {
  const closed: string[] = [];
  for (const { id } of await store.list()) {
    const snap = await store.load(id);
    if (snap === null || !unfinished(snap)) continue;

    // The answer was finished and only its proof was cut: the answer stands, unconfirmed.
    const answer = answerBeingProven(snap.records);
    if (answer !== null) {
      await store.append(id, {
        t: 'outcome',
        at: new Date().toISOString(),
        provider: answer.provider,
        status: 'done',
        report: answer.report,
        ...(answer.plan !== undefined ? { plan: answer.plan } : {}),
        proof: 'unverified',
        proofWhy: 'restart',
      });
      continue;
    }

    await store.append(id, {
      t: 'outcome',
      at: new Date().toISOString(),
      provider: '-',
      status: 'interrupted',
      report:
        'The daemon stopped while this turn was running. Anything already written to disk stays; ' +
        'nothing was rolled back and nothing was retried. Send the message again to continue.',
    });
    closed.push(id);
  }
  return closed;
}

/**
 * Records that belong to a turn of the conversation, and so go when that turn
 * is rewound. Everything else -- the session head, renames, modes, the done
 * flag, a move into a worktree, the first-turn baseline -- is a fact about the
 * SESSION and survives: rewinding a conversation must not quietly turn plan
 * mode off or put the old title back.
 */
const TURN_RECORDS: ReadonlySet<Record_['t']> = new Set<Record_['t']>([
  'user',
  'flush',
  'dropped',
  'assistant',
  'tool',
  'result',
  'answer',
  'outcome',
  'route',
  'provider',
  'supervisor',
  'approval',
  'plan',
  'fanout',
  'worker',
  'pick',
  'desktop-action',
  'bg',
  'step',
]);

/** The `usage` event of one model step (agent-loop.ts LoopEvent), as far as its record needs it. */
export interface StepEvent {
  readonly model?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly step?: { readonly cachedTokens?: number | undefined; readonly cacheWriteTokens?: number | undefined; readonly thinkingTokens?: number | undefined };
  readonly thinking?: string;
}

/**
 * The `step` record of one model step, or null when the step reported neither
 * a count nor reasoning. `clean` takes secrets out of the reasoning text
 * (providers.ts redact) BEFORE the cut: half a key no longer matches the key.
 */
export function stepRecord(e: StepEvent, provider: string, at: string, clean: (text: string) => string, cap: number): Extract<Record_, { t: 'step' }> | null {
  if (e.step === undefined && e.thinking === undefined) return null;
  return {
    t: 'step',
    at,
    provider,
    ...(e.model !== undefined ? { model: e.model } : {}),
    ...(e.step !== undefined ? {
      ...(e.inputTokens !== undefined ? { inputTokens: e.inputTokens } : {}),
      ...(e.outputTokens !== undefined ? { outputTokens: e.outputTokens } : {}),
      ...(e.step.cachedTokens !== undefined ? { cachedTokens: e.step.cachedTokens } : {}),
      ...(e.step.cacheWriteTokens !== undefined ? { cacheWriteTokens: e.step.cacheWriteTokens } : {}),
      ...(e.step.thinkingTokens !== undefined ? { thinkingTokens: e.step.thinkingTokens } : {}),
    } : {}),
    ...(e.thinking !== undefined ? { thinking: clean(e.thinking).slice(0, cap) } : {}),
  };
}

/**
 * The log as the session sees it after every rewind in it.
 *
 * A `rewind` drops the turn records from the user record at `toAt` up to
 * itself. Approvals inside that stretch go too, which is the safe direction: a
 * command approved during a turn that no longer exists asks again. A rewind
 * whose turn is not found -- already folded away by compaction -- changes
 * nothing. The rewind record itself is kept, so the panel can say it happened.
 */
export type RewindMode = 'both' | 'conversation' | 'files';

export function applyRewinds(records: readonly Record_[]): Record_[] {
  if (!records.some((r) => r.t === 'rewind')) return records.slice();
  let out: Record_[] = [];
  for (const r of records) {
    // Files only: the conversation stays, and the record tells the model what went back (toMessages).
    if (r.t === 'rewind' && r.mode !== 'files') {
      const from = out.findIndex((x) => x.t === 'user' && x.at === r.toAt);
      if (from >= 0) out = [...out.slice(0, from), ...out.slice(from).filter((x) => !TURN_RECORDS.has(x.t))];
    }
    out.push(r);
  }
  return out;
}

/**
 * Is this the session's "where the work stands in production" line? The merge queue
 * writes one at every live measurement (daemon.ts tellLive and the ship endings).
 */
export function isProductionLine(r: Record_): boolean {
  return r.t === 'outcome' && r.provider === 'merge' &&
    (r.status === 'production-unmeasured' || r.status === 'production-unconfirmed' ||
      (r.status === 'merge-landed' && typeof r.report === 'string' && r.report.startsWith('Ship it succeeded')));
}

/** Replay a replaced measurement where its latest write occurred, before applying any rewinds. */
function productionWriteOrder(records: Record_[]): Record_[] {
  const slot = records.findLastIndex(isProductionLine);
  const record = records[slot];
  if (record?.t !== 'outcome') return records;
  const after = record.productionAfter;
  if (after === undefined || !Number.isInteger(after) || after <= slot || after >= records.length) return records;
  const ordered = records.slice();
  ordered.splice(slot, 1);
  ordered.splice(after, 0, record);
  return ordered;
}

/** Preexisting logs can contain several production measurements. Only the newest is displayed. */
export function lastProductionLine(records: Record_[]): Record_[] {
  let last = -1;
  for (let i = records.length - 1; i >= 0 && last < 0; i--) if (isProductionLine(records[i]!)) last = i;
  // Before 2026-12-24 every hub refresh was its own line (seven in a row); its state now rides in the production line.
  const legacyHub = (r: Record_) => r.t === 'outcome' && r.provider === 'merge' && r.status === 'merge-landed' && typeof r.report === 'string' && r.report.startsWith('Team hub refreshed onto');
  return records.filter((r, i) => !legacyHub(r) && (last < 0 || i === last || !isProductionLine(r)));
}

/** The production line with the team hub's latest state at its end, replacing any it carried before. */
export function withTeamHub(report: string, hub: string): string {
  return `${report.replace(/\s*Team hub: [\s\S]*$/, '')} ${hub}`;
}

/** What hub-deploy.sh said, as one sentence: its own last line, never Docker's "legacy builder" warning. */
export function teamHubSaid(code: number, out: string, target: string): string {
  const docker = /legacy builder is deprecated|Install the buildx component|docs\.docker\.com\/go\/buildx/;
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !docker.test(l));
  if (code === 0) {
    const own = lines.filter((l) => /^hub-(deploy|update):/.test(l)).at(-1) ?? lines.at(-1) ?? 'no output';
    return `Team hub: refreshed onto ${target} -- ${own.slice(0, 300)}`;
  }
  return `Team hub: NOT refreshed (exit ${code}) -- ${lines.slice(-3).join(' | ').slice(0, 400) || 'no output'}`;
}

/** One several-model run in the log: from its `fanout` record to the run's last outcome. */
export interface Round {
  readonly fanoutAt: string;
  readonly mode: 'consensus' | 'fanout' | 'scatter';
  readonly start: number;
  /** Index of the run's final outcome; -1 while it has not ended. */
  readonly end: number;
}

export function fanoutRounds(records: readonly Record_[]): Round[] {
  const out: { -readonly [K in keyof Round]: Round[K] }[] = [];
  let open: (typeof out)[number] | undefined;
  for (const [i, r] of records.entries()) {
    if (r.t === 'fanout') {
      open = r.continues === undefined ? undefined : out.find((x) => x.fanoutAt === r.continues);
      if (open === undefined) out.push((open = { fanoutAt: r.continues ?? r.at, mode: r.mode, start: i, end: -1 }));
      else open.end = -1;
    } else if (r.t === 'outcome' && open !== undefined && r.provider === open.mode) {
      open.end = i;
      open = undefined;
    }
  }
  return out;
}

/** What `provider` answered in this run, or null when it did not answer (or nothing of it was kept). */
export function roundAnswer(records: readonly Record_[], round: Round, provider: string): string | null {
  if (round.end < 0) return null;
  // Up to the break round: what a worker wrote when asked to break the agreement is an attack, not its answer.
  const brk = records.findIndex((r, i) => i > round.start && i <= round.end && r.t === 'fanout' && r.round === 'break');
  const span = records.slice(round.start, (brk < 0 ? round.end : brk) + 1);
  const settled = span.findLast((r): r is Extract<Record_, { t: 'worker' }> => r.t === 'worker' && r.provider === provider);
  // A worker whose provider failed still settles `ok`: its report is the error, not an answer.
  if (settled === undefined || !settled.ok || !['done', 'exhausted'].includes(settled.status ?? 'done')) return null;
  if (settled.report !== undefined && settled.report.trim() !== '') return settled.report;
  // Runs logged before the answer rode the `worker` record: what the worker said.
  const said = span.flatMap((r) => (r.t === 'assistant' && r.provider === provider && r.text.trim() !== '' ? [r.text] : []));
  return said.length === 0 ? null : said.join('\n\n');
}

/**
 * What a picked run leaves for a model: record index -> null (not part of the
 * conversation) or the record standing in for it. The chosen answer replaces
 * the run's summary; every worker's output, the comparison and the questions
 * card are left out. The log itself keeps them all -- the panel shows them.
 */
export function pickView(records: readonly Record_[]): ReadonlyMap<number, Record_ | null> {
  const view = new Map<number, Record_ | null>();
  const choices = records.flatMap((r) => r.t === 'pick' ? [r] : r.t === 'moved' && r.choice !== undefined ? [r.choice] : []);
  if (choices.length === 0) return view;
  const rounds = fanoutRounds(records);
  for (const [k, round] of rounds.entries()) {
    const pick = choices.findLast((r) => r.fanoutAt === round.fanoutAt);
    if (pick === undefined || round.end < 0) continue;
    for (let i = round.start; i <= round.end; i++) {
      const r = records[i]!;
      if (r.t !== 'assistant' && r.t !== 'tool' && r.t !== 'result' && r.t !== 'plan' && r.t !== 'outcome' && r.t !== 'worker') continue;
      // Another run's late comparison is that run's business.
      if (r.t === 'assistant' && r.round !== undefined && r.round !== round.fanoutAt) continue;
      view.set(i, null);
    }
    // The comparison and the questions card are written after the run, sometimes after later turns.
    const next = rounds[k + 1]?.start ?? records.length;
    for (let i = round.start; i < records.length; i++) {
      const r = records[i]!;
      if (r.t !== 'assistant') continue;
      const untagged = r.round === undefined && i > round.end && i < next && (r.provider.endsWith(' (comparison)') || r.provider === 'ask all (questions)');
      if (r.round === round.fanoutAt || untagged) view.set(i, null);
    }
    // A pick whose answer cannot be read still hides the others: nothing unchosen may reach a model.
    const text = roundAnswer(records, round, pick.provider) ?? `(the chosen answer of ${pick.provider} was not kept)`;
    // As an outcome: the readers of "the last answer" (lastAnswer, askedWithProposal) find it.
    view.set(round.end, { t: 'outcome', at: records[round.end]!.at, provider: pick.provider, status: 'done', report: text });
  }
  return view;
}

/** The records a model may be shown: the log with every picked run reduced to its chosen answer. */
export function pickedRecords(records: readonly Record_[]): readonly Record_[] {
  const view = pickView(records);
  if (view.size === 0) return records;
  return records.flatMap((r, i) => {
    const v = view.get(i);
    return v === null ? [] : [v ?? r];
  });
}

/**
 * The conversation before the user message at `toAt`, after every rewind:
 * turn records only -- the session head, renames, moves and modes are the
 * original's own facts. Null when that message is not in the log (folded
 * away by compaction, or never there).
 */
export function recordsUpTo(records: readonly Record_[], toAt: string): Record_[] | null {
  const live = applyRewinds(records);
  const cut = live.findIndex((r) => r.t === 'user' && r.at === toAt);
  if (cut < 0) return null;
  return live.slice(0, cut).flatMap((r) => {
    if (r.t === 'moved' && r.choice !== undefined) return [r.choice];
    // A copy has its own authority and never inherits an approval or a live background process.
    return TURN_RECORDS.has(r.t) && r.t !== 'approval' && r.t !== 'bg' && r.t !== 'step' ? [r] : [];
  });
}

/**
 * Rebuild the provider-facing message list from the log.
 *
 * A tool call is replayed STRUCTURED when the log holds enough to rebuild it --
 * a call id, and a result recorded against that same id -- and as prose when it
 * does not. Both shapes exist on purpose:
 *
 *   Structured is what the vendor's API expects. Anthropic pairs tool_use with
 *   tool_result by id; Gemini refuses a request whose functionCall lost its
 *   thought_signature (measured 2026-09-18, a 400 on the SECOND step of every
 *   turn). Prose satisfies neither, so a resumed session used to degrade the
 *   moment it was resumed -- which is exactly when a long session needs its
 *   history most.
 *
 *   Prose is what survives crossing vendors. A call written by one provider
 *   cannot be handed to another as a structured call: the ids differ, the
 *   signature is meaningless, and some encodings reject an assistant turn whose
 *   tool_use has no matching result.
 *
 * So: `forProvider` names who will receive this. Calls made BY that provider
 * replay structured; everything else replays as prose. Omitting it replays
 * everything as prose, which is the safe reading for an unknown recipient.
 *
 * An unpaired call -- the daemon died between the call and its result -- always
 * falls back to prose. A dangling tool_use is rejected outright by Anthropic,
 * so replaying it structured would turn a crash into a session that can never
 * be resumed at all.
 */
/**
 * The `at` of every `midTurn` user record that Stop dropped (a `dropped`
 * record names it). Read from the whole log, since the two records may be
 * appended in either order.
 */
export function droppedAts(records: readonly Record_[]): ReadonlySet<string> {
  const out = new Set<string>();
  for (const r of records) if (r.t === 'dropped') for (const at of r.ats) out.add(at);
  return out;
}

export function toMessages(snap: SessionSnapshot, forProvider?: string): Message[] {
  const out: Message[] = [];

  // Which call ids actually have a result recorded against them. Built first,
  // because a call's own record cannot know whether its result ever arrived.
  const answered = new Set<string>();
  for (const r of snap.records) {
    if (r.t === 'result' && r.callId !== undefined) answered.add(r.callId);
  }

  const structural = (r: Record_): boolean =>
    r.t === 'tool' &&
    forProvider !== undefined &&
    r.provider === forProvider &&
    r.callId !== undefined &&
    answered.has(r.callId);

  /**
   * What the model has said since the last user turn, so an outcome can tell
   * whether its report is already in the history.
   *
   * `reportWasStreamed` covers an answer given as prose. It does not cover one
   * given only through `done`: the daemon files that report as an `assistant`
   * record too, and the outcome was then replayed as a second, identical turn.
   * Measured 2026-09-24 on a GPT session.
   */
  const saidThisTurn = new Set<string>();

  // Messages Stop dropped before the worker was handed them: never history.
  const notDelivered = droppedAts(snap.records);

  // A picked several-model run reaches the model as its chosen answer only.
  const view = pickView(snap.records);

  for (const [i, logged] of snap.records.entries()) {
    const r = view.has(i) ? view.get(i) : logged;
    if (r === undefined || r === null) continue;
    // Every message pushed for this record carries its number (tagged below),
    // so a fold can cite it and `history` can fetch the original.
    const pushedFrom = out.length;
    switch (r.t) {
      case 'user':
        if (r.midTurn === true && notDelivered.has(r.at)) break;
        saidThisTurn.clear();
        // The ids ride through as a marker; the bytes are attached by the
        // caller, which can await. Making this function async to read files
        // would change every caller for the sake of one record type.
        out.push({
          role: 'user',
          content: r.text,
          human: true,
          ...(r.images !== undefined && r.images.length > 0
            ? { imageIds: r.images.map((i) => i.id) }
            : {}),
        });
        break;
      case 'flush':
        // A turn's start whose messages are already above (midTurn records):
        // nothing to replay, but what was said before is another turn's.
        saidThisTurn.clear();
        break;
      case 'assistant':
        if (r.text !== '') {
          out.push({ role: 'assistant', content: r.text });
          saidThisTurn.add(r.text.trim());
        }
        break;
      case 'tool': {
        if (!structural(r)) {
          /**
           * A past call, described to a model that cannot receive it structured.
           *
           * Written as a NOTE ABOUT the conversation rather than as something
           * the assistant said, and the difference is not cosmetic. Measured
           * 2026-09-22 on the owner's screen: the old form put
           * `[called plan with {...}]` into the history as an assistant turn,
           * Gemini read it as its own previous words, and answered by REPEATING
           * it verbatim. The owner saw the same block twice and, when he asked
           * whether the work was finished, got the plan recited back instead of
           * an answer.
           *
           * Marked as a record, addressed to the model, and explicitly not
           * something to reproduce. It still crosses vendors -- which is the
           * whole reason prose exists here -- but it can no longer be mistaken
           * for a line worth saying again.
           */
          const args = JSON.stringify(r.input).slice(0, 500);
          out.push({
            role: 'user',
            content:
              `(log, not part of the conversation) Earlier in this session, ${r.provider} used the tool ` +
              `"${r.name}" with ${args}. This is a record of what happened, for your context only: ` +
              `do not repeat it, quote it, or treat it as something you said.`,
          });
          break;
        }
        out.push({
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: r.callId as string,
              name: r.name,
              // A copy: the record is the store's cached one, shared by every
              // load until the file changes (see `readRecords`), and a provider
              // adjusting a call's input in place would change the log's copy
              // for every later caller -- silently.
              input: structuredClone(r.input ?? {}) as Record<string, unknown>,
              ...(r.signature !== undefined ? { signature: r.signature } : {}),
            },
          ],
        });
        break;
      }
      case 'result': {
        // Paired only when its call was also replayed structured -- otherwise a
        // tool_result arrives answering a tool_use that is not there.
        const call = r.callId === undefined
          ? undefined
          : snap.records.find((x) => x.t === 'tool' && x.callId === r.callId);
        const toolImageIds = Array.isArray(r.toolImageIds) ? r.toolImageIds : undefined;
        const images = toolImageIds === undefined ? {} : {
          toolImageIds,
          ...(r.toolImagesMissing === undefined ? {} : { toolImagesMissing: r.toolImagesMissing }),
        };
        const replayed = r.detail.replace(
          /\[image returned below\]/g,
          toolImageIds === undefined
            ? '[an image was returned here when this ran; it is not available in resumed context]'
            : '[tool image]',
        );
        if (call !== undefined && structural(call)) {
          out.push({ role: 'tool', content: forModel(call.t === 'tool' ? call.name : '', replayed), toolCallId: r.callId as string, ...images });
          break;
        }
        out.push({ role: 'user', content: `[tool ${r.ok ? 'result' : 'error'}] ${replayed.slice(0, 2000)}`, ...images });
        break;
      }
      case 'outcome':
        /**
         * The turn's result -- unless the log already holds these words.
         *
         * A model answering in prose has its text stored as an `assistant`
         * record as it streams, and the SAME text arrives here as the report.
         * Replaying both gave the model its own answer twice in a row, which is
         * how a session teaches a model to repeat itself. Measured 2026-09-22:
         * the owner asked whether the work was done and was handed the previous
         * answer back.
         *
         * An empty report is skipped for the same reason a duplicate is: an
         * empty assistant turn is noise at best and a parse error at worst.
         */
        // The supervisor's escalation is not the worker's words: replayed as
        // an assistant turn, the next model would read "the supervisor still
        // does not accept this" as something it said itself.
        if (r.provider === 'supervisor') {
          out.push({ role: 'user', content: `[supervisor] ${r.report.slice(0, 3000)}` });
          break;
        }
        if (r.report !== '' && r.reportWasStreamed !== true && !saidThisTurn.has(r.report.trim())) {
          // The evidence rides along for the model: the next turn may be
          // "which ids were those?", and the page is not in its context.
          const proof = typeof r.evidence === 'string' && r.evidence.trim() !== '' ? `\n\n[evidence, shown on the session page]\n${r.evidence}` : '';
          // The plan rides along too: it is part of the answer, kept apart
          // only so its page can show it alone (plan-doc.ts withPlan).
          const plan = typeof r.plan === 'string' && r.plan.trim() !== '' ? `\n\n${r.plan}` : '';
          out.push({ role: 'assistant', content: `${r.report}${plan}${proof}` });
        } else if (typeof r.plan === 'string' && r.plan.trim() !== '') {
          // The report is already in the log as prose; the plan never was.
          out.push({ role: 'assistant', content: r.plan });
        }
        break;
      // A rewind that kept one side: the model is told which, or it would trust files or turns that are gone.
      case 'rewind':
        if (r.mode === 'files') {
          const parts = [
            r.restored.length > 0 ? `restored to their state before ${r.toAt}: ${r.restored.join(', ')}` : '',
            r.removed.length > 0 ? `removed (created at or after ${r.toAt}): ${r.removed.join(', ')}` : '',
          ].filter((s) => s !== '').join('; ');
          out.push({ role: 'user', content: `(log, not part of the conversation) The owner rewound files on disk to before the message at ${r.toAt} while keeping this conversation (${parts || 'no tracked files changed'}). Earlier tool calls above that wrote or edited those files are no longer on disk; re-read a file before editing it.` });
        } else if (r.mode === 'conversation') {
          out.push({ role: 'user', content: `(log, not part of the conversation) The owner rewound the conversation to before ${r.toAt} while keeping the files on disk as they were. The working tree may already contain edits from the removed turns; read before assuming.` });
        }
        break;
      // The side question's isolation is this line: no worker ever sees it.
      case 'aside':
      // Nor what was spoken in voice mode: a worker reads it only when it asks (history-tool.ts).
      case 'voice':
      default:
        break;
    }
    const no = snap.recordNos?.[i] ?? i;
    for (let k = pushedFrom; k < out.length; k++) out[k] = { ...(out[k] as Message), rec: no };
  }
  return keepPairsAdjacent(out);
}

/**
 * Every structured call is followed IMMEDIATELY by its result.
 *
 * Record order is not message order. The daemon files its own notes -- a
 * `stop-check`, a `toolset` line -- as `tool` records with no callId, and one
 * can land between a call and its result. Replayed in place, that note sat
 * between the assistant's tool_calls and the matching tool message, and the
 * OpenAI dialect rejects that outright ("an assistant message with
 * 'tool_calls' must be followed by tool messages responding to each
 * 'tool_call_id'"). The records never change, so every later turn rebuilt the
 * same history and failed the same way. Measured 2026-09-30 on session
 * 308dfd16: every message the owner sent came back "kimi is unavailable".
 *
 * Whatever sits between a call and its result is moved to just after the
 * result -- kept, never dropped. `toMessages` only replays a call structured
 * when its result exists, so every call's results are found.
 */
function keepPairsAdjacent(msgs: readonly Message[]): Message[] {
  const out: Message[] = [];
  const queue = [...msgs];
  while (queue.length > 0) {
    const m = queue.shift() as Message;
    out.push(m);
    if (m.role !== 'assistant' || m.toolCalls === undefined || m.toolCalls.length === 0) continue;
    const open = new Set(m.toolCalls.map((c) => c.id));
    const between: Message[] = [];
    while (open.size > 0 && queue.length > 0) {
      const n = queue.shift() as Message;
      if (n.role === 'tool' && n.toolCallId !== undefined && open.has(n.toolCallId)) {
        open.delete(n.toolCallId);
        out.push(n);
      } else {
        between.push(n);
      }
    }
    queue.unshift(...between);
  }
  return out;
}
