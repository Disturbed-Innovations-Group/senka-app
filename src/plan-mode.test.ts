/**
 * Plan mode: the worker may look, and may not touch.
 *
 * The claim is not "the model was asked to only propose". It is that nothing
 * it asks for can change anything, whatever it decides. Those are different
 * claims, and only the second one is worth having: a model told to only
 * propose will, on a long enough task, judge the change small enough to just
 * make -- and it will be right often enough that nobody notices the times it
 * was not.
 *
 * So these tests are about the GATE, not the prompt. Every one of them asks
 * whether the effect happened, on disk or in the log, rather than whether the
 * model behaved.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { decide } from './policy.ts';
import type { Provider, Turn } from './providers.ts';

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

async function boot(providers: readonly Provider[]): Promise<{
  base: string;
  stateRoot: string;
  close: () => Promise<void>;
}> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-planmode-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, stateRoot, close };
}

interface SessionJson {
  readonly planOnly: boolean;
  readonly records: readonly Record<string, unknown>[];
}

const post = async <T>(url: string, body: unknown): Promise<T> => {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return (await r.json()) as T;
};

const get = async <T>(url: string): Promise<T> => (await fetch(url).then((r) => r.json())) as T;

const ctx = (planOnly: boolean) => ({ workDir: process.cwd(), scope: [], planOnly });

// ---------------------------------------------------------------- the gate

test('every effectful tool is refused, and every read-only one is not', async () => {
  // Enumerated rather than spot-checked: the failure that matters is ONE tool
  // being forgotten, and a test that tries two of them cannot find it.
  const effectful: [string, Record<string, unknown>][] = [
    ['write', { path: 'a.txt', content: 'x' }],
    ['edit', { path: 'a.txt', old: 'x', new: 'y' }],
    ['bash', { command: 'echo hi' }],
    ['submit_merge', { branch: 'feat/x' }],
    // Another process's tool is still a tool. Plan mode does not know what it
    // does, and guessing would be the whole guard resting on a name.
    ['mcp__someserver__anything', {}],
    ['mcp__someserver__read', {}],
  ];

  for (const [tool, input] of effectful) {
    const d = decide({ tool, input }, ctx(true));
    assert.equal(d.kind, 'deny', `${tool} is refused in plan mode`);
    assert.match(d.kind === 'deny' ? d.reason : '', /plan mode/, `${tool}'s refusal says why`);
  }

  const readOnly: [string, Record<string, unknown>][] = [
    ['read', { path: 'a.txt' }],
    ['read_many', { paths: ['a.txt'] }],
    ['list', { path: '.' }],
    ['grep', { pattern: 'x' }],
    ['glob', { pattern: '*.ts' }],
    ['fetch', { url: 'https://example.com' }],
    ['plan', { steps: [{ text: 'one' }] }],
    ['done', { report: 'here is what I propose' }],
  ];

  for (const [tool, input] of readOnly) {
    assert.notEqual(decide({ tool, input }, ctx(true)).kind, 'deny', `${tool} still works in plan mode`);
  }
});

test('an unknown tool is refused, not allowed', async () => {
  // The list is an ALLOW-list. A deny-list would be wrong the moment a tool is
  // added and would fail OPEN -- the new tool writing while plan mode claims
  // to be on.
  assert.equal(decide({ tool: 'some_tool_added_next_year', input: {} }, ctx(true)).kind, 'deny');
});

test('with plan mode off, the same calls are judged as before', async () => {
  // The mode must not leak into normal operation: a guard that quietly
  // narrows what works when it is off is a guard nobody will leave on.
  assert.notEqual(decide({ tool: 'write', input: { path: 'a.txt', content: 'x' } }, ctx(false)).kind, 'deny');
  assert.notEqual(decide({ tool: 'bash', input: { command: 'echo hi' } }, ctx(false)).kind, 'deny');
});

test('plan mode does not weaken any other rule', async () => {
  // Off in plan mode, a secret is still refused, and for the SECRET reason --
  // not for the plan-mode one. A guard that re-labels other refusals makes
  // them harder to act on.
  const d = decide({ tool: 'read', input: { path: '.env.local' } }, ctx(true));
  assert.equal(d.kind, 'deny');
  assert.match(d.kind === 'deny' ? d.reason : '', /secret store/);
});

// ------------------------------------------------------------ through HTTP

test('a worker in plan mode cannot write a file, however it asks', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const target = join(work, 'result.txt');
  await writeFile(target, 'untouched', 'utf8');

  const { base, close } = await boot([
    scripted('alpha', [
      call('write', { path: 'result.txt', content: 'CHANGED' }),
      call('bash', { command: 'echo CHANGED > result.txt' }),
      call('done', { report: 'I could not change anything; here is what I propose' }),
    ]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/mode`, { planOnly: true });
    await post(`${base}/api/session/${id}/send`, { text: 'change the file' });

    // The file on disk is the whole assertion. Not "the tool returned an
    // error" -- the bytes.
    assert.equal(await readFile(target, 'utf8'), 'untouched');
  } finally {
    await close();
  }
});

test('turning plan mode off lets the same worker through', async () => {
  // Otherwise this is not a mode, it is a broken session -- and the person
  // would have no way to tell which.
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const { base, close } = await boot([
    scripted('alpha', [
      call('write', { path: 'result.txt', content: 'refused' }),
      call('done', { report: 'blocked' }),
      call('write', { path: 'result.txt', content: 'applied' }),
      call('done', { report: 'written' }),
    ]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });

    await post(`${base}/api/session/${id}/mode`, { planOnly: true });
    await post(`${base}/api/session/${id}/send`, { text: 'try once' });
    await assert.rejects(() => readFile(join(work, 'result.txt'), 'utf8'), 'nothing was written');

    await post(`${base}/api/session/${id}/mode`, { planOnly: false });
    await post(`${base}/api/session/${id}/send`, { text: 'try again' });
    assert.equal(await readFile(join(work, 'result.txt'), 'utf8'), 'applied');
  } finally {
    await close();
  }
});

test('plan mode survives a restart of the daemon', async () => {
  // Held only in memory, a reboot would take the guard off silently -- and a
  // session someone left in plan mode would come back able to write.
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-planmode-'));

  const first = new Daemon({ port: 0, stateRoot, providers: [scripted('alpha', [])], system: 's' });
  const a = await first.start();
  const { id } = await post<{ id: string }>(`http://127.0.0.1:${a.port}/api/session`, {
    title: 't',
    workDir: work,
    scope: [],
  });
  await post(`http://127.0.0.1:${a.port}/api/session/${id}/mode`, { planOnly: true });
  await a.close();

  // A brand new daemon over the same state directory, as after a reboot.
  const second = new Daemon({
    port: 0,
    stateRoot,
    providers: [scripted('alpha', [call('write', { path: 'x.txt', content: 'through' }), call('done', { report: 'd' })])],
    system: 's',
  });
  const b = await second.start();
  try {
    assert.equal((await get<SessionJson>(`http://127.0.0.1:${b.port}/api/session/${id}`)).planOnly, true);

    await post(`http://127.0.0.1:${b.port}/api/session/${id}/send`, { text: 'write it' });
    await assert.rejects(() => readFile(join(work, 'x.txt'), 'utf8'), 'the restarted daemon still refuses');
  } finally {
    await b.close();
  }
});

test('the toggle refuses anything that is not a boolean', async () => {
  // `planOnly: "false"` is a truthy string. A guard that turns ON when asked
  // to turn off is worse than one that refuses: the person reads the answer
  // as done and stops looking.
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const { base, close } = await boot([scripted('alpha', [])]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });

    for (const bad of ['false', 'true', 1, 0, null, undefined]) {
      const r = await fetch(`${base}/api/session/${id}/mode`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ planOnly: bad }),
      });
      assert.equal(r.status, 400, `${JSON.stringify(bad)} is refused`);
    }

    assert.equal((await get<SessionJson>(`${base}/api/session/${id}`)).planOnly, false);
  } finally {
    await close();
  }
});

test('the last toggle wins, and a session with no toggle is not in plan mode', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const { base, stateRoot, close } = await boot([scripted('alpha', [])]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    assert.equal((await new Store(stateRoot).load(id))?.planOnly, false, 'off by default');

    await post(`${base}/api/session/${id}/mode`, { planOnly: true });
    await post(`${base}/api/session/${id}/mode`, { planOnly: false });
    await post(`${base}/api/session/${id}/mode`, { planOnly: true });

    assert.equal((await new Store(stateRoot).load(id))?.planOnly, true, 'the last one wins');
  } finally {
    await close();
  }
});

test('a fan-out carries plan mode into every worker context', async () => {
  // Five workers in plan mode are five workers that may look. A mode covering
  // the single worker and not the fan-out is a mode you leave by pressing a
  // different button.
  //
  // Asserted on the CONTEXT rather than on an empty directory, and the reason
  // is a false pass I hit writing this: the first version asserted that a
  // fan-out wrote no files, and it passed with the gate cut out entirely.
  // Twice, for two different reasons -- a `consensus` run has nobody writing
  // anything by design, and a `fanout` run gives each worker its own git
  // worktree, so its writes never land in the session directory being watched.
  // Either way the absence of a file said nothing about the guard.
  //
  // `planOnly` reaching the context IS the guard: the enumerated test at the
  // top of this file already proves what the gate does once it has it.
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));

  // Each worker tries to write, and reports back what the system told it. The
  // refusal text is the observation: it comes from the gate, so it can only
  // appear if the gate saw `planOnly` -- which is the thing being claimed.
  const refusals: string[] = [];
  const prober = (id: string): Provider => {
    let step = 0;
    return {
      id,
      capabilities: ['shell', 'write'],
      async send(msgs): Promise<Turn> {
        step++;
        if (step === 1) return call('write', { path: `${id}.txt`, content: id });
        // Only the answer to the write is the gate's word. A later call to the
        // same provider (measured 2026-10-09 on Windows: a third send, on
        // development too) is not a worker reaching the gate a second time.
        if (step === 2) {
          const last = msgs[msgs.length - 1];
          refusals.push(typeof last?.content === 'string' ? last.content : '');
        }
        return call('done', { report: 'refused' });
      },
    };
  };

  const { base, close } = await boot([prober('alpha'), prober('beta')]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/mode`, { planOnly: true });
    await post(`${base}/api/session/${id}/fanout`, { mode: 'consensus', text: 'write your file' });

    // The route answers `{ok: true}` as soon as the run STARTS -- it does not
    // wait for the workers. Asserting straight after the post measured an
    // empty array 16ms in and read as "no worker reached the gate", which is
    // the same shape as the guard not being carried at all.
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && refusals.length < 2) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(refusals.length, 2, 'both workers reached the gate');
    for (const r of refusals) {
      assert.match(r, /plan mode/, `a worker was refused BY PLAN MODE, not by something else: ${r}`);
    }
  } finally {
    await close();
  }
});

test('a proposal held from before plan mode is not applied while it is on', async () => {
  // Plan mode cannot CREATE a proposal -- it refuses the write that would.
  // But the window is real: a turn ends holding a diff, the person reads it,
  // turns the guard on precisely because they want nothing touched, then
  // clicks accept on the diff still in front of them.
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-planmode-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [scripted('alpha', [call('write', { path: 'p.txt', content: 'proposed' }), call('done', { report: 'd' })])],
    system: 's',
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    // reviewWrites, so the write is HELD rather than applied.
    const { id } = await post<{ id: string }>(`${base}/api/session`, {
      title: 't',
      workDir: work,
      scope: [],
      reviewWrites: true,
    });
    await post(`${base}/api/session/${id}/send`, { text: 'write it' });

    const pending = (await get<{ records: readonly Record<string, unknown>[] }>(`${base}/api/session/${id}`)).records;
    const outcome = pending.find((r) => r['t'] === 'outcome');
    assert.equal(outcome?.['status'], 'review', 'the turn ended holding a diff');
    const pid = String(outcome?.['proposalId'] ?? '');
    assert.notEqual(pid, '', 'a proposal was held');

    await post(`${base}/api/session/${id}/mode`, { planOnly: true });

    const refused = await post<{ ok: boolean; error?: string }>(`${base}/api/proposal/${pid}/accept`, {});
    assert.equal(refused.ok, false);
    assert.match(String(refused.error), /plan mode/);
    await assert.rejects(() => readFile(join(work, 'p.txt'), 'utf8'), 'nothing was written');

    // And the proposal SURVIVES, so accepting after leaving plan mode applies
    // it. A guard meant to delay must not destroy what it is delaying.
    await post(`${base}/api/session/${id}/mode`, { planOnly: false });
    const applied = await post<{ ok: boolean }>(`${base}/api/proposal/${pid}/accept`, {});
    assert.equal(applied.ok, true, 'the same proposal applied once the guard was off');
    assert.equal(await readFile(join(work, 'p.txt'), 'utf8'), 'proposed');
  } finally {
    await close();
  }
});

test('renaming a session does not change its mode, and vice versa', async () => {
  // Both are "last record wins" scans over the same log. Reading the wrong
  // record type would make a rename silently toggle the guard.
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const { base, stateRoot, close } = await boot([scripted('alpha', [])]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'before', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/mode`, { planOnly: true });
    await post(`${base}/api/session/${id}/rename`, { title: 'after' });

    const snap = await new Store(stateRoot).load(id);
    assert.equal(snap?.title, 'after');
    assert.equal(snap?.planOnly, true, 'the rename did not clear the guard');
  } finally {
    await close();
  }
});

// --------------------------------- Plan for ONE message (the Multi menu, 2026-12-19)

test('Plan for one message: the first message of a new session is answered read-only with a plan, and the next one writes again', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  const told: string[] = [];
  const turns = [
    call('write', { path: 'result.txt', content: 'too early' }),
    call('done', { report: 'what I propose', plan: '1. Write result.txt' }),
    call('write', { path: 'result.txt', content: 'applied' }),
    call('done', { report: 'written' }),
  ];
  let i = 0;
  const alpha: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(_messages, _tools, system): Promise<Turn> {
      told.push(system);
      return turns[i++] ?? { text: 'nothing further', toolCalls: [], stop: 'end' };
    },
  };
  const { base, stateRoot, close } = await boot([alpha]);

  try {
    // No mode switch first: the session is brand new and its first message carries the mode.
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'how would we do this?', plan: true });

    await assert.rejects(() => readFile(join(work, 'result.txt'), 'utf8'), 'nothing was written');
    assert.match(told[0] ?? '', /PLAN MODE IS ON/, 'the worker was told before its first call');
    const first = (await get<SessionJson>(`${base}/api/session/${id}`)).records;
    // Not the first result: a machine's shell-profile warning can be written before it.
    const refused = first.find((r) => r['t'] === 'result' && r['ok'] === false);
    assert.match(JSON.stringify(refused ?? null), /plan mode/, 'the write was refused for the plan-mode reason');
    const planned = first.find((r) => r['t'] === 'outcome');
    assert.equal(planned?.['status'], 'done');
    assert.equal(planned?.['plan'], '1. Write result.txt', 'the plan is kept for the Plan page and its Run plan button');

    // It switched itself off: nothing was stored about the mode, and the next message is an ordinary one.
    assert.equal((await new Store(stateRoot).load(id))?.planOnly, false);
    assert.ok(!first.some((r) => r['t'] === 'mode'), 'the session\'s own plan switch was not touched');
    await post(`${base}/api/session/${id}/send`, { text: 'Pokreni plan.' });
    assert.equal(await readFile(join(work, 'result.txt'), 'utf8'), 'applied');
    assert.doesNotMatch(told[2] ?? '', /PLAN MODE IS ON/);
  } finally {
    await close();
  }
});

test('Plan for one message never joins a running turn: it is refused, and the running turn does not get it', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-pmwork-'));
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let calls = 0;
  const slow: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      if (calls++ === 0) await held;
      return call('done', { report: 'the first turn' });
    },
  };
  const { base, close } = await boot([slow]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    const running = post(`${base}/api/session/${id}/send`, { text: 'work on this' });
    // Until the turn holds the session.
    for (let n = 0; n < 200 && calls === 0; n++) await new Promise((r) => setTimeout(r, 10));

    const r = await fetch(`${base}/api/session/${id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'plan the rest', plan: true }) });
    assert.equal(r.status, 409);
    assert.match(((await r.json()) as { error: string }).error, /a turn is running in this session: Plan starts a turn of its own/);

    release();
    await running;
    const records = (await get<SessionJson>(`${base}/api/session/${id}`)).records;
    assert.ok(!records.some((x) => x['t'] === 'user' && x['text'] === 'plan the rest'), 'the refused message is nowhere in the log');
  } finally {
    release();
    await close();
  }
});
