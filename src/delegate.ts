/**
 * A worker asking another worker to do part of the job.
 *
 * Until now a model that met a sub-task had to do all of it itself: read forty
 * files to answer one question, and carry every byte of them in its context for
 * the rest of the turn. Fan-out exists, but it is driven from the UI -- a human
 * decides to split the work. This is the model deciding, mid-turn.
 *
 * The delegate is a SEPARATE agent loop with its own context, and only its
 * report comes back. That is the whole value: forty files are read, and the
 * caller receives four sentences.
 *
 * Four rules, each one a way this becomes dangerous rather than useful:
 *
 *   1. A delegate CANNOT delegate. One level, enforced here rather than asked
 *      for in a prompt. Without it a model that likes delegating produces a
 *      tree that bills exponentially and finishes never.
 *
 *   2. A delegate inherits the caller's policy context exactly -- same
 *      worktree, same scope, same approvals, same review setting. It is not a
 *      way to get a fresh, laxer sandbox.
 *
 *   3. A delegate never gets `submit_merge`, and never runs the proof gate. It
 *      answers a question; finishing the job stays with the caller, who is the
 *      one who will claim it is done.
 *
 *   4. A delegate that fails returns its failure as text. The caller's turn
 *      does not die because a sub-task did -- it gets told, and decides.
 */

import { runAgentLoop, type LoopEvent, type LoopOptions } from './agent-loop.ts';
import { TOOLS, type ToolDefinition } from './tools.ts';
import { RECALL_TOOL } from './owner-tools.ts';
import { WEB_SEARCH_TOOL, RESEARCH_TOOL } from './research.ts';
import { skillTool, SKILL_TOOL_NAME, type SkillEntry } from './skills.ts';
import { ProviderFailure, takeSpent, type Provider } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import type { McpRegistry } from './mcp.ts';
import { catalogue, type Agent } from './agents.ts';

export interface DelegateOptions {
  /** Who runs the sub-task. Chosen by the daemon, never named by the model. */
  readonly provider: Provider;
  /** The caller's context, unchanged. */
  readonly ctx: PolicyContext;
  readonly system: string;
  readonly task: string;
  readonly mcp?: McpRegistry;
  /** Kept small on purpose: a sub-task that needs 40 steps is not a sub-task. */
  readonly maxSteps?: number;
  readonly onEvent?: (e: LoopEvent) => void;
  /** Paths the sub-task's own calls changed, passed up so the caller's turn owns them. */
  readonly onTouched?: LoopOptions['onTouched'];
  readonly shouldStop?: () => boolean;
  /**
   * Let this delegate write FILES, and nothing else beyond reading.
   *
   * For internal tasks the daemon itself starts, where the whole point is to
   * produce a file: summarising a finished turn into a memory, for instance.
   *
   * It does NOT grant `bash`. The first version of this flag gave a delegate
   * every tool except `delegate` and `submit_merge`, which included arbitrary
   * shell -- a much larger grant than the one sentence of intent behind it.
   * The task is "write a markdown file"; a shell is not needed for that, and
   * every capability handed over here is one nobody asked for by name.
   */
  readonly allowWrite?: boolean;
  /**
   * `allowWrite` plus `edit`, still no shell, and told to CHANGE files rather
   * than answer a question. For the merge queue's fixer (merge-resolver.ts):
   * with `write` alone a fix in a 10,000-line file means re-emitting all of it,
   * and it changed nothing instead (jobs 0c24d2b7, 56cf3b95, 2026-11-18).
   */
  readonly allowEdit?: boolean;
  /**
   * The named agent doing this sub-task, when one was chosen.
   *
   * Its instructions are appended to the delegate rules (never before them),
   * and its tool list INTERSECTS what the caller allows rather than replacing
   * it. An agent is a job description, not a permission.
   */
  readonly agent?: Agent;
  /**
   * Memories and skills the delegate may `recall`. Reading them is no more
   * authority than reading a file, so a sub-task gets what its caller has.
   */
  readonly recall?: LoopOptions['recall'];
  /**
   * Web search and research (research.ts), passed through when the caller has
   * it: reading the public web is no more authority than reading a file, so a
   * sub-task gets what its caller has -- same rule as `recall` just above.
   */
  readonly webResearch?: LoopOptions['webResearch'];
  /**
   * The skill index the delegate may read with `skill` (skills.ts). Same rule
   * as `recall`: reading a procedure is no more authority than reading a file.
   * There is deliberately no equivalent for `create_skill` -- a sub-task has no
   * standing to change the owner's global setup, and this type has no field to
   * carry it.
   */
  readonly skills?: readonly SkillEntry[];
  /**
   * `read` (the default): the read-only sub-task above, unchanged.
   *
   * `write`: a WRITE delegate (write-delegate.ts). The caller has already put
   * it in its own git worktree -- `ctx.workDir` IS that worktree, so the write
   * fence is that folder and nothing else -- and it gets write, edit, bash and
   * plan on top of the read set. Still never `delegate`, `submit_merge` or
   * `ask_owner`: those are not in the allow-list, and the sub-loop is run
   * without the callbacks that would offer them.
   */
  readonly mode?: 'read' | 'write';
}

