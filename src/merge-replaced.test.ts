/**
 * A stopped merge whose session redid the work under ANOTHER branch name,
 * which then landed, is history -- not "needs you" with a "try again" that
 * merges the replaced code a second time.
 *
 * Measured 2026-10-12: job d5adf5ee (feat/copilot-vocabulary) stopped
 * needs-owner; the session redid it as feat/copilot-vocabulary-v3, which
 * landed (92ea59b6). The old row stayed on top as "needs you"; "try again"
 * after a ship it queued b75fc304 with the old tip, which failed its checks
 * and marked the Copilot session merge-failed for work long since in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MergeJob, MergeQueue } from './merge-jobs.ts';
import { replacedBy, supersededIds } from './merge-progress.ts';
import { mergeRoute, type MergeRouteDeps } from './merge-routes.ts';

const job = (id: string, state: MergeJob['state'], at: string, branch: string, over: Partial<MergeJob> = {}): MergeJob =>
  ({ id, repo: 'S', root: 'C:\\senka', where: 'C:\\nowhere', sessionId: 'f8ba', title: id, branch, tip: 't-' + id, target: 'development', state, words: state, at, updatedAt: at, attempt: 0, ...over }) as MergeJob;

const OLD = job('d5ad', 'needs-owner', '2026-10-12T00:15:00Z', 'feat/copilot-vocabulary');
const V3 = job('92ea', 'merged', '2026-10-12T01:14:00Z', 'feat/copilot-vocabulary-v3');

test('the same session landing the work under another branch name replaces the stopped job', () => {
  assert.equal(replacedBy([OLD, V3], OLD)?.id, '92ea');
  assert.equal(supersededIds([OLD, V3]).has('d5ad'), true, 'folded into earlier attempts, not "needs you"');
});

test('a "try again" of the replaced job (same branch, same tip, after the redo landed) is replaced too', () => {
  // Measured 2026-10-12: b75fc304 retried d5adf5ee at 06:18, after v3 landed at
  // 01:14 -- same tip. Compared on its own time it was "not replaced" and the
  // Copilot session kept "merge needs you".
  const RETRY = job('b75f', 'needs-owner', '2026-10-12T06:18:08Z', 'feat/copilot-vocabulary', { tip: OLD.tip });
  assert.equal(replacedBy([OLD, V3, RETRY], RETRY)?.id, '92ea');
  assert.equal(supersededIds([OLD, V3, RETRY]).has('b75f'), true);
  // New commits on the old branch after the redo are new work: not replaced.
  const NEWTIP = { ...RETRY, tip: 'moved' };
  assert.equal(replacedBy([OLD, V3, NEWTIP], NEWTIP), undefined);
  // A redo that landed before the FIRST stop of the run is not the redo.
  const EARLY_REDO = { ...V3, at: '2026-10-12T00:10:00Z' };
  assert.equal(replacedBy([OLD, EARLY_REDO, RETRY], RETRY), undefined);
});

test('what does NOT replace a stopped job', () => {
  // Another session's merge is another piece of work.
  assert.equal(replacedBy([OLD, { ...V3, sessionId: 'other' }], OLD), undefined);
  // A newer job that also stopped replaces nothing.
  assert.equal(replacedBy([OLD, { ...V3, state: 'needs-owner' }], OLD), undefined);
  // Landed BEFORE the job was made: it is not the redo.
  assert.equal(replacedBy([OLD, { ...V3, at: '2026-10-11T23:00:00Z' }], OLD), undefined);
  // A promotion to main is not answered by a merge into development.
  assert.equal(replacedBy([{ ...OLD, target: 'main' }, V3], { ...OLD, target: 'main' }), undefined);
  // Jobs from outside a session (mq.ps1, external) have no session to compare.
  const ext = { ...OLD, sessionId: 'external' };
  assert.equal(replacedBy([ext, { ...V3, sessionId: 'external' }], ext), undefined);
  // A job that landed is not "replaced".
  assert.equal(replacedBy([V3, job('later', 'merged', '2026-10-12T02:00:00Z', 'x')], V3), undefined);
  assert.equal(supersededIds([OLD]).has('d5ad'), false, 'alone, a stopped job still needs the owner');
});

async function retry(jobs: MergeJob[], url: string): Promise<{ answer: Record<string, unknown>; queued: string[] }> {
  const queued: string[] = [];
  let answer: Record<string, unknown> = {};
  const merges = { list: () => jobs, get: (id: string) => jobs.find((j) => j.id === id) } as unknown as MergeQueue;
  const d = {
    merges,
    enqueueMerge: async (_s: string, _t: string, _w: string, branch: string) => {
      queued.push(branch);
      return job('new', 'queued', '2026-10-12T06:18:08Z', branch);
    },
    json: (_res: ServerResponse, _status: number, value: unknown) => {
      answer = value as Record<string, unknown>;
      return undefined;
    },
    // git says the old branch still holds its commit (it was redone, not merged).
    measureJob: async () => ({ kind: 'open', tip: 't' }),
    settleSession: async () => null,
  } as unknown as MergeRouteDeps;
  const path = url.split('?')[0]!;
  const handled = await mergeRoute(path, { method: 'POST', url } as IncomingMessage, {} as ServerResponse, d);
  assert.equal(handled, true);
  return { answer, queued };
}

test('"try again" on a replaced job is refused and names the branch that landed; nothing is queued', async () => {
  const { answer, queued } = await retry([OLD, V3], '/api/merge-jobs/d5ad/retry');
  assert.equal(answer['ok'], false);
  assert.equal(answer['replacedBy'], 'feat/copilot-vocabulary-v3');
  assert.match(String(answer['error']), /already landed/);
  assert.deepEqual(queued, [], 'the replaced code is not queued again');
});

test('"try anyway" (?force=1) still queues it, and an unreplaced stopped job retries as before', async () => {
  const forced = await retry([OLD, V3], '/api/merge-jobs/d5ad/retry?force=1');
  assert.equal(forced.answer['ok'], true);
  assert.deepEqual(forced.queued, ['feat/copilot-vocabulary']);

  const plain = await retry([OLD], '/api/merge-jobs/d5ad/retry');
  assert.equal(plain.answer['ok'], true);
  assert.deepEqual(plain.queued, ['feat/copilot-vocabulary']);
});
