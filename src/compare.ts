/**
 * Reading five answers to one question.
 *
 * Consensus already asks several models the same thing and lays the answers
 * side by side. That is the cheap half. The expensive half is reading them:
 * five columns of prose, and the person has to hold all of it in their head to
 * find the one place two models disagree -- which is the only part that was
 * worth asking five for.
 *
 * So this turns N answers into a comparison, using a model rather than string
 * similarity. Two answers can say the same thing in entirely different words,
 * and an overlap score would call those a disagreement; they can also use
 * identical vocabulary to say opposite things, and it would call that
 * agreement. Neither error is visible in the output.
 *
 * FOUR RULES, each a way this becomes misleading rather than useful.
 *
 *   1. The comparison NAMES who said what. "Two models disagree" is unusable;
 *      "alpha says the migration is safe, beta says it drops a column" can be
 *      checked.
 *
 *   2. A disagreement is never smoothed into a summary. The whole value of
 *      asking several is the place they diverge, and a comparer that blends
 *      them has destroyed exactly the signal it was run to find.
 *
 *   3. What only ONE model raised is reported separately. It is usually the
 *      most valuable line in the output and the easiest to lose: four models
 *      silent on a point is not four models disagreeing with the fifth, it is
 *      four models that did not look.
 *
 *   4. Its own conclusion is labelled as its own. Since 2026-11-01 the owner
 *      wants ONE report that sums every view up and recommends, with reasons
 *      -- so the conclusion comes last, marked as the supervisor's, after the
 *      named positions it was drawn from. The daemon appends every worker's
 *      full output below it, so nothing rests on the summary alone.
 */

import { runAgentLoop, type LoopOptions, type LoopOutcome } from './agent-loop.ts';
import type { Message, Provider } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import type { ReplyLang } from './reply-lang.ts';

export interface Answer {
  readonly provider: string;
  readonly text: string;
  /** False when that worker failed; its absence is part of the comparison. */
  readonly ok: boolean;
  /** Why it failed, when it did. */
  readonly why?: string;
}

export interface Comparison {
  /** The comparison itself, in prose, ready to read. */
  readonly text: string;
  /** How many answers went in, so "3 of 5" can be said rather than implied. */
  readonly answered: number;
  readonly asked: number;
  /** Providers that did not answer, by name. */
  readonly missing: readonly string[];
  /** How the comparer's own run ended. Absent when no model was asked. */
  readonly status?: LoopOutcome['status'];
  /** What the comparer spent, for the ledger. Absent when no model was asked. */
  readonly usage?: LoopOutcome['usage'];
}

export interface CompareOptions {
  readonly question: string;
  readonly answers: readonly Answer[];
  /** Who does the comparing. Never one of the answerers -- see below. */
  readonly provider: Provider;
  readonly ctx: PolicyContext;
  readonly system: string;
  /** The reply language of the person reading the comparison (agent-loop.ts LoopOptions.replyLang). */
  readonly replyLang?: ReplyLang;
  readonly shouldStop?: () => boolean;
  /** The session's conversation, so "the original task" means the same to the supervisor as to the workers. */
  readonly history?: readonly Message[];
  /** `web_search` / `research`, so the judge can check a disputed claim about the world itself. */
  readonly webResearch?: LoopOptions['webResearch'];
}

export const COMPARE_SYSTEM = [
  'You are the SUPERVISOR of an ask-all run: several independent workers did the same task, and you turn their full results into ONE detailed report for the person.',
  'This overrides the usual short answer shape: your report is long and complete, written in the person\'s language. Do not call any tool to write it; just write it as your answer (or as done\'s report).',
  '',
  'Write these sections, in this order:',
  '',
  'SUMMARY -- the combined answer to the task: everything the workers found, merged into one explanation the person can act on.',
  'EACH WORKER -- one short paragraph per worker, NAMED: its approach and its main conclusion.',
  'AGREED -- what they all say, stated once. If they agree on nothing, say that plainly.',
  'DISAGREED -- each point of conflict, NAMING who said what, with the arguments FOR and AGAINST each position. Never blend two positions into one sentence.',
  'ONLY ONE SAW IT -- points raised by a single worker. Say which.',
  'TOOLS AND FAILURES -- for every tool or source the task asked for, which worker used it, which said it was unavailable, and which said nothing about it; and every worker that failed, with its reason.',
  'CONCLUSION -- your reasoned recommendation, with WHY, and what is still uncertain. Label it as yours.',
  '',
  'Rules you must not break:',
  '- Work only from the results below. Never invent a position a worker did not write; a worker that said nothing on a point is silent, not in agreement.',
  '- Name workers. "Two models disagree" is unusable; "alpha says X, beta says Y" can be checked.',
  '- Never smooth a disagreement into the SUMMARY: where they diverge, the summary says so and points to DISAGREED.',
  '- A point only one made is not thereby wrong, and not thereby right: unconfirmed by the others.',
].join('\n');

