import { test } from 'node:test';
import assert from 'node:assert/strict';
import { healPartialShip } from './ship-heal.ts';
import type { MergeJob } from './merge-jobs.ts';

const job = (state: string) => ({ state }) as unknown as MergeJob;

test('a ticked branch that conflicts with production lands in integration first, then ships the combined copy', async () => {
  const order: string[] = [];
  let cleaned = false;
  const r = await healPartialShip({
    resolve: async () => (order.push('resolve'), { ok: true, branch: 'ship/x--resolved-1', cleanup: async () => ((cleaned = true), null) }),
    landInIntegration: async (b) => (order.push(`land ${b}`), job('merged')),
    tipOf: async () => 'abc',
  });
  assert.deepEqual(r, { branch: 'ship/x--resolved-1', tip: 'abc' });
  assert.deepEqual(order, ['resolve', 'land ship/x--resolved-1']);
  assert.equal(cleaned, false);
});

test('a combination the resolver refuses, or integration does not take, is said and cleaned up', async () => {
  let cleaned = 0;
  const cleanup = async () => (cleaned++, null);
  const refused = await healPartialShip({
    resolve: async () => ({ ok: false, why: 'review said no', infra: false, cleanup }),
    landInIntegration: async () => assert.fail('must not land'),
    tipOf: async () => 'x',
  });
  assert.match('why' in refused ? refused.why : '', /could not be combined: review said no/);
  const notLanded = await healPartialShip({
    resolve: async () => ({ ok: true, branch: 'b', cleanup }),
    landInIntegration: async () => ({ ...job('failed'), reason: 'proof red' }) as MergeJob,
    tipOf: async () => 'x',
  });
  assert.match('why' in notLanded ? notLanded.why : '', /did not land in the integration branch first: proof red/);
  assert.equal(cleaned, 2);
});
