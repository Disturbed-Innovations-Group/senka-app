import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseModelCommand, resolvePin } from './daemon.ts';

test('/model pins a vendor, an exact model, or goes back to auto; other text is left alone', () => {
  assert.deepEqual(parseModelCommand('/model gpt'), { pick: { provider: 'gpt' }, rest: '' });
  assert.deepEqual(parseModelCommand('/model claude claude-opus-5-5 fix it'), { pick: { provider: 'claude', model: 'claude-opus-5-5' }, rest: 'fix it' });
  assert.deepEqual(parseModelCommand('/model auto'), { pick: null, rest: '' });
  assert.equal(parseModelCommand('/model nobody hi'), null);
  assert.equal(parseModelCommand('please /model gpt'), null);
});

test('the session keeps the last pinned worker, survives other mode records, and null clears it', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Store } = await import('./state.ts');
  const store = new Store(await mkdtemp(join(tmpdir(), 'pin-')));
  const id = await store.create('x', tmpdir(), []);
  const at = () => new Date().toISOString();
  assert.equal((await store.load(id))?.pinned, undefined);
  await store.append(id, { t: 'mode', at: at(), pick: { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' } });
  await store.append(id, { t: 'mode', at: at(), loop: false });
  assert.deepEqual((await store.load(id))?.pinned, { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' });
  await store.append(id, { t: 'mode', at: at(), pick: null });
  assert.equal((await store.load(id))?.pinned, undefined);
});

test('(a) a hand-picked model and effort stay in the session and run the next turn, queued or resumed', () => {
  const sent = resolvePin(undefined, 'claude', 'claude-opus-5-5', 'high', true, true);
  assert.deepEqual(sent.store, { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' });
  const pinned = sent.store!;
  // A queued message or a resume carries no pick of its own: the session's one runs.
  const next = resolvePin(pinned, undefined, undefined, undefined, true, false);
  assert.deepEqual([next.prefer, next.model, next.effort], ['claude', 'claude-opus-5-5', 'high']);
  assert.equal(next.store, undefined);
});

test('(b) an automatic choice pins only the company, never model or effort', () => {
  // Auto reaches the turn with no prefer: nothing is stored.
  assert.equal(resolvePin(undefined, undefined, undefined, undefined, true, true).store, undefined);
  // Company without a model: effort is dropped, only the company is stored.
  assert.deepEqual(resolvePin(undefined, 'gpt', undefined, 'high', true, true).store, { provider: 'gpt' });
});

test('(c) /model auto clears the pinned model and effort', async () => {
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Store } = await import('./state.ts');
  const store = new Store(await mkdtemp(join(tmpdir(), 'pin-')));
  const id = await store.create('x', tmpdir(), []);
  await store.append(id, { t: 'mode', at: new Date().toISOString(), pick: { provider: 'claude', model: 'claude-opus-5-5', effort: 'high' } });
  const cmd = parseModelCommand('/model auto')!;
  await store.append(id, { t: 'mode', at: new Date().toISOString(), pick: cmd.pick });
  assert.equal((await store.load(id))?.pinned, undefined);
  const after = resolvePin(undefined, undefined, undefined, undefined, true, true);
  assert.deepEqual([after.prefer, after.model, after.effort], [undefined, undefined, undefined]);
});
