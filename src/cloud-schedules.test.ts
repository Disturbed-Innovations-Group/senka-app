/**
 * Cloud schedules from the desktop's side (cloud-schedules.ts): which specs
 * move, and that a move never leaves a schedule firing in both places or in
 * neither. Uses the REAL Schedules store (schedules.json in a temp folder), so
 * "paused" is what is on disk, not a flag in memory. The planner itself is
 * tested in SQL (cloud/supabase/tests/cloud_schedules.test.sql).
 */

import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { cloudSpecOf, moveToCloud, releaseMoved, resumeGuarded, type CloudScheduleRow } from './cloud-schedules.ts';
import { MovedToCloudError, MovedUnderOtherAccountError, Schedules } from './schedule.ts';

async function store(spec = '0 9 * * *'): Promise<{ schedules: Schedules; dir: string; id: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'cloud-sched-'));
  const schedules = new Schedules(dir);
  const s = await schedules.add({ name: 'Morning check', spec, prompt: 'Summarise the open TODO items', repo: dir, createdBy: 'owner' });
  return { schedules, dir, id: s.id };
}

/** What a FRESH reader sees on disk -- the state a restarted daemon starts from. */
async function onDisk(dir: string, id: string): Promise<{ enabled: boolean }> {
  const file = JSON.parse(await readFile(join(dir, 'schedules.json'), 'utf8')) as { schedules: { id: string; enabled: boolean }[] };
  return file.schedules.find((s) => s.id === id)!;
}

describe('cloudSpecOf', () => {
  for (const [local, cloud] of [
    ['every 2m', 'every 2m'],
    ['every 3h', 'every 3h'],
    ['0 9 * * *', 'daily 09:00'],
    ['30 8 * * 1-5', 'weekdays 08:30'],
  ] as const) {
    it(`"${local}" -> "${cloud}"`, () => assert.deepEqual(cloudSpecOf(local), { ok: true, spec: cloud }));
  }
  for (const local of ['every 1m', 'in 30m', 'at 2026-10-07T09:00', '0 9 1 * *', '*/5 * * * *', '0 9 * * 1,3']) {
    it(`"${local}" is refused with a reason, never rewritten`, () => {
      const r = cloudSpecOf(local);
      assert.equal(r.ok, false);
      assert.ok(!r.ok && r.why.length > 10);
    });
  }
});

