/**
 * Ship it for a TICKED branch that conflicts with production (owner, 2026-11-16:
 * "ne smeš da kažeš ne može"). Production and the ticked work are combined on a
 * copy by the reviewed resolver, that copy lands in the integration branch
 * first, and only then is it promoted -- so production still takes only what
 * integration holds, and nothing that was not ticked rides along.
 */
import type { MergeJob, Resolution } from './merge-jobs.ts';

export interface PartialHealDeps {
  /** Merge production into a copy of the ticked tip and resolve it (resolveConflict). */
  resolve(): Promise<Resolution>;
  /** Queue the combined copy into integration and run it now; its finished job. */
  landInIntegration(branch: string): Promise<MergeJob | { readonly error: string } | undefined>;
  tipOf(branch: string): Promise<string>;
}

export async function healPartialShip(deps: PartialHealDeps): Promise<{ readonly branch: string; readonly tip: string } | { readonly why: string }> {
  const r = await deps.resolve();
  if (!r.ok) {
    await r.cleanup().catch(() => null);
    return { why: `production and the ticked work could not be combined: ${r.why}` };
  }
  const landed = await deps.landInIntegration(r.branch);
  if (landed === undefined || 'error' in landed || (landed.state !== 'merged' && landed.state !== 'already-merged')) {
    const why = landed === undefined ? 'its job is gone' : 'error' in landed ? landed.error : (landed.reason ?? landed.words ?? landed.state);
    await r.cleanup().catch(() => null);
    return { why: `the combined copy did not land in the integration branch first: ${why}` };
  }
  return { branch: r.branch, tip: await deps.tipOf(r.branch) };
}
