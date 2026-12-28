/**
 * End-to-end over real HTTP, against scripted providers. The point is to prove
 * the claim the whole system rests on: the conversation belongs to the daemon,
 * so it survives a provider dying, the browser closing, and the daemon itself
 * restarting.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon, type DaemonOptions } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch } from './test-fixtures/owner-http.ts';
import { Store, toMessages } from './state.ts';
import { store as storeImage } from './images.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

function scripted(id: string, turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t === undefined) return { text: 'nothing further', toolCalls: [], stop: 'end' };
      return t;
    },
  };
}

async function boot(providers: readonly Provider[], options: Pick<DaemonOptions, 'layaShadow' | 'judgeWaitMs' | 'judges'> = {}): Promise<{
  daemon: Daemon;
  base: string;
  stateRoot: string;
  close: () => Promise<void>;
}> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-daemon-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system', token: OWNER_TEST_TOKEN, ...options });
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, stateRoot, close };
}

/** The daemon's JSON shapes, as the HTTP surface actually returns them. */
interface SessionJson {
  readonly title: string;
  readonly records: readonly Record<string, unknown>[];
  readonly approved: readonly string[];
}
interface StatusJson {
  readonly available: readonly string[];
  readonly cooling: readonly { readonly id: string; readonly why: string }[];
}

const post = async <T>(url: string, body: unknown): Promise<T> => {
  const r = await ownerFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await r.json()) as T;
};

const get = async <T>(url: string): Promise<T> => (await fetch(url).then((r) => r.json())) as T;

/** Find a record by its discriminator and an optional extra predicate. */
function find(
  records: readonly Record<string, unknown>[],
  t: string,
  extra: (r: Record<string, unknown>) => boolean = () => true,
): Record<string, unknown> | undefined {
  return records.find((r) => r['t'] === t && extra(r));
}

test('a task sent over HTTP changes a real file on disk', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([
    scripted('alpha', [call('write', { path: 'result.txt', content: 'the daemon ran this' }), call('done', { report: 'wrote result.txt' })]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'write the file' });

    assert.equal(await readFile(join(work, 'result.txt'), 'utf8'), 'the daemon ran this');

    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.equal(find(snap.records, 'outcome')?.['status'], 'done');
  } finally {
    await close();
  }
});

test('an attached picture goes to a vision worker even when DeepSeek is pinned', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const received: string[] = [];
  const { daemon, base, stateRoot, close } = await boot([
    scripted('deepseek', [call('done', { report: 'Text answer' })]),
    {
      id: 'kimi',
      capabilities: ['shell', 'write'],
      async send(messages) {
        received.push(...(messages.at(-1)?.images ?? []).map((image) => image.mime));
        return call('done', { report: 'Picture answer' });
      },
    },
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'vision', workDir: work, scope: [] });
    const image = await storeImage(stateRoot, id, {
      mime: 'image/png',
      bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64'),
    });
    await daemon.send(id, 'What colour is this?', 'deepseek', 'owner', [image]);
    await daemon.send(id, 'What is two plus two?', 'deepseek', 'owner');

    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.deepEqual(received, ['image/png']);
    assert.deepEqual(snap.records.filter((r) => r['t'] === 'outcome').map((r) => r['provider']), ['kimi', 'deepseek']);
    assert.match(String(find(snap.records, 'route')?.['reason']), /deepseek cannot read image directly/);
  } finally {
    await close();
  }
});

test('the conversation outlives the daemon: a restart replays it from disk', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const first = await boot([scripted('alpha', [call('done', { report: 'first half' })])]);
  let id: string;

  try {
    ({ id } = await post<{ id: string }>(`${first.base}/api/session`, { title: 'persistent', workDir: work, scope: [] }));
    await post(`${first.base}/api/session/${id}/send`, { text: 'remember this' });
  } finally {
    await first.close();
  }

  // A brand new daemon over the same state directory -- as after a reboot.
  const second = new Daemon({ port: 0, stateRoot: first.stateRoot, providers: [scripted('beta', [])], system: 'test system' });
  const { port, close } = await second.start();
  try {
    const snap = await get<SessionJson>(`http://127.0.0.1:${port}/api/session/${id}`);
    assert.equal(snap.title, 'persistent');
    assert.ok(find(snap.records, 'user', (r) => r['text'] === 'remember this') !== undefined);
  } finally {
    await close();
  }
});

