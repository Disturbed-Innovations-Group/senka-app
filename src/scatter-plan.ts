/**
 * Scatter's planner: one instruction in, a list of independent tasks out.
 *
 * Scatter used to need the owner to type one task per line. Said as
 * "uradi to-do 20" it got ONE line, so one worker got the whole sentence and
 * the rest sat idle. The planner turns that sentence into the list first --
 * reading the owner's TODO list when the instruction points at it -- and the
 * pool in fanout.ts then works through every entry.
 *
 * The planner writes nothing. It runs in plan mode (the gate refuses every
 * effectful tool) and its `todo` tool can only LIST: a planner that could add
 * or close entries would change the very list it is reading from.
 *
 * Its answer must be a JSON array. Nothing is guessed from prose: a heading
 * like "Here are the tasks:" read as a task would cost a full agent run in a
 * worktree of its own, and the owner would see a branch for a sentence.
 */

import { runAgentLoop, type LoopEvent, type LoopOptions, type LoopOutcome } from './agent-loop.ts';
import type { Provider } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import type { Record_ } from './state.ts';
import { MAX_SPLIT_ITEMS } from './subsessions.ts';

/** More than this is refused, not trimmed: dropping tasks quietly is the bug scatter exists against. */
export const MAX_SCATTER_TASKS = 40;

export const PLAN_SYSTEM = [
  'You are splitting ONE instruction into independent tasks for parallel workers.',
  'Each task will be done by a DIFFERENT model, in its own git worktree of this repository,',
  'and that model sees ONLY its task text -- not the instruction, not the other tasks.',
  'So every task must be self-contained, written as a contract with three parts:',
  'CHANGE (what to do), FILES (the only files it may edit -- name them), CHECK (how to know it is done).',
  'Split along files and modules. Two tasks must NEVER edit the same file: their branches would',
  'conflict when merged. If the work cannot be split without that, return ONE task with the whole job.',
  'Do not split small work: a task under a few minutes costs more to plan, merge and prove than it saves.',
  '',
  'When the instruction is a short confirmation ("kreni", "da", "hoću", "go", "ok") or points back',
  '("uradi to", "sve to"), it means the work offered in the PREVIOUS ANSWER given with it -- plan that work.',
  '',
  'If the instruction refers to the owner\'s TODO list ("to-do", "todo", "TODO", "zadaci sa liste"),',
  'call the `todo` tool with op "list" and take the entries it means. A number in the instruction',
  '("to-do 20", "uradi 20") is how many entries to take; prefer entries whose REPO is this repository,',
  'and copy each entry\'s title, GDE and SLEDEĆI KORAK into its task so the worker has them.',
  'If there are fewer matching entries than asked, take all of them -- never invent one to reach the number.',
  '',
  'Do not write, edit or delete anything. Read only what you need to make the tasks precise.',
  'Finish with `done`. Its report must be ONLY a JSON array of strings, one string per task,',
  `at most ${MAX_SCATTER_TASKS}, with no prose before or after it.`,
].join('\n');

/** How every Subtasks list is written, whoever decided to split. */
const SUBTASK_CONTRACT = [
  'Each subtask is done by a DIFFERENT model, in its own git worktree branched from the main task\'s branch,',
  'and that model sees ONLY its subtask text. So every subtask must be self-contained, written as a contract:',
  'CHANGE (what to do), FILES (the only files it may edit -- name them), CHECK (how to know it is done).',
  'Two subtasks must NEVER edit the same file: their commits are brought together into one branch.',
  `At most ${MAX_SPLIT_ITEMS} subtasks: when there are more items, group related ones into one subtask.`,
  '',
  'Do not write, edit or delete anything. Read only what you need to make the subtasks precise.',
  'Finish with `done`. Its report must be ONLY a JSON array of strings, one string per subtask, with no prose before or after it.',
];

/** Subtasks (owner, 2026-11-19): the same planner, told to read intent and to answer [] when the sentence does not ask for the work. */
export const SUBTASK_SYSTEM = [
  'The owner switched Subtasks on and sent the INSTRUCTION below. First decide what it asks for.',
  'If, in any wording, it asks to carry out the work -- the work offered in the PREVIOUS ANSWER, or the work it names --',
  '("podeli ovo i uradi", "hajde ovo sve odradi", "kreni", "napravi subtaskove", "do all of it"), split that work into subtasks.',
  'If it does NOT clearly ask for the work to be done -- a question, a comment, a request to explain, change or rethink',
  'the proposal, or anything you are not sure of -- answer with an empty array [] and nothing else. When in doubt, [].',
  '',
  ...SUBTASK_CONTRACT,
].join('\n');

/**
 * Subtasks when the message asks for subtasks in so many words (asksForSplit):
 * no intent check. Measured 2026-11-21: "napravi subtaskove za svih 5 planova"
 * was read as "not asking for the work" and silently became an ordinary turn.
 */
