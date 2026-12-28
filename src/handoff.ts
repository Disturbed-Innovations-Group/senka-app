/**
 * Handoff chain: a FIXED sequence of 2-4 workers (e.g. author -> reviewer ->
 * fixer), each handing its report to the next, and the last one to the owner
 * for approval. Pure: the daemon runs the steps, this only shapes them.
 *
 * The chain is fixed when it is made. A worker never grows it -- that is what
 * keeps a chain's cost bounded.
 */

export interface ChainStep {
  readonly role: string;
  readonly instruction: string;
}

export interface Chain {
  readonly goal: string;
  readonly steps: readonly ChainStep[];
}

export const CHAIN_MIN = 2;
export const CHAIN_MAX = 4;
/** How much of the previous step's report the next step reads. */
export const HANDOFF_REPORT_MAX = 8000;

export function parseChain(input: unknown): { ok: true; chain: Chain } | { ok: false; error: string } {
  const r = (input ?? {}) as Record<string, unknown>;
  const goal = typeof r['goal'] === 'string' ? r['goal'].trim() : '';
  if (goal === '') return { ok: false, error: 'a chain needs a goal' };
  if (!Array.isArray(r['steps'])) return { ok: false, error: 'a chain needs a list of steps' };
  const raw = r['steps'] as unknown[];
  if (raw.length < CHAIN_MIN || raw.length > CHAIN_MAX) return { ok: false, error: `a chain has ${CHAIN_MIN} to ${CHAIN_MAX} steps, not ${raw.length}` };
  const steps: ChainStep[] = [];
  for (const [i, s] of raw.entries()) {
    const o = (s ?? {}) as Record<string, unknown>;
    const role = typeof o['role'] === 'string' ? o['role'].trim().slice(0, 60) : '';
    const instruction = typeof o['instruction'] === 'string' ? o['instruction'].trim().slice(0, 4000) : '';
    if (role === '' || instruction === '') return { ok: false, error: `step ${i + 1} needs a role and an instruction` };
    steps.push({ role, instruction });
  }
  return { ok: true, chain: { goal: goal.slice(0, 4000), steps } };
}

/** The step after `finishedIndex`, or null when the chain is through (the owner decides next). */
export function nextStep(chain: Chain, finishedIndex: number): number | null {
  const n = finishedIndex + 1;
  return n >= 0 && n < chain.steps.length ? n : null;
}

function cut(report: string): string {
  return report.length <= HANDOFF_REPORT_MAX
    ? report
    : `${report.slice(0, HANDOFF_REPORT_MAX)}\n(the previous report was cut at ${HANDOFF_REPORT_MAX} characters of ${report.length})`;
}

/** The task step `index` receives. */
export function handoffTask(chain: Chain, index: number, previousReport?: string): string {
  const step = chain.steps[index];
  if (step === undefined) throw new Error(`no step ${index + 1} in a chain of ${chain.steps.length}`);
  const prev = chain.steps[index - 1];
  return [
    `You are step ${index + 1} of ${chain.steps.length} in a handoff chain: ${step.role}.`,
    `Goal of the whole chain: ${chain.goal}`,
    ...(prev !== undefined && previousReport !== undefined ? [`Report handed to you by step ${index}, ${prev.role}:`, '---', cut(previousReport), '---'] : []),
    `Your part: ${step.instruction}`,
    index === chain.steps.length - 1
      ? 'You are the last step: your report goes to the owner, who approves, sends it back, or rejects it.'
      : `Your report goes to step ${index + 2}, ${chain.steps[index + 1]!.role}. Do not add steps to the chain.`,
  ].join('\n');
}

export const APPROVAL_CHOICES = ['Approve', 'Send back for changes', 'Reject'] as const;

/** What the owner sees when the chain is through: every step's report and three choices. */
export function approvalCard(chain: Chain, reports: readonly string[]): string {
  const parts = chain.steps.map((s, i) => `### ${i + 1}. ${s.role}\n\n${reports[i]?.trim() || '(no report)'}`);
  const form = { questions: [{ id: 'handoff', text: `The chain is finished: ${chain.goal}`, options: [...APPROVAL_CHOICES], multiSelect: false, allowOther: true }] };
  return [`## The chain hands over: ${chain.goal}`, ...parts, `<!-- senka:form ${JSON.stringify(form)} -->`].join('\n\n');
}