test('when the first provider is rate limited the second finishes, and the log says so', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const dying: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: 60_000 }, 'alpha 429');
    },
  };
  const { base, close } = await boot([
    dying,
    scripted('beta', [call('write', { path: 'fallback.txt', content: 'beta did it' }), call('done', { report: 'ok' })]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'do it' });

    assert.equal(await readFile(join(work, 'fallback.txt'), 'utf8'), 'beta did it');

    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.equal(find(snap.records, 'outcome')?.['provider'], 'beta', 'the fallback is named, not hidden');
    assert.ok(
      find(snap.records, 'provider', (r) => r['event'] === 'failed') !== undefined,
      'the skipped provider is recorded',
    );
  } finally {
    await close();
  }
});

test('an approval is durable: it is replayed from the log after a restart', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  // A database delete on purpose: since 2026-11-23 it is the one shell command
  // still asked about, so anything else would pass straight through and this
  // test would go green because nothing was ever asked.
  const { base, stateRoot, close } = await boot([scripted('alpha', [call('bash', { command: 'psql -c "DELETE FROM assets"' })])]);

  let id: string;
  let fingerprint: string;
  try {
    ({ id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] }));
    await post(`${base}/api/session/${id}/send`, { text: 'reset it' });

    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    const pending = find(snap.records, 'approval', (r) => r['granted'] === false);
    assert.ok(pending !== undefined, 'the daemon recorded what it needs approval for');
    fingerprint = String(pending['fingerprint']);

    await post(`${base}/api/session/${id}/approve`, { fingerprint, reason: 'owner said yes' });
  } finally {
    await close();
  }

  const snap = await new Store(stateRoot).load(id);
  assert.ok(snap !== null);
  assert.ok(snap.approved.has(fingerprint), 'the approval survives the process that granted it');
});

test('status reports which providers are usable and which are cooling down', async () => {
  const dying: Provider = {
    id: 'alpha',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'auth' }, 'no key');
    },
  };
  const { base, close } = await boot([dying, scripted('beta', [call('done', { report: 'ok' })])]);

  try {
    const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go' });

    const status = await get<StatusJson>(`${base}/api/status`);
    assert.ok(status.cooling.some((c) => c.id === 'alpha'), 'the failed provider is shown as cooling');
    assert.ok(status.available.includes('beta'));
  } finally {
    await close();
  }
});

