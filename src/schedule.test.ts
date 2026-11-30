import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseSpec, nextRun, SpecError, Schedules, validateNew, listText } from './schedule.ts';
import { runAgentLoop } from './agent-loop.ts';
import type { Provider, Turn, Message } from './providers.ts';

async function tmp(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'senka-sched-'));
}

// ---------------------------------------------------------- the tool, in the loop

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `${name}${Math.random().toString(36).slice(2, 7)}`, name, input }],
  stop: 'tools',
});
const prose = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });

function scripted(turns: readonly Turn[], seen: Message[][] = [], offered: string[][] = []): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(messages, tools): Promise<Turn> {
      seen.push([...messages]);
      offered.push(tools.map((t) => t.name));
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
}

test('schedule tool is offered only when the option is supplied -- same rule as delegate/rename_session', async () => {
  const offered: string[][] = [];
  await runAgentLoop({ provider: scripted([prose('ok')], [], offered), ctx: { workDir: tmpdir(), scope: [] }, system: 's', task: 'x' });
  assert.equal(offered[0]!.includes('schedule'), false);
  await runAgentLoop({
    provider: scripted([prose('ok')], [], offered),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    schedule: async () => ({ ok: true, text: 'ok' }),
  });
  assert.equal(offered[1]!.includes('schedule'), true);
});

