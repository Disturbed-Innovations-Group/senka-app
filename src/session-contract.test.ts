import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateSessionContract } from './session-contract.ts';
import { Store } from './state.ts';

test('a legacy session without a contract still loads and is listed as undefined, not rejected', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-contract-'));
  try {
    const store = new Store(root);
    const old = await store.create('old', 'C:/repo', []);
    const neu = await store.create('new', 'C:/repo-wt/x', [], false, true, true, undefined, undefined, { goal: 'g', doneWhen: 'd', folder: 'C:/repo-wt/x' });
    assert.ok(await store.load(old), 'the legacy session is readable');
    const rows = new Map((await store.list()).map((r) => [r.id, r.contractDefined]));
    assert.equal(rows.get(old), false);
    assert.equal(rows.get(neu), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const valid = { goal: 'Fix delivery status', doneWhen: 'All measured states and tests pass', folder: 'C:/repo-wt/session-x' };

test('a complete session contract is accepted and trimmed', () => {
  assert.deepEqual(validateSessionContract({ goal: '  Fix it  ', doneWhen: '  Tests pass  ', folder: '  C:/wt  ' }), {
    ok: true,
    contract: { goal: 'Fix it', doneWhen: 'Tests pass', folder: 'C:/wt' },
  });
});

test('a work session without a goal is rejected', () => {
  assert.deepEqual(validateSessionContract({ ...valid, goal: ' ' }), { ok: false, why: 'A work session needs a goal.' });
});

test('a work session without completion criteria is rejected', () => {
  assert.deepEqual(validateSessionContract({ ...valid, doneWhen: '' }), { ok: false, why: 'A work session needs completion criteria.' });
});

test('a work session without an explicit folder is rejected', () => {
  assert.deepEqual(validateSessionContract({ ...valid, folder: undefined }), { ok: false, why: 'A work session needs its own explicit folder.' });
});
