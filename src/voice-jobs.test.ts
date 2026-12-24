import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { VoiceJobs } from './voice-jobs.ts';
import type { Provider } from './providers.ts';

test('missing receipt, interruption, a question and an incomplete plan never announce success', async t => {
  const root = await mkdtemp(join(tmpdir(), 'senka-voice-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const source = await store.create('Glas', root, []);
  const jobs = new VoiceJobs(root);
  let starts = 0;
  const base = { source, target: source, task: 'Proveri' };
  const absent = { ...base, key: randomUUID() };
  const fail = async () => { starts++; throw new Error('connection lost'); };
  await assert.rejects(jobs.submit(absent, store, fail));
  await assert.rejects(jobs.submit(absent, store, fail));
  assert.equal(starts, 1);
  for (const [status, expected] of [['interrupted', 'paused'], ['failed', 'attention'], ['blocked', 'attention'], ['done', 'done-open'], ['done', 'question']] as const) {
    const key = randomUUID();
    await jobs.submit({ ...base, key }, store, async () => {
      await store.append(source, { t: 'user', at: 'a', text: base.task, voiceOrder: key });
      return { status: 200, body: {} };
    });
    await store.append(source, { t: 'plan', at: 'a', provider: 'stub', steps: [{ id: '1', text: 'Pregledana veza', state: 'done' }] });
    await store.append(source, { t: 'outcome', at: 'b', status, provider: 'stub', report: expected === 'question' ? 'Koja provera?' : 'Rezultat',
      ...(expected === 'done-open' ? { openSteps: ['Pregled'] } : {}) });
    assert.equal(await jobs.completed(source, store, 'a'), false);
    const response = await jobs.update({ op: 'poll', call: randomUUID() }, store, () => false);
    assert.ok('jobs' in response);
    assert.equal(response.jobs?.[0]?.state, expected);
    assert.equal(response.jobs?.[0]?.lastStep, 'Pregledana veza');
    assert.equal(response.jobs?.[0]?.deliver, false);
  }
  await jobs.forget(source);
  assert.equal(await readFile(join(root, 'voice-jobs.json'), 'utf8'), '[]');
});

test('unassigned voice work creates a session only for an accepted order and deduplicates retries', async t => {
  const root = await mkdtemp(join(tmpdir(), 'senka-unassigned-voice-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const jobs = new VoiceJobs(root);
  const calls: string[] = [];
  const key = randomUUID();
  const order = { source: null, key, target: 'new', task: 'Proveri mikrofon' };
  let created = '';
  const post = async (path: string, body: unknown) => {
    calls.push(path);
    if (path === '/api/session') {
      assert.equal((body as { seedMessage: string }).seedMessage, order.task);
      created = await store.create('Voice work', root, []);
      return { status: 200, body: { id: created } };
    }
    assert.equal(path, '/api/session/' + created + '/send');
    await store.append(created, { t: 'user', at: 'test', text: order.task, voiceOrder: key });
    return { status: 200, body: {} };
  };
  await assert.rejects(jobs.submit({ ...order, child: true }, store, post), /invalid order/);
  assert.deepEqual(calls, []);
  const first = await jobs.submit(order, store, post);
  assert.ok(first.session);
  assert.equal((await new VoiceJobs(root).submit(order, store, post)).session, first.session);
  assert.equal(calls.length, 2);
});

test('ten accepted orders, dropped replies, duplicate requests and two reconnects for each result', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-voice-orders-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  const work = await mkdtemp(join(stateRoot, 'work-'));
  const store = new Store(stateRoot);
  const source = await store.create('Glas', work, []);
  let starts = 0;
  const provider: Provider = {
    id: 'stub', capabilities: [],
    async send() {
      starts++;
      return { text: '', toolCalls: [{ id: 'r', name: 'done', input: { report: 'Provera DeepSeeka je našla prekid veze.' } }], stop: 'tools' };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  const base = 'http://127.0.0.1:' + port;
  const post = async (b: object, origin = base): Promise<Record<string, any> & { status: number }> => {
    const res = await fetch(base + '/api/voice/jobs', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(b) });
    return { status: res.status, ...(await res.json() as Record<string, any>) };
  };
  const desktop = async () => (await (await fetch(base + '/api/desktop')).json() as { voice?: { key: string }[] }).voice ?? [];
  try {
    assert.equal((await post({ op: 'submit' }, 'null')).status, 403);
    const order = { op: 'submit', source, target: source, task: 'Proveri DeepSeek' };
    assert.equal((await post({ ...order, key: randomUUID(), task: '' })).status, 409);
    assert.equal(starts, 0);
    for (let i = 0; i < 10; i++) {
      const key = randomUUID();
      const first = randomUUID();
      await post({ op: 'poll', call: first });
      const [, reply] = await Promise.all([post({ ...order, key }), post({ ...order, key })]);
      assert.equal(reply.status, 200, JSON.stringify(reply));
      await post({ op: 'close', call: first });
      const deadline = Date.now() + 70000;
      while (!(await desktop()).some(r => r.key === key)) {
        if (Date.now() > deadline) assert.fail('no verified completion: ' + JSON.stringify((await store.load(source))?.records.slice(-1)).slice(0, 480));
        await wait(100);
      }
      assert.equal(starts, i + 1);
      assert.deepEqual(await desktop(), [{ key, session: source }]);
      if (i !== 0) await post({ op: 'notified', key });
      const second = randomUUID();
      const resume = await post({ op: 'poll', call: second });
      const job = resume['jobs'][0];
      assert.equal(job.task, order.task);
      assert.equal(job.state, 'done');
      assert.match(job.report, /prekid veze/);
      assert.equal(job.deliver, true);
      const other = randomUUID();
      assert.equal((await post({ op: 'poll', call: other }))['jobs'][0].deliver, false);
      await post({ op: 'close', call: other });
      await post({ op: 'close', call: second });
      const third = randomUUID();
      assert.equal((await post({ op: 'poll', call: third }))['jobs'][0].deliver, true);
      await post({ op: 'spoken', call: third, key });
      await post({ op: 'close', call: third });
      assert.deepEqual(await desktop(), []);
      const renewed = new VoiceJobs(stateRoot);
      const result = await renewed.update({ op: 'poll', call: randomUUID() }, store, () => false);
      assert.ok('jobs' in result && result.jobs?.[0]?.deliver === false);
      assert.equal((await renewed.submit({ ...order, key }, store, async () => assert.fail('replay'))).session, source);
    }
    assert.doesNotMatch(await readFile(join(stateRoot, 'voice-jobs.json'), 'utf8'), /DeepSeek|prekid/);
    assert.equal((await store.load(source))?.records.filter(r => r.t === 'user').length, 10);
    const childOrder = { ...order, task: 'Nađi poslednje slike kuće za pregled', key: randomUUID(), target: 'new', child: true };
    const made = await post(childOrder);
    assert.equal(made.status, 200, JSON.stringify(made));
    const child = made['session'];
    assert.equal((await store.load(child))?.parent, source);
    const correction = { ...order, task: 'Koristi varijantu sa TV zidom', key: randomUUID(), target: child };
    assert.equal((await post(correction)).status, 200);
    const deadline = Date.now() + 60000;
    while (!(await desktop()).some(r => r.key === childOrder.key || r.key === correction.key)) {
      if (Date.now() > deadline) assert.fail('the sub-session did not produce a result');
      await wait(100);
    }
    const childRows = (await store.load(child))!.records;
    assert.equal(childRows.filter(r => r.t === 'user').length, 2);
    if (childRows.filter(r => r.t === 'outcome').length === 1) assert.equal((await desktop()).length, 1);
    const finish = await fetch(base + '/api/session/' + source + '/done', {
      method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ done: true }),
    });
    assert.equal(finish.status, 200);
    assert.equal((await store.load(child))?.done, true);
    assert.deepEqual(await desktop(), []);
    assert.equal(await readFile(join(stateRoot, 'voice-jobs.json'), 'utf8'), '[]');
  } finally { await close(); }
});
