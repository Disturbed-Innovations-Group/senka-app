import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliveryEvidence } from './delivery-evidence.ts';

const source = {
  target: 'development',
  productionRef: 'origin/main',
  liveSource: 'build-info',
  edgeSource: 'edge versions',
};

test('delivery evidence keeps four independent measured answers', () => {
  const e = deliveryEvidence({ ...source, ahead: 0, production: true, live: false, edge: true });
  assert.equal(e.development.status, true);
  assert.equal(e.productionBranch.status, true);
  assert.equal(e.liveSite.status, false);
  assert.equal(e.edge.status, true);
});

test('missing proof stays unknown, never becomes not shipped or successful', () => {
  const e = deliveryEvidence({ ...source, ahead: null, productionRef: null, production: true, live: null, edge: null });
  assert.equal(e.development.status, null);
  assert.equal(e.productionBranch.status, null);
  assert.equal(e.liveSite.status, null);
  assert.equal(e.edge.status, null);
  assert.match(e.productionBranch.source, /no separate production branch/);
});

test('each failed stage remains visible by itself', () => {
  const e = deliveryEvidence({ ...source, ahead: 2, production: false, live: false, edge: false });
  assert.deepEqual(
    [e.development.status, e.productionBranch.status, e.liveSite.status, e.edge.status],
    [false, false, false, false],
  );
});
