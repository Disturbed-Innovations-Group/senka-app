/**
 * The step list, end to end: model calls the tool, the daemon stores it, and a
 * reopened session still shows it.
 *
 * The unit tests next door prove the list is parsed honestly. These prove it
 * SURVIVES -- which is the whole claim. A plan that exists only in the live
 * stream disappears with the tab, and the moment the question "did it do all
 * five things" gets asked is usually the next day.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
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
  daemon: Daemon;
  base: string;
  stateRoot: string;
  close: () => Promise<void>;
}> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-plan-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, stateRoot, close };
}

interface SessionJson {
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

const plans = (snap: SessionJson): Record<string, unknown>[] =>
  snap.records.filter((r) => r['t'] === 'plan');

/**
 * Read a session back once the TURN's last record has landed.
 *
 * `outcome` is written after everything else in a turn, so waiting for it
 * waits for all of it. Used where the assertion is an UPPER bound -- "only one
 * plan was stored" -- because waiting for a lower bound on the same thing
 * exits the instant it is met and can never see a wrongly-added record that
 * arrives a moment later.
 */
async function settled(base: string, id: string): Promise<SessionJson> {
  const deadline = Date.now() + 5000;
  let snap = await get<SessionJson>(`${base}/api/session/${id}`);
  while (!snap.records.some((r) => r['t'] === 'outcome') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    snap = await get<SessionJson>(`${base}/api/session/${id}`);
  }
  assert.ok(snap.records.some((r) => r['t'] === 'outcome'), 'the turn finished within the timeout');
  return snap;
}

/**
 * Read a session back once it holds at least `want` plan records.
 *
 * `send` is awaited, so the TURN is over when it answers -- but `persist` is
 * fire-and-forget, so the last records can still be in flight. Measured
 * 2026-09-20: reading immediately passed eight times out of eight when this
 * file ran alone and failed twice under the load of the full suite, which is
 * the worst shape a test can have. It reads as a real bug in the feature, on
 * a machine that happened to be busy, and it is not one.
 *
 * Bounded, and it ASSERTS rather than returning what it has: a wait that
 * quietly gives up is a test that passes for the wrong reason.
 */
async function plansSettled(base: string, id: string, want: number): Promise<Record<string, unknown>[]> {
  const deadline = Date.now() + 5000;
  let snap = await get<SessionJson>(`${base}/api/session/${id}`);
  while (plans(snap).length < want && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    snap = await get<SessionJson>(`${base}/api/session/${id}`);
  }
  const found = plans(snap);
  assert.ok(found.length >= want, `expected at least ${want} plan record(s), the log settled with ${found.length}`);
  return found;
}

test('a plan written during a turn is still there when the session is reopened', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { base, close } = await boot([
    scripted('alpha', [
      call('plan', {
        steps: [
          { text: 'read the migration', state: 'running' },
          { text: 'run it on dev' },
          { text: 'check the column exists' },
        ],
      }),
      call('plan', {
        steps: [
          { text: 'read the migration', state: 'done' },
          { text: 'run it on dev', state: 'done' },
          { text: 'check the column exists', state: 'running' },
        ],
      }),
      call('done', { report: 'migrated' }),
    ]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'run the migration' });

    // Both updates are kept. Storing only the last would make the list a
    // summary; storing it as prose would make it unreadable. It is the same
    // structure the renderer draws.
    const stored = await plansSettled(base, id, 2);
    assert.equal(stored.length, 2, 'both updates were stored, and no more');

    const last = stored[1]?.['steps'] as { text: string; state: string }[];
    assert.deepEqual(
      last.map((s) => s.state),
      ['done', 'done', 'running'],
      'the last list is the last state, not the first',
    );
    assert.equal(last[0]?.text, 'read the migration');
  } finally {
    await close();
  }
});