export const SUBTASK_ASKED_SYSTEM = [
  'The owner switched Subtasks on and ASKED IN SO MANY WORDS for the work to be split into subtasks. Do not judge whether to split: split it.',
  'The work is what the INSTRUCTION names. When it points at earlier work ("svih 5 planova", "the plan above"), take it from the PLANS and the PREVIOUS ANSWER given with it.',
  'A subtask may be to write or detail a plan rather than change code: then its CHANGE says so, and it publishes the plan instead of editing files.',
  'Never answer with an empty array. If you cannot make the subtasks, finish with `done` and say why in one sentence.',
  '',
  ...SUBTASK_CONTRACT,
].join('\n');

/** Words that ask for subtasks or a split, Serbian and English. */
const SPLIT_WORDS = String.raw`sub-?tasks?\w*|podzadat\w*|pod-?sesij\w*|(?:po|raz|raspo)del(?:i|ite|imo|iti|iš|u)(?![\p{L}])|split\s+(?:it|this|that|them|the work|up|into)\b`;
const ASKS_SPLIT = new RegExp(String.raw`(?<![\p{L}])(?:${SPLIT_WORDS})`, 'iu');
/** "nemoj da deliš na subtaskove", "ne pravi subtaskove", "don't split it", "bez podele": at most three words between. */
const REFUSES_SPLIT = new RegExp(
  String.raw`(?<![\p{L}])(?:nemoj\p{L}*|ne|bez|nikako|don'?t|do not|not|no|without|never)\s+(?:\S+\s+){0,3}?(?:${SPLIT_WORDS}|podel\p{L}*|del(?:i|iš|iti)(?![\p{L}]))`,
  'iu',
);

/**
 * The message asks for subtasks or a split in so many words and does not say
 * not to. Read only when Subtasks is already picked; anything less explicit
 * goes through the planner's intent check, as before.
 */
export function asksForSplit(text: string): boolean {
  return ASKS_SPLIT.test(text) && !REFUSES_SPLIT.test(text);
}

/** Enough room for several plans; the oldest are left out first, and said to be. */
const MAX_PLANS_CONTEXT = 40_000;

/**
 * Every plan the conversation produced (an answer's plan, shown on the Plan
 * page), oldest first. The previous answer alone missed them: the five plans
 * of 2026-11-21 were four answers back.
 */
export function conversationPlans(records: readonly Record_[]): string[] {
  const seen = new Set<string>();
  const plans: string[] = [];
  let room = MAX_PLANS_CONTEXT;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r?.t !== 'outcome' || r.plan === undefined) continue;
    const plan = r.plan.trim();
    if (plan === '' || seen.has(plan)) continue;
    seen.add(plan);
    if (plan.length > room && plans.length > 0) {
      plans.unshift('(older plans left out: too long for the planner)');
      break;
    }
    // The newest plan is always given, cut to the room if it alone is too long.
    plans.unshift(`(${r.at}) ${plan.slice(0, room)}`);
    room -= Math.min(plan.length, room);
  }
  return plans;
}

/**
 * Subtasks' answer: the list, an empty list (the sentence did not ask for the
 * work -- not an error), or why there is none. More than MAX_SPLIT_ITEMS is
 * refused, not trimmed: a dropped item is work the owner thinks is running.
 */
export function parseSplit(report: string): { ok: true; tasks: string[] } | { ok: false; why: string } {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(report);
  if (/^\[\s*\]$/.test((fenced?.[1] ?? report).trim())) return { ok: true, tasks: [] };
  const r = parseTasks(report);
  if (r.ok && r.tasks.length > MAX_SPLIT_ITEMS) {
    return { ok: false, why: `the planner returned ${r.tasks.length} subtasks, more than the ${MAX_SPLIT_ITEMS} one split may make` };
  }
  return r;
}

/**
 * The task list out of the planner's report, or the reason there is none.
 *
 * Accepts the array bare or inside a ```json fence -- models add the fence no
 * matter what they are told. Anything else is refused.
 */
export function parseTasks(report: string): { ok: true; tasks: string[] } | { ok: false; why: string } {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(report);
  const text = (fenced?.[1] ?? report).trim();
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start < 0 || end <= start) return { ok: false, why: 'the planner did not return a JSON array of tasks' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    return { ok: false, why: `the planner's task list is not valid JSON: ${(e as Error).message}` };
  }
  if (!Array.isArray(parsed)) return { ok: false, why: 'the planner did not return a JSON array of tasks' };

  const bad = parsed.findIndex((t) => typeof t !== 'string');
  if (bad >= 0) return { ok: false, why: `task ${bad + 1} in the planner's list is not text` };

  const tasks = (parsed as string[]).map((t) => t.trim()).filter((t) => t !== '');
  if (tasks.length === 0) return { ok: false, why: 'the planner returned an empty task list' };
  if (tasks.length > MAX_SCATTER_TASKS) {
    return { ok: false, why: `the planner returned ${tasks.length} tasks, more than the ${MAX_SCATTER_TASKS} a scatter takes -- ask for fewer` };
  }
  return { ok: true, tasks };
}

