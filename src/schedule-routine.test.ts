/**
 * Routines through the schedule routes (rutina iz posla urađenog jednom,
 * 2026-12-05): Test runs an approved routine without a new approval, a
 * changed one answers 409 needsApproval, a full hour answers 429, and only
 * the owner's /approve writes a new pin.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Schedules, MAX_FIRES_PER_HOUR, routinePrompt, type Schedule, type RoutinePin } from './schedule.ts';
import { scheduleRoute, type ScheduleRouteDeps } from './schedule-routes.ts';

function harness(schedules: Schedules, current: () => RoutinePin, body: Record<string, unknown> = {}) {
  const fired: Schedule[] = [];
  let last: { status: number; value: Record<string, unknown> } = { status: 0, value: {} };
  const deps: ScheduleRouteDeps = {
    schedules,
    people: [],
    isBusy: () => false,
    fireNow: (s) => void fired.push(s),
    body: async () => body,
    json: (_res, status, value) => {
      last = { status, value: value as Record<string, unknown> };
      return undefined;
    },
    prepareRoutine: async (value) => ({ ok: true, value: value.skill === undefined ? value : { ...value, pin: current() } }),
    routineBlock: async (s) => (s.skill === undefined || (s.pin?.skillSha === current().skillSha) ? null : `the skill "${s.skill}" changed`),
    currentPin: async () => ({ ok: true, pin: current() }),
  };
  const call = async (method: string, path: string, actor = 'owner') => {
    await scheduleRoute(path, { method } as IncomingMessage, {} as ServerResponse, actor, deps);
    return last;
  };
  return { call, fired };
}

test('Test: an approved routine starts with no new approval; a changed one asks; /approve re-pins and it starts', async () => {
  const schedules = new Schedules(await mkdtemp(join(tmpdir(), 'routine-')));
  let sha = 'v1';
  const h = harness(schedules, () => ({ skillSha: sha }), { name: 'Morning TODO', spec: '0 8 * * 1-5', prompt: 'review the TODO list', repo: '/r', skill: 'todo-review' });
  const added = await h.call('POST', '/api/schedules');
  assert.equal(added.status, 200);
  const id = (added.value['schedule'] as Schedule).id;
  assert.deepEqual((await schedules.get(id))?.pin, { skillSha: 'v1' });

  assert.equal((await h.call('POST', `/api/schedules/${id}/run`)).status, 200);
  assert.equal(h.fired.length, 1);

  sha = 'v2';
  const asked = await h.call('POST', `/api/schedules/${id}/run`);
  assert.equal(asked.status, 409);
  assert.equal(asked.value['needsApproval'], true);
  assert.equal(h.fired.length, 1, 'nothing started');

  assert.equal((await h.call('POST', `/api/schedules/${id}/approve`, 'colleague')).status, 403, 'only the owner approves');
  assert.equal((await h.call('POST', `/api/schedules/${id}/approve`)).status, 200);
  assert.deepEqual((await schedules.get(id))?.pin, { skillSha: 'v2' });
  assert.equal((await h.call('POST', `/api/schedules/${id}/run`)).status, 200);
  assert.equal(h.fired.length, 2);
});

test('Test counts against the hour: past MAX_FIRES_PER_HOUR it answers 429 and starts nothing', async () => {
  const schedules = new Schedules(await mkdtemp(join(tmpdir(), 'routine-')));
  const s = await schedules.add({ name: 'x', spec: 'every 15m', prompt: 'p', repo: '/r', createdBy: 'owner' });
  for (let i = 0; i < MAX_FIRES_PER_HOUR; i++) await schedules.claim(s.id);
  const h = harness(schedules, () => ({ skillSha: 'v1' }));
  assert.equal((await h.call('POST', `/api/schedules/${s.id}/run`)).status, 429);
  assert.equal(h.fired.length, 0);
});

test('a schedule that runs too often is refused by the route with the reason', async () => {
  const schedules = new Schedules(await mkdtemp(join(tmpdir(), 'routine-')));
  const h = harness(schedules, () => ({ skillSha: 'v1' }), { name: 'x', spec: 'every 10m', prompt: 'p', repo: '/r' });
  const r = await h.call('POST', '/api/schedules');
  assert.equal(r.status, 400);
  assert.match(String(r.value['error']), /15 minutes/);
});

test('routinePrompt puts the skill first and keeps the owner\'s prompt whole', () => {
  const p = routinePrompt('todo-review', 'review the TODO list');
  assert.match(p, /read the skill "todo-review"/);
  assert.ok(p.endsWith('review the TODO list'));
});