export interface DelegateResult {
  readonly report: string;
  readonly steps: number;
  /** False when the sub-task itself failed (write delegates say so explicitly). */
  readonly ok?: boolean;
  readonly startupModelRefused?: true;
  readonly authFailed?: boolean;
  readonly usage?: { inputTokens: number; outputTokens: number; cachedTokens: number; model: string };
}

/** Sub-tasks are for gathering and checking, so the writing tools are withheld. */
const READ_ONLY = new Set(['read', 'read_many', 'list', 'grep', 'glob', 'fetch', 'view_media', 'recall', 'web_search', 'research', SKILL_TOOL_NAME, 'done']);

/**
 * With `allowWrite`: the same set plus `write`. An ALLOW-list, not a deny-list.
 *
 * A deny-list was what the first version used ("everything except delegate and
 * submit_merge"), and it grants every tool added afterwards by default --
 * silently, to a sub-agent nobody is watching. Listing what is permitted means
 * a new tool has to be argued for rather than inherited.
 */
const READ_AND_WRITE = new Set([...READ_ONLY, 'write']);

/** With `allowEdit`: the same plus `edit`, a narrower write. Still no `bash`. */
const READ_WRITE_EDIT = new Set([...READ_AND_WRITE, 'edit']);

const EDIT_DELEGATE_SYSTEM = [
  'You are changing files in this folder for another worker. Make the change the task asks for:',
  '`edit` replaces an exact part of a file, `write` replaces a whole one. You have no shell; the checks are run for you afterwards.',
  'Then call done saying which files you changed and why.',
].join(' ');

/**
 * A write delegate's allow-list. Named, like the two above: a tool added to
 * TOOLS later is not inherited. `bash` is here because the delegate works in a
 * worktree of its own, under the normal shell policy (merges, broad staging and
 * destruction refused or asked exactly as for the caller).
 */
export const WRITE_DELEGATE_TOOLS: ReadonlySet<string> = new Set([...READ_ONLY, 'write', 'edit', 'bash', 'plan']);

/** What a write delegate is told, beyond the task. */
const WRITE_DELEGATE_SYSTEM = [
  'You are doing ONE focused piece of work for another worker, in a git worktree and branch of your own.',
  'Change only what the task asks for, inside this folder. Run whatever check the task needs.',
  'You may commit with git, naming the files; whatever you leave uncommitted is committed for you, by name, after you finish -- unless the repository proof fails.',
  'Then call done with what you changed and how you checked it: files, and the result of the check.',
].join(' ');

/**
 * What the delegate is told, beyond the task itself.
 *
 * It is explicitly NOT told it is inside a delegation, beyond what it needs:
 * a model that knows it is a sub-agent sometimes reports on its own situation
 * rather than on the question.
 */
const DELEGATE_SYSTEM = [
  'You are answering ONE focused question for another worker, not running the whole job.',
  'Gather what you need, then call done with the ANSWER -- not a description of how you looked.',
  'Be specific: name files, line numbers and exact values. Whoever reads your report cannot see what you saw.',
  'If the answer is that something does not exist, say that plainly rather than guessing at what was meant.',
].join(' ');

