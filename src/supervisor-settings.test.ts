import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DEFAULT_SUPERVISOR, parseSupervisor, pinFirst, readSupervisor, supervisorRoute, writeSupervisor } from './supervisor-settings.ts';
import type { ProviderConfig } from './providers.ts';

test('level A is the default; unknown vendors and stray fields fall back', () => {
  assert.deepEqual(readSupervisor(mkdtempSync(join(tmpdir(), 'sup-'))), DEFAULT_SUPERVISOR);
  assert.equal(DEFAULT_SUPERVISOR.everyTask, true);
  assert.deepEqual(parseSupervisor({ provider: 'gpt', model: 'x', everyTask: 'yes' }), { everyTask: true, provider: '', model: '' });
  assert.deepEqual(parseSupervisor({ provider: 'kimi', model: ' k3 ', everyTask: false }), { everyTask: false, provider: 'kimi', model: 'k3' });
});

test('a missing file reads as the fallback; a written one wins over it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-'));
  const off = { everyTask: false, provider: '', model: '' };
  assert.equal(readSupervisor(dir, off).everyTask, false);
  writeSupervisor(dir, { everyTask: true, provider: 'claude', model: '' });
  assert.deepEqual(readSupervisor(dir, off), { everyTask: true, provider: 'claude', model: '' });
});

test('the pinned vendor goes first and the others stay behind it', () => {
  const ids = (xs: readonly { id: string }[]): string[] => xs.map((x) => x.id);
  const order = [{ id: 'claude' }, { id: 'gpt' }, { id: 'kimi' }];
  assert.deepEqual(ids(pinFirst(order, 'kimi')), ['kimi', 'claude', 'gpt']);
  assert.deepEqual(ids(pinFirst(order, '')), ['claude', 'gpt', 'kimi']);
});

test('only the owner may change it, and only to a model the vendor has', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-'));
  const kimi = { id: 'kimi', label: 'Kimi', model: 'k3', tiers: { frontier: 'k3' } } as unknown as ProviderConfig;
  const call = async (actor: string, method: string, body: Record<string, unknown> = {}): Promise<{ status: number; value: Record<string, unknown> }> => {
    let out = { status: 0, value: {} as Record<string, unknown> };
    await supervisorRoute('/api/supervisor', { method } as IncomingMessage, {} as ServerResponse, actor, {
      stateRoot: dir,
      people: [{ name: 'ana', token: 't' } as never],
      providers: () => [kimi],
      up: () => ['kimi'],
      body: async () => body,
      json: (_r, status, value) => { out = { status, value: value as Record<string, unknown> }; return undefined; },
    });
    return out;
  };
  assert.equal((await call('ana', 'POST', { provider: 'kimi' })).status, 403);
  assert.equal((await call('owner', 'POST', { provider: 'kimi', model: 'nope' })).status, 400);
  const ok = await call('owner', 'POST', { provider: 'kimi', model: 'k3', everyTask: true });
  assert.equal(ok.status, 200);
  assert.deepEqual(readSupervisor(dir), { everyTask: true, provider: 'kimi', model: 'k3' });
  const read = await call('ana', 'GET');
  assert.deepEqual(read.value['choices'], [{ id: 'kimi', label: 'Kimi', models: ['k3'], up: true }]);
});
