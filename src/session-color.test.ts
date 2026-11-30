import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './state.ts';

test('the colour label: last record wins, empty clears it, and the rail listing carries it', async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-color-')));
  const id = await store.create('boja', process.cwd(), []);
  assert.equal((await store.load(id))?.color, undefined, 'no colour until one is given');
  await store.append(id, { t: 'color', at: new Date().toISOString(), color: 'red' });
  await store.append(id, { t: 'color', at: new Date().toISOString(), color: 'blue' });
  assert.equal((await store.load(id))?.color, 'blue');
  assert.equal((await store.list()).find((s) => s.id === id)?.color, 'blue');
  await store.append(id, { t: 'color', at: new Date().toISOString(), color: '' });
  assert.equal((await store.load(id))?.color, undefined);
  assert.equal((await store.list()).find((s) => s.id === id)?.color, undefined);
});
