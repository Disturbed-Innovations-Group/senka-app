/**
 * The job board CLIENT, without a network. What the board itself guarantees
 * (one attempt at a time, fencing, PC-only jobs) is proven against a real
 * Supabase in job-board.live.test.ts; here only what this file decides.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { CloudError } from './cloud.ts';
import { DesktopPresence, JobBoard, validKind, type BoardCloud } from './job-board.ts';

class FakeCloud implements BoardCloud {
  calls: { name: string; args: Record<string, unknown> }[] = [];
  signedIn = true;
  /** On a team (Cloud.isMember); false = signed in but working locally. */
  member = true;
  userId = 'user-1';
  fail: Error | null = null;
  /** A failure for one function only; wins over `fail`. */
  failFor: Record<string, Error> = {};
  answers: Record<string, unknown> = { register_desktop: 'worker-1', worker_heartbeat: '2026-10-05T00:00:00Z', my_workers: [] };

  async rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ name, args });
    const only = this.failFor[name];
    if (only !== undefined) throw only;
    if (this.fail !== null) throw this.fail;
    return this.answers[name] as T;
  }
  status(): Record<string, unknown> {
    return { signedIn: this.signedIn, member: this.signedIn && this.member, userId: this.signedIn ? this.userId : null };
  }
  names(): string[] {
    return this.calls.map((c) => c.name);
  }
}

describe('validKind', () => {
  it('matches the database check', () => {
    assert.equal(validKind('pr_review'), true);
    assert.equal(validKind('a'), true);
    assert.equal(validKind('PR'), false);
    assert.equal(validKind('1abc'), false);
    assert.equal(validKind('a'.repeat(41)), false);
    assert.equal(validKind('has space'), false);
  });
});

describe('JobBoard', () => {
  it('refuses a bad kind before calling the cloud', async () => {
    const c = new FakeCloud();
    await assert.rejects(new JobBoard(c).enqueue('Bad Kind', {}), /job kind/);
    assert.deepEqual(c.calls, []);
  });

  it('enqueue sends defaults the database expects', async () => {
    const c = new FakeCloud();
    c.answers['enqueue_job'] = 'job-1';
    assert.equal(await new JobBoard(c).enqueue('ping', { a: 1 }), 'job-1');
    assert.deepEqual(c.calls[0], {
      name: 'enqueue_job',
      args: { p_kind: 'ping', p_payload: { a: 1 }, p_prefers: 'any', p_dedupe_key: null, p_deadline_s: 86_400 },
    });
  });

  it('claim returns null for no row and maps a row', async () => {
    const c = new FakeCloud();
    c.answers['claim_job'] = [];
    const b = new JobBoard(c);
    assert.equal(await b.claim('w', ['ping']), null);
    c.answers['claim_job'] = [{ job_id: 'j', attempt_id: 'a', kind: 'ping', payload: { x: 1 }, lease_until: 't' }];
    assert.deepEqual(await b.claim('w', ['ping']), { jobId: 'j', attemptId: 'a', kind: 'ping', payload: { x: 1 }, leaseUntil: 't' });
  });

  it('a body of the wrong shape fails loudly as a 502, not as a TypeError later', async () => {
    const c = new FakeCloud();
    const b = new JobBoard(c);
    c.answers['claim_job'] = null;
    await assert.rejects(b.claim('w', ['ping']), (e: unknown) => e instanceof CloudError && e.status === 502);
    c.answers['register_desktop'] = null;
    await assert.rejects(b.registerDesktop('pc'), (e: unknown) => e instanceof CloudError && e.status === 502);
    // extend/finish: a null body read as false would tell a worker it LOST the job.
    c.answers['finish_attempt'] = null;
    await assert.rejects(b.finish('a', true, {}), (e: unknown) => e instanceof CloudError && e.status === 502);
    c.answers['extend_lease'] = '';
    await assert.rejects(b.extend('a'), (e: unknown) => e instanceof CloudError && e.status === 502);
    c.answers['enqueue_job'] = null;
    await assert.rejects(b.enqueue('ping', {}), (e: unknown) => e instanceof CloudError && e.status === 502);
    c.answers['finish_attempt'] = false;
    assert.equal(await b.finish('a', true, {}), false, 'a real false passes through');
  });
});