test('schedule op=list never asks, even without autoApprove', async () => {
  let called: Record<string, unknown> | null = null;
  const out = await runAgentLoop({
    provider: scripted([call('schedule', { op: 'list' }), prose('done')]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    schedule: async (input) => {
      called = input;
      return { ok: true, text: 'No schedules exist.' };
    },
  });
  assert.equal(out.status, 'done');
  assert.deepEqual(called, { op: 'list' });
});

test('schedule op=add is BLOCKED for approval without autoApprove -- creating unattended work is a human decision', async () => {
  let called = false;
  const out = await runAgentLoop({
    provider: scripted([call('schedule', { op: 'add', name: 'Morning TODO', spec: '0 8 * * *', prompt: 'review TODO' })]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    schedule: async () => {
      called = true;
      return { ok: true, text: 'created' };
    },
  });
  assert.equal(out.status, 'blocked');
  assert.equal(called, false, 'the daemon callback must not run before approval');
  assert.ok(out.pending?.fingerprint);
});

test('schedule op=add proceeds under autoApprove -- fully reversible (pause/delete undo it)', async () => {
  let called: Record<string, unknown> | null = null;
  const out = await runAgentLoop({
    provider: scripted([call('schedule', { op: 'add', name: 'Morning TODO', spec: '0 8 * * *', prompt: 'review TODO' }), prose('done')]),
    ctx: { workDir: tmpdir(), scope: [], autoApprove: true },
    system: 's',
    task: 'x',
    schedule: async (input) => {
      called = input;
      return { ok: true, text: 'created as abc-123' };
    },
  });
  assert.equal(out.status, 'done');
  assert.equal((called as unknown as { name: string } | null)?.name, 'Morning TODO');
});

test('schedule op=add proceeds once the exact call is approved', async () => {
  const first = await runAgentLoop({
    provider: scripted([call('schedule', { op: 'add', name: 'x', spec: 'every 5m', prompt: 'p' })]),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'x',
    schedule: async () => ({ ok: true, text: 'created' }),
  });
  assert.equal(first.status, 'blocked');
  const fingerprint = first.pending!.fingerprint;

  let called = false;
  const second = await runAgentLoop({
    provider: scripted([call('schedule', { op: 'add', name: 'x', spec: 'every 5m', prompt: 'p' }), prose('done')]),
    ctx: { workDir: tmpdir(), scope: [], approved: new Set([fingerprint]) },
    system: 's',
    task: 'x',
    schedule: async () => {
      called = true;
      return { ok: true, text: 'created' };
    },
  });
  assert.equal(second.status, 'done');
  assert.equal(called, true);
});

test('a delegate never gets schedule -- one level, like delegate itself cannot delegate', async () => {
  const { delegate } = await import('./delegate.ts');
  const offered: string[][] = [];
  await delegate({
    provider: scripted([call('done', { report: 'r' })], [], offered),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 't',
  });
  assert.equal(offered[0]!.includes('schedule'), false);
});

test('listText renders a readable line per schedule, and says so plainly when empty', () => {
  assert.equal(listText([]), 'No schedules exist.');
});

// --------------------------------------------------------------- nextRun

test('every N minutes/hours', () => {
  const from = new Date('2026-09-29T10:00:00');
  assert.equal(nextRun(parseSpec('every 30m'), from).getTime(), from.getTime() + 30 * 60_000);
  assert.equal(nextRun(parseSpec('every 2h'), from).getTime(), from.getTime() + 2 * 3_600_000);
});

test('in N minutes/hours', () => {
  const from = new Date('2026-09-29T10:00:00');
  assert.equal(nextRun(parseSpec('in 90m'), from).getTime(), from.getTime() + 90 * 60_000);
});

test('at an ISO time, in the past or future, is returned as-is (caller decides what a past time means)', () => {
  const spec = parseSpec('at 2026-10-01T09:00:00');
  const got = nextRun(spec, new Date('2026-09-29T00:00:00'));
  assert.equal(got.getFullYear(), 2026);
  assert.equal(got.getMonth(), 9); // October
  assert.equal(got.getDate(), 1);
  assert.equal(got.getHours(), 9);
  assert.equal(got.getMinutes(), 0);
});

test('cron: every day at 8am, from just before and just after', () => {
  const spec = parseSpec('0 8 * * *');
  const justBefore = nextRun(spec, new Date('2026-09-29T07:59:00'));
  assert.equal(justBefore.getHours(), 8);
  assert.equal(justBefore.getMinutes(), 0);
  assert.equal(justBefore.getDate(), 29);
  // At or after 08:00 the same day, the next run rolls to tomorrow.
  assert.equal(nextRun(spec, new Date('2026-09-29T08:00:00')).getDate(), 30);
});

test('cron: every Friday (day-of-week 5)', () => {
  const spec = parseSpec('0 9 * * 5');
  // 2026-09-29 is a Tuesday; next Friday is 2026-10-02.
  const next = nextRun(spec, new Date('2026-09-29T00:00:00'));
  assert.equal(next.getDay(), 5);
  assert.equal(next.getDate(), 2);
  assert.equal(next.getMonth(), 9); // October, zero-indexed
});

test('cron: month boundary -- last of month rolls into the next month correctly', () => {
  const spec = parseSpec('0 0 1 * *'); // first of every month, midnight
  const next = nextRun(spec, new Date('2026-09-29T12:00:00'));
  assert.equal(next.getMonth(), 9); // October
  assert.equal(next.getDate(), 1);
  assert.equal(next.getHours(), 0);
});

test('cron: year boundary -- December to January', () => {
  const spec = parseSpec('30 6 * * *');
  const next = nextRun(spec, new Date('2026-12-31T23:00:00'));
  assert.equal(next.getFullYear(), 2027);
  assert.equal(next.getMonth(), 0);
  assert.equal(next.getDate(), 1);
});

test('cron: step and range fields', () => {
  const spec = parseSpec('*/15 9-17 * * *');
  const next = nextRun(spec, new Date('2026-09-29T09:01:00'));
  assert.equal(next.getHours(), 9);
  assert.equal(next.getMinutes(), 15);
  // Past business hours on the same day rolls to tomorrow's first slot.
  const late = nextRun(spec, new Date('2026-09-29T17:46:00'));
  assert.equal(late.getDate(), 30);
  assert.equal(late.getHours(), 9);
  assert.equal(late.getMinutes(), 0);
});

test('cron: list field', () => {
  const spec = parseSpec('0 8,20 * * *');
  const next = nextRun(spec, new Date('2026-09-29T09:00:00'));
  assert.equal(next.getHours(), 20);
  assert.equal(next.getDate(), 29);
});

test('bad specs are refused loudly', () => {
  assert.throws(() => parseSpec(''), SpecError);
  assert.throws(() => parseSpec('every 0m'), SpecError);
  assert.throws(() => parseSpec('at not-a-date'), SpecError);
  assert.throws(() => parseSpec('60 * * * *'), SpecError); // minute out of range
  assert.throws(() => parseSpec('* * * * * *'), SpecError); // six fields
  assert.throws(() => parseSpec('nonsense'), SpecError);
});

// --------------------------------------------------------------- validateNew

test('validateNew refuses a bad spec inside an otherwise-good request', () => {
  const r = validateNew({ name: 'x', spec: 'not a spec', prompt: 'do it', repo: '/tmp/x' });
  assert.equal(r.ok, false);
});

test('validateNew accepts a well-formed request', () => {
  const r = validateNew({ name: 'Morning TODO', spec: '0 8 * * *', prompt: 'review the TODO list', repo: '/tmp/x', createdBy: 'owner' });
  assert.equal(r.ok, true);
});

// --------------------------------------------------------------- persistence

test('add/list round-trips through the file on disk', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const added = await s.add({ name: 'Morning TODO', spec: '0 8 * * *', prompt: 'review TODO', repo: '/repo', createdBy: 'owner' });
  assert.equal(added.enabled, true);
  assert.ok(added.nextRunAt);

  // A second instance, same directory: reads what the first wrote.
  const reopened = new Schedules(dir);
  const list = await reopened.list();
  assert.equal(list.length, 1);
  assert.equal(list[0]!.id, added.id);
  assert.equal(list[0]!.name, 'Morning TODO');

  // The file itself is valid, pretty JSON -- a human can read it.
  const raw = await readFile(join(dir, 'schedules.json'), 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.schedules.length, 1);
});

test('pause disables; resume re-enables and re-anchors nextRunAt from now', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const added = await s.add({ name: 'x', spec: 'every 10m', prompt: 'p', repo: '/r', createdBy: 'owner' }, new Date('2026-09-29T10:00:00'));

  const paused = await s.pause(added.id);
  assert.equal(paused?.enabled, false);

  // A week later: resuming must not believe it missed a week of 10-minute ticks.
  const resumed = await s.resume(added.id, new Date('2026-10-06T10:00:00'));
  assert.equal(resumed?.enabled, true);
  assert.equal(resumed?.nextRunAt, new Date('2026-10-06T10:10:00').toISOString());
});

