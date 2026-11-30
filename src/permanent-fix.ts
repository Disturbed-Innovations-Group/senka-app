/**
 * The permanent fix: when "Fix it" continues a turn that Senka itself ended
 * (fix-it.ts needsPermanentFix), the same click opens -- or finds -- a session
 * that fixes the CLASS of that failure in Senka's own code.
 *
 * Asked for by the owner 2026-10-12: "Fix it" fixed one turn, and the same
 * guard ended the next one. The session works in a worktree of Senka's own
 * repository, branched from its integration branch -- never the shared
 * checkout, whose HEAD may be days old -- and its first turn starts at once,
 * unawaited: it takes as long as the work does.
 *
 * One session per failure signature: a second click, or a second session
 * stopped the same way, gets the existing one while it is still open. Once its
 * branch shipped, the same failure again means the fix did not hold, which is
 * a new permanent fix. The ledger is a JSON object in the state folder.
 *
 * Everything with side effects comes in through `PermanentFixDeps`, so the
 * decisions -- reuse, reopen, refuse, what is left behind -- are tested
 * without a repository, a session store or a model.
 */

import { failureSignature, permanentFixBrief, type FixPlan } from './fix-it.ts';

export type OkPlan = Extract<FixPlan, { ok: true }>;

export interface LedgerEntry {
  readonly sessionId: string;
  readonly title: string;
  readonly at: string;
  readonly branch?: string;
}

export type PermanentFixResult =
  | { ok: true; sessionId: string; title: string; reused: boolean; worker: string | null; warning: string | null }
  | { ok: false; error: string };

export interface PermanentFixDeps {
  /** The ledger's text, or null when the file does not exist. Throws on any other read failure. */
  readLedger(): Promise<string | null>;
  writeLedger(text: string): Promise<void>;
  /** Senka's own main checkout, or null when it is not running from a repository. */
  repoRoot(): Promise<string | null>;
  integrationBranch(main: string): Promise<string | null>;
  /** Null when the session is gone; throws when it cannot be read. */
  loadSession(id: string): Promise<unknown | null>;
  /** Whether a fix branch shipped (permanentFixShipped). Throws when git fails. */
  shipped(main: string, branch: string, integration: string): Promise<boolean>;
  /** Whether a worktree folder or branch already uses this run id. */
  taken(main: string, runId: string, signature: string): Promise<boolean>;
  makeWorktree(main: string, base: string, runId: string, signature: string): Promise<{ dir: string; branch: string }>;
  createSession(title: string, dir: string): Promise<string>;
  /** The worker's label when the house fixer is up, else null (the router picks). */
  houseFixer(): string | null;
  /** Start the session's first turn. Must not throw; its failures are its own to report. */
  startFirstTurn(sessionId: string, title: string, brief: string): void;
  now(): string;
}

/** Whether a session is itself a permanent fix: its own failures are not fixed by another one. */
export function isPermanentFixSession(ledger: Readonly<Record<string, LedgerEntry>>, sessionId: string): boolean {
  return Object.values(ledger).some((e) => e.sessionId === sessionId);
}

/** The ledger from its text: empty when absent, an error when it is not a JSON object. */
export function parseLedger(text: string | null): Record<string, LedgerEntry> | { error: string } {
  if (text === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { error: `the permanent-fix ledger is not valid JSON: ${String(e)}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { error: 'the permanent-fix ledger is not a JSON object — fix or remove it' };
  }
  return parsed as Record<string, LedgerEntry>;
}

export async function openPermanentFix(deps: PermanentFixDeps, originId: string, plan: OkPlan): Promise<PermanentFixResult> {
  const signature = failureSignature(plan.kind, plan.report);
  let ledger: Record<string, LedgerEntry>;
  try {
    const p = parseLedger(await deps.readLedger());
    if ('error' in p && typeof p.error === 'string') return { ok: false, error: p.error };
    ledger = p as Record<string, LedgerEntry>;
  } catch (e) {
    return { ok: false, error: `the permanent-fix ledger is unreadable: ${String(e)}` };
  }
  // A fixer's own stall is the owner's to judge: a fix of the fixer would
  // fix whatever it was in the middle of, and could chain without end.
  if (isPermanentFixSession(ledger, originId)) {
    return { ok: false, error: 'this session is itself a permanent fix, so its own failure does not open another' };
  }

  // Set once the worktree exists, so a later failure names what it left.
  let left: { dir: string; branch: string } | null = null;
  try {
    const main = await deps.repoRoot();
    if (main === null) return { ok: false, error: 'Senka is not running from a git repository' };
    const integration = await deps.integrationBranch(main);
    if (integration === null) return { ok: false, error: `the integration branch of ${main} could not be named` };

    const known = ledger[signature];
    if (known !== undefined && typeof known.sessionId === 'string' && (await deps.loadSession(known.sessionId)) !== null) {
      const shipped = known.branch !== undefined && (await deps.shipped(main, known.branch, integration));
      if (!shipped) return { ok: true, sessionId: known.sessionId, title: known.title, reused: true, worker: null, warning: null };
    }

    let runId = 'permfix';
    for (let n = 2; await deps.taken(main, runId, signature); n++) runId = `permfix${n}`;
    const wt = await deps.makeWorktree(main, integration, runId, signature);
    left = wt;
    const title = `Permanent fix: ${plan.kind} (${signature})`;
    const sessionId = await deps.createSession(title, wt.dir);

    // The session exists from here on: a ledger that cannot be written costs
    // the dedup for this one, it does not make the session "not opened".
    let warning: string | null = null;
    try {
      await deps.writeLedger(JSON.stringify({ ...ledger, [signature]: { sessionId, title, at: deps.now(), branch: wt.branch } }, null, 2));
    } catch (e) {
      warning = `ledger not written, so a second click may open another: ${String(e)}`;
    }

    const brief = permanentFixBrief({
      kind: plan.kind,
      signature,
      report: plan.report,
      failed: plan.failed,
      model: plan.model,
      originSession: originId,
      originBranch: plan.branch,
    });
    deps.startFirstTurn(sessionId, title, brief);
    return { ok: true, sessionId, title, reused: false, worker: deps.houseFixer(), warning };
  } catch (e) {
    // A worktree made before the failure is left in place (it may hold a
    // branch git refused to remove) but NAMED, so it is not found by surprise.
    const where = left === null ? '' : ` — left behind: worktree ${left.dir}, branch ${left.branch}`;
    return { ok: false, error: `${String(e)}${where}` };
  }
}
