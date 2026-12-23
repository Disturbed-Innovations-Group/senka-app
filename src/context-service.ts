/** The HTTP thread's context boundary. No loader is imported at runtime here. */
import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';
import { WorkerRpc, LateError } from './worker-rpc.ts';
import type { ResultSchema } from './playbook-result.ts';
import { PREP_DEADLINE_MS } from './deadline.ts';
import { roomOf, roomRules } from './copilot-room.ts';
import type { KnowledgePaths, ContextPack } from './knowledge.ts';
import type { SkillIndexPaths, SkillIndex } from './skills.ts';
import type { KnowledgeExcerpt } from './project-knowledge.ts';
import type { RecallSources } from './owner-tools.ts';

export interface ContextOptions {
  readonly stateRoot: string;
  readonly knowledge?: KnowledgePaths;
  readonly skills?: Omit<SkillIndexPaths, 'repoRoot'>;
  readonly claudeProjectsDir?: string;
  /**
   * The Copilot bridge's product name, for the memory folder of a Copilot
   * session: `<claudeProjectsDir>/<product>-copilot/memory` (copilot-work.ts,
   * plan item 1.4). Absent: no bridge is configured; such a session, if any,
   * reads `copilot`.
   */
  readonly copilotProduct?: string;
  /**
   * Where a Stvorio room turn reads its room skills, lowest precedence first
   * (copilot-room.ts roomSkillDirs). Absent: the kit shipped with this Senka.
   */
  readonly roomSkillDirs?: readonly string[];
  readonly vault: string | null;
  /** Default location, probed in the worker only when no explicit path was configured. */
  readonly vaultDefault?: string;
  readonly vaultOff: { path: string; why: string };
}

export interface ContextInput {
  readonly options: ContextOptions;
  readonly snap: {
    readonly id: string;
    readonly workDir: string;
    readonly movedTo?: { readonly dir: string };
    readonly playbookId?: string;
    readonly playbookPath?: string;
    readonly playbookBrief?: string;
    readonly playbookSkills?: readonly string[];
    readonly playbookMemories?: readonly string[];
    readonly playbookParams?: Readonly<Record<string, string>>;
    readonly playbookResult?: ResultSchema;
  };
  readonly text: string;
  readonly system: string;
  readonly firstTurn: boolean;
  readonly projectKnowledge?: boolean;
  /**
   * Set by the daemon for a Copilot turn (send's `kind: 'copilot'`): the turn
   * runs in the Stvorio room and is built from the room alone, never from the
   * folder it happens to sit in. `generator` picks the room skill it always
   * loads, `models` the family skills needed for this workflow. Image and video
   * carry one active model; multi-model workflows (3D and storyboard) carry
   * every offered family they may choose in the turn.
   */
  readonly copilot?: { readonly generator?: string; readonly model?: string; readonly models?: readonly string[] };
}

export interface ContextResult {
  readonly system: string;
  readonly context: ContextPack | null;
  readonly skillIndex: SkillIndex | null;
  readonly recallSet?: Omit<RecallSources, 'repoMap'>;
  readonly repoMapRoot?: string;
  readonly skillError?: string;
  readonly projectExcerpts?: readonly KnowledgeExcerpt[];
  readonly projectKnowledgeWarning?: string;
}

// Knowledge + top/rules + skill index, and the three existing courtesy waits.
// The sum is an OUTER bound (including queue time), not six unbounded races.
export const CONTEXT_DEADLINE_MS = 4 * PREP_DEADLINE_MS.projectRules +
  PREP_DEADLINE_MS.vault + PREP_DEADLINE_MS.scope + PREP_DEADLINE_MS.playbook;

/**
 * The bound when this checkout has NO earlier context to fall back on. A turn
 * with no rules at all -- no PROD refs, no deploy command, no "never touch
 * production" -- is worse than a slow turn, so the first one waits longer. The
 * in-process code it replaced had no bound on the knowledge load at all.
 */
export const CONTEXT_COLD_DEADLINE_MS = 180_000;

/** Sessions whose last full build is kept; each holds its prompt and recall catalogue. */
const LAST_GOOD_KEPT = 64;

/**
 * Whose earlier context a late turn may reuse: the SAME session in the same
 * checkout. Per checkout alone, a second session in that repository would get
 * the first one's Playbook brief and pins.
 */
function contextKey(snap: ContextInput['snap']): string {
  const r = resolve(snap.movedTo?.dir ?? snap.workDir);
  return `${snap.id}|${process.platform === 'win32' ? r.toLowerCase() : r}`;
}