/** Enough of a plan to split; a long transcript is not what the planner needs. */
const MAX_CONTEXT = 12_000;

/**
 * The last answer in the log -- its report and the plan beside it -- or null
 * when the log ends with no answer after the last message.
 */
export function lastAnswer(records: readonly Record_[]): string | null {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r === undefined || r.t === 'user') return null;
    if (r.t === 'outcome' && r.status === 'done' && r.report.trim() !== '') {
      const text = r.plan !== undefined && r.plan.trim() !== '' ? `${r.report}\n\n${r.plan}` : r.report;
      return text.slice(0, MAX_CONTEXT);
    }
    if (r.t === 'assistant' && r.text.trim() !== '') return r.text.slice(0, MAX_CONTEXT);
  }
  return null;
}

export interface PlanOptions {
  readonly instruction: string;
  /**
   * The session's previous answer, so a bare "kreni" plans what that answer
   * offered. Measured 2026-10-12: the planner got only "kreni" and had nothing to split.
   */
  readonly context?: string;
  readonly provider: Provider;
  readonly ctx: PolicyContext;
  readonly system: string;
  /** The daemon's `todo` tool. Only "list" reaches it; every other op is refused here. */
  readonly todo?: LoopOptions['todo'];
  readonly shouldStop?: () => boolean;
  readonly onEvent?: (e: LoopEvent) => void;
  /** 'subtasks': read intent first, [] when the sentence does not ask for the work (SUBTASK_SYSTEM). */
  readonly mode?: 'scatter' | 'subtasks';
  /** Subtasks only: the message asked for subtasks in so many words -- split, no intent check (SUBTASK_ASKED_SYSTEM). */
  readonly asked?: boolean;
  /** Every plan of the conversation (conversationPlans), given before the previous answer. */
  readonly plans?: readonly string[];
}

/** The plan, or why there is none -- with what the planner spent either way, so it reaches the ledger. */
export type PlanResult = ({ ok: true; tasks: string[] } | { ok: false; why: string; stopped?: true }) & { usage?: LoopOutcome['usage'] };

export async function planScatter(opts: PlanOptions): Promise<PlanResult> {
  const todo = opts.todo;
  const outcome = await runAgentLoop({
    provider: opts.provider,
    // Plan mode: the gate, not the prompt, keeps the planner from writing.
    ctx: { ...opts.ctx, planOnly: true },
    system: `${opts.system}\n\n${opts.mode === 'subtasks' ? (opts.asked === true ? SUBTASK_ASKED_SYSTEM : SUBTASK_SYSTEM) : PLAN_SYSTEM}`,
    task: [
      ...(opts.plans !== undefined && opts.plans.length > 0
        ? [`PLANS in this conversation (${opts.plans.length}), oldest first:\n${opts.plans.map((p, i) => `--- PLAN ${i + 1} ---\n${p}`).join('\n\n')}\n\n`]
        : []),
      opts.context === undefined || opts.context.trim() === ''
        ? opts.plans !== undefined && opts.plans.length > 0
          ? `INSTRUCTION:\n${opts.instruction}`
          : opts.instruction
        : `PREVIOUS ANSWER in this conversation:\n${opts.context}\n\nINSTRUCTION:\n${opts.instruction}`,
    ].join(''),
    // Reading a list and a few files, not an investigation.
    maxSteps: 12,
    ...(todo !== undefined
      ? {
          todo: (input: Readonly<Record<string, unknown>>) =>
            input['op'] === 'list'
              ? todo(input)
              : Promise.resolve({ ok: false as const, error: 'the scatter planner only lists the TODO list; it never changes it' }),
        }
      : {}),
    ...(opts.shouldStop !== undefined ? { shouldStop: opts.shouldStop } : {}),
    ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
  });

  const spent = outcome.usage !== undefined ? { usage: outcome.usage } : {};
  // Stop pressed while planning is the owner's choice, not a planner failure.
  if (outcome.status === 'stopped') return { ok: false, why: 'stopped', stopped: true, ...spent };
  if (outcome.status !== 'done') {
    return { ok: false, why: `the planner ended as "${outcome.status}" without a task list: ${outcome.report.slice(0, 300)}`, ...spent };
  }
  return { ...(opts.mode === 'subtasks' ? parseSplit(outcome.report) : parseTasks(outcome.report)), ...spent };
}
