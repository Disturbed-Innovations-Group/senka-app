/**
 * Two failures in a row at the same class send the next auto turn one class up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { escalateAfterFailures } from './classify.ts';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const o = (status: string, klass?: string) => ({ status, ...(klass !== undefined ? { klass } : {}) });

test('two failures at one class climb one step; anything else does not', () => {
  assert.deepEqual(escalateAfterFailures('standard', [o('failed', 'standard'), o('failed', 'standard')]).klass, 'hard');
  assert.equal(escalateAfterFailures('standard', [o('failed', 'standard')]).escalated, false, 'one failure is not a pattern');
  assert.equal(
    escalateAfterFailures('standard', [o('failed', 'standard'), o('done', 'standard'), o('failed', 'standard')]).escalated,
    false,
    'a success in between clears it',
  );
  // A failure at the escalated class climbs again -- never back down.
  assert.equal(escalateAfterFailures('standard', [o('failed', 'standard'), o('failed', 'standard'), o('failed', 'hard')]).klass, 'frontier');
  assert.equal(escalateAfterFailures('standard', [o('failed', 'standard'), o('failed', 'hard')]).klass, 'frontier', 'one above the strongest in the run');
  assert.equal(escalateAfterFailures('frontier', [o('failed', 'frontier'), o('exhausted', 'frontier')]).klass, 'frontier', 'nothing above the top');
  // A request already stronger than the escalation keeps its own class.
  assert.equal(escalateAfterFailures('frontier', [o('failed', 'light'), o('failed', 'light')]).klass, 'frontier');
  // Explicit turns carry no class and do not count either way.
  assert.equal(escalateAfterFailures('light', [o('failed', 'light'), o('done'), o('failed', 'light')]).klass, 'standard');
});

test('a supervisor rejection is a failure of its task, not hidden by the done before it', () => {
  const recent = [o('done', 'hard'), o('rejected', 'hard'), o('done', 'hard'), o('rejected', 'hard')];
  assert.equal(escalateAfterFailures('hard', recent).klass, 'frontier');
});

test('in the daemon: failures climb standard -> hard -> frontier, and a success resets', async () => {
  let n = 0;
  const flaky: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write'],
    async send(): Promise<Turn> {
      n++;
      // Not a ProviderFailure: the loop reports it as the TASK failing.
      if (n <= 3) throw new Error('the task broke');
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
    },
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-esc-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-esc-work-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [flaky], system: 't' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    for (let i = 0; i < 5; i++) await post(`/api/session/${id}/send`, { text: 'rename the button label' });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: { t: string; status?: string; klass?: string }[] };
    const outcomes = snap.records.filter((r) => r.t === 'outcome');
    assert.deepEqual(
      outcomes.map((r) => `${r.status}@${r.klass}`),
      ['failed@standard', 'failed@standard', 'failed@hard', 'done@frontier', 'done@standard'],
      'climbs while it fails, and the next request after a success is back at its own class',
    );
  } finally {
    await close();
  }
});
