/**
 * The cloud worker's loop without a network. Its one promise: every claimed
 * job ends with a visible result -- except a job whose lease was lost, which
 * must end with NOTHING published.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { CloudError } from './cloud.ts';
import { healthy, PAGE_CSP, renderPage, renderStaticPage, runJob, storable, tick, type LoopBoard, type WorkerHealth } from './cloud-worker.ts';
import type { Claimed } from './job-board.ts';

class FakeBoard implements LoopBoard {
  queue: Claimed[] = [];
  extendAnswer = true;
  finishFails = 0;
  finishError: () => Error = () => new Error('could not reach the cloud');
  extendThrows = false;
  /** What finish answers: false = this attempt had lost the job (refused, recorded late). */
  finishAnswer = true;
  finished: { attemptId: string; ok: boolean; result: unknown }[] = [];
  extends = 0;
  async claim(): Promise<Claimed | null> {
    return this.queue.shift() ?? null;
  }
  async extend(): Promise<boolean> {
    this.extends++;
    if (this.extendThrows) throw new Error('network down');
    return this.extendAnswer;
  }
  async finish(attemptId: string, ok: boolean, result: unknown): Promise<boolean> {
    if (this.finishFails > 0) {
      this.finishFails--;
      throw this.finishError();
    }
    this.finished.push({ attemptId, ok, result });
    return this.finishAnswer;
  }
}

const job = (kind = 'ask', payload: unknown = { question: 'q' }): Claimed => ({ jobId: 'j1', attemptId: 'a1', kind, payload, leaseUntil: '' });

describe('tick', () => {
  it('idle when there is nothing to claim', async () => {
    assert.deepEqual(await tick({ board: new FakeBoard(), workerId: 'w', kinds: ['ask'], run: async () => ({ ok: true, result: {} }), log: () => {} }), { kind: 'idle' });
  });

  it('a job that succeeds is finished with its result', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    const r = await tick({ board: b, workerId: 'w', kinds: ['ask'], run: async () => ({ ok: true, result: { answer: 42 } }), log: () => {} });
    assert.deepEqual(r, { kind: 'finished', jobId: 'j1', ok: true, stored: true });
    assert.deepEqual(b.finished, [{ attemptId: 'a1', ok: true, result: { answer: 42 } }]);
  });

  it('a job that throws is still finished -- as a failure with the reason', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    await tick({ board: b, workerId: 'w', kinds: ['ask'], run: async () => { throw new Error('model exploded'); }, log: () => {} });
    assert.deepEqual(b.finished, [{ attemptId: 'a1', ok: false, result: { error: 'model exploded' } }]);
  });

  it('a lost lease stops the work and publishes NOTHING', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.extendAnswer = false;
    let sawAbort = false;
    const r = await tick({
      board: b,
      workerId: 'w',
      kinds: ['ask'],
      extendEveryMs: 10,
      log: () => {},
      run: (_job, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
            resolve({ ok: true, result: { late: true } });
          });
        }),
    });
    assert.equal(r.kind, 'lost');
    assert.equal(sawAbort, true, 'the work was told to stop');
    assert.deepEqual(b.finished, [], 'a lost attempt must not report a result');
  });

  it('a finish that cannot reach the cloud is retried (finish is idempotent on the board)', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.finishFails = 1;
    const r = await tick({ board: b, workerId: 'w', kinds: ['ask'], retryMs: 5, run: async () => ({ ok: true, result: {} }), log: () => {} });
    assert.equal(r.kind, 'finished');
    assert.equal(b.finished.length, 1);
  });

  it('a result the database refuses (4xx) is replaced by a failure that says so -- never lost in silence', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.finishFails = 1;
    b.finishError = () => new CloudError('unsupported Unicode escape sequence', 400, '22P05');
    const r = await tick({ board: b, workerId: 'w', kinds: ['ask'], retryMs: 5, run: async () => ({ ok: true, result: { a: 1 } }), log: () => {} });
    assert.equal(r.kind, 'finished');
    assert.equal(b.finished.length, 1);
    assert.equal(b.finished[0]!.ok, false);
    assert.match(JSON.stringify(b.finished[0]!.result), /could not be stored: unsupported Unicode/);
  });

  it('a sign-in that lapsed at finish time signs in again and stores the ORIGINAL result', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.finishFails = 1;
    b.finishError = () => new CloudError('the cloud sign-in expired; sign in again', 401);
    let reauths = 0;
    const r = await tick({
      board: b, workerId: 'w', kinds: ['ask'], retryMs: 5, log: () => {},
      onAuthLoss: async () => { reauths++; },
      run: async () => ({ ok: true, result: { answer: 'real' } }),
    });
    assert.equal(r.kind, 'finished');
    assert.equal(reauths, 1);
    assert.deepEqual(b.finished, [{ attemptId: 'a1', ok: true, result: { answer: 'real' } }], 'a lapsed sign-in is not the database refusing the answer');
  });

  it('a rate limit (429) is retried with the same result, not replaced', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.finishFails = 1;
    b.finishError = () => new CloudError('too many requests', 429);
    await tick({ board: b, workerId: 'w', kinds: ['ask'], retryMs: 5, log: () => {}, run: async () => ({ ok: true, result: { answer: 'real' } }) });
    assert.deepEqual(b.finished[0]?.result, { answer: 'real' });
  });

  it('renewals that keep FAILING for a whole lease count as a lost lease: stop, publish nothing', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.extendThrows = true;
    const r = await tick({
      board: b, workerId: 'w', kinds: ['ask'], leaseS: 16, extendEveryMs: 50, log: () => {},
      run: (_j, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true, result: {} }))),
    });
    assert.equal(r.kind, 'lost');
    assert.deepEqual(b.finished, []);
  });

  it('a stopping worker ends the job in flight as a visible failure', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    const stop = new AbortController();
    const p = tick({ board: b, workerId: 'w', kinds: ['ask'], stop: stop.signal, log: () => {},
      run: (_j, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true, result: { partial: 1 } }))) });
    setTimeout(() => stop.abort(), 20);
    const r = await p;
    assert.equal(r.kind, 'finished');
    assert.equal(b.finished[0]!.ok, false);
    assert.match(JSON.stringify(b.finished[0]!.result), /worker was stopping/);
  });
});

