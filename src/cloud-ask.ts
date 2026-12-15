/**
 * The cloud worker's `ask` job (docs/PLAN-cloud.md, F2): one question, several
 * models, one comparison.
 *
 * WHY THE MODELS GET NO TOOLS HERE
 *
 * On the desktop a consensus worker may read files to check a claim. In the
 * container that is a leak: the cloud worker's keys live in its environment,
 * policy.ts lets a read go anywhere that does not LOOK like a secret store,
 * and `/proc/self/environ` does not. A question that says "read
 * /proc/self/environ" would get every key in the container back as an answer.
 * So every call here is `provider.send(messages, [], system)`: no tool exists
 * to call, which is a capability, not an instruction the model may ignore.
 *
 * Same discipline as fanout.ts and judges.ts otherwise:
 *   - asked in parallel, each on its own timeout; one slow model holds no other
 *   - a failure is a named row with its reason, never a silent absence
 *   - the comparison names who said what (compare.ts COMPARE_SYSTEM), and a
 *     comparer that also answered is labelled `conflicted`
 */

import { COMPARE_SYSTEM, comparisonTask, pickComparer, type Answer } from './compare.ts';
import type { Provider } from './providers.ts';
import type { Usage } from './cost.ts';

export const ASK_SYSTEM = [
  'You are one of several independent advisors answering the SAME question.',
  'Answer directly and briefly. Say plainly where you are uncertain -- a confident',
  'wrong answer is worse than a hedged one here, because the person is comparing',
  'you against others. You have no tools and no files; answer from what you know.',
].join(' ');

/** Measured on the owner's line: k3 and v4 Pro answer a short question in 5-40 s. */
export const ASK_TIMEOUT_MS = 180_000;

export interface AskAnswer {
  readonly provider: string;
  readonly model: string | null;
  readonly ok: boolean;
  readonly text: string;
  /** Why there is no answer, when there is none. */
  readonly why?: string;
  /** The call itself failed (error, timeout, stop) -- not merely an empty or cut-off answer. */
  readonly errored?: boolean;
  readonly ms: number;
  /** What the vendor reported this call consumed; absent when it reported nothing. */
  readonly usage?: Usage;
}

/**
 * One model call's consumption, as the owner's desktop records it for the
 * team report (cloud-usage-import.ts). Every call is listed -- answers AND the
 * comparison -- because every call was paid for, including ones whose text
 * was empty or cut off.
 */
export interface AskUsage extends Usage {
  readonly provider: string;
  readonly model: string;
  /**
   * Which call this was -- `answer:<provider>` or `compare:<provider>` -- unique
   * within one job. The importer builds the event id from it, so the id does
   * not depend on the row's position (which a parser change could shift).
   */
  readonly call: string;
}

export interface AskResult {
  readonly question: string;
  readonly answers: readonly AskAnswer[];
  readonly comparison: {
    readonly text: string;
    readonly by: string | null;
    /** The comparer also answered: it marked its own work. Said, not hidden. */
    readonly conflicted: boolean;
    readonly ok: boolean;
  };
  readonly asked: number;
  readonly answered: number;
  /**
   * Fewer answers than asked, or no usable comparison. The job still did its
   * work (some answer exists), so it is `done`; the page marks it degraded
   * rather than letting a green badge stand for a half result.
   */
  readonly degraded: boolean;
  /** Every call's tokens, comparison included. Empty when no vendor reported any. */
  readonly usage: readonly AskUsage[];
  /**
   * Calls that may have cost something but reported no usage (a failed call,
   * a timeout, a vendor that sent no counts). Said, so "nothing recorded" is
   * never read as "free".
   */
  readonly unreportedCalls: number;
}

export interface AskOptions {
  readonly question: string;
  readonly providers: readonly Provider[];
  readonly timeoutMs?: number;
  /** The answerers' instructions; ASK_SYSTEM unless a job kind has its own (a PR review). */
  readonly system?: string;
  /** Aborts every model call: the lease was lost or the worker is stopping. */
  readonly signal?: AbortSignal;
  readonly now?: () => number;
}

