import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { setTimeout as pause } from 'node:timers/promises';
import { WorkerRpc, type WorkerRpcOptions } from './worker-rpc.ts';

function fixture(maxQueue = 16, onChild?: (pid: number) => void, options: Partial<WorkerRpcOptions> = {}): WorkerRpc {
  return new WorkerRpc(() => {
    const worker = new Worker(new URL('./worker-rpc-fixture.ts', import.meta.url));
    worker.on('message', (m) => { if (m.kind === 'child' && m.started) onChild?.(m.pid); });
    return worker;
  }, { name: 'fixture-worker', maxQueue, backoffMs: 10, ...options });
}
const deadline = (): number => Date.now() + 15_000;

test('worker-rpc: an idle worker never keeps the process alive; a busy one does (TODO -289)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'senka-hold-'));
  try {
    // A process whose worker answered and now sits idle must end by itself; one
    // with a 60 s request in flight must not. "started" is written once the
    // worker is up, so a worker that failed to load (and a process that exited
    // for THAT reason) cannot pass for the behaviour under test.
    const script = join(dir, 'child.mjs');
    const marker = join(dir, 'started.txt');
    await writeFile(script, `
      import { Worker } from 'node:worker_threads';
      import { writeFileSync } from 'node:fs';
      const { WorkerRpc } = await import(${JSON.stringify(new URL('./worker-rpc.ts', import.meta.url).href)});
      const rpc = new WorkerRpc(() => {
        const w = new Worker(new URL(${JSON.stringify(new URL('./worker-rpc-fixture.ts', import.meta.url).href)}));
        w.once('online', () => writeFileSync(${JSON.stringify(marker)}, 'started'));
        return w;
      }, { name: 'held' });
      if (process.argv[2] === 'busy') rpc.request({ delay: 60000 }, Date.now() + 60000).catch(() => {});
      else console.log(await rpc.request({}, Date.now() + 15000));
    `, 'utf8');
    const run = (mode: string) => spawnSync(process.execPath, ['--experimental-strip-types', script, mode], { timeout: 8_000, encoding: 'utf8' });
    const idle = run('idle');
    assert.equal(idle.signal, null, `an idle worker must let the process exit: ${idle.stderr}`);
    assert.equal(idle.status, 0, idle.stderr);
    assert.match(idle.stdout, /correct/, 'the request really ran');
    await rm(marker, { force: true });
    const held = run('busy');
    assert.equal(await readFile(marker, 'utf8').catch(() => ''), 'started', `control: the worker really ran: ${held.stderr}`);
    assert.equal(held.signal, 'SIGTERM', 'control: work in flight holds the process');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('worker-rpc: deadline includes queue time and returns a named reason', async () => {
  const rpc = fixture(16, undefined, { maxConcurrent: 1 });
  try {
    await rpc.request({}, deadline());
    const first = rpc.request({ delay: 300 }, deadline());
    await assert.rejects(rpc.request({}, Date.now() + 40), /fixture-worker: deadline expired/);
    assert.equal(await first, 'correct');
    await assert.rejects(rpc.request({}, Date.now() - 1), /deadline expired before admission/);
  } finally { await rpc.close(); }
});

test('worker-rpc: expired running reply cannot settle a later request', async () => {
  const rpc = fixture();
  try {
    await rpc.request({}, deadline());
    await assert.rejects(rpc.request({ delay: 60, value: 'expired' }, Date.now() + 25), /deadline expired/);
    assert.equal(await rpc.request({ value: 'next' }, deadline()), 'next');
  } finally { await rpc.close(); }
});

test('worker-rpc: replies require both the current id and generation', async () => {
  const rpc = fixture();
  try {
    await rpc.request({}, deadline());
    assert.equal(await rpc.request({ kind: 'wrong-reply', delay: 50 }, deadline()), 'correct');
  } finally { await rpc.close(); }
});

test('worker-rpc: crash rejects active and queued requests, next request restarts', async () => {
  const rpc = fixture();
  try {
    await rpc.request({}, deadline());
    const first = assert.rejects(rpc.request({ kind: 'crash', delay: 10_000 }, deadline()), /worker crashed:.*fixture crash/);
    const second = assert.rejects(rpc.request({}, deadline()), /worker crashed/);
    await Promise.all([first, second]);
    assert.equal(await rpc.request({}, deadline()), 'correct');
  } finally { await rpc.close(); }
});

test('worker-rpc: four requests run at the same time, not one after another', async () => {
  const rpc = fixture();
  try {
    await rpc.request({}, deadline());
    const started = performance.now();
    const all = await Promise.all([1, 2, 3, 4].map((n) => rpc.request({ delay: 400, value: `r${n}` }, deadline())));
    const took = performance.now() - started;
    assert.deepEqual(all, ['r1', 'r2', 'r3', 'r4']);
    // One at a time would be >= 1600 ms.
    assert.ok(took < 1_200, `four 400 ms requests took ${Math.round(took)} ms`);
  } finally { await rpc.close(); }
});

test('worker-rpc: one late request is cancelled alone -- the others finish and the worker is kept', async () => {
  const rpc = fixture();
  try {
    await rpc.request({}, deadline());
    const generation = rpc.workerGeneration;
    const late = assert.rejects(rpc.request({ delay: 500, value: 'late' }, Date.now() + 100), /fixture-worker: deadline expired/);
    const others = Promise.all([rpc.request({ delay: 300, value: 'a' }, deadline()), rpc.request({ delay: 300, value: 'b' }, deadline())]);
    await late;
    assert.deepEqual(await others, ['a', 'b']);
    assert.equal(await rpc.request({ value: 'after' }, deadline()), 'after');
    assert.equal(rpc.workerGeneration, generation, 'an expiry must not restart the worker (its caches would go with it)');
  } finally { await rpc.close(); }
});

test('worker-rpc: a late result still reaches onLate, while the caller got "expired" on time', async () => {
  const rpc = fixture();
  try {
    await rpc.request({}, deadline());
    let learned: unknown;
    const started = performance.now();
    await assert.rejects(
      rpc.request({ delay: 300, value: 'built late' }, Date.now() + 50, { until: Date.now() + 5_000, onLate: (v) => { learned = v; } }),
      /deadline expired/,
    );
    assert.ok(performance.now() - started < 250, 'the caller is answered at its own deadline, not when the work ends');
    await pause(600);
    assert.equal(learned, 'built late');
    assert.equal(await rpc.request({ value: 'next' }, deadline()), 'next');
  } finally { await rpc.close(); }
});

test('worker-rpc: a worker whose JavaScript is blocked is replaced, and says why', async () => {
  const rpc = fixture(16, undefined, { pingEveryMs: 50, unresponsiveMs: 300 });
  try {
    await rpc.request({}, deadline());
    const generation = rpc.workerGeneration;
    await assert.rejects(rpc.request({ kind: 'block', blockMs: 3_000 }, deadline()), /worker crashed: unresponsive/);
    assert.equal(await rpc.request({ value: 'fresh' }, deadline()), 'fresh');
    assert.ok(rpc.workerGeneration > generation, 'a blocked worker must be replaced');
  } finally { await rpc.close(); }
});

test('worker-rpc: a worker that never finishes loading is replaced, not waited on forever', async () => {
  const rpc = new WorkerRpc(
    () => new Worker(new URL('./worker-rpc-fixture-hang.ts', import.meta.url)),
    { name: 'hang-worker', backoffMs: 10, readyTimeoutMs: 300 },
  );
  try {
    await assert.rejects(rpc.request({}, deadline()), /hang-worker: worker crashed: unresponsive: not ready within 300 ms/);
  } finally { await rpc.close(); }
});

test('worker-rpc: a slow but answering worker is NOT replaced', async () => {
  // The threshold has headroom: under the full suite a pong once took 341 ms.
  const rpc = fixture(16, undefined, { pingEveryMs: 100, unresponsiveMs: 1_500 });
  try {
    await rpc.request({}, deadline());
    const generation = rpc.workerGeneration;
    // 3 s of async waiting, twice the silence limit: pings keep being answered.
    assert.equal(await rpc.request({ delay: 3_000, value: 'slow' }, deadline()), 'slow');
    assert.equal(rpc.workerGeneration, generation);
  } finally { await rpc.close(); }
});

test('worker-rpc: admission is bounded and close settles the waiting room', async () => {
  const rpc = fixture(1, undefined, { maxConcurrent: 1 });
  try {
    await rpc.request({}, deadline());
    const first = assert.rejects(rpc.request({ delay: 10_000 }, deadline()), /closed/);
    const second = assert.rejects(rpc.request({}, deadline()), /closed/);
    await assert.rejects(rpc.request({}, deadline()), /admission queue full/);
    await rpc.close();
    await Promise.all([first, second]);
  } finally { await rpc.close(); }
});

test('worker-rpc: terminating blocked JS reaps its waiting git child', async () => {
  let childPid: number | undefined;
  const rpc = fixture(16, (pid) => { childPid = pid; });
  try {
    await rpc.request({}, deadline());
    const work = assert.rejects(rpc.request({ kind: 'git-stall' }, Date.now() + 1_000), /deadline expired/);
    await work;
    await rpc.close();
    assert.ok(childPid !== undefined, 'the worker really started git');
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(childPid, 0); } catch { alive = false; break; }
      await pause(50);
    }
    assert.equal(alive, false, `git ${childPid} must not survive its worker`);
  } finally { await rpc.close(); }
});