test('remove deletes; removing twice reports false the second time', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const added = await s.add({ name: 'x', spec: 'every 5m', prompt: 'p', repo: '/r', createdBy: 'owner' });
  assert.equal(await s.remove(added.id), true);
  assert.equal(await s.remove(added.id), false);
  assert.equal((await s.list()).length, 0);
});

test('list() on a directory with no file yet is empty, not an error', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  assert.deepEqual(await s.list(), []);
});

// --------------------------------------------------------------- claim / crash safety

test('claim moves nextRunAt forward BEFORE the caller would start a turn -- crash-safety', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const createdAt = new Date('2026-09-29T07:00:00');
  const added = await s.add({ name: 'daily', spec: '0 8 * * *', prompt: 'p', repo: '/r', createdBy: 'owner' }, createdAt);
  assert.equal(added.nextRunAt, new Date('2026-09-29T08:00:00').toISOString());

  // The tick sees it due once the clock reaches that time.
  const dueTime = new Date('2026-09-29T08:00:00');
  const dueList = await s.due(dueTime);
  assert.equal(dueList.length, 1);

  // Claim happens BEFORE any turn is started -- simulate the daemon crashing
  // right after claim() returns and before the session's turn ever runs.
  const claimed = await s.claim(added.id, dueTime);
  assert.ok(claimed);
  assert.equal(claimed!.lastRunAt, dueTime.toISOString());
  // nextRunAt already moved into the future: a second read of `due()` right
  // now (as if the process restarted immediately) does NOT find it due again.
  assert.equal((await s.due(dueTime)).length, 0);

  const reloaded = await new Schedules(dir).get(added.id);
  assert.equal(reloaded?.nextRunAt, new Date('2026-09-30T08:00:00').toISOString());
});