test('one call writes ONE tool record, not two', async () => {
  // Measured 2026-09-20: emitting a `tool` event inside the plan branch wrote
  // a second copy of a record the loop already emits for every call. Three
  // tool records for two calls. A replay built from that hands the model the
  // same tool_use twice with one result between them -- which vendors reject
  // as a malformed conversation, and which reads as the session being corrupt
  // rather than as one record having been written twice.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { base, close } = await boot([
    scripted('alpha', [
      call('plan', { steps: [{ text: 'one' }] }),
      call('done', { report: 'fin' }),
    ]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go' });

    // Settled on the outcome, not on a count: this asserts there is exactly
    // ONE tool record, and waiting for "at least one" of anything would exit
    // before a duplicate could appear.
    const snap = await settled(base, id);
    const planCalls = snap.records.filter((r) => r['t'] === 'tool' && r['name'] === 'plan');
    assert.equal(planCalls.length, 1, `one tool record per call, got ${planCalls.length}`);

    // And exactly one result answering it, so the pair is well formed.
    const callId = planCalls[0]?.['callId'];
    const answers = snap.records.filter((r) => r['t'] === 'result' && r['callId'] === callId);
    assert.equal(answers.length, 1, 'exactly one result pairs with the call');
  } finally {
    await close();
  }
});

test('a turn that ends with a step still pending leaves that visible', async () => {
  // The failure this whole mechanism exists for: four of five things done, and
  // a report that reads exactly like five. The list is what makes the fifth
  // findable afterwards.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { base, close } = await boot([
    scripted('alpha', [
      call('plan', {
        steps: [
          { text: 'fix the bug', state: 'done' },
          { text: 'add a test' },
        ],
      }),
      call('done', { report: 'fixed it' }),
    ]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'fix the bug' });

    const last = (await plansSettled(base, id, 1))[0]?.['steps'] as { text: string; state: string }[];
    const snap = await get<SessionJson>(`${base}/api/session/${id}`);

    assert.equal(last[1]?.state, 'pending', 'the unfinished step is still marked pending');
    // And the turn reported success anyway -- which is exactly why the list
    // has to be stored rather than inferred from the outcome.
    assert.equal(snap.records.find((r) => r['t'] === 'outcome')?.['status'], 'done');
  } finally {
    await close();
  }
});

test('a run that ends in prose with plan steps open says so on the RECORD, not only on the scorecard', async () => {
  // Measured 2026-09-26: a GPT run changed 0 files, ended with 4 steps open,
  // and the stored outcome read a plain "done" -- replay and panel drew it
  // green. Only the scorecard row knew ('done-open').
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { base, close } = await boot([
    scripted('alpha', [call('plan', { steps: [{ text: 'edit the header', state: 'running' }, { text: 'run the tests' }] })]),
  ]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go' });
    const snap = await settled(base, id);
    const outcome = snap.records.find((r) => r['t'] === 'outcome');
    assert.deepEqual(outcome?.['openSteps'], ['edit the header', 'run the tests']);
  } finally {
    await close();
  }
});

test('a turn with open plan steps does not notify that the work is done', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { daemon, base, close } = await boot([
    scripted('alpha', [call('plan', { steps: [{ text: 'finish the work', state: 'pending' }] })]),
  ]);
  const pushed: { title: string }[] = [];
  (daemon as unknown as {
    push: {
      prefs: () => Promise<{ done: boolean; landed: boolean; shipped: boolean }>;
      send: (message: { title: string }) => Promise<{ failed: string[]; removed: number }>;
    };
  }).push = {
    prefs: async () => ({ done: true, landed: true, shipped: true }),
    send: async (message) => {
      pushed.push(message);
      return { failed: [], removed: 0 };
    },
  };

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'unfinished', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go' });
    const snap = await settled(base, id);

    assert.deepEqual(snap.records.find((r) => r['t'] === 'outcome')?.['openSteps'], ['finish the work']);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(pushed, [], 'unfinished work must not send a completed-work notification');
  } finally {
    await close();
  }
});

