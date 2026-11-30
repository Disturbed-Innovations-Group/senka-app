/**
 * Local mode (owner, 2026-11-29): the team's server is for the team. An account
 * that signs in and is on no team works on its own computer, and its Senka
 * then sends that server NOTHING on its own -- while a team member keeps
 * everything Senka had (the hub's address, the usage report, the job board,
 * team skills).
 *
 * The real Cloud, DesktopPresence, CloudResults and TeamSkills against a fake
 * cloud that records every request: "zero requests" is counted, not assumed.
 * That the SERVER refuses a stranger who calls it directly is the database's
 * to prove, and it is: cloud/supabase/tests/team_only.test.sql.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, CloudError, type SecretBox } from './cloud.ts';
import { CloudResults } from './cloud-results.ts';
import { DesktopPresence, JobBoard } from './job-board.ts';
import { TeamSkills } from './team-skills.ts';

const ME = '11111111-1111-4111-8111-111111111111';
const TEAM = '22222222-2222-4222-8222-222222222222';
const HUB = 'https://hub.example.com';
const USAGE = { provider: 'claude', model: 'm', inputTokens: 10, outputTokens: 5, usd: null };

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
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * A cloud that answers as the real one does: the doors to everyone signed in,
 * everything else to a team member only (42501 otherwise). `member` is the
 * cloud's own knowledge, changed by an invite code or by the test.
 */
async function world(opts: { member: boolean; localWithoutTeam?: boolean }) {
  const root = await mkdtemp(join(tmpdir(), 'senka-local-mode-'));
  roots.push(root);
  const state = { member: opts.member };
  const calls: string[] = [];
  const refuse = (message: string) => new Response(JSON.stringify({ code: '42501', message }), { status: 403 });
  const stub = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/auth/v1/token') return ok({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: { id: ME, email: 'me@senka.test' } });
    if (path === '/rest/v1/rpc/my_email_invited_teams') return ok([]);
    if (path === '/rest/v1/rpc/my_teams') return ok(state.member ? [{ team_id: TEAM, name: 'T', role: 'member', members: 2 }] : []);
    if (path === '/rest/v1/rpc/accept_invite') {
      state.member = true;
      return ok(TEAM);
    }
    if (path === '/rest/v1/rpc/create_team') return refuse('this Senka Cloud works for its own team only');
    if (!state.member) return refuse(path === '/rest/v1/rpc/team_hub' || path === '/rest/v1/rpc/record_usage' ? 'not a member of that team' : 'this Senka Cloud works for its own team only');
    if (path === '/rest/v1/rpc/team_hub') return ok(HUB);
    if (path === '/rest/v1/rpc/register_desktop') return ok('worker-1');
    if (path === '/rest/v1/rpc/worker_heartbeat') return ok('2026-11-29T10:00:00Z');
    if (path === '/rest/v1/rpc/record_usage') return ok(1);
    return ok([]);
  }) as typeof fetch;

  const cloud = new Cloud({
    stateRoot: join(root, 'state'),
    secrets: new MemoryBox(),
    env: {},
    fetch: stub,
    onNewMembers: () => {},
    onNewShares: () => {},
    ...(opts.localWithoutTeam === false ? {} : { localWithoutTeam: true }),
  });
  await cloud.load();
  await cloud.setConfig('http://127.0.0.1:9', 'publishable');
  calls.length = 0;
  await cloud.signIn('me@senka.test', 'pw');
  await cloud.flush();

  const board = new JobBoard(cloud);
  const presence = new DesktopPresence({ cloud, label: 'pc', log: () => {} });
  const results = new CloudResults({
    board,
    sessions: { create: async () => 's1', append: async () => {}, remove: async () => true },
    workDir: join(root, 'results'),
    stateFile: join(root, 'state', 'cloud-results.json'),
    log: () => {},
  });
  const skills = new TeamSkills({ root: join(root, 'state', 'team-skills'), cloud, log: () => {} });
  /** Everything the daemon runs on its own, once: the minute tick, the board, the results import, the skills mirror. */
  const background = async (): Promise<void> => {
    cloud.startFlushing();
    cloud.stop();
    await cloud.flush();
    await cloud.loadTeamHub();
    await cloud.watchShares();
    cloud.hubTarget();
    await presence.beat();
    await results.scan();
    await skills.sync();
  };
  return { cloud, calls, state, board, presence, results, skills, background };
}

const localOnly = (p: Promise<unknown>): Promise<void> =>
  assert.rejects(p, (e: unknown) => e instanceof CloudError && e.status === 409 && /create or join a team first/.test(e.message));