describe('moveToCloud', () => {
  const none = async (): Promise<CloudScheduleRow[]> => [];
  const row = (localId: string): CloudScheduleRow => ({
    id: 'cloud-1', name: 'Morning check', spec: 'daily 09:00', tz: 'Europe/Belgrade', enabled: true,
    next_run_at: '2026-10-07T07:00:00Z', last_fired_at: null, last_error: null, local_id: localId, payload: {},
  });

  it('pauses here (on disk) BEFORE the cloud row exists, then creates it with the cloud spec and this machine\'s zone', async () => {
    const { schedules, dir, id } = await store();
    let enabledWhenCreated: boolean | null = null;
    const r = await moveToCloud(schedules, {
      list: none,
      create: async (name, question, spec, tz, localId, enabled) => {
        enabledWhenCreated = (await onDisk(dir, id)).enabled;
        assert.deepEqual([name, question, spec, tz, localId, enabled], ['Morning check', 'Summarise the open TODO items', 'daily 09:00', 'Europe/Belgrade', id, true]);
        return 'cloud-1';
      },
    }, id, 'Europe/Belgrade');
    assert.equal(r.ok, true);
    assert.equal(enabledWhenCreated, false, 'local firing was off on disk before the cloud schedule existed');
    assert.equal((await onDisk(dir, id)).enabled, false, 'and stays off: a restart cannot resume it');
  });

  it('once moved, NO path can resume it here while the cloud copy exists; removing the copy releases it', async () => {
    const { schedules, id } = await store();
    await moveToCloud(schedules, { list: none, create: async () => 'cloud-9' }, id);
    await assert.rejects(schedules.resume(id), MovedToCloudError, 'the route, the panel and the model tool all end in resume()');
    assert.equal((await schedules.get(id))?.cloudId, 'cloud-9');
    await schedules.clearMoved(id);
    const back = await schedules.resume(id);
    assert.equal(back?.enabled, true);
  });

  it('the cloud refusing it resumes it here, and says so -- never running nowhere', async () => {
    const { schedules, dir, id } = await store();
    const r = await moveToCloud(schedules, { list: none, create: async () => Promise.reject(new Error('quota')) }, id);
    assert.ok(!r.ok && /not moved: quota.*runs here again/.test(r.error));
    assert.equal((await onDisk(dir, id)).enabled, true);
  });

  it('the answer lost AFTER the cloud created it: found by its local id, NOT resumed here (would fire twice)', async () => {
    const { schedules, dir, id } = await store();
    const r = await moveToCloud(schedules, { list: async () => [row(id)], create: async () => Promise.reject(new Error('could not reach the cloud')) }, id);
    assert.equal(r.ok, true);
    assert.equal((await onDisk(dir, id)).enabled, false);
  });

  it('the cloud cannot even be asked: stays PAUSED here and says the state is unknown', async () => {
    const { schedules, dir, id } = await store();
    const r = await moveToCloud(schedules, { list: async () => Promise.reject(new Error('offline')), create: async () => Promise.reject(new Error('offline')) }, id);
    assert.ok(!r.ok && /state unknown/.test(r.error));
    assert.equal((await onDisk(dir, id)).enabled, false);
  });

  it('a name already used in the cloud is said in words, not as a database error', async () => {
    const { schedules, id } = await store();
    const r = await moveToCloud(schedules, { list: none, create: async () => Promise.reject(new Error('a cloud schedule named "Morning check" already exists')) }, id);
    assert.ok(!r.ok && /already exists -- rename one of them/.test(r.error));
  });

  it('a spec with no exact cloud form is refused BEFORE anything is paused', async () => {
    const { schedules, dir, id } = await store('0 9 1 * *');
    let called = false;
    const r = await moveToCloud(schedules, { list: none, create: async () => ((called = true), 'x') }, id);
    assert.ok(!r.ok && r.status === 400);
    assert.equal(called, false);
    assert.equal((await onDisk(dir, id)).enabled, true);
  });

  it('a schedule that watches for a change is refused BEFORE anything is paused: it runs on this PC only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cloud-sched-'));
    const schedules = new Schedules(dir);
    const s = await schedules.add({ name: 'Watch main', spec: 'every 5m', prompt: 'Say what changed', repo: dir, createdBy: 'owner', watch: { kind: 'url', target: 'https://example.com/' } });
    let called = false;
    const r = await moveToCloud(schedules, { list: none, create: async () => ((called = true), 'x') }, s.id);
    assert.ok(!r.ok && r.status === 400 && /runs on this PC only/.test(r.error));
    assert.equal(called, false);
    assert.equal((await onDisk(dir, s.id)).enabled, true);
  });

  it('a paused schedule moves PAUSED, and stays paused here if the move fails', async () => {
    const { schedules, dir, id } = await store();
    await schedules.pause(id);
    let enabledArg: boolean | undefined;
    await moveToCloud(schedules, { list: none, create: async (_n, _q, _s, _t, _l, enabled) => ((enabledArg = enabled), 'c') }, id);
    assert.equal(enabledArg, false);
    const r = await moveToCloud(schedules, { list: none, create: async () => Promise.reject(new Error('offline')) }, id);
    assert.ok(!r.ok && /stays paused here, as it was/.test(r.error));
    assert.equal((await onDisk(dir, id)).enabled, false);
  });
});

describe('resumeGuarded / releaseMoved', () => {
  const copyOf = (localId: string, id = 'cloud-9'): CloudScheduleRow => ({
    id, name: 'Morning check', spec: 'daily 09:00', tz: 'Europe/Belgrade', enabled: true,
    next_run_at: '2026-10-07T07:00:00Z', last_fired_at: null, last_error: null, local_id: localId, payload: {},
  });

  it('refuses a resume when the cloud has a copy the local record lost, and records it again', async () => {
    const { schedules, id } = await store();
    await schedules.pause(id); // moved, but markMoved never landed: no cloudId here
    await assert.rejects(resumeGuarded(schedules, { list: async () => [copyOf(id)] }, id), MovedToCloudError);
    assert.equal((await schedules.get(id))!.enabled, false);
    assert.equal((await schedules.get(id))!.cloudId, 'cloud-9');
    // Now refused locally too, without asking the cloud.
    await assert.rejects(resumeGuarded(schedules, undefined, id), MovedToCloudError);
  });

  it('resumes when the cloud has no copy, and falls back to the local record when the cloud cannot be asked', async () => {
    const { schedules, id } = await store();
    await schedules.pause(id);
    assert.equal((await resumeGuarded(schedules, { list: async () => [] }, id))!.enabled, true);
    await schedules.pause(id);
    assert.equal((await resumeGuarded(schedules, { list: async () => Promise.reject(new Error('offline')) }, id))!.enabled, true);
  });

  it('release clears a stale mark only after the cloud confirms the copy is gone', async () => {
    const { schedules, id } = await store();
    await schedules.markMoved(id, 'cloud-9');
    const held = await releaseMoved(schedules, { list: async () => [copyOf(id)] }, id);
    assert.ok(!held.ok && held.status === 409);
    const unknown = await releaseMoved(schedules, { list: async () => Promise.reject(new Error('offline')) }, id);
    assert.ok(!unknown.ok && unknown.status === 502);
    assert.equal((await schedules.get(id))!.cloudId, 'cloud-9');
    const r = await releaseMoved(schedules, { list: async () => [] }, id);
    assert.ok(r.ok && r.schedule.cloudId === undefined && r.schedule.enabled === false);
  });
});