test('done news names the session in the headline and drops the report label', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { daemon, base, close } = await boot([
    scripted('alpha', [call('done', { report: '1. **Šta se desilo:** Klikneš na Ship it.' })]),
  ]);
  const pushed: { title: string; body: string }[] = [];
  (daemon as unknown as {
    push: {
      prefs: () => Promise<{ done: boolean; landed: boolean; shipped: boolean }>;
      send: (m: { title: string; body: string }) => Promise<{ failed: string[]; removed: number }>;
    };
  }).push = {
    prefs: async () => ({ done: true, landed: true, shipped: true }),
    send: async (m) => {
      pushed.push(m);
      return { failed: [], removed: 0 };
    },
  };

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Gledao paket isporuke', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go' });
    await settled(base, id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(pushed.length, 1, JSON.stringify(pushed));
    assert.equal(pushed[0]!.title, 'Senka: the work is done — Gledao paket isporuke');
    assert.equal(pushed[0]!.body, 'Klikneš na Ship it.');
  } finally {
    await close();
  }
});

test('a malformed plan is refused without ending the turn', async () => {
  // A rejected plan must be a correctable mistake, not a dead turn: the model
  // gets the reason back and carries on.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { base, close } = await boot([
    scripted('alpha', [
      call('plan', { steps: [{ text: 'one', state: 'running' }, { text: 'two', state: 'running' }] }),
      call('plan', { steps: [{ text: 'one', state: 'running' }, { text: 'two' }] }),
      call('done', { report: 'carried on' }),
    ]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'do the thing' });

    // Settled on the OUTCOME, which is the turn's LAST record, rather than on
    // the count being asserted. Waiting for ">= 1 plan" and then asserting
    // "== 1" exits the instant it sees one -- and the accepted plan is written
    // before a wrongly-stored rejected one would be, so the regression this
    // test exists for could slip past while the suite stayed green.
    const snap = await settled(base, id);

    // The bad one was NOT stored: a rejected list must not sit in the log
    // looking like the plan of record.
    assert.equal(plans(snap).length, 1, 'only the accepted plan was stored');

    // The reason went back to the model as a tool result.
    const refusal = snap.records.find(
      (r) => r['t'] === 'result' && String(r['detail']).includes('running at once'),
    );
    assert.notEqual(refusal, undefined, 'the model was told why');

    // And the turn finished.
    assert.equal(snap.records.find((r) => r['t'] === 'outcome')?.['status'], 'done');
  } finally {
    await close();
  }
});

test('an empty step list never reaches the log as a valid-looking plan', async () => {
  // `parse` guarantees at least one step, so an empty list can only come from
  // a bug on our side. Stored with `?? []` it would be a record that draws
  // nothing and whose trace lines are both suppressed -- a plan call that
  // leaves no mark anywhere, reading as a turn where the model never planned.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-plan-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [scripted('alpha', [])], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });

    // Reach past the tool and hand persist() the malformed event directly:
    // the loop cannot produce this, which is exactly why the guard needs
    // proving here rather than through a scripted turn.
    const persist = (daemon as unknown as {
      persist(s: string, e: unknown, p: string): Promise<void>;
    }).persist.bind(daemon);
    await persist(id, { type: 'plan', provider: 'alpha', detail: '0/0 steps', steps: [] }, 'alpha');
    await persist(id, { type: 'plan', provider: 'alpha', detail: 'no steps at all' }, 'alpha');

    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    assert.equal(plans(snap).length, 0, 'neither malformed event was stored');
  } finally {
    await close();
  }
});

test('the model is told what is OUTSTANDING, not just that the call worked', async () => {
  // A model that writes a plan and forgets a step it wrote itself twelve calls
  // earlier is the common failure. Answering "ok" does nothing about it.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const { base, close } = await boot([
    scripted('alpha', [
      call('plan', {
        steps: [
          { text: 'fix the bug', state: 'done' },
          { text: 'add a test', state: 'running' },
          { text: 'update the docs' },
        ],
      }),
      call('done', { report: 'done' }),
    ]),
  ]);

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go' });

    // Same settle as above: the answer is written alongside the plan record.
    await plansSettled(base, id, 1);

    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    const answer = snap.records.find(
      (r) => r['t'] === 'result' && String(r['detail']).includes('steps left'),
    );

    assert.notEqual(answer, undefined, 'the tool answered with what is left');
    const text = String(answer?.['detail']);
    assert.ok(text.includes('add a test'), text);
    assert.ok(text.includes('update the docs'), text);
    assert.ok(!text.includes('fix the bug'), 'a finished step is not asked for again');
  } finally {
    await close();
  }
});