describe('DesktopPresence', () => {
  it('says nothing to the cloud when nobody is signed in', async () => {
    const c = new FakeCloud();
    c.signedIn = false;
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    await p.beat();
    assert.deepEqual(c.calls, []);
    assert.equal(p.status().lastError, null);
  });

  it('an account on no team works locally: the board hears nothing, and nothing is shown as an error', async () => {
    const c = new FakeCloud();
    c.member = false;
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    await p.beat();
    await p.beat();
    assert.deepEqual(c.calls, []);
    assert.equal(p.status().workerId, null);
    assert.equal(p.status().lastError, null);
  });

  it('registers once, then only heartbeats', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {}, now: () => Date.parse('2026-10-05T10:00:00Z') });
    await p.beat();
    await p.beat();
    assert.deepEqual(c.names(), ['register_desktop', 'worker_heartbeat', 'worker_heartbeat']);
    assert.deepEqual(c.calls[0]?.args, { p_label: 'pc' });
    // Takes no kinds yet: the heartbeat says so, and the board holds nothing back for it.
    assert.deepEqual(c.calls[1]?.args, { p_worker: 'worker-1', p_capabilities: { claims: [] } });
    assert.deepEqual(p.status(), {
      label: 'pc',
      workerId: 'worker-1',
      lastBeatAt: '2026-10-05T10:00:00.000Z',
      lastError: null,
      installed: true,
      claims: [],
    });
  });

  it('a different sign-in registers again: never heartbeats as someone else\'s worker', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    await p.beat();
    c.userId = 'user-2';
    c.answers['register_desktop'] = 'worker-2';
    await p.beat();
    assert.deepEqual(c.names(), ['register_desktop', 'worker_heartbeat', 'register_desktop', 'worker_heartbeat']);
    assert.equal(c.calls[3]?.args['p_worker'], 'worker-2');
  });

  it('a failure is kept for the panel, logged once, and never thrown', async () => {
    const c = new FakeCloud();
    const lines: string[] = [];
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: (l) => lines.push(l) });
    c.fail = new Error('could not reach the cloud: offline');
    await p.beat();
    await p.beat();
    assert.match(p.status().lastError ?? '', /cannot see this PC as on: could not reach the cloud/);
    assert.equal(lines.length, 1);
    c.fail = null;
    await p.beat();
    assert.equal(p.status().lastError, null);
  });

  it('a worker the board no longer accepts is registered again', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    await p.beat();
    c.fail = new Error('not your worker');
    await p.beat();
    c.fail = null;
    await p.beat();
    assert.deepEqual(c.names(), ['register_desktop', 'worker_heartbeat', 'worker_heartbeat', 'register_desktop', 'worker_heartbeat']);
  });

  it('a cloud without the board migration is "not installed", not a red error', async () => {
    const c = new FakeCloud();
    const lines: string[] = [];
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: (l) => lines.push(l) });
    c.fail = new CloudError('Could not find the function public.register_desktop', 404, 'PGRST202');
    await p.beat();
    await p.beat();
    assert.equal(p.status().installed, false);
    assert.equal(p.status().lastError, null);
    assert.ok(c.names().includes('my_workers'), 'decided by the argument-free probe, not by the 404 alone');
    assert.equal(lines.length, 1, 'said once, not every minute');
    // Released later: the next beat registers and the PC is seen.
    c.fail = null;
    await p.beat();
    assert.equal(p.status().installed, true);
    assert.equal(p.status().workerId, 'worker-1');
  });

  it('a 404 PGRST202 while the board exists (a renamed argument) is a red error, not "not installed"', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    c.failFor['register_desktop'] = new CloudError('Could not find the function public.register_desktop(p_label)', 404, 'PGRST202');
    await p.beat();
    assert.equal(p.status().installed, null);
    assert.match(p.status().lastError ?? '', /cannot see this PC/);
  });

  it('once the board was seen, a later PGRST202 is a red error', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    await p.beat();
    c.fail = new CloudError('Could not find the function public.worker_heartbeat', 404, 'PGRST202');
    await p.beat();
    assert.equal(p.status().installed, true);
    assert.match(p.status().lastError ?? '', /cannot see this PC/);
  });

  it('a sign-out or another account forgets the last heartbeat', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    await p.beat();
    assert.notEqual(p.status().lastBeatAt, null);
    c.signedIn = false;
    await p.beat();
    assert.deepEqual(
      { w: p.status().workerId, b: p.status().lastBeatAt, e: p.status().lastError, i: p.status().installed },
      { w: null, b: null, e: null, i: null },
    );
    c.signedIn = true;
    c.userId = 'user-2';
    c.fail = new Error('offline');
    await p.beat();
    assert.equal(p.status().lastBeatAt, null, 'user-2 was never seen; user-1\'s beat must not show as theirs');
  });

  it('any other 404 is still an error', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    c.fail = new CloudError('not found', 404);
    await p.beat();
    assert.match(p.status().lastError ?? '', /cannot see this PC/);
  });

  it('overlapping beats share one round trip', async () => {
    const c = new FakeCloud();
    const p = new DesktopPresence({ cloud: c, label: 'pc', log: () => {} });
    await Promise.all([p.beat(), p.beat(), p.beat()]);
    assert.deepEqual(c.names(), ['register_desktop', 'worker_heartbeat']);
  });
});
