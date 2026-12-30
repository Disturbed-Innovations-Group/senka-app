import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { VoiceJobs, Refused } from './voice-jobs.ts';
import { resolveTitleFrom } from './session-title.ts';
import { OWNER_TEST_TOKEN, ownerFetch } from './test-fixtures/owner-http.ts';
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
      assert.equal('title' in (body as object), false, 'no fixed name: the session is named from its task like any other');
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

test('an order that did not start says why, leaves no empty session behind, and may be given again (owner, 2026-12-30)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'senka-voice-refused-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const jobs = new VoiceJobs(root);
  const receipts = async () => JSON.parse(await readFile(join(root, 'voice-jobs.json'), 'utf8').catch(() => '[]')) as unknown[];
  const opened: string[] = [];
  const discarded: string[] = [];
  const discard = async (id: string) => void discarded.push(id);
  const order = () => ({ source: null, key: randomUUID(), target: 'new', task: 'Popravi osvežavanje pregleda' });
  // What the send route answers, and whether the task reached the session anyway.
  const post = (send: { status: number; body: object; lands?: boolean; lost?: boolean }, open: { status: number; body?: object } = { status: 200 }) =>
    async (path: string, body: unknown) => {
      if (path === '/api/session') {
        if (open.status !== 200) return { status: open.status, body: open.body ?? {} };
        opened.push(await store.create('', root, []));
        return { status: 200, body: { id: opened.at(-1) } };
      }
      const b = body as { text: string; voiceOrder: string };
      if (send.lands) await store.append(opened.at(-1)!, { t: 'user', at: 'test', text: b.text, voiceOrder: b.voiceOrder });
      if (send.lost) throw new Error('connection lost');
      return send;
    };
  const refused = (en: RegExp, sr: RegExp) => (e: unknown) => e instanceof Refused && en.test(e.message) && sr.test(e.sr);

  // The session could not be opened at all: the reason the daemon gave is passed on.
  await assert.rejects(jobs.submit(order(), store, post({ status: 200, body: {} }, { status: 500, body: { error: 'disk full' } }), discard),
    refused(/A new session could not be opened: disk full/, /Nova sesija nije mogla da se otvori/));
  assert.deepEqual([opened, discarded, await receipts()], [[], [], []]);

  // Senka waits to restart (the morning of 2026-12-30): said so, the opened session removed, no receipt kept.
  const restarting = order();
  await assert.rejects(jobs.submit(restarting, store, post({ status: 409, body: { error: 'voice task cannot start now', restarting: true } }), discard),
    refused(/waiting to restart/, /čeka restart/));
  assert.equal(opened.length, 1);
  assert.deepEqual(discarded, opened, 'the session opened for it does not stay behind empty');
  assert.deepEqual(await receipts(), []);

  // Refused for another reason.
  await assert.rejects(jobs.submit(order(), store, post({ status: 409, body: { error: 'voice task cannot start now' } }), discard),
    refused(/did not take the task/, /nije primila zadatak/));
  assert.deepEqual(discarded, opened);

  // The same order given again after the restart starts once, in a session of its own.
  const again = await jobs.submit(restarting, store, post({ status: 200, body: {}, lands: true }), discard);
  assert.equal(again.session, opened.at(-1));
  assert.equal(opened.length, 3);
  assert.equal(discarded.length, 2, 'an accepted session is never removed');
  assert.equal((await store.load(again.session))?.records.filter(r => r.t === 'user').length, 1, 'exactly one task in it');

  // An error answer for a task that DID land is a receipt, not a refusal.
  const landed = await jobs.submit(order(), store, post({ status: 500, body: {}, lands: true }), discard);
  assert.equal(landed.session, opened.at(-1));
  assert.equal(discarded.length, 2);

  // A lost answer is not a refusal: nobody knows the outcome, so nothing is removed and nothing is sent twice.
  const lost = order();
  await assert.rejects(jobs.submit(lost, store, post({ status: 200, body: {}, lost: true }), discard), (e: unknown) => !(e instanceof Refused));
  const before = opened.length;
  await assert.rejects(jobs.submit(lost, store, async () => assert.fail('a lost order was sent again'), discard), (e: unknown) => !(e instanceof Refused));
  assert.equal(opened.length, before);
  assert.equal(discarded.length, 2);

  // A closed conversation or target is a reason too.
  const gone = await store.create('Zatvorena', root, []);
  await store.append(gone, { t: 'done', at: 'x', done: true });
  await assert.rejects(jobs.submit({ ...order(), source: gone }, store, post({ status: 200, body: {} }), discard), refused(/is closed/, /zatvoren/));
  await assert.rejects(jobs.submit({ ...order(), target: gone }, store, post({ status: 200, body: {} }), discard), refused(/closed or gone/, /zatvorena ili više ne postoji/));
});