/**
 * The delegate tool, with the available named agents listed inside it.
 *
 * Built per turn rather than fixed, because the catalogue is what lets a model
 * CHOOSE one: an agent nobody can read about is an agent nobody calls, and a
 * bare list of names would not say what each is for.
 *
 * Only names and one-line descriptions go in. Instructions are often thousands
 * of words, and sending all of them to advertise agents that will not be used
 * is the waste the tool-list filtering already measured at ~24,000 tokens per
 * call.
 */
export function delegateTool(agents: readonly Agent[], opts: { readonly write?: boolean; readonly box?: string; readonly boxClis?: readonly string[] } = {}): ToolDefinition {
  const list = catalogue(agents);
  const write = opts.write === true;
  // Offered only with write: a box delegate is a write delegate with another executor.
  const box = write && opts.box !== undefined ? opts.box : undefined;
  // A choice of CLI only when there is one to make; its values are exactly what is available.
  const clis = box !== undefined && opts.boxClis !== undefined && opts.boxClis.length > 1 ? [...opts.boxClis] : null;

  return {
    name: 'delegate',
    description:
      (write
        ? 'Hand one focused sub-task to another worker. mode "read" (the default): a read-only question, answered with a short report. ' +
          'mode "write": the worker CHANGES code in its own git worktree and branch, started from your current HEAD, and you get back ' +
          '{branch, worktree, commits, diffstat, report, proof}; bring its commits into your branch with `adopt`. ' +
          'Several delegate calls in ONE step run in parallel -- split independent pieces of work that way. ' +
          'A delegate cannot delegate further, cannot merge, and cannot ask the owner.' +
          (box !== undefined
            ? ' WHERE a write delegate runs is decided for you: by default in the box -- ' +
              `${box} with ALL of its own native tools, in an isolated container with a clean copy of the code and the ` +
              "repository's node_modules (read-only), reaching nothing but its vendor API. Declare in `needs` anything " +
              'the job needs from OUTSIDE that container (mcp, db, browser, merge, deploy, migration); a job with needs runs on ' +
              'this machine instead. Either way its commits come back to the delegate branch and are adopted the same way.'
            : '')
        : 'Hand one focused, read-only sub-task to another worker and get back a short report. ' +
          'Use it when answering something would mean reading many files you do not otherwise need. ' +
          'The delegate cannot write, cannot delegate further, and only its report comes back to you.') +
      (list === ''
        ? ''
        : '\n\nNamed agents, each with its own instructions and preferred model. Pass one in `agent` ' +
          'when the job matches what it is for; leave it out for a general question:\n' +
          list),
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description:
            'The question, stated so someone with no other context can answer it. Name the directory or files to look in.',
        },
        ...(write
          ? {
              mode: {
                type: 'string',
                enum: ['read', 'write'],
                description: '"read" (default) answers a question; "write" changes code in its own worktree and branch.',
              },
            }
          : {}),
        ...(box !== undefined
          ? {
              needs: {
                type: 'array',
                items: { type: 'string', enum: [...WRITE_NEEDS] },
                description:
                  'For mode "write": what the job needs from outside an isolated container. Empty or absent: it runs in the box. ' +
                  'mcp = any MCP tool, db = a database, browser = a browser, merge/deploy/migration = those actions.',
              },
              host_reason: {
                type: 'string',
                description: 'For mode "write": run it on this machine even with no needs, and why (logged). Rarely needed.',
              },
              ...(clis !== null
                ? {
                    box_cli: {
                      type: 'string',
                      enum: clis,
                      description:
                        `For a job that runs in the box: which CLI does it. Default ${clis[0]}. ` +
                        '"codex" is Codex on the owner\'s ChatGPT subscription; "claude" is Claude Code. Both get the same MCP tools the owner opened for the box.',
                    },
                  }
                : {}),
            }
          : {}),
        // Offered only when there is something to choose from. An `enum` with
        // no members is a parameter a model cannot satisfy, and some vendors
        // reject the schema outright.
        tier: {
          type: 'string',
          enum: ['standard', 'strong'],
          description:
            'Model strength for this sub-task. "standard" runs it on the vendor\'s cheaper standard model (e.g. Sonnet) -- use it for plain lookups, searches and mechanical work to save tokens. Default "strong": Senka picks by the task\'s wording.',
        },
        ...(agents.length > 0
          ? {
              agent: {
                type: 'string',
                enum: agents.map((a) => a.name),
                description: 'Which named agent should do it. Omit for a general-purpose worker.',
              },
            }
          : {}),
      },
      required: ['task'],
    },
  };
}