test('a plan is also written as a page you can open, and a malformed one is not', async () => {
  // plan-doc.ts: the owner wants a document he can open from anywhere, with a
  // link in the panel. The page is written a moment after the plan changes.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-plan-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [scripted('alpha', [])], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    const persist = (daemon as unknown as {
      persist(s: string, e: unknown, p: string): Promise<void>;
    }).persist.bind(daemon);
    const flush = (daemon as unknown as { flushPlanDoc(s: string): Promise<void> }).flushPlanDoc.bind(daemon);

    await persist(id, { type: 'plan', provider: 'alpha', detail: '0/0 steps', steps: [] }, 'alpha');
    await flush(id);
    const none = await get<{ pages: { id: string }[] }>(`${base}/api/pages`);
    assert.equal(none.pages.length, 0, 'an empty plan writes no page');

    await persist(id, { type: 'plan', provider: 'alpha', detail: '1/2 steps', steps: [
      { id: 'a', text: 'first thing', state: 'done' },
      { id: 'b', text: 'second thing', state: 'running' },
    ] }, 'alpha');
    await flush(id);
    const r = await get<{ pages: { id: string; share: string }[] }>(`${base}/api/pages`);
    const page = r.pages.find((p) => p.id.startsWith('plan-'));
    assert.ok(page !== undefined, 'the plan page is listed');
    const html = await (await fetch(`${base}${page.share}`)).text();
    assert.match(html, /first thing/);
    assert.match(html, /second thing/);
    assert.match(html, /1\/2 steps/);
  } finally {
    await close();
  }
});

