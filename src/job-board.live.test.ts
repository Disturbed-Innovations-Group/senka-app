/**
 * The job board (docs/PLAN-cloud.md, F1), proven against a REAL Supabase:
 * real Auth, real PostgREST, cloud/supabase/migrations/20261005090000_job_board.sql.
 *
 * Every property the migration header promises has a test here that FAILS
 * when the property does not hold:
 *   - one attempt at a time (a 2 x 50 claim race takes each job exactly once)
 *   - a lost lease is not a stopped worker (interrupted, never re-queued by
 *     itself, the late finish refused and recorded)
 *   - a job that needs the PC never slips to the cloud
 *   - nothing is deleted, nobody sees another owner's board, anon reaches nothing
 *
 * Calls go straight to PostgREST with each account's own token; the Cloud
 * class only signs people up, so a bug in it cannot make the database look safe.
 *
 *   cd cloud && supabase start
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621
 *   SENKA_CLOUD_TEST_KEY=<anon key printed by supabase start>
 *
 * Without them every test here SKIPS and says so.
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const skipLive = URL_ !== '' && KEY !== '' ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(name: string): string | null {
    return this.map.get(name) ?? null;
  }
  async set(name: string, value: string): Promise<void> {
    this.map.set(name, value);
  }
  async delete(name: string): Promise<boolean> {
    return this.map.delete(name);
  }
  reason(): string | null {
    return null;
  }
}

interface Account {
  readonly cloud: Cloud;
  readonly token: string;
  readonly id: string;
}

const roots: string[] = [];
const clouds: Cloud[] = [];
after(async () => {
  for (const c of clouds) c.stop();
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function account(tag: string): Promise<Account> {
  const root = await mkdtemp(join(tmpdir(), 'senka-jobs-'));
  roots.push(root);
  const box = new MemoryBox();
  const cloud = new Cloud({ stateRoot: root, secrets: box, env: {} });
  clouds.push(cloud);
  await cloud.load();
  await cloud.setConfig(URL_, KEY);
  const r = await cloud.signUp(`${tag}-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  assert.equal(r.confirmEmail, false, 'local stack must not require email confirmation');
  const token = (JSON.parse(box.get('SENKA_CLOUD_SESSION') ?? '{}') as { accessToken: string }).accessToken;
  return { cloud, token, id: cloud.status()['userId'] as string };
}

async function rest(path: string, init: { method: string; body?: unknown; bearer?: string }): Promise<{ status: number; body: unknown }> {
  const r = await fetch(`${URL_}${path}`, {
    method: init.method,
    headers: { apikey: KEY, authorization: `Bearer ${init.bearer ?? KEY}`, 'content-type': 'application/json', prefer: 'return=representation' },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  const t = await r.text();
  let body: unknown = t;
  try {
    body = t === '' ? null : JSON.parse(t);
  } catch {
    // kept as text so a failing assertion prints what came back
  }
  return { status: r.status, body };
}

const rpc = (fn: string, body: unknown, bearer?: string) =>
  rest(`/rest/v1/rpc/${fn}`, { method: 'POST', body, ...(bearer !== undefined ? { bearer } : {}) });

/** An rpc that must succeed; returns its body. */
async function ok<T>(fn: string, body: unknown, bearer: string): Promise<T> {
  const r = await rpc(fn, body, bearer);
  assert.ok(r.status >= 200 && r.status < 300, `${fn} -> ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as T;
}

function code(r: { body: unknown }): string | undefined {
  return (r.body as { code?: string } | null)?.code;
}

interface Claimed {
  job_id: string;
  attempt_id: string;
  kind: string;
  payload: unknown;
  lease_until: string;
}

async function enrolCloudWorker(owner: Account, label: string): Promise<{ acct: Account; worker: string }> {
  const acct = await account(`worker-${label}`);
  const codeStr = await ok<string>('create_worker_enrolment', { p_label: label }, owner.token);
  const worker = await ok<string>('enrol_worker', { p_code: codeStr }, acct.token);
  return { acct, worker };
}

const claim = (worker: string, kinds: string[], bearer: string, lease = 300) =>
  ok<Claimed[]>('claim_job', { p_worker: worker, p_kinds: kinds, p_lease_s: lease }, bearer);

// Counts in `skipped` when the stack is absent, so a run without it cannot be
// read as a run that passed.
it('live cloud reachable (job board)', { skip: skipLive }, () => {});

describe('job board, against a real Supabase', { skip: skipLive }, () => {
  let owner: Account;
  let stranger: Account;
  let desktop = '';
  let cloudA: { acct: Account; worker: string };
  let cloudB: { acct: Account; worker: string };

  before(async () => {
    owner = await account('owner');
    stranger = await account('stranger');
    desktop = await ok<string>('register_desktop', { p_label: 'pc' }, owner.token);
    cloudA = await enrolCloudWorker(owner, 'fly-a');
    cloudB = await enrolCloudWorker(owner, 'fly-b');
  });

  it('anon can execute none of the board functions', async () => {
    const calls: [string, unknown][] = [
      ['register_desktop', { p_label: 'x' }],
      ['create_worker_enrolment', { p_label: 'x' }],
      ['enrol_worker', { p_code: 'x' }],
      ['worker_heartbeat', { p_worker: randomUUID() }],
      ['my_workers', {}],
      ['enqueue_job', { p_kind: 'ping', p_payload: {} }],
      ['force_release', { p_job: randomUUID() }],
      ['cancel_job', { p_job: randomUUID() }],
      ['job_inbox', {}],
      ['claim_job', { p_worker: randomUUID(), p_kinds: ['ping'] }],
      ['extend_lease', { p_attempt: randomUUID() }],
      ['finish_attempt', { p_attempt: randomUUID(), p_ok: true, p_result: {} }],
      // internal helpers: not even an authenticated caller may reach these
      ['job_sweep', {}],
    ];
    for (const [fn, body] of calls) {
      const r = await rpc(fn, body);
      assert.ok(r.status === 401 || r.status === 403 || r.status === 404, `anon ${fn} -> ${r.status} ${JSON.stringify(r.body)}`);
    }
    const internal = await rpc('job_sweep', {}, owner.token);
    assert.ok(internal.status === 401 || internal.status === 403 || internal.status === 404, `authenticated job_sweep -> ${internal.status}`);
  });

  it('the owner cannot enrol their own account as a cloud worker', async () => {
    const c = await ok<string>('create_worker_enrolment', { p_label: 'self' }, owner.token);
    const r = await rpc('enrol_worker', { p_code: c }, owner.token);
    assert.equal(code(r), '42501', JSON.stringify(r.body));
  });

  it('an enrolment code works once', async () => {
    const c = await ok<string>('create_worker_enrolment', { p_label: 'once' }, owner.token);
    const w1 = await account('w1');
    const w2 = await account('w2');
    await ok<string>('enrol_worker', { p_code: c }, w1.token);
    const r = await rpc('enrol_worker', { p_code: c }, w2.token);
    assert.equal(code(r), '22023', JSON.stringify(r.body));
  });

  it('the same dedupe key twice, at the same moment, makes one job', async () => {
    const key = `delivery-${randomUUID()}`;
    const both = await Promise.all([
      ok<string>('enqueue_job', { p_kind: 'dedupe', p_payload: { n: 1 }, p_dedupe_key: key }, owner.token),
      ok<string>('enqueue_job', { p_kind: 'dedupe', p_payload: { n: 1 }, p_dedupe_key: key }, owner.token),
    ]);
    assert.equal(both[0], both[1]);
    const rows = await rest(`/rest/v1/jobs?select=id&dedupe_key=eq.${key}`, { method: 'GET', bearer: owner.token });
    assert.equal((rows.body as unknown[]).length, 1);
  });

  it('a resend with the same key and payload returns the job; the same key for a different job is refused', async () => {
    const key = `delivery-${randomUUID()}`;
    const a = await ok<string>('enqueue_job', { p_kind: 'dedupe', p_payload: { n: 1 }, p_dedupe_key: key }, owner.token);
    const b = await ok<string>('enqueue_job', { p_kind: 'dedupe', p_payload: { n: 1 }, p_dedupe_key: key }, owner.token);
    assert.equal(a, b);
    const ev = await rest(`/rest/v1/job_events?select=kind&job_id=eq.${a}&kind=eq.deduped`, { method: 'GET', bearer: owner.token });
    assert.equal((ev.body as unknown[]).length, 1, 'the resend is on record');
    const other = await rpc('enqueue_job', { p_kind: 'dedupe', p_payload: { n: 2 }, p_dedupe_key: key }, owner.token);
    assert.equal(code(other), '23505', JSON.stringify(other.body));
    const otherKind = await rpc('enqueue_job', { p_kind: 'other', p_payload: { n: 1 }, p_dedupe_key: key }, owner.token);
    assert.equal(code(otherKind), '23505');
  });

  it('a 2 x 50 claim race takes each of 50 jobs exactly once', async () => {
    const kind = `race_${randomUUID().slice(0, 8)}`;
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) ids.add(await ok<string>('enqueue_job', { p_kind: kind, p_payload: { i }, p_prefers: 'cloud' }, owner.token));

    const shots: Promise<Claimed[]>[] = [];
    for (let i = 0; i < 50; i++) {
      shots.push(claim(cloudA.worker, [kind], cloudA.acct.token));
      shots.push(claim(cloudB.worker, [kind], cloudB.acct.token));
    }
    const got = (await Promise.all(shots)).flat();
    const taken = got.map((c) => c.job_id);
    assert.equal(new Set(taken).size, taken.length, 'a job was handed out twice');
    // SKIP LOCKED can make a claim return nothing while rows are still free;
    // drain what is left, then the total must be exactly 50.
    for (;;) {
      const more = await claim(cloudA.worker, [kind], cloudA.acct.token);
      if (more.length === 0) break;
      taken.push(...more.map((c) => c.job_id));
    }
    assert.equal(taken.length, 50);
    assert.deepEqual(new Set(taken), ids);

    const ev = await rest(`/rest/v1/job_events?select=job_id&kind=eq.claimed&job_id=in.(${[...ids].join(',')})`, { method: 'GET', bearer: owner.token });
    assert.equal((ev.body as unknown[]).length, 50, 'exactly one claimed event per job');
  });

  it('a job that needs the PC is never taken by the cloud, even with the PC silent', async () => {
    const kind = `pc_only_${randomUUID().slice(0, 8)}`;
    const id = await ok<string>('enqueue_job', { p_kind: kind, p_payload: {}, p_prefers: 'desktop' }, owner.token);
    assert.deepEqual(await claim(cloudA.worker, [kind], cloudA.acct.token), []);
    const mine = await claim(desktop, [kind], owner.token);
    assert.equal(mine[0]?.job_id, id);
  });

  it('a cloud-only job is never taken by the desktop', async () => {
    const kind = `cloud_only_${randomUUID().slice(0, 8)}`;
    await ok<string>('enqueue_job', { p_kind: kind, p_payload: {}, p_prefers: 'cloud' }, owner.token);
    assert.deepEqual(await claim(desktop, [kind], owner.token), []);
  });

  it('an `any` job waits for a live desktop that TAKES its kind; otherwise the cloud takes it at once', async () => {
    const kind = `any_${randomUUID().slice(0, 8)}`;

    // A live desktop that takes nothing holds nothing back.
    await ok<string>('worker_heartbeat', { p_worker: desktop, p_capabilities: { claims: [] } }, owner.token);
    const free = await ok<string>('enqueue_job', { p_kind: kind, p_payload: { n: 0 }, p_prefers: 'any' }, owner.token);
    assert.equal((await claim(cloudA.worker, [kind], cloudA.acct.token))[0]?.job_id, free);

    // A live desktop that takes this kind gets first refusal.
    await ok<string>('worker_heartbeat', { p_worker: desktop, p_capabilities: { claims: [kind] } }, owner.token);
    await ok<string>('enqueue_job', { p_kind: kind, p_payload: { n: 1 }, p_prefers: 'any' }, owner.token);
    assert.deepEqual(await claim(cloudA.worker, [kind], cloudA.acct.token), [], 'cloud must leave a fresh job to a live desktop');
    await ok<string>('worker_heartbeat', { p_worker: desktop, p_capabilities: { claims: [] } }, owner.token);

    // A second owner whose desktop never spoke: the cloud takes the job at once.
    const owner2 = await account('owner2');
    await ok<string>('register_desktop', { p_label: 'silent-pc' }, owner2.token);
    const w = await enrolCloudWorker(owner2, 'fly');
    const id = await ok<string>('enqueue_job', { p_kind: kind, p_payload: {}, p_prefers: 'any' }, owner2.token);
    const got = await claim(w.worker, [kind], w.acct.token);
    assert.equal(got[0]?.job_id, id);
  });

  it('nobody acts as or reads another owner\'s worker and board', async () => {
    const kind = `private_${randomUUID().slice(0, 8)}`;
    await ok<string>('enqueue_job', { p_kind: kind, p_payload: { secret: 'mine' }, p_prefers: 'cloud' }, owner.token);
    const r = await rpc('claim_job', { p_worker: cloudA.worker, p_kinds: [kind] }, stranger.token);
    assert.equal(code(r), '42501', JSON.stringify(r.body));
    const rows = await rest(`/rest/v1/jobs?select=id&kind=eq.${kind}`, { method: 'GET', bearer: stranger.token });
    assert.deepEqual(rows.body, []);
    const asWorker = await rest(`/rest/v1/jobs?select=id&kind=eq.${kind}`, { method: 'GET', bearer: cloudA.acct.token });
    assert.deepEqual(asWorker.body, [], 'a cloud worker reads payloads only through claim_job');
  });

  it('nobody can delete or write the board directly', async () => {
    const id = await ok<string>('enqueue_job', { p_kind: 'nodelete', p_payload: {} }, owner.token);
    for (const bearer of [owner.token, cloudA.acct.token]) {
      const del = await rest(`/rest/v1/jobs?id=eq.${id}`, { method: 'DELETE', bearer });
      assert.ok(del.status === 401 || del.status === 403, `DELETE -> ${del.status} ${JSON.stringify(del.body)}`);
      const upd = await rest(`/rest/v1/jobs?id=eq.${id}`, { method: 'PATCH', body: { status: 'done' }, bearer });
      assert.ok(upd.status === 401 || upd.status === 403, `PATCH -> ${upd.status} ${JSON.stringify(upd.body)}`);
      const ev = await rest('/rest/v1/job_events', { method: 'DELETE', bearer });
      assert.ok(ev.status === 401 || ev.status === 403 || ev.status === 400, `DELETE events -> ${ev.status}`);
    }
    const still = await rest(`/rest/v1/jobs?select=status&id=eq.${id}`, { method: 'GET', bearer: owner.token });
    assert.deepEqual(still.body, [{ status: 'queued' }]);
  });

  it('a finish retried after a lost answer is a success; a contradicting one is refused; only its own worker may finish', async () => {
    const kind = `finish_${randomUUID().slice(0, 8)}`;
    await ok<string>('enqueue_job', { p_kind: kind, p_payload: {}, p_prefers: 'cloud' }, owner.token);
    const [c] = await claim(cloudA.worker, [kind], cloudA.acct.token);
    assert.ok(c);
    const theft = await rpc('finish_attempt', { p_attempt: c.attempt_id, p_ok: true, p_result: { by: 'b' } }, cloudB.acct.token);
    assert.equal(code(theft), '42501', 'another worker must not finish this attempt');
    assert.equal(await ok<boolean>('finish_attempt', { p_attempt: c.attempt_id, p_ok: true, p_result: { by: 'a' } }, cloudA.acct.token), true);
    // The first answer "was lost": the worker retries. Stored is stored.
    assert.equal(await ok<boolean>('finish_attempt', { p_attempt: c.attempt_id, p_ok: true, p_result: { by: 'a' } }, cloudA.acct.token), true);
    const contra = await rpc('finish_attempt', { p_attempt: c.attempt_id, p_ok: false, p_result: { by: 'a again' } }, cloudA.acct.token);
    assert.equal(code(contra), '22023', JSON.stringify(contra.body));
    const otherResult = await rpc('finish_attempt', { p_attempt: c.attempt_id, p_ok: true, p_result: { by: 'someone else' } }, cloudA.acct.token);
    assert.equal(code(otherResult), '22023', 'a different result is not a retry');
    const row = await rest(`/rest/v1/jobs?select=status,result&id=eq.${c.job_id}`, { method: 'GET', bearer: owner.token });
    assert.deepEqual(row.body, [{ status: 'done', result: { by: 'a' } }]);
  });

  it('a retry that overlaps the first finish is told "stored", never "lost"', async () => {
    const kind = `overlap_${randomUUID().slice(0, 8)}`;
    for (let round = 0; round < 10; round++) {
      await ok<string>('enqueue_job', { p_kind: kind, p_payload: { round } , p_prefers: 'cloud' }, owner.token);
      const [c] = await claim(cloudA.worker, [kind], cloudA.acct.token);
      assert.ok(c);
      const body = { p_attempt: c.attempt_id, p_ok: true, p_result: { round } };
      const answers = await Promise.all([1, 2, 3].map(() => ok<boolean>('finish_attempt', body, cloudA.acct.token)));
      assert.deepEqual(answers, [true, true, true], `round ${round}`);
      const stale = await rest(`/rest/v1/job_events?select=kind&job_id=eq.${c.job_id}&kind=like.stale_*`, { method: 'GET', bearer: owner.token });
      assert.deepEqual(stale.body, [], 'no false "late finish" on record');
    }
  });

  it('cancel fences the running attempt out', async () => {
    const kind = `cancel_${randomUUID().slice(0, 8)}`;
    await ok<string>('enqueue_job', { p_kind: kind, p_payload: {}, p_prefers: 'cloud' }, owner.token);
    const [c] = await claim(cloudA.worker, [kind], cloudA.acct.token);
    assert.ok(c);
    assert.equal(await ok<boolean>('cancel_job', { p_job: c.job_id }, owner.token), true);
    assert.equal(await ok<boolean>('extend_lease', { p_attempt: c.attempt_id }, cloudA.acct.token), false);
    assert.equal(await ok<boolean>('finish_attempt', { p_attempt: c.attempt_id, p_ok: true, p_result: {} }, cloudA.acct.token), false);
  });

  it('a lost lease: interrupted, never re-queued by itself, late finish refused, owner release fences the old attempt', async () => {
    const kind = `partition_${randomUUID().slice(0, 8)}`;
    const id = await ok<string>('enqueue_job', { p_kind: kind, p_payload: {}, p_prefers: 'cloud' }, owner.token);
    const [first] = await claim(cloudA.worker, [kind], cloudA.acct.token, 30);
    assert.ok(first);

    // Worker A "loses the network": says nothing while its 30 s lease runs out.
    await new Promise((r) => setTimeout(r, 32_000));

    // Nobody else gets the job: a lost lease is not proof A stopped.
    assert.deepEqual(await claim(cloudB.worker, [kind], cloudB.acct.token), []);
    const st = await rest(`/rest/v1/jobs?select=status&id=eq.${id}`, { method: 'GET', bearer: owner.token });
    assert.deepEqual(st.body, [{ status: 'interrupted' }]);

    // A comes back and reports. Refused, and the refusal is on record.
    assert.equal(await ok<boolean>('extend_lease', { p_attempt: first.attempt_id }, cloudA.acct.token), false);
    assert.equal(await ok<boolean>('finish_attempt', { p_attempt: first.attempt_id, p_ok: true, p_result: { late: true } }, cloudA.acct.token), false);
    const stale = await rest(`/rest/v1/job_events?select=kind,detail&job_id=eq.${id}&kind=eq.stale_finish`, { method: 'GET', bearer: owner.token });
    const late = (stale.body as { detail: { late_ok?: boolean; late_result?: unknown } }[])[0];
    assert.ok(late, 'the late report must be recorded');
    // What the owner needs before releasing: the lost worker DID finish, and how.
    assert.equal(late.detail.late_ok, true);
    assert.deepEqual(late.detail.late_result, { late: true });
    const intr = await rest(`/rest/v1/job_events?select=detail&job_id=eq.${id}&kind=eq.interrupted`, { method: 'GET', bearer: owner.token });
    assert.equal((intr.body as { detail: { extensions: number } }[])[0]?.detail.extensions, 0);

    // Only the owner re-queues it. The new attempt runs; the old one stays out.
    assert.equal(await ok<boolean>('force_release', { p_job: id }, owner.token), true);
    const [second] = await claim(cloudB.worker, [kind], cloudB.acct.token);
    assert.equal(second?.job_id, id);
    assert.notEqual(second?.attempt_id, first.attempt_id);
    assert.equal(await ok<boolean>('finish_attempt', { p_attempt: first.attempt_id, p_ok: true, p_result: { late: 'again' } }, cloudA.acct.token), false);
    assert.equal(await ok<boolean>('finish_attempt', { p_attempt: second!.attempt_id, p_ok: true, p_result: { by: 'b' } }, cloudB.acct.token), true);
    const done = await rest(`/rest/v1/jobs?select=status,result&id=eq.${id}`, { method: 'GET', bearer: owner.token });
    assert.deepEqual(done.body, [{ status: 'done', result: { by: 'b' } }]);
  });

  it('the inbox shows the owner what changed, and who ran it', async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const kind = `inbox_${randomUUID().slice(0, 8)}`;
    await ok<string>('enqueue_job', { p_kind: kind, p_payload: {}, p_prefers: 'cloud' }, owner.token);
    const [c] = await claim(cloudA.worker, [kind], cloudA.acct.token);
    await ok<boolean>('finish_attempt', { p_attempt: c!.attempt_id, p_ok: false, p_result: { why: 'model unavailable' } }, cloudA.acct.token);
    const rows = await ok<{ kind: string; status: string; worker_kind: string; worker_label: string; result: unknown }[]>('job_inbox', { p_since: since }, owner.token);
    const mine = rows.find((r) => r.kind === kind);
    assert.ok(mine, 'the job must be in the inbox');
    assert.equal(mine.status, 'failed');
    assert.equal(mine.worker_kind, 'cloud');
    assert.equal(mine.worker_label, 'fly-a');
    assert.deepEqual(mine.result, { why: 'model unavailable' });
    const theirs = await ok<unknown[]>('job_inbox', { p_since: since }, stranger.token);
    assert.equal(theirs.filter((r) => (r as { kind: string }).kind === kind).length, 0);
  });

  it('the owner sees which workers are alive', async () => {
    await ok<string>('worker_heartbeat', { p_worker: cloudA.worker, p_capabilities: { models: ['claude', 'kimi'] } }, cloudA.acct.token);
    const ws = await ok<{ kind: string; label: string; seconds_ago: number | null; capabilities: unknown }[]>('my_workers', {}, owner.token);
    const a = ws.find((w) => w.label === 'fly-a');
    assert.ok(a && a.kind === 'cloud' && a.seconds_ago !== null && a.seconds_ago < 30);
    assert.deepEqual(a.capabilities, { models: ['claude', 'kimi'] });
    const bad = await rpc('worker_heartbeat', { p_worker: cloudA.worker }, cloudB.acct.token);
    assert.equal(code(bad), '42501');
  });

  it('the inbox pages on (time, id) without losing rows', async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const kind = `page_${randomUUID().slice(0, 8)}`;
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) ids.add(await ok<string>('enqueue_job', { p_kind: kind, p_payload: { i } }, owner.token));
    const seen: string[] = [];
    let cursor = { since, after: undefined as string | undefined };
    for (let guard = 0; guard < 200; guard++) {
      const page = await ok<{ id: string; kind: string; updated_at: string }[]>(
        'job_inbox',
        { p_since: cursor.since, p_limit: 2, ...(cursor.after ? { p_after_id: cursor.after } : {}) },
        owner.token,
      );
      if (page.length === 0) break;
      for (const r of page) if (r.kind === kind) seen.push(r.id);
      const last = page[page.length - 1]!;
      cursor = { since: last.updated_at, after: last.id };
    }
    assert.deepEqual(new Set(seen), ids);
    assert.equal(seen.length, ids.size, 'no row twice');
  });

  it('capabilities that are not an object are refused, not silently dropped', async () => {
    const r = await rpc('worker_heartbeat', { p_worker: cloudA.worker, p_capabilities: ['x'] }, cloudA.acct.token);
    assert.equal(code(r), '22023');
  });

  it('a deadline outside 60 s .. 30 days is refused', async () => {
    const r = await rpc('enqueue_job', { p_kind: 'x', p_payload: {}, p_deadline_s: 5 }, owner.token);
    assert.equal(code(r), '22023');
  });
});
