/**
 * Where the work stands in git, measured, for the reviewer.
 *
 * Measured 2026-10-23: the worker handed its commit to the merge queue (whose
 * tool says "do not wait"), the merge landed seven minutes before the review,
 * and the reviewer -- reading only the report written before it landed --
 * asked the worker to wait for that merge and prove it. The system knows;
 * the reviewer is told, so no fix round is spent on it.
 */
import { execFile } from 'node:child_process';
import { gitBin } from './git-bin.ts';

const run = (dir: string, args: readonly string[]): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(gitBin(), ['-C', dir, ...args], { windowsHide: true, timeout: 15_000 }, (err, stdout) => resolve(err === null ? String(stdout).trim() : null));
  });

/** Undefined when git cannot say (not a repository, no integration branch): nothing is invented. */
export async function landedNote(dir: string, integration = 'development'): Promise<string | undefined> {
  const head = await run(dir, ['rev-parse', '--short', 'HEAD']);
  if (head === null) return undefined;
  const branch = (await run(dir, ['branch', '--show-current'])) ?? '';
  const status = await run(dir, ['status', '--short']);
  const changes = status === null ? 'working tree status unavailable' : status === '' ? 'no uncommitted changes' : 'uncommitted changes exist';
  const lines = [`HEAD ${head}${branch !== '' ? ` on ${branch}` : ''}; ${changes}.`];
  if ((await run(dir, ['rev-parse', '--verify', '--quiet', integration])) !== null) {
    const landed = await run(dir, ['merge-base', '--is-ancestor', 'HEAD', integration]);
    // merge-base exits 1 for "not an ancestor" (err), so null means "no" here; both are measured.
    lines.push(landed !== null ? `HEAD is already in ${integration}.` : `HEAD is NOT (yet) in ${integration}.`);
  }
  return lines.join(' ');
}