test('the rail marks a session Voice only when its FIRST message was a spoken order, and the mark outlives a rename', async t => {
  const root = await mkdtemp(join(tmpdir(), 'senka-voice-mark-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = new Store(root);
  const spoken = await store.create('', root, []);
  await store.append(spoken, { t: 'user', at: 'a', text: 'Popravi osvežavanje pregleda', voiceOrder: randomUUID() });
  const typed = await store.create('', root, []);
  await store.append(typed, { t: 'user', at: 'a', text: 'Otkucan zadatak' });
  await store.append(typed, { t: 'user', at: 'b', text: 'Glas dodaje kasnije', voiceOrder: randomUUID() });
  const row = async (id: string) => (await new Store(root).list()).find(r => r.id === id)!;
  assert.equal((await row(spoken)).voice, true);
  assert.equal((await row(spoken)).firstMessage, 'Popravi osvežavanje pregleda');
  assert.equal((await row(typed)).voice, undefined, 'a typed session the voice later wrote to is not a voice session');
  await store.append(spoken, { t: 'rename', at: 'c', title: 'Osvežavanje pregleda', by: 'model' });
  const renamed = await row(spoken);
  assert.equal(renamed.title, 'Osvežavanje pregleda');
  assert.equal(renamed.voice, true);
});

test('the spoken "odobri" is granted only for the request that still waits, in its own session, once (owner, 2026-12-30)', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-voice-approve-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = new Store(stateRoot);
  // Sessions whose turn stopped on a request for approval.
  const blocked = async (name: string, fingerprint: string) => {
    const id = await store.create(name, stateRoot, []);
    await store.append(id, { t: 'user', at: '2026-12-30T10:00:01.000Z', text: 'obriši keš' });
    await store.append(id, { t: 'outcome', at: '2026-12-30T10:00:02.000Z', provider: 'stub', status: 'blocked', report: 'needs approval' });
    await store.append(id, { t: 'approval', at: '2026-12-30T10:00:03.000Z', fingerprint, reason: 'rm -r cache', granted: false });
    return id;
  };
  const gate = await blocked('Dozvola', 'fp-1');
  const answered = await blocked('Odgovorena', 'fp-2');
  await store.append(answered, { t: 'user', at: '2026-12-30T10:00:04.000Z', text: 'uradi bez toga' });
  const clicked = await blocked('Klik', 'fp-3');
  const idle = await store.create('Mirna', stateRoot, []);
  let starts = 0;
  const provider: Provider = { id: 'stub', capabilities: [], async send() { starts++; return { text: 'ok', toolCalls: [], stop: 'end' }; } };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test', token: OWNER_TEST_TOKEN });
  const { port, close } = await daemon.start();
  const approve = async (id: string, b: object) => (await ownerFetch('http://127.0.0.1:' + port + '/api/session/' + id + '/approve', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason: 'rm -r cache', ...b }),
  })).status;
  const granted = async (id: string) => (await new Store(stateRoot).load(id))!.records.filter(r => r.t === 'approval' && r.granted).length;
  try {
    assert.equal(await approve(gate, { fingerprint: 'fp-0', voice: true }), 409, 'a request that is not the waiting one');
    assert.equal(await approve(idle, { fingerprint: 'fp-1', voice: true }), 409, 'a session that waits for nothing');
    assert.equal(await approve(answered, { fingerprint: 'fp-2', voice: true }), 409, 'a request a newer message already answered');
    assert.equal(await approve(randomUUID(), { fingerprint: 'fp-1', voice: true }), 409, 'a session that is gone');
    assert.deepEqual([await granted(gate), await granted(answered)], [0, 0]);
    assert.equal(await approve(gate, { fingerprint: 'fp-1', voice: true }), 200);
    assert.equal(await granted(gate), 1);
    assert.equal(await approve(gate, { fingerprint: 'fp-1', voice: true }), 409, 'said again, it approves nothing more');
    assert.equal(await granted(gate), 1);
    assert.deepEqual([await granted(answered), await granted(clicked)], [0, 0], 'no other session is touched');
    // The button in the panel keeps its own path.
    assert.equal(await approve(clicked, { fingerprint: 'fp-3' }), 200);
    assert.equal(await granted(clicked), 1);
    assert.equal(starts, 0, 'granting starts no work by itself: the panel then tells that one session');
  } finally { await close(); }
});