/**
 * The judge of a desktop consensus (owner, 2026-12-19). It did not answer, it
 * reads both rounds, and it decides by evidence -- its own checks included --
 * never by how many workers said a thing. COMPARE_SYSTEM above stays what the
 * cloud worker's one-round comparison uses (cloud-ask.ts).
 */
export const JUDGE_SYSTEM = [
  'You are the JUDGE of a consensus run. Several independent workers did the same task (ROUND 1), then each read the others\' answers, unnamed, and challenged them (ROUND 2). You did not answer and you take no side: you decide what the person should believe, and how sure that is.',
  'This overrides the usual short answer shape: your report is long and complete, written in the person\'s language. Write it as your answer (or as done\'s report).',
  'Before you write, CHECK the claims the workers still dispute and the claims everything rests on: read the file, run the search, do the calculation. A claim nobody could check is UNCONFIRMED, however many workers repeat it.',
  '',
  'Write these sections, in this order:',
  '',
  'FINAL ANSWER -- the answer to the task that the person can act on, and WHY this one. Label it as yours.',
  'PROVEN -- what the answer rests on, each point with its evidence and who checked it (you, or a worker NAMED). UNCONFIRMED points are listed apart, as unconfirmed.',
  'STILL DISPUTED -- each point the workers still disagree on after round 2, NAMING who holds which position, with the arguments FOR and AGAINST each, and what evidence would settle it. Never blend two positions into one sentence.',
  'WHO CHANGED POSITION -- who moved in round 2, from what to what, and on which evidence. Say "nobody" when nobody did. A change with no evidence named is said to be one.',
  'ONLY ONE SAW IT -- points raised by a single worker. Say which.',
  'TOOLS AND FAILURES -- for every tool or source the task asked for, which worker used it, which said it was unavailable, and which said nothing about it; and every worker that failed, with its reason.',
  '',
  'Rules you must not break:',
  '- Never decide by counting. Three workers repeating a claim is one unchecked claim; one worker with evidence outweighs them.',
  '- Work from the results below and your own checks. Never invent a position a worker did not write; a worker that said nothing on a point is silent, not in agreement.',
  '- Name workers. "Two models disagree" is unusable; "alpha says X, beta says Y" can be checked.',
  '- Never smooth a disagreement into the FINAL ANSWER: where it rests on a disputed point, the answer says so and points to STILL DISPUTED.',
  '- When the workers agreed and one of them was then asked to break the agreement (ROUND 3), say what that attempt found.',
].join('\n');

/**
 * The comparer's task text: the question, every answer NAMED, and who was
 * asked but did not answer. One builder, so the desktop comparison and the
 * cloud worker's (src/cloud-ask.ts, which calls the model without tools)
 * ask the comparer exactly the same thing.
 */
export function comparisonTask(question: string, answers: readonly Answer[]): string {
  const good = answers.filter((a) => a.ok && a.text.trim() !== '');
  // With the reason: "unavailable" and "gave up on the task" weigh differently.
  const missing = answers
    .filter((a) => !a.ok || a.text.trim() === '')
    .map((a) => (a.why !== undefined && a.why !== '' ? `${a.provider} (${a.why})` : a.provider));
  const body = good.map((a) => `--- ${a.provider} ---\n${a.text.trim()}`).join('\n\n');
  const absent =
    missing.length === 0
      ? ''
      : `\n\nThese were asked and did not answer: ${missing.join(', ')}. ` +
        `A comparison of ${good.length} is not a comparison of ${answers.length}; say so if it matters.`;
  return `The question was:\n\n${question}\n\nThe answers:\n\n${body}${absent}`;
}