test('claim on a one-shot ("in"/"at") disables the schedule -- it does not reschedule itself', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const now = new Date('2026-09-29T08:00:00');
  const added = await s.add({ name: 'once', spec: 'in 1m', prompt: 'p', repo: '/r', createdBy: 'owner' }, now);

  const dueAt = new Date(now.getTime() + 60_000);
  assert.equal((await s.due(dueAt)).length, 1);

  const claimed = await s.claim(added.id, dueAt);
  assert.equal(claimed?.enabled, false);
  assert.equal((await s.due(dueAt)).length, 0);
});

test('boot catch-up: a schedule due while the daemon was down fires once, not once per missed tick', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const created = new Date('2026-09-29T08:00:00');
  const added = await s.add({ name: 'daily', spec: '0 8 * * *', prompt: 'p', repo: '/r', createdBy: 'owner' }, created);

  // The daemon was down from 08:00 the day it was due until three days later.
  // On boot, `due()` at the restart time still finds exactly this ONE record
  // due (the file was never touched while the process was down) -- the tick
  // loop fires it once and claim() advances it once, regardless of how many
  // 24h boundaries were crossed while nobody was watching.
  const bootTime = new Date('2026-10-02T09:00:00');
  const due = await s.due(bootTime);
  assert.equal(due.length, 1);
  assert.equal(due[0]!.id, added.id);

  const claimed = await s.claim(added.id, bootTime);
  // Advances from the boot time, to the next 8am after boot -- not a queue of
  // three missed firings.
  assert.equal(claimed?.nextRunAt, new Date('2026-10-03T08:00:00').toISOString());
  assert.equal((await s.due(bootTime)).length, 0);
});

test('recordOutcome stores lastSessionId and lastOutcome for the panel to show', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const added = await s.add({ name: 'x', spec: 'every 5m', prompt: 'p', repo: '/r', createdBy: 'owner' });
  const updated = await s.recordOutcome(added.id, 'sess-1', { kind: 'done', report: 'reviewed the TODO list' });
  assert.equal(updated?.lastSessionId, 'sess-1');
  assert.equal(updated?.lastOutcome?.kind, 'done');
});

test('concurrent writes do not clobber each other (locked chain)', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => s.add({ name: `s${i}`, spec: 'every 5m', prompt: 'p', repo: '/r', createdBy: 'owner' })),
  );
  assert.equal(results.length, 8);
  const list = await s.list();
  assert.equal(list.length, 8);
  assert.equal(new Set(list.map((s) => s.id)).size, 8);
});

// --------------------------------------------------------------- silent-failure fixes, 2026-09-29

test('a schedules.json with the wrong shape throws -- it is never read as empty and overwritten by the next add()', async () => {
  const { writeFile } = await import('node:fs/promises');
  const dir = await tmp();
  const s = new Schedules(dir);
  await writeFile(join(dir, 'schedules.json'), JSON.stringify({ schedule: [{ id: 'kept' }] }), 'utf8');
  await assert.rejects(s.list(), /schedules.json has no "schedules" array/);
  await assert.rejects(s.add({ name: 'x', spec: 'every 5m', prompt: 'p', repo: '/r', createdBy: 'owner' }), /no "schedules" array/);
  // The file the owner (or a bad edit) left is still there, untouched.
  const raw = JSON.parse(await readFile(join(dir, 'schedules.json'), 'utf8'));
  assert.deepEqual(raw, { schedule: [{ id: 'kept' }] });
  await writeFile(join(dir, 'schedules.json'), 'null', 'utf8');
  await assert.rejects(s.list(), /no "schedules" array/);
});