describe('spend survives every replacement of the result (TODO -263)', () => {
  const spent = [{ provider: 'kimi', model: 'k3', inputTokens: 10, outputTokens: 2, call: 'answer:kimi' }];

  it('a stopping worker keeps the usage of the calls already made', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    const stop = new AbortController();
    const p = tick({ board: b, workerId: 'w', kinds: ['ask'], stop: stop.signal, log: () => {},
      run: (_j, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true, result: { usage: spent } }))) });
    setTimeout(() => stop.abort(), 20);
    await p;
    assert.deepEqual((b.finished[0]!.result as { usage: unknown }).usage, spent);
  });

  it('a result the board refuses keeps its usage in the replacement', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.finishFails = 1;
    b.finishError = () => new CloudError('value too long', 400);
    await tick({ board: b, workerId: 'w', kinds: ['ask'], retryMs: 5, log: () => {}, run: async () => ({ ok: true, result: { answers: ['x'], usage: spent } }) });
    const r = b.finished[0]!.result as { error: string; usage: unknown; answers?: unknown };
    assert.match(r.error, /could not be stored/);
    assert.deepEqual(r.usage, spent);
    assert.equal(r.answers, undefined, 'the answers are dropped, the cost is not');
  });

  it('a finish the board refused (big result, lost job) is followed by a SMALL cost-only report', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.finishAnswer = false;
    await tick({ board: b, workerId: 'w', kinds: ['ask'], log: () => {}, run: async () => ({ ok: true, result: { answers: ['x'.repeat(20_000)], usage: spent, unreportedCalls: 1 } }) });
    assert.equal(b.finished.length, 2);
    const second = b.finished[1]!.result as Record<string, unknown>;
    assert.deepEqual(second['usage'], spent);
    assert.equal(second['unreportedCalls'], 1);
    assert.equal(second['answers'], undefined, 'small enough for the board to keep it whole');
  });

  // Lost by SILENCE: renewals throw, nothing has said "lost". The board is
  // asked before anything is reported -- never our own clock.
  const silent = async (afterSilence: 'still-unreachable' | 'board-says-lost' | 'board-still-holds') => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.extendThrows = true;
    let slept = -1;
    let finishedBeforeSleep = -1;
    const r = await tick({
      board: b, workerId: 'w', kinds: ['ask'], leaseS: 16, extendEveryMs: 50, log: () => {},
      sleep: async (ms) => {
        slept = ms;
        finishedBeforeSleep = b.finished.length;
        if (afterSilence !== 'still-unreachable') {
          b.extendThrows = false;
          b.extendAnswer = afterSilence === 'board-still-holds';
        }
      },
      run: (_j, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true, result: { usage: spent } }))),
    });
    return { b, r, slept, finishedBeforeSleep };
  };

  it('lost by silence, board still unreachable after the longest lease: nothing sent, nothing closed', async () => {
    const { b, r, slept, finishedBeforeSleep } = await silent('still-unreachable');
    assert.equal(r.kind, 'lost');
    assert.ok(slept > 30_000, `waited out twice the lease (${slept} ms)`);
    assert.equal(finishedBeforeSleep, 0);
    assert.equal(b.finished.length, 0, 'never a finish the board might still accept as closing the job');
  });

  it('lost by silence, then the board says the attempt lost it: the cost goes as a late report', async () => {
    const { b, r } = await silent('board-says-lost');
    assert.equal(r.kind, 'lost');
    assert.equal(b.finished.length, 1);
    assert.deepEqual((b.finished[0]!.result as { usage: unknown }).usage, spent);
  });

  it('lost by silence, but the board STILL holds the job: it is closed as a failure that says why, with its cost', async () => {
    const { b, r } = await silent('board-still-holds');
    assert.equal(r.kind, 'finished');
    const res = b.finished[0]!.result as { error: string; usage: unknown };
    assert.equal(b.finished[0]!.ok, false);
    assert.match(res.error, /^stopped: no lease renewal succeeded/);
    assert.deepEqual(res.usage, spent);
  });

  it('lost because the BOARD said so: no wait, the report goes at once', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.extendAnswer = false;
    let slept = false;
    await tick({
      board: b, workerId: 'w', kinds: ['ask'], extendEveryMs: 10, log: () => {},
      sleep: async () => {
        slept = true;
      },
      run: (_j, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true, result: { usage: spent } }))),
    });
    assert.equal(slept, false);
    assert.equal(b.finished.length, 1);
  });

  it('a LOST attempt reports its usage as a late finish (refused on the job, kept in the event log)', async () => {
    const b = new FakeBoard();
    b.queue.push(job());
    b.extendAnswer = false;
    const r = await tick({ board: b, workerId: 'w', kinds: ['ask'], extendEveryMs: 10, log: () => {},
      run: (_j, signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true, result: { usage: spent } }))) });
    assert.equal(r.kind, 'lost');
    assert.equal(b.finished.length, 1, 'one late finish, carrying only the cost');
    assert.equal(b.finished[0]!.ok, false);
    assert.deepEqual((b.finished[0]!.result as { usage: unknown }).usage, spent);
  });
});