test('a turn that ends with done puts its whole report on the session page, titled as a report', async () => {
  // 2026-10-12, "Senka Copilot izveštaj": the link at the top of the panel
  // opened the plan's five steps and the report was nowhere. The report the
  // worker hands `done` now lands on the same page, above the plan.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const report = '# Coverage report\n\n| Module | Senka |\n|---|---|\n| Storyboard | partly |\n\n- gap: live proof of the hands';
  const { base, close } = await boot([
    scripted('alpha', [
      call('plan', { steps: [{ text: 'map it', state: 'done' }, { text: 'write the report', state: 'done' }] }),
      call('done', { report }),
    ]),
  ]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Senka Copilot izveštaj', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'a detailed report, please' });
    await settled(base, id);
    // Written in the background after the outcome: waited for, bounded.
    const deadline = Date.now() + 5000;
    let page: { id: string; title: string; share: string } | undefined;
    while (Date.now() < deadline) {
      const r = await get<{ pages: { id: string; title: string; share: string }[] }>(`${base}/api/pages`);
      page = r.pages.find((p) => p.id.startsWith('plan-') && p.title.startsWith('Report — '));
      if (page !== undefined) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(page !== undefined, 'the session page is titled as a report once the turn has handed one in');
    const html = await (await fetch(`${base}${page.share}`)).text();
    assert.match(html, /Coverage report/, 'the report itself is on the page');
    assert.match(html, /<table dir="auto">/);
    assert.match(html, /live proof of the hands/);
    assert.match(html, /write the report/, 'and the plan is still under it');
  } finally {
    await close();
  }
});

test('a plan-mode turn puts its proposal on the session page while the session waits for the accept', async () => {
  // Supervisor fix round, 2026-10-12: "Open plan" must open the PROPOSAL the
  // session waits on, not only a finished turn's report. In plan mode the
  // worker hands its proposal to `done`; the page then carries that text,
  // marked as waiting for the accept, and is titled "Proposal — ".
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const proposal = '## Predlog rešenja\n\nIzmeniti `src/plan-doc.ts` tako da stranica nosi predlog.\n\n- Rizik: stari linkovi stranica';
  const { base, close } = await boot([
    scripted('alpha', [
      call('plan', { steps: [{ text: 'change plan-doc.ts', state: 'pending' }, { text: 'prove it', state: 'pending' }] }),
      call('done', { report: proposal }),
    ]),
  ]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Predlog', workDir: work, scope: [] });
    const m = await post<{ ok: boolean }>(`${base}/api/session/${id}/mode`, { planOnly: true });
    assert.equal(m.ok, true, 'plan mode is on');
    await post(`${base}/api/session/${id}/send`, { text: 'predlozi kako da se ovo reši' });
    await settled(base, id);
    const deadline = Date.now() + 5000;
    let page: { id: string; title: string; share: string } | undefined;
    while (Date.now() < deadline) {
      const r = await get<{ pages: { id: string; title: string; share: string }[] }>(`${base}/api/pages`);
      page = r.pages.find((p) => p.id.startsWith('plan-') && p.title.startsWith('Proposal — '));
      if (page !== undefined) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(page !== undefined, 'the session page is titled as a proposal while the session waits');
    const html = await (await fetch(`${base}${page.share}`)).text();
    assert.match(html, /Predlog rešenja/, 'the proposal text itself is on the page');
    assert.match(html, /stranica nosi predlog/);
    assert.match(html, /Proposal — waiting for you to accept it in Senka/);
    assert.match(html, /change plan-doc\.ts/, 'and its steps are under it');
  } finally {
    await close();
  }
});

test('a direct Chat order starts work with context, while discussion stays in Chat', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-chat-work-'));
  const prompts: string[] = [];
  const { base, close } = await boot([{
    ...scripted('alpha', []),
    async send(messages) {
      prompts.push(messages.map(m => m.content).join('\n'));
      return { text: 'Dogovoreno.', stop: 'end', toolCalls: [] };
    },
  }]);
  try {
    const { id } = await post<{ id: string }>(base + '/api/session', { workDir: work, chatSession: true });
    const path = base + '/api/session/' + id;
    const read = () => get<SessionJson & { chatSession: boolean }>(path);
    assert.deepEqual(await get(path + '/branch'), { ok: true });
    for (const text of ['Naslov treba da bude plav.', 'Kako bi napravio plan?']) {
      const before = (await read()).records.length;
      const reply = await post<{ mode: string }>(path + '/send', { text });
      assert.equal(reply.mode, 'chat');
      for (let i = 0; i < 150; i++) {
        const latest = (await read()).records.slice(before);
        if (latest.some(r => r['t'] === 'outcome')) break;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal((await read()).records.some(r => r['chatChild']), false);
    }
    const planning = await post<{ childId: string }>(path + '/send', { text: 'Napravi mi plan' });
    assert.ok(planning.childId, 'the first send opens the planning session without approval');
    const planned = await get<SessionJson & { parent: string }>(base + '/api/session/' + planning.childId);
    assert.equal(planned.parent, id);
    const chat = await read();
    assert.equal(chat.chatSession, true);
    assert.deepEqual(chat.records.filter(r => r['chatChild']).map(r => r['chatChild']), [planning.childId]);
    for (let i = 0; i < 100 && prompts.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.match(prompts[2]!, /Naslov treba da bude plav/);
    assert.match(prompts[2]!, /Napravi mi plan/);
    assert.match(prompts[2]!, /Multiplan: prepare/);
    const order = { text: 'Hajde napravi', detach: true };
    const { childId } = await post<{ childId: string }>(path + '/send', order);
    assert.ok(childId);
    const child = await get<SessionJson & { parent: string }>(base + '/api/session/' + childId);
    assert.equal(child.parent, id);
    assert.equal((await read()).chatSession, true);
    for (let i = 0; i < 100 && prompts.length < 4; i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.match(prompts[3]!, /Naslov treba da bude plav/);
    assert.match(prompts[3]!, /Hajde napravi/);
    const retry = await post<{ childId: string; existing: boolean }>(path + '/send', order);
    assert.equal(retry.childId, childId);
    assert.equal(retry.existing, true);
    const links = (await read()).records.filter(r => r['chatChild'] === childId);
    assert.equal(links.length, 1);
    assert.match(String(links[0]!['report']), /started a work session/);
    assert.ok(child.records.some(r => r['t'] === 'user' && r['text'] === order.text));
    assert.doesNotMatch(prompts[3]!, /Multiplan: prepare/);
    assert.ok(!(await read()).records.some(r => r['t'] === 'branch-state'));
  } finally {
    await close();
  }
});

test('Chat distinguishes a model acknowledgment from the original dictated order', async t => {
  const work = await mkdtemp(join(tmpdir(), 'senka-chat-order-'));
  const { base, close } = await boot([{
    ...scripted('alpha', []),
    async send() {
      return { text: 'Važi.', stop: 'end', toolCalls: [] };
    },
  }]);
  try {
    const { id } = await post<{ id: string }>(base + '/api/session', { workDir: work, chatSession: true });
    const path = base + '/api/session/' + id;
    const read = () => get<SessionJson>(path);
    const reply = await post<{ mode: string }>(path + '/send', { text: 'Deder, prioni na posao.' });
    assert.equal(reply.mode, 'chat');
    for (let i = 0; i < 150 && !(await read()).records.some(r => r['t'] === 'outcome'); i++)
      await new Promise(resolve => setTimeout(resolve, 20));
    const last = (await read()).records.findLast(r => r['t'] === 'outcome');
    assert.match(String(last?.['report']), /Zadatak nije pokrenut/);
    assert.equal(last?.['chatChild'], undefined);
    t.diagnostic(String(last?.['report']));
    const text = 'Hajdu Vesti streaming odgovor u čet za sve modele koje ga podržavaju.';
    const { childId } = await post<{ childId: string }>(path + '/send', { text, detach: true });
    assert.ok(childId);
    const child = await get<SessionJson & { parent: string }>(base + '/api/session/' + childId);
    assert.equal(child.parent, id);
    assert.ok(child.records.some(r => r['t'] === 'user' && r['text'] === 'Uvedi streaming odgovor u čet za sve modele koje ga podržavaju.'));
    assert.equal((await read()).records.findLast(r => r['t'] === 'outcome')?.['chatChild'], childId);
    t.diagnostic(text + ' → ' + childId);
  } finally {
    await close();
  }
});

test('Chat reports a refused worker start and never publishes a success link', async t => {
  const work = await mkdtemp(join(tmpdir(), 'senka-chat-refused-'));
  const { base, daemon, close } = await boot([scripted('alpha', [])]);
  try {
    const { id } = await post<{ id: string }>(base + '/api/session', { workDir: work, chatSession: true });
    const path = base + '/api/session/' + id;
    t.mock.method(daemon, 'send', async () => { throw new Error('dispatch refused'); });
    const res = await fetch(path + '/send', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hajde napravi', detach: true }),
    });
    const body = await res.json() as { error: string };
    assert.equal(res.status, 409);
    assert.match(body.error, /No task started/);
    assert.equal((await get<SessionJson>(path)).records.some(r => r['chatChild']), false);
  } finally {
    await close();
  }
});

test('a chat starts its approved plan once in a child and remains open during and after work', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-chat-start-'));
  const plan = '1. Apply the phone title only.';
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const { base, close } = await boot([{
    ...scripted('alpha', []),
    async send(messages) {
      if (++calls === 1) {
        assert.match(messages.at(-1)!.content, /Multiplan/);
        return call('done', { report: 'Proposal', plan });
      }
      await wait;
      return call('done', { report: 'Finished.' });
    },
  }]);
  try {
    const { id } = await post<{ id: string }>(base + '/api/session', { workDir: work, chatSession: true });
    const path = base + '/api/session/' + id;
    const read = () => get<SessionJson & { chatSession: boolean }>(path);
    await post(path + '/send', { text: 'kreni', plan: true });
    const before = await read();
    assert.equal(before.chatSession, true);
    const proposal = before.records.find(r => r['plan'] === plan);
    assert.ok(proposal);
    const approve = { text: 'sprovedi plan', chatPlanAt: proposal['at'], detach: true };
    const request = (body: object) => fetch(path + '/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await request({ ...approve, chatPlanAt: 'stale' })).status, 409);
    const response = await request(approve);
    assert.ok(response.ok);
    const { childId } = await response.json() as { childId: string };
    const child = await get<SessionJson & { parent: string }>(base + '/api/session/' + childId);
    assert.equal(child.parent, id);
    assert.equal(child.records.filter(r => r['approvedPlanAt']).length, 1);
    assert.ok((await read()).records.some(r => r['chatChild'] === childId));
    assert.equal((await read()).chatSession, true);
    assert.equal((await request(approve)).status, 409);
    assert.equal((await request({ text: 'sprovedi plan' })).status, 409);
    release();
    for (let i = 0; i < 100 && calls < 2; i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(calls >= 2);
    assert.equal((await read()).chatSession, true);
    assert.equal((await request(approve)).status, 409);
  } finally {
    release();
    await close();
  }
});

test('an approved plan resumes after an answer and cannot finish on a revised proposal or failed step', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-approved-work-'));
  const proposal = '1. Save the first result.\n2. Apply the choice and save the second result.';
  const first = { id: 'first', text: 'save the first result', state: 'pending' };
  const second = { id: 'second', text: 'save the second result', state: 'pending' };
  const firstDone = { ...first, state: 'done' };
  const secondDone = { ...second, state: 'done' };
  const requests: string[] = [];
  const worker = scripted('alpha', [
    call('done', { report: 'Here is the proposal.', plan: proposal, questions: [{ text: 'Should I keep the draft?' }] }),
    call('done', { report: 'The draft preference is in the proposal.', plan: proposal }),
    call('plan', { steps: [first, second] }),
    call('write', { path: 'first.txt', content: 'first result' }),
    call('plan', { steps: [firstDone, second] }),
    call('ask_owner', { kind: 'delete-data', problem: 'The second result depends on which draft to use.', question: 'Should I delete the old draft or keep it' }),
    call('done', { report: 'I added your choice to the plan.', plan: proposal }),
    call('plan', { steps: [firstDone] }),
    call('read', { path: 'missing.txt' }),
    call('plan', { steps: [firstDone, secondDone] }),
    call('write', { path: 'second.txt', content: 'kept the draft' }),
    call('plan', { steps: [firstDone, secondDone] }),
    call('done', { report: 'Both results were saved.' }),
  ]);
  const { base, close } = await boot([{
    ...worker,
    async send(...args) {
      requests.push(args[0].at(-1)?.content ?? '');
      return worker.send(...args);
    },
  }]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Approved work', workDir: work, scope: [] });
    const session = `${base}/api/session/${id}`;
    await post(`${session}/mode`, { loop: false });
    await post(`${session}/send`, { text: 'Razradi mi plan.' });
    await post(`${session}/send`, { text: 'Da, zadrži nacrt.' });
    assert.doesNotMatch(requests[1]!, /Carry out the approved work/);

    await post(`${session}/send`, { text: 'Ok, hajde uradi plan.' });
    const paused = await get<SessionJson>(session);
    const waiting = paused.records.findLast((r) => r['t'] === 'outcome' && !String(r['status']).endsWith('-skipped'));
    assert.match(String(waiting?.['report']), /Should I delete the old draft or keep it/);
    assert.deepEqual(waiting?.['openSteps'], [second.text]);
    assert.equal(await readFile(join(work, 'first.txt'), 'utf8'), 'first result');
    await assert.rejects(readFile(join(work, 'second.txt'), 'utf8'), { code: 'ENOENT' });

    await post(`${session}/send`, { text: 'Zadrži ga.' });
    const resumed = await get<SessionJson>(session);
    assert.ok(requests.some((r) => r.includes('Zadrži ga.') && r.includes(proposal) && r.includes('[first] ✓ done') && r.includes('[second] · pending')));
    const refused = resumed.records.filter((r) => r['t'] === 'result' && r['ok'] === false).map((r) => r['detail']).join('\n');
    assert.match(refused, /The plan was already approved/);
    assert.match(refused, /keep all approved execution steps/);
    assert.match(refused, /no successful work or verification result/);
    const outcome = resumed.records.findLast((r) => r['t'] === 'outcome' && !String(r['status']).endsWith('-skipped'));
    assert.equal(outcome?.['report'], 'Both results were saved.');
    assert.equal(outcome?.['status'], 'done');
    assert.equal(outcome?.['openSteps'], undefined);
    assert.equal(await readFile(join(work, 'second.txt'), 'utf8'), 'kept the draft');
  } finally {
    await close();
  }
});

test('a five-point answer with evidence: the chat keeps the points, the session page shows the proof, the summary is points 2 and 5', async () => {
  // Owner, 2026-10-14: the answer after work is five points; ids, files and
  // commands go to the session page, never the chat. A short answer with no
  // plan still gets its page, because its last line points there.
  const work = await mkdtemp(join(tmpdir(), 'senka-planwork-'));
  const report = [
    '1. **Šta se desilo:** U projektu Funko svi iz tima vide tuđe radne slike.',
    '',
    '2. **Koji je problem:** Kanvas svima prikazuje nedovršene fajlove jednog čoveka.',
    '',
    '3. **Zašto se desio:** Kanvas od septembra prikazuje nedovršene fajlove svih članova.',
    '',
    '4. **Kako se rešava:** (a) Svako vidi samo svoje. (b) Istaknuto dugme postane „odbaci“.',
    '',
    '5. **Šta predlažem dalje:** Predlažem (a).',
    '',
    'Dokazi su na stranici sesije.',
  ].join('\n');
  const evidence = '- PROD read-only: editor_documents project_id=f323a007, 13 rows\n- `src/pages/ImageGenerator.tsx:3035`';
  const { base, close } = await boot([scripted('alpha', [call('done', { report, evidence })])]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'Funko', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'fanko' });
    await settled(base, id);
    const snap = await get<SessionJson>(`${base}/api/session/${id}`);
    const out = snap.records.find((r) => r['t'] === 'outcome' && r['status'] === 'done');
    assert.equal(out?.['report'], report, 'the chat answer is the five points, word for word');
    assert.doesNotMatch(String(out?.['report']), /f323a007|ImageGenerator/, 'no proof in the chat');
    assert.equal(out?.['evidence'], evidence, 'the proof is recorded beside it');
    assert.equal(out?.['summary'], 'Kanvas svima prikazuje nedovršene fajlove jednog čoveka. Predlažem (a).', 'URAĐENO is points 2 and 5');
    assert.equal(out?.['summarySource'], 'points');

    const deadline = Date.now() + 5000;
    let page: { id: string; title: string; share: string } | undefined;
    while (Date.now() < deadline) {
      const r = await get<{ pages: { id: string; title: string; share: string }[] }>(`${base}/api/pages`);
      page = r.pages.find((p) => p.id.startsWith('plan-') && p.title.startsWith('Report — '));
      if (page !== undefined) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(page !== undefined, 'a short answer with evidence gets its session page');
    const html = await (await fetch(`${base}${page.share}`)).text();
    assert.match(html, /Koji je problem/, 'the answer is on the page');
    assert.match(html, /<h2 class="evidence">/, 'under its own evidence heading');
    assert.match(html, /f323a007/, 'with the ids');
    assert.match(html, /ImageGenerator\.tsx:3035/, 'and the files');
    assert.ok(html.indexOf('Koji je problem') < html.indexOf('class="evidence"'), 'the answer first, the proof under it');
  } finally {
    await close();
  }
});