// The cloud list shows only the signed-in account's rows. A schedule moved
// while account A was signed in must not be released or resumed by account B
// on the same PC: B's empty list is not proof that A's copy is gone (-273).
describe('moved under another cloud account', () => {
  const asUser = (userId: string | null, rows: CloudScheduleRow[] = []) => ({ list: async () => rows, userId: () => userId });

  it('moveToCloud records which cloud account made the copy', async () => {
    const { schedules, id } = await store();
    const r = await moveToCloud(schedules, { ...asUser('user-a'), create: async () => 'cloud-1' }, id);
    assert.ok(r.ok);
    const s = (await schedules.get(id))!;
    assert.equal(s.cloudId, 'cloud-1');
    assert.equal(s.cloudUserId, 'user-a');
  });

  it("under account B, a schedule moved by A is neither resumed nor released -- B's empty list proves nothing", async () => {
    const { schedules, id } = await store();
    await schedules.markMoved(id, 'cloud-9', 'user-a');
    await assert.rejects(resumeGuarded(schedules, asUser('user-b'), id), MovedUnderOtherAccountError);
    const held = await releaseMoved(schedules, asUser('user-b'), id);
    assert.ok(!held.ok && held.status === 409 && /another cloud account/.test(held.error));
    const s = (await schedules.get(id))!;
    assert.equal(s.enabled, false);
    assert.equal(s.cloudId, 'cloud-9');
    assert.equal(s.cloudUserId, 'user-a');
  });

  it('the same account goes through the ordinary cloud check, and a sign-out still refuses on the local record alone', async () => {
    const { schedules, id } = await store();
    await schedules.markMoved(id, 'cloud-9', 'user-a');
    // A, whose list shows no copy any more: released, and the account mark goes with the move mark.
    const r = await releaseMoved(schedules, asUser('user-a'), id);
    assert.ok(r.ok && r.schedule.cloudId === undefined && r.schedule.cloudUserId === undefined);
    // Nobody signed in: no account to compare, so the recorded move itself refuses the resume (the base refusal, not the account one).
    await schedules.markMoved(id, 'cloud-9', 'user-a');
    await assert.rejects(
      resumeGuarded(schedules, asUser(null), id),
      (e: unknown) => e instanceof MovedToCloudError && !(e instanceof MovedUnderOtherAccountError),
    );
  });
});

// The planner's own test, in the local stack's database (time injected,
// everything rolled back). Set SENKA_CLOUD_DB_CONTAINER=supabase_db_senka-cloud.
const container = process.env['SENKA_CLOUD_DB_CONTAINER'] ?? '';
describe('cloud schedule planner (SQL)', { skip: container === '' ? 'set SENKA_CLOUD_DB_CONTAINER to the local stack database container' : false }, () => {
  it('every/catch-up/DST/weekdays/refusals/paused all hold', () => {
    const sql = fileURLToPath(new URL('../cloud/supabase/tests/cloud_schedules.test.sql', import.meta.url));
    const out = execFileSync('docker', ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1'], {
      input: execFileSync(process.platform === 'win32' ? 'cmd' : 'cat', process.platform === 'win32' ? ['/c', 'type', sql] : [sql]),
      stdio: ['pipe', 'pipe', 'pipe'],
    }).toString();
    assert.match(out, /ROLLBACK/);
  });
});
