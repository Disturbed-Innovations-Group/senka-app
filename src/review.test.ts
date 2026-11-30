/**
 * Review mode: the model proposes, a human accepts, and only then does anything
 * reach the disk. The dangerous cases are the ones where a proposal is applied
 * to a file that is no longer what the model saw.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute, applyProposal, type FileProposal } from './tools.ts';
import { runAgentLoop } from './agent-loop.ts';
import type { PolicyContext } from './policy.ts';
import type { Provider, Turn } from './providers.ts';

async function workspace(reviewWrites: boolean): Promise<PolicyContext> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-review-'));
  return { workDir: dir, scope: [], reviewWrites };
}

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

function scripted(turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id: 'fake',
    capabilities: ['write'],
    async send(): Promise<Turn> {
      return turns[i++] ?? { text: 'nothing further', toolCalls: [], stop: 'end' };
    },
  };
}

test('with review on, a write does NOT reach the disk', async () => {
  const ctx = await workspace(true);
  const r = await execute({ tool: 'write', input: { path: 'new.txt', content: 'hello' } }, ctx);

  assert.equal(r.ok, false);
  if (r.ok || !('needsReview' in r)) return assert.fail('expected a proposal');
  assert.equal(r.proposal.path, 'new.txt');
  assert.equal(r.proposal.after, 'hello');
  assert.equal(r.proposal.isNew, true);

  await assert.rejects(() => readFile(join(ctx.workDir, 'new.txt'), 'utf8'), 'nothing was written');
});

test('with review off, the same write lands immediately', async () => {
  const ctx = await workspace(false);
  const r = await execute({ tool: 'write', input: { path: 'new.txt', content: 'hello' } }, ctx);

  assert.equal(r.ok, true);
  assert.equal(await readFile(join(ctx.workDir, 'new.txt'), 'utf8'), 'hello');
});

test('an accepted proposal writes exactly what was shown', async () => {
  const ctx = await workspace(true);
  await writeFile(join(ctx.workDir, 'f.txt'), 'original', 'utf8');

  const r = await execute({ tool: 'edit', input: { path: 'f.txt', old: 'original', new: 'changed' } }, ctx);
  assert.ok(!r.ok && 'needsReview' in r);
  if (r.ok || !('needsReview' in r)) return;

  assert.equal(r.proposal.before, 'original');
  assert.equal(r.proposal.after, 'changed');

  const applied = await applyProposal(r.proposal, ctx);
  assert.equal(applied.ok, true);
  assert.equal(await readFile(join(ctx.workDir, 'f.txt'), 'utf8'), 'changed');
});

test('a file changed since the diff was produced REFUSES the apply', async () => {
  // A human approved a diff against a specific state. Writing `after` over
  // something else is a different change, and would destroy whatever appeared in
  // between -- another session, the editor, a rebase.
  const ctx = await workspace(true);
  await writeFile(join(ctx.workDir, 'f.txt'), 'original', 'utf8');

  const r = await execute({ tool: 'edit', input: { path: 'f.txt', old: 'original', new: 'changed' } }, ctx);
  if (r.ok || !('needsReview' in r)) return assert.fail('expected a proposal');

  // Someone else edits the file while the human is looking at the diff.
  await writeFile(join(ctx.workDir, 'f.txt'), 'somebody elses work', 'utf8');

  const applied = await applyProposal(r.proposal, ctx);
  assert.equal(applied.ok, false);
  if (applied.ok || 'needsApproval' in applied || 'needsReview' in applied) return;
  assert.match(applied.error, /changed since this diff was produced/);
  assert.equal(await readFile(join(ctx.workDir, 'f.txt'), 'utf8'), 'somebody elses work', 'their work survives');
});

test('a new-file proposal refuses if something created that file meanwhile', async () => {
  const ctx = await workspace(true);
  const r = await execute({ tool: 'write', input: { path: 'fresh.txt', content: 'mine' } }, ctx);
  if (r.ok || !('needsReview' in r)) return assert.fail('expected a proposal');

  await writeFile(join(ctx.workDir, 'fresh.txt'), 'someone got there first', 'utf8');

  const applied = await applyProposal(r.proposal, ctx);
  assert.equal(applied.ok, false);
  assert.equal(await readFile(join(ctx.workDir, 'fresh.txt'), 'utf8'), 'someone got there first');
});

test('a deleted file refuses the apply rather than recreating it', async () => {
  const ctx = await workspace(true);
  await writeFile(join(ctx.workDir, 'gone.txt'), 'here', 'utf8');
  const r = await execute({ tool: 'edit', input: { path: 'gone.txt', old: 'here', new: 'there' } }, ctx);
  if (r.ok || !('needsReview' in r)) return assert.fail('expected a proposal');

  await rm(join(ctx.workDir, 'gone.txt'));

  const applied = await applyProposal(r.proposal, ctx);
  assert.equal(applied.ok, false);
  if (applied.ok || 'needsApproval' in applied || 'needsReview' in applied) return;
  assert.match(applied.error, /no longer exists/);
});

test('policy runs AGAIN at apply time, not only at proposal time', async () => {
  // The scope could have narrowed since the model asked. A proposal is not a permit.
  const ctx = await workspace(true);
  const r = await execute({ tool: 'write', input: { path: 'a.ts', content: 'x' } }, ctx);
  if (r.ok || !('needsReview' in r)) return assert.fail('expected a proposal');

  const narrowed: PolicyContext = { ...ctx, scope: ['src/only-here'] };
  const applied = await applyProposal(r.proposal, narrowed);

  assert.equal(applied.ok, false);
  if (applied.ok || 'needsApproval' in applied || 'needsReview' in applied) return;
  assert.match(applied.error, /Refused by policy/);
});

test('the loop STOPS at a proposal and hands it up', async () => {
  const ctx = await workspace(true);
  const out = await runAgentLoop({
    provider: scripted([
      call('write', { path: 'x.ts', content: 'export const x = 1;' }),
      call('done', { report: 'should not get here' }),
    ]),
    ctx,
    system: 'test',
    task: 'write x.ts',
  });

  assert.equal(out.status, 'review');
  assert.equal(out.proposal?.path, 'x.ts');
  // The model is told the change is pending, so a later step cannot read the file
  // back and conclude its own edit failed.
  assert.match(out.report, /Waiting for review/);
});

test('a rejected proposal leaves the file untouched', async () => {
  const ctx = await workspace(true);
  await writeFile(join(ctx.workDir, 'keep.txt'), 'as it was', 'utf8');

  const r = await execute({ tool: 'edit', input: { path: 'keep.txt', old: 'as it was', new: 'meddled' } }, ctx);
  if (r.ok || !('needsReview' in r)) return assert.fail('expected a proposal');

  // Rejection is simply never calling applyProposal.
  assert.equal(await readFile(join(ctx.workDir, 'keep.txt'), 'utf8'), 'as it was');
});

test('proposals carry distinct ids', async () => {
  const ctx = await workspace(true);
  const a = await execute({ tool: 'write', input: { path: 'a.txt', content: '1' } }, ctx);
  const b = await execute({ tool: 'write', input: { path: 'b.txt', content: '2' } }, ctx);
  if (a.ok || !('needsReview' in a) || b.ok || !('needsReview' in b)) return assert.fail('expected proposals');

  assert.notEqual(a.proposal.id, b.proposal.id);
});

test('review does not weaken the scope or secret rules', async () => {
  const ctx: PolicyContext = { workDir: 'C:\\work', scope: ['src'], reviewWrites: true };

  const escape = await execute({ tool: 'write', input: { path: 'docs/outside.txt', content: 'x' } }, ctx);
  assert.equal(escape.ok, false);
  assert.ok(!('needsReview' in escape), 'a denied path must not become a reviewable proposal');

  const secret = await execute({ tool: 'write', input: { path: '.env.local', content: 'x' } }, ctx);
  assert.equal(secret.ok, false);
  assert.ok(!('needsReview' in secret));
});

test('a proposal for an unchanged file still applies cleanly', async () => {
  const ctx = await workspace(true);
  await writeFile(join(ctx.workDir, 'same.txt'), 'body', 'utf8');
  const r = await execute({ tool: 'write', input: { path: 'same.txt', content: 'body v2' } }, ctx);
  if (r.ok || !('needsReview' in r)) return assert.fail('expected a proposal');

  const applied = await applyProposal(r.proposal as FileProposal, ctx);
  assert.equal(applied.ok, true);
  assert.equal(await readFile(join(ctx.workDir, 'same.txt'), 'utf8'), 'body v2');
});
