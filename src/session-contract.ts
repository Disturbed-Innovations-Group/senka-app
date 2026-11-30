export interface SessionContract {
  readonly goal: string;
  readonly doneWhen: string;
  readonly folder: string;
}

export type SessionContractResult =
  | { readonly ok: true; readonly contract: SessionContract }
  | { readonly ok: false; readonly why: string };

/**
 * One trust-boundary check for a new work session.
 * Old logs may have no contract; they remain readable and are marked undefined.
 */
export function validateSessionContract(input: {
  readonly goal?: unknown;
  readonly doneWhen?: unknown;
  readonly folder?: unknown;
}): SessionContractResult {
  const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
  if (goal === '') return { ok: false, why: 'A work session needs a goal.' };
  const doneWhen = typeof input.doneWhen === 'string' ? input.doneWhen.trim() : '';
  if (doneWhen === '') return { ok: false, why: 'A work session needs completion criteria.' };
  const folder = typeof input.folder === 'string' ? input.folder.trim() : '';
  if (folder === '') return { ok: false, why: 'A work session needs its own explicit folder.' };
  return { ok: true, contract: { goal, doneWhen, folder } };
}