test('skip advances nextRunAt to the next slot and records why -- it does not stay due every tick', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const added = await s.add({ name: 'x', spec: 'every 10m', prompt: 'p', repo: '/r', createdBy: 'owner' }, new Date('2026-09-29T10:00:00'));
  const dueAt = new Date('2026-09-29T10:10:00');
  assert.equal((await s.due(dueAt)).length, 1);
  const skipped = await s.skip(added.id, 'previous run still busy', dueAt);
  assert.equal(skipped?.nextRunAt, new Date('2026-09-29T10:20:00').toISOString());
  assert.deepEqual(skipped?.lastOutcome, { kind: 'skipped', why: 'previous run still busy' });
  assert.equal(skipped?.lastRunAt, undefined, 'nothing ran, so no lastRunAt');
  assert.equal((await s.due(dueAt)).length, 0, 'not due again on the next tick');
});

test('validateNew refuses an "at" in the past and a garbage date, accepts one a few seconds late', () => {
  const now = new Date('2026-09-29T10:00:00');
  const past = validateNew({ name: 'x', spec: 'at 2026-09-28T09:00:00', prompt: 'p', repo: '/r' }, now);
  assert.equal(past.ok, false);
  assert.match(past.ok ? '' : past.error, /in the past/);
  const garbage = validateNew({ name: 'x', spec: 'at foo 1', prompt: 'p', repo: '/r' }, now);
  assert.equal(garbage.ok, false, 'V8 reads "foo 1" as 2001 -- refused, not scheduled into the past');
  const late = validateNew({ name: 'x', spec: 'at 2026-09-29T09:59:30', prompt: 'p', repo: '/r' }, now);
  assert.equal(late.ok, true);
  const future = validateNew({ name: 'x', spec: 'at 2026-10-01T09:00', prompt: 'p', repo: '/r' }, now);
  assert.equal(future.ok, true);
});

test('due() skips a record whose nextRunAt is not a time, and says so once', async () => {
  const { writeFile } = await import('node:fs/promises');
  const dir = await tmp();
  const s = new Schedules(dir);
  const bad = { id: 'b1', name: 'broken', spec: 'every 5m', prompt: 'p', repo: '/r', enabled: true, createdBy: 'owner', createdAt: '2026-09-29T00:00:00Z', nextRunAt: 'not a time' };
  await writeFile(join(dir, 'schedules.json'), JSON.stringify({ schedules: [bad] }), 'utf8');
  const logged: string[] = [];
  const orig = console.error;
  console.error = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
  try {
    assert.deepEqual(await s.due(new Date('2026-09-30T00:00:00')), []);
    assert.deepEqual(await s.due(new Date('2026-09-30T00:01:00')), []);
  } finally {
    console.error = orig;
  }
  assert.equal(logged.filter((l) => /nextRunAt .*not a time/.test(l)).length, 1);
});

test('listText shows the reason for every outcome kind, not only done', async () => {
  const dir = await tmp();
  const s = new Schedules(dir);
  const a = await s.add({ name: 'x', spec: 'every 5m', prompt: 'p', repo: '/r', createdBy: 'owner' });
  await s.recordOutcome(a.id, 'sess', { kind: 'failed', error: 'worker unreachable' });
  assert.match(listText(await s.list()), /last: failed -- worker unreachable/);
  await s.recordOutcome(a.id, 'sess', { kind: 'question', text: 'which branch?' });
  assert.match(listText(await s.list()), /last: question -- which branch\?/);
  await s.recordOutcome(a.id, 'sess', { kind: 'skipped', why: 'previous run still busy' });
  assert.match(listText(await s.list()), /last: skipped -- previous run still busy/);
});