describe('storable', () => {
  it('drops NUL characters Postgres refuses, and leaves text that only MENTIONS one alone', () => {
    const NUL = String.fromCharCode(0);
    // c MENTIONS the escape as text (a backslash, then u0000): it must survive untouched.
    const mention = 'literal ' + String.fromCharCode(92) + 'u0000 stays';
    assert.deepEqual(storable({ a: 'x' + NUL + 'y', b: [NUL], c: mention }), { a: 'xy', b: [''], c: mention });
  });
});

describe('healthy', () => {
  const base = (): WorkerHealth => ({ started: '', lastBeatOkAt: null, lastBeatError: null, lastClaimOkAt: null, lastClaimError: null, jobs: 0, unstored: 0, lost: 0, busy: false });
  it('not before the first heartbeat', () => assert.equal(healthy(base(), 1000).ok, false));
  it('not when heartbeats work but claims fail -- the case that looked alive', () => {
    const h = { ...base(), lastBeatOkAt: 1000, lastClaimOkAt: 1000 - 120_000, lastClaimError: 'job_sweep failed' };
    const v = healthy(h, 1000);
    assert.equal(v.ok, false);
    assert.match(v.why ?? '', /cannot take jobs: job_sweep failed/);
  });
  it('ok while a long job holds the loop', () => assert.equal(healthy({ ...base(), lastBeatOkAt: 90_000, lastClaimOkAt: 0, busy: true }, 100_000).ok, true));
  it('not when the last good heartbeat is old', () => assert.equal(healthy({ ...base(), lastBeatOkAt: 0, lastClaimOkAt: 200_000 }, 200_000).ok, false));
});

describe('runJob', () => {
  it('an unknown kind is a visible refusal', async () => {
    const r = await runJob(job('fix'), new AbortController().signal, []);
    assert.deepEqual(r, { ok: false, result: { error: 'this worker does not run "fix" jobs' } });
  });

  it('an ask without a question is refused, not run', async () => {
    const r = await runJob(job('ask', {}), new AbortController().signal, []);
    assert.equal(r.ok, false);
  });
});

describe('renderPage', () => {
  it('fills in the public board address and nothing that could break out of the script', async () => {
    const html = await renderPage('https://x.supabase.co', 'sb_publishable_</script><script>alert(1)');
    assert.match(html, /window\.SENKA_CLOUD = \{"url":"https:\/\/x\.supabase\.co"/);
    assert.ok(!html.includes('</script><script>alert(1)'), 'a "<" in the config is escaped');
    assert.ok(!html.includes('/*__SENKA_CLOUD__*/'), 'the placeholder was replaced');
  });

  it('the static copy carries the same policy as a meta tag, once, before any script', async () => {
    const html = await renderStaticPage('https://x.supabase.co', 'sb_publishable_k');
    const metas = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g) ?? [];
    assert.equal(metas.length, 1);
    assert.ok(metas[0]!.includes(PAGE_CSP), 'the worker header and the static page share one policy');
    assert.ok(html.indexOf('Content-Security-Policy') < html.indexOf('<script'), 'a policy after a script does not cover it');
    assert.ok(!PAGE_CSP.includes('"'), 'the policy fits inside a double-quoted attribute');
    assert.match(html, /window\.SENKA_CLOUD = \{"url":"https:\/\/x\.supabase\.co","key":"sb_publishable_k"\}/);
  });
});
