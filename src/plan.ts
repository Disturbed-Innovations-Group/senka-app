/**
 * The list of steps a worker is working through, during a turn.
 *
 * A long turn is opaque from outside. Twenty tool calls scroll past and the
 * person watching cannot tell whether the third of five things is underway or
 * the model quietly decided two of them were unnecessary. The failure that
 * matters is not a crash -- it is a turn that reports success having done four
 * of the five things it was asked for, which reads as done.
 *
 * So the list is state the DAEMON holds rather than prose in an answer. It
 * survives a reload, it is on screen while the work happens, and a step left
 * unfinished is visible as unfinished instead of being absent.
 *
 * Deliberately not a scheduler. Nothing here runs anything or enforces an
 * order; the model decides what to do and says what it is doing. The value is
 * that the saying is structured and durable rather than buried in a sentence.
 */

export type StepState = 'pending' | 'running' | 'done' | 'blocked';

export interface Step {
  readonly id: string;
  readonly text: string;
  readonly state: StepState;
  /** Why it is where it is: what was found, or what is in the way. */
  readonly note?: string;
}

export interface Plan {
  readonly steps: readonly Step[];
  readonly at: string;
}

export const MAX_STEPS = 40;
export const MAX_TEXT = 200;

export class PlanError extends Error {}

/**
 * Two shapes models send for a list they meant, taken as that list.
 *
 * Measured 2026-09-26: Claude sent `steps: {steps: [...]}` -- the whole tool
 * input nested once more -- and was refused as "not a list". Nothing is
 * guessed here: the wrapper must hold `steps` and nothing else, and a string
 * must parse to an array. Anything else still reaches the loud refusal below.
 */
function unwrap(input: unknown): unknown {
  if (typeof input === 'string') {
    try {
      const parsed: unknown = JSON.parse(input);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Not JSON: left as the string, and refused by name below.
    }
    return input;
  }
  if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
    const keys = Object.keys(input);
    const inner = (input as Record<string, unknown>)['steps'];
    if (keys.length === 1 && keys[0] === 'steps' && Array.isArray(inner)) return inner;
  }
  return input;
}

/** What arrived instead of a list, in words the model can act on. */
function describe(input: unknown): string {
  if (input === undefined) return 'no `steps` field';
  if (input === null) return 'null';
  if (typeof input === 'string') {
    // Why it is not a list is the part the model can fix: a cut-off array
    // named only "a string" gets resent just as long.
    let why = 'not a JSON array';
    try {
      JSON.parse(input);
    } catch (e) {
      why = `not a JSON array: ${e instanceof Error ? e.message : String(e)}`;
    }
    return `a string (${input.length} characters) that is ${why}`;
  }
  if (typeof input === 'object') return `an object with keys ${Object.keys(input).map((k) => `"${k}"`).join(', ') || '(none)'}`;
  return `a ${typeof input}`;
}

/**
 * Build a plan from what the model sent.
 *
 * Every rejection is loud. A plan that silently drops a malformed step is worse
 * than no plan: the list on screen is then shorter than the work, and the
 * missing step reads as one that was never asked for.
 */
export function parse(input: unknown): Plan {
  input = unwrap(input);
  if (!Array.isArray(input)) {
    throw new PlanError(`steps must be a list of {text, state} objects; got ${describe(input)}`);
  }
  if (input.length === 0) throw new PlanError('a plan needs at least one step');
  if (input.length > MAX_STEPS) {
    throw new PlanError(`a plan of ${input.length} steps is too long (${MAX_STEPS} max); break the work up instead`);
  }

  const steps: Step[] = [];
  const seen = new Set<string>();

  for (const [i, raw] of input.entries()) {
    if (typeof raw !== 'object' || raw === null) throw new PlanError(`step ${i + 1} is not an object`);
    const r = raw as Record<string, unknown>;

    const text = typeof r['text'] === 'string' ? r['text'].trim() : '';
    if (text === '') throw new PlanError(`step ${i + 1} has no text`);
    if (text.length > MAX_TEXT) throw new PlanError(`step ${i + 1} is too long (${MAX_TEXT} characters max)`);
    if (/[\r\n]/.test(text)) throw new PlanError(`step ${i + 1} contains a line break; one step is one line`);

    const state = r['state'] === undefined ? 'pending' : r['state'];
    if (state !== 'pending' && state !== 'running' && state !== 'done' && state !== 'blocked') {
      throw new PlanError(`step ${i + 1} has state "${String(state)}"; expected pending, running, done or blocked`);
    }

    // The id is how a step keeps its identity across updates. Given by the
    // model when it has one, positional otherwise -- a plan resent without ids
    // is still the same plan, and renumbering it would look like the work
    // restarting.
    const id = typeof r['id'] === 'string' && r['id'].trim() !== '' ? r['id'].trim() : `s${i + 1}`;
    if (seen.has(id)) throw new PlanError(`two steps share the id "${id}"`);
    seen.add(id);

    const note = typeof r['note'] === 'string' && r['note'].trim() !== '' ? r['note'].trim() : undefined;
    if (state === 'blocked' && note === undefined) throw new PlanError(`blocked step ${i + 1} needs a note explaining the blocker`);
    steps.push({ id, text, state, ...(note !== undefined ? { note } : {}) });
  }

  // More than one step running at once is how a list stops meaning anything:
  // it is no longer possible to read "where are we" off it, which is the only
  // reason the list exists.
  const running = steps.filter((s) => s.state === 'running');
  if (running.length > 1) {
    throw new PlanError(
      `${running.length} steps are marked running at once (${running.map((s) => s.id).join(', ')}); exactly one step is in progress`,
    );
  }

  return { steps, at: new Date().toISOString() };
}

/** How far along, for a one-line summary that does not need the whole list. */
export function progress(plan: Plan): { done: number; total: number; current: string | null } {
  const done = plan.steps.filter((s) => s.state === 'done').length;
  const current = plan.steps.find((s) => s.state === 'running')?.text ?? null;
  return { done, total: plan.steps.length, current };
}

/**
 * What is left, as a line for the model to read at the start of its next step.
 *
 * Returned to the model on every update rather than only stored, because the
 * common failure is a model that writes a plan and then forgets a step it
 * itself wrote twelve calls ago. A list it is shown again is a list it
 * finishes.
 */
export function remaining(plan: Plan): string {
  const left = plan.steps.filter((s) => s.state !== 'done');
  if (left.length === 0) return 'Every step is done.';
  const lines = left.map((s) => `  ${s.state === 'running' ? '▸' : '·'} ${s.state === 'blocked' ? '[blocked] ' : ''}${s.text}${s.note !== undefined ? ` (${s.note})` : ''}`);
  return `${left.length} step${left.length === 1 ? '' : 's'} left:\n${lines.join('\n')}`;
}