/** What a write job may need from outside the box. Any of them keeps it on this machine. */
export const WRITE_NEEDS = ['mcp', 'db', 'browser', 'merge', 'deploy', 'migration'] as const;
export type WriteNeed = (typeof WRITE_NEEDS)[number];

/**
 * Where a write delegate runs -- decided HERE, in code, not by the model.
 *
 * The model declares what the job needs; this decides. With the box offered,
 * a job with no needs goes into the box; one that needs anything outside it
 * (MCP, a database, a browser, merge, deploy, a migration) stays on this
 * machine. The model may keep a job on the host with a stated reason, never
 * push one into the box: `mode: "box"` from an older prompt is read as plain
 * "write" and routed by the same rule. With the box off nothing changes.
 *
 * `note` is what gets logged and put in front of the report, so a job that
 * ran somewhere unexpected can be traced to the declaration that sent it.
 */
export function routeWrite(o: {
  readonly boxOffered: boolean;
  readonly needs?: unknown;
  readonly hostReason?: unknown;
}): { readonly ok: true; readonly mode: 'write' | 'box'; readonly note: string | null } | { readonly ok: false; readonly error: string } {
  if (!o.boxOffered) return { ok: true, mode: 'write', note: null };
  let needs: WriteNeed[] = [];
  if (o.needs !== undefined && o.needs !== null) {
    if (!Array.isArray(o.needs)) return { ok: false, error: `needs must be a list of: ${WRITE_NEEDS.join(', ')}` };
    const bad = o.needs.filter((n) => !(WRITE_NEEDS as readonly unknown[]).includes(n));
    if (bad.length > 0) return { ok: false, error: `unknown need(s) ${bad.map((b) => JSON.stringify(b)).join(', ')}; use: ${WRITE_NEEDS.join(', ')}` };
    needs = [...new Set(o.needs as WriteNeed[])];
  }
  if (needs.length > 0) return { ok: true, mode: 'write', note: `ran on this machine: it needs ${needs.join(', ')}` };
  const reason = typeof o.hostReason === 'string' ? o.hostReason.trim() : '';
  if (reason !== '') return { ok: true, mode: 'write', note: `ran on this machine: ${reason.slice(0, 200)}` };
  return { ok: true, mode: 'box', note: 'ran in the box' };
}

/** The plain form, for callers with no agents configured. */
export const DELEGATE_TOOL: ToolDefinition = delegateTool([]);