test('a held proposal is findable after a client reconnects', async () => {
  // A client that missed the SSE frame -- reload, reconnect, browser closed --
  // must still be able to reach the diff, or the session looks stuck with no way
  // forward. The id is both listed and recorded in the outcome.
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([
    scripted('alpha', [call('write', { path: 'held.txt', content: 'proposed body' })]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, {
      title: 't',
      workDir: work,
      scope: [],
      reviewWrites: true,
    });
    await post(`${base}/api/session/${id}/send`, { text: 'write it' });

    const listed = await get<{ proposals: { id: string; path: string }[] }>(`${base}/api/proposals`);
    assert.equal(listed.proposals.length, 1, 'the proposal is listed');
    const pid = listed.proposals[0]?.id ?? '';

    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    const outcome = find(snap.records, 'outcome');
    assert.equal(outcome?.['proposalId'], pid, 'the outcome record carries the id');

    const body = await get<{ before: string; after: string }>(`${base}/api/proposal/${pid}`);
    assert.equal(body.after, 'proposed body');

    await assert.rejects(() => readFile(join(work, 'held.txt'), 'utf8'), 'nothing written yet');

    await post(`${base}/api/proposal/${pid}/accept`, {});
    assert.equal(await readFile(join(work, 'held.txt'), 'utf8'), 'proposed body');

    const after = await get<{ proposals: unknown[] }>(`${base}/api/proposals`);
    assert.equal(after.proposals.length, 0, 'a resolved proposal is no longer held');
  } finally {
    await close();
  }
});

test('rejecting a proposal leaves the disk untouched', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([
    scripted('alpha', [call('write', { path: 'never.txt', content: 'unwanted' })]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, {
      title: 't',
      workDir: work,
      scope: [],
      reviewWrites: true,
    });
    await post(`${base}/api/session/${id}/send`, { text: 'write it' });

    const listed = await get<{ proposals: { id: string }[] }>(`${base}/api/proposals`);
    await post(`${base}/api/proposal/${listed.proposals[0]?.id}/reject`, {});

    await assert.rejects(() => readFile(join(work, 'never.txt'), 'utf8'));
  } finally {
    await close();
  }
});

test('a torn last line loses one record, not the session', async () => {
  // The shape of a crash mid-write. JSONL is chosen precisely so this is
  // survivable, and the count is surfaced rather than hidden.
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-torn-'));
  const store = new Store(stateRoot);
  const id = await store.create('torn', 'C:\\work', []);
  await store.append(id, { t: 'user', at: new Date().toISOString(), text: 'intact record' });

  const path = join(stateRoot, 'sessions', `${id}.jsonl`);
  const { appendFile } = await import('node:fs/promises');
  await appendFile(path, '{"t":"user","at":"2026', 'utf8');

  const snap = await store.load(id);
  assert.ok(snap !== null);
  assert.equal(snap.corrupt, 1, 'the damaged record is counted');
  assert.ok(snap.records.some((r) => r.t === 'user' && r.text === 'intact record'), 'earlier records survive');
});

test('replayed history is what a different provider actually receives', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-replay-'));
  const store = new Store(stateRoot);
  const id = await store.create('replay', 'C:\\work', []);
  const at = new Date().toISOString();
  await store.append(id, { t: 'user', at, text: 'build the thing' });
  await store.append(id, { t: 'assistant', at, provider: 'alpha', text: 'starting' });
  await store.append(id, { t: 'tool', at, provider: 'alpha', name: 'write', input: { path: 'a.ts' } });
  await store.append(id, { t: 'result', at, ok: true, detail: 'wrote a.ts' });

  const snap = await store.load(id);
  assert.ok(snap !== null);
  const messages = toMessages(snap);

  // Tool traffic is replayed as prose on purpose: a different vendor has a
  // different tool-call encoding, and that is exactly why a resume is possible.
  //
  // The WORDING of that prose changed on 2026-09-22 and the role changed with
  // it. It used to be an assistant turn reading `[called write with ...]`,
  // which Gemini read as its own previous message and echoed back verbatim. So
  // this pins the tool being named and the note NOT being an assistant turn,
  // rather than a phrasing that is free to change again.
  assert.equal(messages.length, 4);
  assert.equal(messages[0]?.content, 'build the thing');
  assert.match(messages[2]?.content ?? '', /write/);
  assert.notEqual(messages[2]?.role, 'assistant', 'a past call is not something the model said');
  assert.match(messages[3]?.content ?? '', /wrote a\.ts/);
});

for (const withJudge of [false, true]) {
  test(`approval preserves frontier and the explicit provider (${withJudge ? 'council' : 'keywords/Laya'})`, async () => {
    const judgeRequests: string[] = [];
    const seen: string[] = [];
    const shadow: unknown[] = [];
    const work = await mkdtemp(join(tmpdir(), 'senka-approval-route-'));
    const { base, close, stateRoot } = await boot([scripted('alpha', [call('done', { report: 'read it' })])], {
      judgeWaitMs: withJudge ? 1000 : 0,
      judges: withJudge ? [{
        id: 'test-judge', capabilities: [],
        async send(messages) {
          judgeRequests.push(messages.map((m) => m.content).join('\n'));
          return { text: '{"klass":"light","risk":"none"}', toolCalls: [], stop: 'end' };
        },
      }] : [],
      layaShadow: {
        decide: async (text) => { seen.push(text); return { answer: { layaKlass: 'light', layaP: { light: 1 }, layaConfidence: 1 }, latencyMs: 0 }; },
        record: async (input) => { shadow.push(input); },
      },
    });
    try {
      const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'approval', workDir: work, scope: [] });
      const store = new Store(stateRoot);
      await store.append(id, { t: 'user', at: new Date().toISOString(), text: 'read README' });
      await store.append(id, { t: 'route', at: new Date().toISOString(), klass: 'frontier', provider: 'alpha', reason: 'previous task', laya: null, judges: [], supervised: true });
      await post(`${base}/api/session/${id}/send`, { text: 'Approved: grep. Send it again', prefer: 'alpha' });
      const snap = await get<SessionJson>(`${base}/api/session/${id}`);
      const route = snap.records.findLast((r) => r['t'] === 'route');
      assert.equal(route?.['klass'], 'frontier');
      assert.equal(route?.['provider'], 'alpha');
      assert.equal(route?.['explicit'], true);
      assert.match(String(route?.['reason']), /approval resume/);
      assert.deepEqual(seen, ['read README']);
      assert.equal((route?.['keyword'] as { klass: string }).klass, 'light');
      assert.ok(shadow.length > 0, 'shadow logging still records the turn');
      if (withJudge) {
        assert.equal(judgeRequests.length, 1);
        assert.match(judgeRequests[0]!, /Request:\n"""\nread README\n"""/);
        assert.doesNotMatch(judgeRequests[0]!, /Approved: grep/);
      }
    } finally { await close(); }
  });

}

