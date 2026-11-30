/**
 * Cloud schedules through the owner's real sign-in (local stack): the RPCs
 * the panel uses, the refusal of an unsupported spec, and that no client can
 * run the planner itself.
 *
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621  SENKA_CLOUD_TEST_KEY=<anon key>
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { cloudScheduleApi } from './cloud-schedules.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const skipLive = URL_ !== '' && KEY !== '' ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(n: string): string | null {
    return this.map.get(n) ?? null;
  }
  async set(n: string, v: string): Promise<void> {
    this.map.set(n, v);
  }
  async delete(n: string): Promise<boolean> {
    return this.map.delete(n);
  }
  reason(): string | null {
    return null;
  }
}

const roots: string[] = [];
const clouds: Cloud[] = [];
after(async () => {
  for (const c of clouds) c.stop();
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function account(tag: string): Promise<Cloud> {
  const root = await mkdtemp(join(tmpdir(), 'senka-sched-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  clouds.push(c);
  await c.load();
  await c.setConfig(URL_, KEY);
  await c.signUp(`${tag}-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  return c;
}

it('live cloud reachable (cloud schedules)', { skip: skipLive }, () => {});

describe('cloud schedules, as the owner, against a real Supabase', { skip: skipLive }, () => {
  it('create -> list (planned in the future, in its tz) -> pause -> resume -> remove; unsupported refused; planner not callable', async () => {
    const owner = await account('owner');
    const api = cloudScheduleApi(owner);
    const id = await api.create('Morning check', 'Anything risky in yesterday\'s merges?', 'daily 09:00', 'Europe/Belgrade', null);
    let rows = await api.list();
    const row = rows.find((r) => r.id === id);
    assert.ok(row !== undefined);
    assert.equal(row.spec, 'daily 09:00');
    assert.ok(Date.parse(row.next_run_at) > Date.now(), 'planned in the future');
    assert.equal(new Date(row.next_run_at).toLocaleTimeString('en-GB', { timeZone: 'Europe/Belgrade', hour: '2-digit', minute: '2-digit' }), '09:00');

    assert.equal(await api.setEnabled(id, false), true);
    assert.equal((await api.list()).find((r) => r.id === id)?.enabled, false);
    assert.equal(await api.setEnabled(id, true), true);

    await assert.rejects(api.create('Bad', 'q', 'every 1m', 'Europe/Belgrade', null), /2 minutes/);
    await assert.rejects(api.create('Cron', 'q', '*/5 * * * *', 'Europe/Belgrade', null), /unsupported schedule/);

    // The planner belongs to the database alone.
    await assert.rejects(owner.rpc('schedule_fire', { p_now: new Date().toISOString() }), /permission denied|42501/);

    // Someone else sees none of it and cannot change it.
    const other = await account('other');
    const otherApi = cloudScheduleApi(other);
    assert.equal((await otherApi.list()).length, 0);
    assert.equal(await otherApi.setEnabled(id, false), false);
    assert.equal(await otherApi.remove(id), false);

    assert.equal(await api.remove(id), true);
    rows = await api.list();
    assert.equal(rows.some((r) => r.id === id), false);
  });
});