export async function delegate(opts: DelegateOptions): Promise<DelegateResult> {
  // Read-only, and WITHOUT the delegate tool: one level, enforced by the tool
  // list rather than by asking the model nicely.
  const writer = opts.mode === 'write';
  const base = writer ? WRITE_DELEGATE_TOOLS : opts.allowEdit === true ? READ_WRITE_EDIT : opts.allowWrite === true ? READ_AND_WRITE : READ_ONLY;
  const rules = writer ? WRITE_DELEGATE_SYSTEM : opts.allowEdit === true ? EDIT_DELEGATE_SYSTEM : DELEGATE_SYSTEM;

  // A named agent's tool list INTERSECTS this, never replaces it. Otherwise a
  // markdown file could hand a sub-task a shell by naming one, which is the
  // mistake `allowWrite` was found to have made: a sentence of intent quietly
  // granting more than it said.
  const narrowed =
    opts.agent?.tools === undefined
      ? base
      : new Set([...base].filter((t) => opts.agent?.tools?.has(t) === true));

  // An intersection can come out empty -- an agent asking only for `write`
  // while the caller allows read-only. A worker with no tools cannot even
  // call `done`, so it runs to its step limit and reports as exhausted, which
  // reads as a broken agent rather than as two lists that did not overlap.
  // Falling back to the caller's set is the narrower failure: the agent runs
  // with the permissions it would have had anyway, and nothing is granted
  // that was not already on offer.
  const allowed = narrowed.size === 0 ? base : narrowed;

  // `recall` and `skill` are answered by the loop rather than execute(), so
  // neither is in TOOLS; each is offered when the caller supplied something to
  // read.
  const tools = [
    ...TOOLS.filter((t) => allowed.has(t.name)),
    ...(opts.recall !== undefined && allowed.has(RECALL_TOOL.name) ? [RECALL_TOOL] : []),
    ...(opts.webResearch !== undefined && allowed.has(WEB_SEARCH_TOOL.name) ? [WEB_SEARCH_TOOL, RESEARCH_TOOL] : []),
    ...(opts.skills !== undefined && allowed.has(SKILL_TOOL_NAME) ? [skillTool(opts.skills, opts.task)] : []),
  ];

  // A provider shape that offers only the reduced set, whatever it is handed.
  // Filtering at the call site would leave the real list one refactor away from
  // reaching a delegate.
  let gotAnswer = false;
  const limited: Provider = {
    id: opts.provider.id,
    capabilities: opts.provider.capabilities,
    // Stop's signal passes through, or a delegate's model would think on.
    send: async (messages, _offered, system, signal) => {
      const answer = await opts.provider.send(messages, tools, system, signal);
      gotAnswer = true;
      return answer;
    },
  };

  try {
    const outcome = await runAgentLoop({
      provider: limited,
      ctx: opts.ctx,
      // A named agent's instructions come LAST, after the delegate rules.
      // They are the specific job; the rules above are what every sub-task is
      // bound by, and an agent file must not be able to talk its way out of
      // them by being read first.
      system:
        opts.agent === undefined
          ? `${opts.system}\n\n${rules}`
          : `${opts.system}\n\n${rules}\n\n--- You are acting as "${opts.agent.name}". ---\n\n${opts.agent.instructions}`,
      task: opts.task,
      // Writing takes more steps than answering; still bounded, since nobody
      // is watching a sub-loop step by step.
      maxSteps: opts.maxSteps ?? (writer ? 40 : 12),
      ...(opts.mcp !== undefined ? { mcp: opts.mcp } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
      ...(opts.onTouched !== undefined ? { onTouched: opts.onTouched } : {}),
      ...(opts.shouldStop !== undefined ? { shouldStop: opts.shouldStop } : {}),
      ...(opts.recall !== undefined && allowed.has(RECALL_TOOL.name) ? { recall: opts.recall } : {}),
      ...(opts.webResearch !== undefined && allowed.has(WEB_SEARCH_TOOL.name) ? { webResearch: opts.webResearch } : {}),
      ...(opts.skills !== undefined && allowed.has(SKILL_TOOL_NAME) ? { skills: opts.skills } : {}),
      // A sub-task's plan is its own business; being sent back to it is the
      // caller's job, not a second loop inside a twelve-step delegate.
      autoContinue: false,
    });

    // An exhausted delegate is reported AS exhausted. Handing its last words
    // back as if they were an answer is the silent failure this project exists
    // against, one level down where it is even easier to miss.
    const prefix =
      outcome.status === 'done'
        ? ''
        : `[the sub-task ended as "${outcome.status}" -- this may be incomplete] `;

    return {
      // A delegate asked for a plan hands it in apart from its report; the
      // caller reads both, as one answer.
      report: `${prefix}${outcome.plan !== undefined ? `${outcome.report}\n\n${outcome.plan}` : outcome.report}`,
      steps: outcome.steps,
      ...(outcome.status !== 'done' ? { ok: false } : {}),
      ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
    };
  } catch (e) {
    // Including a provider failure: the caller is told and carries on. Its turn
    // must not die because a sub-task's vendor was rate limited.
    const why = e instanceof ProviderFailure ? `${e.detail.kind}: ${e.message}` : (e as Error).message;
    // What it spent before failing still reaches the caller's ledger (TODO -316).
    const spent = takeSpent(e);
    const startupModelRefused = !gotAnswer && e instanceof ProviderFailure && e.detail.kind === 'fatal'
      && /invalid model|unknown model|no such model/i.test(e.message);
    return {
      report: `[the sub-task could not run: ${why}]`,
      steps: 0,
      ok: false,
      ...(startupModelRefused ? { startupModelRefused: true } : {}),
      ...(e instanceof ProviderFailure && e.detail.kind === 'auth' ? { authFailed: true } : {}),
      ...(spent !== undefined ? { usage: spent } : {}),
    };
  }
}