test('a standard turn that is still changing files is not ended at 60 steps (session 277cb777)', async () => {
  // 2026-12-28: change written, proof green, committed, merge queued at step 54 -- ended "larger than estimated" while showing the result.
  let calls = 0;
  const work = await mkdtemp(join(tmpdir(), 'senka-standard-cap-'));
  const worker: Provider = {
    id: 'alpha', capabilities: ['write'],
    async send() {
      calls++;
      if (calls <= 53) return call('write', { path: 'progress.txt', content: `step ${calls}` });
      return calls <= 63 ? call('list', { path: `.${'/.'.repeat(calls)}` }) : call('done', { report: 'finished' });
    },
  };
  const { base, close, stateRoot } = await boot([worker], { judgeWaitMs: 0 });
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'standard cap', workDir: work, scope: [] });
    await new Store(stateRoot).append(id, { t: 'outcome', at: new Date().toISOString(), provider: 'alpha', status: 'exhausted', report: 'light cap', klass: 'light' } as never);
    await post(`${base}/api/session/${id}/send`, { text: 'nastavi' });
    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.equal(snap.records.findLast((r) => r['t'] === 'route')?.['klass'], 'standard');
    const end = snap.records.findLast((r) => r['t'] === 'outcome');
    assert.equal(end?.['status'], 'done', String(end?.['report']));
    assert.equal(calls, 64);
  } finally { await close(); }
});

test('HTTP light limit is recorded in the scorecard and Nastavi starts standard in the same session', async () => {
  let calls = 0;
  const work = await mkdtemp(join(tmpdir(), 'senka-light-cap-'));
  const worker: Provider = {
    id: 'alpha', capabilities: ['write'],
    async send(messages) {
      calls++;
      if (calls === 1) return call('plan', { steps: [{ text: 'finish remaining work', state: 'pending' }] });
      if (calls === 21) {
        assert.ok(messages.some((m) => m.content.includes('finish remaining work')), 'resume retains the unfinished plan');
        return call('plan', { steps: [{ text: 'finish remaining work', state: 'done' }] });
      }
      return calls <= 20 ? call('write', { path: 'progress.txt', content: `step ${calls}` }) : call('done', { report: 'finished' });
    },
  };
  const { base, close, stateRoot } = await boot([worker], { judgeWaitMs: 0 });
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'light cap', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'read README' });
    let snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.equal(snap.records.findLast((r) => r['t'] === 'outcome')?.['status'], 'exhausted');
    assert.equal(calls, 20);
    assert.equal(await readFile(join(work, 'progress.txt'), 'utf8'), 'step 20');
    await post(`${base}/api/session/${id}/send`, { text: 'nastavi' });
    snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.equal(snap.records.findLast((r) => r['t'] === 'route')?.['klass'], 'standard');
    const rows = (await readFile(join(stateRoot, 'scorecard.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    const turns = rows.filter((r) => r.kind === 'turn');
    assert.equal(turns[0].status, 'exhausted');
    assert.equal(turns[0].stepCap, 20);
    assert.equal(turns[1].stepCap, 60);
    assert.ok(snap.records.some((r) => r['t'] === 'user' && r['text'] === 'read README'));
    await post(`${base}/api/session/${id}/send`, { text: 'read README' });
    snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.equal(snap.records.findLast((r) => r['t'] === 'route')?.['klass'], 'light');
  } finally { await close(); }
});