export class ContextService {
  private readonly rpc: WorkerRpc;
  /**
   * The last context built IN FULL per checkout, for a turn whose own build is
   * late. Its rules are the point: they carry the production refs and the one
   * deploy command, and the fallback without them sends a worker out blind.
   */
  private readonly lastGood = new Map<string, { result: ContextResult; at: number }>();
  private memoryRevision = 0;
  /** A session's build that outlived its turn: settles true with a result, false without. */
  private readonly stillBuilding = new Map<string, Promise<boolean>>();

  constructor(options: { maxQueue?: number; maxConcurrent?: number; testLoaderStallMs?: number } = {}) {
    this.rpc = new WorkerRpc(
      () => new Worker(new URL('./context-worker.ts', import.meta.url), {
        // Only fixture tests set this. It is never a turn/request field.
        ...(options.testLoaderStallMs === undefined ? {} : { workerData: { testLoaderStallMs: options.testLoaderStallMs } }),
      }),
      {
        name: 'context-worker',
        ...(options.maxQueue === undefined ? {} : { maxQueue: options.maxQueue }),
        ...(options.maxConcurrent === undefined ? {} : { maxConcurrent: options.maxConcurrent }),
      },
    );
  }

  repoMap(root: string, query: string): Promise<string> {
    return this.rpc.request<string>({ repoMap: { root, query } }, Date.now() + 30_000);
  }

  async prepare(input: ContextInput, deadline?: number): Promise<ContextResult> {
    // Nothing to load, nothing to move off the loop: with no knowledge and no
    // skills the engine returns the base prompt untouched (no rules, no scope
    // check -- all hang off the knowledge set). Starting a worker
    // for that cost 51 of the 54 daemon test files a cold start each, enough
    // CPU to push two timing tests over their limits.
    // A Stvorio room turn always has something to load: the room's rules and
    // the kit's skills, whether or not this Senka has a knowledge folder.
    // A Playbook session still has its live brief to read (PLAN-playbooks §3).
    if (input.copilot === undefined && input.projectKnowledge !== true && input.options.knowledge === undefined && input.options.skills === undefined && input.snap.playbookId === undefined) {
      return { system: input.system, context: null, skillIndex: null };
    }
    const key = contextKey(input.snap);
    const revision = this.memoryRevision;
    const until = deadline ?? Date.now() + (this.lastGood.has(key) ? CONTEXT_DEADLINE_MS : CONTEXT_COLD_DEADLINE_MS);

    // This session's build from an earlier turn is still running: wait for IT,
    // up to this turn's deadline, instead of starting a second one. Under load
    // every late turn would otherwise add a build, and duplicates would fill
    // the worker's slots for every session.
    const running = this.stillBuilding.get(key);
    if (running !== undefined) {
      const arrived = await within(running, until);
      const kept = this.lastGood.get(key);
      if (arrived && kept !== undefined) {
        return withEarlierContext(kept.result, kept.at, 'the build started for an earlier message finished only now', input.firstTurn);
      }
      return this.fallback(input, key, new Error('context-worker: deadline expired (machine busy); an earlier build of this session is still running'));
    }

    // A build that finishes after this turn gave up still becomes the next
    // turn's fallback, up to the cold bound -- otherwise a checkout always a
    // little slower than the deadline would have RULES NOT LOADED forever.
    const lateUntil = Date.now() + CONTEXT_COLD_DEADLINE_MS;
    let ended!: (built: boolean) => void;
    const done = new Promise<boolean>((r) => (ended = r));
    const late = {
      until: lateUntil,
      onLate: (v: unknown) => {
        if (revision === this.memoryRevision) this.remember(key, v as ContextResult, input.firstTurn);
        ended(revision === this.memoryRevision);
      },
      onGiveUp: () => ended(false),
    };
    try {
      const result = await this.rpc.request<ContextResult>(input, until, late);
      if (revision !== this.memoryRevision) return this.fallback(input, key, new Error('memory changed while context was prepared'));
      this.remember(key, result, input.firstTurn);
      return result;
    } catch (e) {
      if (e instanceof LateError && revision === this.memoryRevision) {
        this.stillBuilding.set(key, done);
        void done.then(() => { if (this.stillBuilding.get(key) === done) this.stillBuilding.delete(key); });
      }
      return this.fallback(input, key, e);
    }
  }