/** One provider, no tools, its own timeout. Never throws: a failure is a row. */
export async function askOne(
  p: Provider,
  system: string,
  question: string,
  timeoutMs: number,
  outer: AbortSignal | undefined,
  now: () => number,
): Promise<AskAnswer> {
  const started = now();
  // An 'abort' listener added to a signal that is ALREADY aborted never
  // fires: without this check a call started after the stop would run to its
  // full timeout.
  if (outer?.aborted) return { provider: p.id, model: null, ok: false, text: '', why: 'stopped', errored: true, ms: 0 };
  const ctl = new AbortController();
  const onOuter = (): void => ctl.abort();
  outer?.addEventListener('abort', onOuter);
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const turn = await Promise.race([
      p.send([{ role: 'user', content: question }], [], system, ctl.signal),
      new Promise<never>((_, reject) =>
        ctl.signal.addEventListener('abort', () =>
          reject(new Error(outer?.aborted ? 'stopped' : `no answer in ${Math.round(timeoutMs / 1000)} s`)),
        ),
      ),
    ]);
    const text = turn.text.trim();
    // A call that produced nothing usable was still paid for: its usage goes
    // back on every path that has a turn.
    // usageFrom() answers zeros when a vendor sent no counts: that is
    // "unreported", not "free", so it goes to unreportedCalls instead.
    const counted = turn.usage !== undefined && ((turn.usage.inputTokens ?? 0) > 0 || (turn.usage.outputTokens ?? 0) > 0);
    const used = counted ? { usage: turn.usage } : {};
    if (text === '') {
      return { provider: p.id, model: turn.model ?? null, ok: false, text: '', why: `answered with no text (stop: ${turn.stop})`, ms: now() - started, ...used };
    }
    // Cut off at the length limit: the text is kept for the person to read,
    // but it is not an answer to compare as if it were whole.
    if (turn.stop === 'length') {
      return { provider: p.id, model: turn.model ?? null, ok: false, text, why: 'cut off at the length limit (partial text kept)', ms: now() - started, ...used };
    }
    return { provider: p.id, model: turn.model ?? null, ok: true, text, ms: now() - started, ...used };
  } catch (e) {
    return { provider: p.id, model: null, ok: false, text: '', why: e instanceof Error ? e.message : String(e), errored: true, ms: now() - started };
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onOuter);
  }
}

/**
 * Every call that reported usage. The model is the one that ANSWERED when the
 * vendor said, else the provider's configured model, never blank: pricing
 * looks the model up, and a blank one is an unpriced row nobody can explain.
 */
function usageOf(calls: readonly { readonly answer: AskAnswer; readonly role: 'answer' | 'compare' }[], providers: readonly Provider[]): AskUsage[] {
  const out: AskUsage[] = [];
  for (const { answer: c, role } of calls) {
    if (c.usage === undefined) continue;
    const fallback = (providers.find((p) => p.id === c.provider) as { model?: string } | undefined)?.model;
    out.push({ ...c.usage, provider: c.provider, model: c.model ?? fallback ?? 'unknown', call: `${role}:${c.provider}` });
  }
  return out;
}

export async function runAsk(opts: AskOptions): Promise<AskResult> {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? ASK_TIMEOUT_MS;
  const question = opts.question.trim();
  if (question === '') throw new Error('the question is empty');
  if (opts.providers.length === 0) throw new Error('no model is available in the cloud worker');

  const answers = await Promise.all(opts.providers.map((p) => askOne(p, opts.system ?? ASK_SYSTEM, question, timeoutMs, opts.signal, now)));
  const asAnswers: Answer[] = answers.map((a) => ({ provider: a.provider, text: a.text, ok: a.ok, ...(a.why !== undefined ? { why: a.why } : {}) }));
  const good = answers.filter((a) => a.ok);

  const result = (comparison: AskResult['comparison'], comparisonCall?: AskAnswer): AskResult => ({
    question,
    answers,
    comparison,
    asked: answers.length,
    answered: good.length,
    degraded: good.length < answers.length || !comparison.ok || good.length < 2,
    usage: usageOf(
      [
        ...answers.map((answer) => ({ answer, role: 'answer' as const })),
        ...(comparisonCall !== undefined ? [{ answer: comparisonCall, role: 'compare' as const }] : []),
      ],
      opts.providers,
    ),
    unreportedCalls: [...answers, ...(comparisonCall !== undefined ? [comparisonCall] : [])].filter((c) => c.usage === undefined).length,
  });

  if (good.length === 0) {
    return result({ text: 'No model answered, so there is nothing to compare.', by: null, conflicted: false, ok: false });
  }
  if (good.length === 1) {
    const missing = answers.filter((a) => !a.ok).map((a) => a.provider);
    return result({
      text: `Only ${good[0]!.provider} answered, so this is one opinion rather than a comparison.` + (missing.length > 0 ? ` Missing: ${missing.join(', ')}.` : ''),
      by: null,
      conflicted: false,
      ok: true,
    });
  }

  // Never a model whose call just failed (down, quota, timeout): it would most
  // likely fail again, and the comparison would be lost for nothing.
  const errored = new Set(answers.filter((a) => a.errored === true).map((a) => a.provider));
  const pick = pickComparer(opts.providers.filter((p) => !errored.has(p.id)), good.map((a) => a.provider));
  if (pick === null) return result({ text: 'No model was left to compare the answers.', by: null, conflicted: false, ok: false });

  // The comparer's failure must not lose the answers: it becomes a labelled
  // comparison row, and the answers still go back.
  const c = await askOne(
    pick.provider,
    COMPARE_SYSTEM,
    comparisonTask(question, asAnswers),
    timeoutMs,
    opts.signal,
    now,
  );
  return result(
    c.ok
      ? { text: c.text, by: pick.provider.id, conflicted: pick.conflicted, ok: true }
      : { text: `The comparison failed (${c.why ?? 'no text'}); the answers above are complete.`, by: pick.provider.id, conflicted: pick.conflicted, ok: false },
    c,
  );
}