test('ten accepted orders, dropped replies, duplicate requests and two reconnects for each result', async t => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-voice-orders-'));
  // The daemon may still be writing its last files when it closes (ENOTEMPTY on the second computer, 2026-12-30).
  t.after(() => rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const work = await mkdtemp(join(stateRoot, 'work-'));
  const store = new Store(stateRoot);
  const source = await store.create('Glas', work, []);
  // A session opened by typing: it carries no Voice mark in the list.
  const gate = await store.create('Otkucana', work, []);
  await store.append(gate, { t: 'user', at: '2026-12-30T10:00:01.000Z', text: 'obriši keš' });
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

    // The talk's own conversation is closed now: that is said as the reason, and nothing opens.
    const sessions = async () => (await new Store(stateRoot).list()).length;
    const count = await sessions();
    const closed = await post({ ...order, key: randomUUID(), target: 'new' });
    assert.equal(closed.status, 409);
    assert.match(closed['reason'], /conversation this talk belongs to is closed/);
    assert.match(closed['reasonSr'], /zatvoren/);
    assert.equal(await sessions(), count);

    // Three spoken tasks open three sessions in the background: each named from its own task like
    // any other session, never "Voice", and marked as opened by voice in the list the panel reads.
    const tasks = ['Popravi osvežavanje pregleda posle spajanja', 'Istraži zašto lista sesija kasni', 'Napiši uputstvo za instalaciju na Mac-u'];
    const spoken: string[] = [];
    for (const task of tasks) {
      const reply = await post({ op: 'submit', source: null, target: 'new', task, key: randomUUID() });
      assert.equal(reply.status, 200, JSON.stringify(reply));
      spoken.push(reply['session']);
    }
    assert.equal(new Set(spoken).size, 3);
    assert.equal(await sessions(), count + 3);
    type Row = { id: string; title: string; voice?: boolean };
    const listed = async () => ((await (await fetch(base + '/api/status')).json()) as { sessions: Row[] }).sessions;
    const asked = Date.now();
    let rows = await listed();
    while (!spoken.every(id => rows.some(r => r.id === id))) {
      if (Date.now() - asked > 10000) assert.fail('the new sessions are not in the list');
      await wait(100);
      rows = await listed();
    }
    console.log(`voice sessions listed ${Date.now() - asked} ms after the last order was accepted`);
    const titles = spoken.map(id => rows.find(r => r.id === id)!.title);
    assert.deepEqual(titles, tasks.map(task => resolveTitleFrom('', task).title));
    assert.equal(new Set(titles).size, 3);
    assert.ok(!titles.includes('Voice'));
    for (const id of spoken) assert.equal(rows.find(r => r.id === id)!.voice, true);
    assert.equal(rows.find(r => r.id === gate)!.voice, undefined, 'a typed session carries no mark');
    for (const [i, id] of spoken.entries()) {
      const users = (await new Store(stateRoot).load(id))!.records.filter(r => r.t === 'user');
      assert.deepEqual(users.map(u => u.text), [tasks[i]], 'exactly one task, with what was agreed');
    }
  } finally { await close(); }
});