  /** This session's earlier context if it has one, said to be one; otherwise the base prompt, said to be ruleless. */
  private fallback(input: ContextInput, key: string, e: unknown): ContextResult {
    const earlier = this.lastGood.get(key);
    if (earlier !== undefined) {
      // Logged as well as warned: an engine that throws on EVERY turn would
      // otherwise look like a slow machine, with an ever older context.
      console.error(`context: session ${input.snap.id} uses its context from ${Math.round((Date.now() - earlier.at) / 1000)} s ago -- ${String(e)}`);
      return withEarlierContext(earlier.result, earlier.at, String(e), input.firstTurn);
    }
    if (input.copilot !== undefined) {
      // The room's fallback is the room's rules, never the coding session's
      // notices (scope, Playbook): those are about a repository this turn has none of.
      const warning = `ROOM SKILLS NOT LOADED: ${String(e)}; the turn runs on the brief alone`;
      console.error(warning);
      const room = roomOf(input.options.copilotProduct);
      const system = `${input.system}\n\n# ${room.product} room\n\n${roomRules(room)}\n\n${warning}`;
      return { system, context: { system, bytes: Buffer.byteLength(system), loadedSkills: [], loadedMemories: [], warnings: [warning] }, skillIndex: null };
    }
    // An unresponsive worker cannot build a new pack from its cached rules.
    // Never load files on HTTP.
    const warning = `RULES NOT LOADED: ${String(e)}; context could not be prepared this turn`;
    console.error(warning);
    let system = `${input.system}\n\n${warning}`;
    const snap = input.snap;
    if (snap.playbookId !== undefined && snap.playbookPath !== undefined) {
      system += `\n\n# Playbook: ${snap.playbookPath}\n\n${snap.playbookBrief ?? ''}\n` +
        'The Playbook was not re-read in time (the machine is busy); this brief is the copy from when the session opened. ' +
        'Pinned skills and memories and the list of other repositories could not be loaded this turn.';
    }
    if (input.firstTurn) system += '\n\nSESSION SCOPE NOT MEASURED: context worker did not answer. Other sessions may have uncommitted files here; run `git status --short` before changing anything.';
    return {
      system,
      context: { system, bytes: Buffer.byteLength(system), loadedSkills: [], loadedMemories: [], warnings: [warning] },
      skillIndex: null,
      ...(input.options.skills === undefined ? {} : { skillError: `skills: the index could not be built, so the skill tool is off this turn -- ${String(e)}` }),
    };
  }

  /** Keep a full build as this session's fallback. Only a pack with no rules skipped counts. */
  private remember(key: string, result: ContextResult, firstTurn: boolean): void {
    if (result.context === null || result.context.warnings.some((w) => /RULES NOT LOADED/.test(w))) return;
    // A first turn's prompt ends with its "# Session start" notice; replayed on
    // a later turn it would tell the model the session just began. The pack's
    // own `system` is the prompt before that notice was added.
    // Project files are turn-specific and may have been removed since this build.
    const { projectExcerpts: _excerpts, projectKnowledgeWarning: _warning, ...cacheable } = result;
    const kept = firstTurn ? { ...cacheable, system: result.context.system } : cacheable;
    // Newest last, so the oldest session falls out first.
    this.lastGood.delete(key);
    this.lastGood.set(key, { result: kept, at: Date.now() });
    for (const old of this.lastGood.keys()) {
      if (this.lastGood.size <= LAST_GOOD_KEPT) break;
      this.lastGood.delete(old);
    }
  }

  invalidate(memoryDir?: string): void {
    if (memoryDir === undefined) {
      // Settings writes can change what every pending context is allowed to recall.
      this.memoryRevision++;
      this.lastGood.clear();
      this.stillBuilding.clear();
    }
    this.rpc.notify({ memoryDir });
  }
  close(): Promise<void> { return this.rpc.close(); }
}

/** `p`'s value if it settles by `until`, else undefined. */
async function within<T>(p: Promise<T>, until: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), Math.max(0, until - Date.now()))))]);
  } finally { clearTimeout(timer); }
}

/**
 * An earlier turn's context, said to be one. It carries the rules as they were
 * read then and the skills picked for THAT message; the warning names both, and
 * matches PANEL_WARNING (daemon.ts) so the owner sees it, not only the model.
 */
function withEarlierContext(result: ContextResult, at: number, reason: string, firstTurn: boolean): ContextResult {
  const ageS = Math.max(0, Math.round((Date.now() - at) / 1000));
  const warning =
    `RULES NOT LOADED fresh: ${reason}; this turn uses the context built ${ageS} s ago ` +
    '(rules as read then, skills picked for an earlier message)';
  let system = `${warning}\n\n${result.system}`;
  if (firstTurn) system += '\n\nSESSION SCOPE NOT MEASURED: context worker did not answer. Other sessions may have uncommitted files here; run `git status --short` before changing anything.';
  // The earlier turn's skill error was already said on the panel then.
  const { skillError: _said, ...rest } = result;
  return {
    ...rest,
    system,
    context: result.context === null ? null : { ...result.context, system, warnings: [warning, ...result.context.warnings] },
  };
}