/**
 * Compare the answers.
 *
 * The comparer is a worker like any other, with the same tools and the same
 * gate -- it may read files to check a claim, which is what makes WORTH
 * CHECKING more than a restatement.
 */
export async function compare(opts: CompareOptions): Promise<Comparison> {
  const good = opts.answers.filter((a) => a.ok && a.text.trim() !== '');
  const missing = opts.answers.filter((a) => !a.ok || a.text.trim() === '').map((a) => a.provider);

  // Nothing to compare. Said as a result rather than thrown: a failed
  // comparison must not lose the answers that DID arrive.
  if (good.length === 0) {
    return {
      text: 'No answer arrived, so there is nothing to compare.',
      answered: 0,
      asked: opts.answers.length,
      missing,
    };
  }

  if (good.length === 1) {
    const only = good[0]!;
    return {
      text:
        `Only ${only.provider} answered, so this is one opinion rather than a comparison.` +
        (missing.length > 0 ? ` Missing: ${missing.join(', ')}.` : ''),
      answered: 1,
      asked: opts.answers.length,
      missing,
    };
  }

  const outcome = await runAgentLoop({
    provider: opts.provider,
    ctx: opts.ctx,
    system: `${opts.system}\n\n${JUDGE_SYSTEM}`,
    ...(opts.replyLang !== undefined ? { replyLang: opts.replyLang } : {}),
    task: comparisonTask(opts.question, opts.answers),
    ...(opts.history !== undefined ? { history: opts.history } : {}),
    // Room to check the disputed claims, not to redo the work: a judge that
    // spends thirty steps exploring has stopped judging.
    maxSteps: 16,
    fullAnswer: true,
    ...(opts.webResearch !== undefined ? { webResearch: opts.webResearch } : {}),
    ...(opts.shouldStop !== undefined ? { shouldStop: opts.shouldStop } : {}),
  });

  // An exhausted or failed verdict is labelled as one. Handing its last words
  // back as though they were the verdict is the silent failure this project
  // exists against.
  const prefix =
    outcome.status === 'done' ? '' : `[the judge ended as "${outcome.status}" -- the verdict may be incomplete]\n\n`;

  return {
    // The plan argument too: a supervisor in plan mode may put its report there.
    text: `${prefix}${[outcome.report, outcome.plan].filter((s) => s !== undefined && s.trim() !== '').join('\n\n')}`,
    answered: good.length,
    asked: opts.answers.length,
    missing,
    status: outcome.status,
    // Until 2026-10-11 dropped here: every comparison was paid for and none
    // reached the ledger (found with TODO -316).
    ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
  };
}

/**
 * Who answers in a consensus and who judges it (owner, 2026-12-19: every
 * available model answers, but one is kept back for the judge). The judge
 * never answers. A model the caller did not name judges when there is one;
 * when every available model was asked, the first is kept back -- as long as
 * two are still left to answer each other. With two models both answer and
 * nobody judges; with one it answers alone. Null is said to the person,
 * never papered over with a judge that also answered.
 */
export function consensusRoles<P extends { readonly id: string }>(
  asked: readonly P[],
  available: readonly P[],
): { readonly answerers: readonly P[]; readonly judge: P | null } {
  const outside = available.find((p) => !asked.some((a) => a.id === p.id));
  if (outside !== undefined) return { answerers: asked, judge: outside };
  if (asked.length >= 3) return { answerers: asked.slice(1), judge: asked[0]! };
  return { answerers: asked, judge: null };
}

/**
 * Who should do the comparing.
 *
 * NOT one of the answerers, when there is any other option. A model asked to
 * weigh its own answer against four others is being asked to mark its own
 * work, and the bias does not show up in the output -- it reads as a
 * well-argued comparison that happens to favour one column.
 *
 * When every available provider answered, the choice is between a biased
 * comparer and none at all, and a biased comparison is still worth more than
 * five columns nobody reads. It is returned with `conflicted` set so the
 * caller can say so.
 */
export function pickComparer(
  available: readonly Provider[],
  answered: readonly string[],
): { readonly provider: Provider; readonly conflicted: boolean } | null {
  const outside = available.find((p) => !answered.includes(p.id));
  if (outside !== undefined) return { provider: outside, conflicted: false };

  const any = available[0];
  return any === undefined ? null : { provider: any, conflicted: true };
}
