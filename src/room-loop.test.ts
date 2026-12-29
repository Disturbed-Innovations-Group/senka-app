/**
 * The Copilot room's learning loop on this side: what a Copilot turn leaves
 * behind (room-observer.ts), what a `remember` becomes (copilot-bridge.ts
 * splitRemember), and when and with what the owner's daily digest opens
 * (room-digest.ts). The cloud side is proven in
 * cloud/supabase/tests/copilot_room.test.sql.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { splitRemember, type CopilotTurn } from './copilot-bridge.ts';
import { RoomObserver, observationFrom, proposalFrom, QUEUE_MAX } from './room-observer.ts';
import { MAX_WEEKLY_PROPOSALS, RoomDigest, digestBrief, digestDue, localDay, weekStart, type DigestCloud } from './room-digest.ts';
import type { RoomObservation, RoomObservationRow, TeamSkillProposalRow } from './cloud.ts';
import { isRoomDigestDir, roomDigestDir, roomOf } from './copilot-room.ts';

const ROOM = roomOf('Acme');

const turn = (over: Partial<CopilotTurn> = {}): CopilotTurn => ({
  id: 'turn-0001',
  threadId: 'thread-aaaa',
  generator: 'video',
  request: { userMessage: 'Kling, 8 seconds of a wolf at dawn', currentState: { model: 'kling-2.6-pro', prompt: 'x' } },
  history: [],
  ...over,
});

test('splitRemember: the room\'s action is taken out; the generator\'s stay; a bad skill name goes to core and is NAMED; an empty one is dropped and COUNTED', () => {
  const r = splitRemember([
    { type: 'set_prompt', prompt: 'p' },
    { type: 'remember', skill: 'acme-video', title: 'Kling length', change: 'Kling 2.6 takes 5 or 10 s.', why: 'asked for 8' },
    { type: 'remember', skill: 'ship-it', change: 'Use the shorter prompt.' },
    { type: 'remember', skill: 'acme-video', change: '   ' },
    { type: 'remember', skill: 'acme-image', text: 'Written under the wrong field name.' },
  ], ROOM);
  assert.deepEqual(r.rest, [{ type: 'set_prompt', prompt: 'p' }]);
  assert.equal(r.items.length, 3);
  assert.deepEqual(r.items[0], { skill: 'acme-video', title: 'Kling length', change: 'Kling 2.6 takes 5 or 10 s.', why: 'asked for 8' });
  assert.equal(r.items[1]?.skill, 'acme-core', 'a non-room skill name never reaches the hub');
  assert.deepEqual(r.redirected, ['ship-it']);
  assert.equal(r.dropped, 1);
  assert.equal(r.items[2]?.change, 'Written under the wrong field name.', '`text` is read when `change` is missing');
});

test('observationFrom: the turn, small and redacted -- a key never leaves the machine, actions stay under the table\'s limit', () => {
  const secret = 'sk-ant-api03-' + 'A'.repeat(90);
  const o = observationFrom(
    turn({ request: { userMessage: `use key ${secret} please`, currentState: { model: 'kling-2.6-pro' } }, actorUserId: 'user-42' }),
    { ok: true, reply: 'Set 10 s.', actions: [{ type: 'set_duration', seconds: 10 }, { type: 'add_reference', url: 'data:image/png;base64,AAAA' }] },
    '2026-10-14T18:00:00.000Z',
  );
  assert.equal(o.generator, 'video');
  assert.equal(o.model, 'kling-2.6-pro');
  assert.equal(o.actor, 'user-42');
  assert.equal(o.outcome, 'done');
  assert.ok(!o.request.includes(secret), `the key reached the record: ${o.request}`);
  assert.deepEqual(o.actions[1], { type: 'add_reference', url: '[data]' }, 'no data URL in the record');
  assert.ok(o.turn_ref.length <= 64);
  // 20 actions with several 300-character fields each: cut, and the cut said.
  const big = Array.from({ length: 20 }, (_, i) => ({ type: 'set_scene', a: 'x'.repeat(400), b: 'y'.repeat(400), c: 'z'.repeat(400), i }));
  const capped = observationFrom(turn(), { ok: true, reply: '', actions: big }, '2026-10-14T18:00:00.000Z');
  assert.ok(Buffer.byteLength(JSON.stringify(capped.actions), 'utf8') <= 8192, 'under the table check');
  assert.equal((capped.actions.at(-1) as { type: string }).type, '[cut]');
  const failed = observationFrom(turn(), { ok: false, error: 'model refused' }, '2026-10-14T18:00:00.000Z');
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.correction ?? '', /model refused/);
  assert.equal(observationFrom(turn({ generator: 'weird' }), { ok: false, error: 'x' }, 'z').generator, 'other');
  const p = proposalFrom(turn({ actorUserId: 'user-42' }), { skill: 'acme-video', title: 't', change: 'c', why: 'w' });
  assert.match(p.why, /team member user-42 in the video Copilot/);
});

function fakeCloud() {
  const c = {
    team: null as string | null,
    down: false,
    refuse: new Set<string>(),
    rows: [] as { team: string; row: RoomObservation }[],
    proposals: [] as { skill: string; source?: string }[],
    teamOrNull: () => c.team,
    async recordObservations(team: string, rows: readonly RoomObservation[]) {
      if (c.down) throw new Error('cloud unreachable');
      const rejected: { turn_ref: string; error: string }[] = [];
      for (const row of rows) {
        if (c.refuse.has(row.turn_ref)) rejected.push({ turn_ref: row.turn_ref, error: 'violates check constraint' });
        else c.rows.push({ team, row });
      }
      return { recorded: rows.length - rejected.length, rejected };
    },
    async propose(p: { skill: string; source?: 'member' | 'senka' }) {
      if (c.down) throw new Error('cloud unreachable');
      c.proposals.push(p);
      return `p${c.proposals.length}`;
    },
  };
  return c;
}

test('RoomObserver: kept on disk while there is no team or no network, sent once there is, and never twice', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-room-obs-'));
  const cloud = fakeCloud();
  const lines: string[] = [];
  const obs = new RoomObserver({ dir, cloud, log: (l) => lines.push(l) });
  await obs.observe(turn(), { ok: true, reply: 'r', actions: [] });
  await obs.remember(turn(), { skill: 'acme-video', title: 't', change: 'c', why: '' });
  assert.equal(cloud.rows.length, 0, 'nothing sent without a team');
  assert.ok(lines.some((l) => /sign in to the team cloud/.test(l)), 'the wait is said');
  const onDisk = JSON.parse(await readFile(join(dir, 'room-observations.json'), 'utf8')) as unknown[];
  assert.equal(onDisk.length, 1, 'the observation waits on disk');

  // A restart: a new observer reads the same files.
  cloud.team = 'team-1';
  cloud.down = true;
  const again = new RoomObserver({ dir, cloud, log: (l) => lines.push(l) });
  await again.flush();
  assert.equal(cloud.rows.length, 0);
  assert.match(String((again.status()['last'] as { error: string }).error), /cloud unreachable/, 'the failure is kept in status');
  cloud.down = false;
  await again.flush();
  assert.equal(cloud.rows.length, 1);
  assert.equal(cloud.rows[0]?.team, 'team-1', 'a record queued before a team was picked goes to the one picked when sent');
  assert.equal(cloud.proposals.length, 1);
  assert.equal(cloud.proposals[0]?.source, 'member');
  await again.flush();
  assert.equal(cloud.rows.length, 1, 'a second flush sends nothing again');
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'room-observations.json'), 'utf8')), []);
});

test('RoomObserver: one record the cloud refuses goes to room-rejected.json and never holds the others back', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-room-obs-rej-'));
  const cloud = fakeCloud();
  cloud.team = 'team-1';
  const bad = observationFrom(turn({ id: 'bad' }), { ok: true, reply: '', actions: [] }, 'z');
  cloud.refuse.add(bad.turn_ref);
  const obs = new RoomObserver({ dir, cloud, log: () => undefined });
  await obs.observe(turn({ id: 'good-1' }), { ok: true, reply: '', actions: [] });
  await obs.observe(turn({ id: 'bad' }), { ok: true, reply: '', actions: [] });
  await obs.observe(turn({ id: 'good-2' }), { ok: true, reply: '', actions: [] });
  assert.equal(cloud.rows.length, 2, 'both good ones sent');
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'room-observations.json'), 'utf8')), [], 'nothing left to retry');
  const rejected = JSON.parse(await readFile(join(dir, 'room-rejected.json'), 'utf8')) as { why: string; item: RoomObservation }[];
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0]?.item.turn_ref, bad.turn_ref);
  assert.match(rejected[0]?.why ?? '', /check constraint/);
});

test('RoomObserver: a record goes to the team it happened in, not to one picked later; switched off keeps and sends nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-room-obs-team-'));
  const cloud = fakeCloud();
  cloud.team = 'team-A';
  cloud.down = true;
  const obs = new RoomObserver({ dir, cloud, log: () => undefined });
  await obs.observe(turn({ id: 'in-A' }), { ok: true, reply: '', actions: [] });
  cloud.team = 'team-B';
  cloud.down = false;
  await obs.observe(turn({ id: 'in-B' }), { ok: true, reply: '', actions: [] });
  assert.deepEqual(cloud.rows.map((r) => r.team), ['team-B'], 'team A\'s turn did not go to team B');
  cloud.team = 'team-A';
  await obs.flush();
  assert.deepEqual(cloud.rows.map((r) => r.team), ['team-B', 'team-A']);

  const offDir = await mkdtemp(join(tmpdir(), 'senka-room-obs-off-'));
  const off = new RoomObserver({ dir: offDir, cloud, log: () => undefined, enabled: false });
  await off.observe(turn({ id: 'off' }), { ok: true, reply: '', actions: [] });
  await off.flush();
  assert.equal(cloud.rows.length, 2, 'nothing sent when switched off');
  await assert.rejects(readFile(join(offDir, 'room-observations.json'), 'utf8'), 'nothing kept on disk either');
});

test('RoomObserver: the queue is bounded -- the oldest go, and that is said; a file that is not JSON is set aside, not overwritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-room-obs-max-'));
  const many = Array.from({ length: QUEUE_MAX }, (_, i) => ({ team: null, item: observationFrom(turn({ id: `t${i}` }), { ok: true, reply: '', actions: [] }, '2026-10-14T10:00:00Z') }));
  await writeFile(join(dir, 'room-observations.json'), JSON.stringify(many), 'utf8');
  const lines: string[] = [];
  const obs = new RoomObserver({ dir, cloud: fakeCloud(), log: (l) => lines.push(l) });
  await obs.observe(turn({ id: 'newest' }), { ok: true, reply: '', actions: [] });
  const kept = JSON.parse(await readFile(join(dir, 'room-observations.json'), 'utf8')) as { item: RoomObservation }[];
  assert.equal(kept.length, QUEUE_MAX);
  assert.match(kept.at(-1)?.item.turn_ref ?? '', /newest/);
  assert.ok(lines.some((l) => /oldest UNSENT/.test(l)));

  const badDir = await mkdtemp(join(tmpdir(), 'senka-room-obs-bad-'));
  await writeFile(join(badDir, 'room-observations.json'), '{not json', 'utf8');
  const badLines: string[] = [];
  const fresh = new RoomObserver({ dir: badDir, cloud: fakeCloud(), log: (l) => badLines.push(l) });
  await fresh.observe(turn(), { ok: true, reply: '', actions: [] });
  assert.ok(badLines.some((l) => /was not JSON.*moved to/.test(l)));
});

test('digestDue / weekStart: Monday after 20:00, once per week', () => {
  const monday = (h: number) => new Date(2026, 9, 12, h, 5);
  const tuesday = new Date(2026, 9, 13, 20, 5);
  assert.equal(localDay(monday(9)), '2026-10-12');
  assert.equal(weekStart(tuesday), '2026-10-12');
  assert.equal(digestDue(monday(19), null), false);
  assert.equal(digestDue(monday(20), null), true);
  assert.equal(digestDue(monday(23), '2026-10-12'), false);
  assert.equal(digestDue(tuesday, null), true, 'catch up when Monday was missed');
  assert.equal(digestDue(tuesday, '2026-10-12'), false);
});

const row = (i: number, over: Partial<RoomObservationRow> = {}): RoomObservationRow => ({
  id: `o${i}`, turn_ref: `thread-a:t${i}`, actor: 'owner', generator: 'video', model: 'kling-2.6-pro',
  request: `ask ${i}`, answer: `answer ${i}`, actions: [{ type: 'set_prompt' }], outcome: 'done', correction: null, skills: [],
  at: '2026-10-14T12:00:00Z', received_at: '2026-10-14T12:00:01Z', ...over,
});

const proposal = (over: Partial<TeamSkillProposalRow> = {}): TeamSkillProposalRow => ({
  id: 'p-1', skill: 'acme-video', title: 'Kling length', change: 'Kling 2.6 takes 5 or 10 s.', why: 'asked for 8', source: 'member',
  proposed_by: 'u', digest: null, status: 'open', decided_at: null, applied_version: null, created_at: '2026-10-14T12:00:00Z', ...over,
});

test('digestBrief: the day, members\' and earlier proposals apart, each skill\'s version and body, in English, with the report asked for in the owner\'s language', () => {
  const b = digestBrief({
    product: 'Acme',
    day: '2026-10-12',
    observations: [row(1), row(2, { actor: 'user-1234567890', outcome: 'failed', correction: 'the turn failed: refused' })],
    more: true,
    proposals: [proposal(), proposal({ id: 'p-2', source: 'senka', title: 'From yesterday' })],
    skills: [
      { name: 'acme-video', description: 'Video', body: 'VIDEO-BODY', path: '/k/acme-video/SKILL.md', bytes: 10 },
      { name: 'acme-core', description: 'Core', body: 'CORE-BODY', path: '/k/acme-core/SKILL.md', bytes: 9 },
    ],
    versions: { 'acme-video': 3 },
  });
  assert.match(b, /Acme room — weekly team report, week of 2026-10-12/);
  assert.match(b, new RegExp(`at most ${MAX_WEEKLY_PROPOSALS} of the most important proposals`));
  assert.match(b, /"What happened" in 2-3 short sentences/);
  assert.match(b, /"What we propose" in 2-3 short sentences/);
  assert.match(b, /in the language the owner chose in Settings/);
  assert.match(b, /room_review/);
  assert.match(b, /ask 1/);
  assert.match(b, /member user-123/);
  assert.match(b, /the turn failed: refused/);
  assert.match(b, /more were not loaded/, 'a cut is said');
  assert.match(b, /Open proposals from members \(1\)[\s\S]*id p-1/);
  assert.match(b, /Senka's earlier proposals still waiting for a decision \(1\)[\s\S]*id p-2/);
  assert.match(b, /### acme-video — version 3/);
  assert.match(b, /### acme-core — version 0 \(the base from the kit\)/);
  assert.match(b, /base_version/);
  assert.match(b, /VIDEO-BODY/);
  assert.match(b, /Publish nothing without the owner's decision/);
});

function digestFixture(stateRoot: string) {
  const state = { role: 'member', rows: [] as RoomObservationRow[], opened: [] as { day: string; brief: string }[], lines: [] as string[], since: '', more: false };
  const cloud: DigestCloud = {
    teamOrNull: () => 'team-1',
    teams: async () => [{ id: 'team-1', role: state.role }],
    observationsReceived: async (since) => { state.since = since; return { rows: state.rows, more: state.more }; },
    proposals: async () => [],
    roomSkillHeads: async () => ({}),
  };
  const now = new Date(2026, 9, 12, 20, 30);
  const d = new RoomDigest({
    stateRoot, product: 'Acme', cloud,
    skills: async () => [],
    open: async (day, brief) => { state.opened.push({ day, brief }); return `s${state.opened.length}`; },
    now: () => now,
    log: (l) => state.lines.push(l),
  });
  return { d, state, now };
}

test('RoomDigest: owner only, reports a quiet week and remembers it across restart', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-room-digest-'));
  const { d, state } = digestFixture(stateRoot);
  assert.equal((await d.tick()).kind, 'skipped', 'a member\'s Senka never opens one');
  assert.equal(state.opened.length, 0);
  assert.ok(state.lines.some((l) => /team member, not its owner/.test(l)));

  state.role = 'owner';
  await writeFile(join(stateRoot, 'room-digest.json'), JSON.stringify({ lastDay: '2026-10-12' }));
  assert.equal((await d.tick()).kind, 'skipped', 'keep daily reports during the transition week');
  await writeFile(join(stateRoot, 'room-digest.json'), JSON.stringify({ lastDay: '2026-10-11' }));
  assert.equal((await d.tick()).kind, 'opened', 'an older daily marker cannot block the weekly report');
  assert.equal(state.since, new Date(2026, 9, 5, 20, 30).toISOString());
  assert.equal(state.opened[0]?.day, '2026-10-12');
  assert.match(state.opened[0]?.brief ?? '', /This week's turns \(0\)/);

  const restarted = digestFixture(stateRoot);
  restarted.state.role = 'owner';
  assert.equal((await restarted.d.tick()).kind, 'not-due');
  state.rows = [row(1), row(2)];
  assert.equal((await d.tick(true)).kind, 'opened', 'an explicit request refreshes the report');
  assert.match(state.opened[1]?.brief ?? '', /This week's turns \(2\)/);
});

test('RoomDigest: a late report continues from the previous boundary and carries over unread observations', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-room-digest-catch-up-'));
  const { d, state, now } = digestFixture(stateRoot);
  state.role = 'owner';
  const first = now.toISOString();
  assert.equal((await d.tick()).kind, 'opened');

  now.setDate(now.getDate() + 10);
  const unreadFrom = '2026-10-19T12:00:01Z';
  state.rows = [row(1, { received_at: unreadFrom })];
  state.more = true;
  assert.equal((await d.tick()).kind, 'opened');
  assert.equal(state.since, first, 'the days before the missed Monday still count');
  assert.match(state.opened[1]?.brief ?? '', /more were not loaded/);

  now.setDate(now.getDate() + 4);
  assert.equal((await d.tick()).kind, 'opened');
  assert.equal(state.since, unreadFrom, 'start where the capped observation batch ended');
});

test('RoomDigest: a week with nothing but refusals still opens a digest that names them; a counter that cannot be read is said', async () => {
  const cloud: DigestCloud = {
    teamOrNull: () => 'team-1', teams: async () => [{ id: 'team-1', role: 'owner' }],
    observationsReceived: async () => ({ rows: [], more: false }), proposals: async () => [], roomSkillHeads: async () => ({}),
  };
  const run = async (hands: () => Promise<string>) => {
    const briefs: string[] = [];
    const lines: string[] = [];
    const d = new RoomDigest({
      stateRoot: await mkdtemp(join(tmpdir(), 'senka-room-digest-hands-')), product: 'Acme', cloud, skills: async () => [], hands,
      open: async (_day, brief) => { briefs.push(brief); return 's1'; }, now: () => new Date(2026, 9, 12, 20, 30), log: (l) => lines.push(l),
    });
    return { kind: (await d.tick()).kind, brief: briefs[0] ?? '', lines };
  };
  const refused = await run(async () => '## Hands: three refusals');
  assert.equal(refused.kind, 'opened');
  assert.match(refused.brief, /## Hands: three refusals\n\n## The room's skills today/);
  const broken = await run(async () => { throw new Error('disk'); });
  assert.equal(broken.kind, 'opened');
  assert.match(broken.brief, /The refusal counter could not be read: disk/);
  assert.ok(broken.lines.some((l) => /refusal counter could not be read \(disk\)/.test(l)), 'and it is said in the log');
});

test('RoomDigest: a marker that cannot be written does not reopen the week every ten minutes', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-room-digest-mark-'));
  // A FOLDER where the marker file should be: every write of it fails.
  await mkdir(join(stateRoot, 'room-digest.json'));
  const { d, state } = digestFixture(stateRoot);
  state.role = 'owner';
  state.rows = [row(1)];
  assert.equal((await d.tick()).kind, 'opened');
  assert.equal((await d.tick()).kind, 'not-due', 'the second check opens nothing');
  assert.equal(state.opened.length, 1);
});

test('the digest folder is under copilot-work (room context) and is told apart from an event\'s folder', () => {
  const root = join(tmpdir(), 'state');
  assert.ok(isRoomDigestDir(root, roomDigestDir(root, '2026-10-14')));
  assert.ok(!isRoomDigestDir(root, join(root, 'copilot-work', 'netherlands-2026-2b587752', 'lays-gourmet-823fc7ba')));
  assert.ok(!isRoomDigestDir(root, join(root, 'copilot-work', '_digest')), 'the parent itself is not a day\'s session');
});

test('the owner\'s digest session is not forced into a restricted copilot turn (room_review would be lost)', async () => {
  const src = await readFile(new URL('./daemon.ts', import.meta.url), 'utf8');
  assert.match(src, /isCopilotWorkDir\(this\.opts\.stateRoot, snap\.workDir\) && !\(isRoomDigestDir\(this\.opts\.stateRoot, snap\.workDir\) && isOwner\(/);
  assert.match(src, /isCopilotWorkDir\(this\.opts\.stateRoot, target\.workDir\) && !isRoomDigestDir\(/);
});