describe('local mode: signed in, on no team', () => {
  it('signing in asks the cloud whether the account is on a team, and nothing more', async () => {
    const w = await world({ member: false });
    assert.deepEqual(w.calls, ['/auth/v1/token', '/rest/v1/rpc/my_email_invited_teams', '/rest/v1/rpc/my_teams']);
    const st = w.cloud.status();
    assert.equal(st['signedIn'], true);
    assert.equal(st['member'], false, 'the cloud listed no team');
    assert.equal(st['teamsListed'], 0);
    assert.equal(w.cloud.isMember, false);
  });

  it('working locally sends the server zero requests: background work, a turn, and any caller at all', async () => {
    const w = await world({ member: false });
    w.calls.length = 0;

    assert.equal(w.cloud.record(USAGE), 'not-on-a-team', 'a turn is not reported anywhere');
    await w.background();
    await w.background();
    assert.equal(w.cloud.hubTarget(), null, 'no team server: this computer runs its own CLIs');

    // Whoever calls -- a route, a tool, code written later -- is stopped before the network.
    await localOnly(w.board.workers());
    await localOnly(w.board.enqueue('ask', { question: 'q' }));
    await localOnly(w.cloud.invoke('pages-gateway/publish', {}));
    await localOnly(w.cloud.select('team_skills', 'select=name'));
    await localOnly(w.cloud.rpc('team_roster', { p_team: TEAM }));

    assert.deepEqual(w.calls, [], 'not one request left this computer');
    assert.equal(w.presence.status().workerId, null);
    assert.equal(w.presence.status().lastError, null, 'local mode is not shown as an error');
    assert.equal(w.results.status().lastError, null);
    assert.deepEqual(await w.skills.sync(), { available: false, reason: 'no-team' });
    assert.deepEqual(w.calls, []);
  });

  it('the doors stay open: asking again, and joining with a code -- after which the team works', async () => {
    const w = await world({ member: false });
    w.calls.length = 0;
    assert.deepEqual(await w.cloud.teams(), []);
    await assert.rejects(w.cloud.createTeam('Mine', 'Me'), /its own team only/, 'the server, not this Senka, refuses a new team');
    assert.equal(w.cloud.isMember, false);

    await w.cloud.joinTeam('a-code-the-owner-sent', 'Me');
    assert.equal(w.cloud.isMember, true);
    assert.deepEqual(w.calls, ['/rest/v1/rpc/my_teams', '/rest/v1/rpc/create_team', '/rest/v1/rpc/accept_invite', '/rest/v1/rpc/team_hub']);
    assert.equal(w.cloud.hubTarget()?.url, HUB);
  });
});

describe('a team member keeps what Senka has', () => {
  it('the hub address, the usage report, the job board, the results import and team skills all reach the server', async () => {
    const w = await world({ member: true });
    assert.equal(w.cloud.status()['member'], true);
    assert.equal(w.cloud.hubTarget()?.url, HUB, 'the team server is offered for the models');
    w.calls.length = 0;

    assert.equal(w.cloud.record(USAGE), 'queued');
    await w.background();
    for (const path of ['/rest/v1/rpc/record_usage', '/rest/v1/rpc/team_hub', '/rest/v1/rpc/register_desktop', '/rest/v1/rpc/worker_heartbeat', '/rest/v1/rpc/job_inbox', '/rest/v1/team_skills']) {
      assert.ok(w.calls.includes(path), `${path} was asked (got ${w.calls.join(', ')})`);
    }
    assert.equal(w.presence.status().workerId, 'worker-1');
    assert.deepEqual(await w.board.workers(), []);
  });

  it('removed from the team: the cloud says so once, and this Senka goes local and quiet', async () => {
    const w = await world({ member: true });
    assert.equal(w.cloud.record(USAGE), 'queued', 'a turn made while on the team, not sent yet');
    w.state.member = false;
    w.calls.length = 0;

    await w.cloud.loadTeamHub();
    assert.deepEqual(w.calls, ['/rest/v1/rpc/team_hub', '/rest/v1/rpc/my_teams'], 'the refusal, then one look at what is left');
    const st = w.cloud.status();
    assert.equal(st['member'], false);
    assert.equal(st['teamId'], null);
    assert.equal(st['teamsListed'], 0);
    assert.match(String(st['lastError']), /works locally/);
    assert.equal(w.cloud.hubTarget(), null);

    w.calls.length = 0;
    await w.background();
    assert.deepEqual(w.calls, [], 'nothing more is asked');
    const pending = (): unknown => (w.cloud.status()['outbox'] as { pending: number }).pending;
    assert.equal(pending(), 1, 'the unsent turn waits; it is neither sent nor thrown away');

    await w.cloud.joinTeam('a-code-the-owner-sent', 'Me');
    await w.cloud.flush();
    // The cast undoes the narrowing from the "[]" assertion above.
    assert.ok((w.calls as string[]).includes('/rest/v1/rpc/record_usage'), 'back on the team, it is sent');
    assert.equal(pending(), 0);
  });
});

describe('the gate is the daemon\'s, not every Cloud\'s', () => {
  it('the cloud worker signs in with an account that is on no team and still reaches its owner\'s board', async () => {
    const w = await world({ member: false, localWithoutTeam: false });
    w.calls.length = 0;
    // This fake refuses a stranger; what matters is that the request was SENT (the real board answers a worker).
    await assert.rejects(w.board.workers(), /its own team only/);
    assert.deepEqual(w.calls, ['/rest/v1/rpc/my_workers']);
  });
});
