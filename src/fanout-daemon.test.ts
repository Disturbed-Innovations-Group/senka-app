/**
 * The fan-out route over real HTTP.
 *
 * The unit tests prove the mechanism; these prove the daemon does not undo it --
 * that the run takes the session's turn slot, that a consensus run never touches
 * a repository, and that the answers reach the client rather than only the
 * return value.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

test('Auto retries an empty answer once, a manual pick and Stop never switch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-chat-retry-'));
  const calls: string[] = [];
  let stop = false;
  const daemon = new Daemon({ port: 0, system: 'test', stateRoot: root, providers: ['alpha', 'beta', 'gamma'].map(id => ({
    ...says(id, ''),
    async send() {
      calls.push(id);
      if (stop) daemon.stop(session);
      return { text: id === 'beta' ? 'answer' : '', stop: 'end' as const, toolCalls: [] };
    },
  })) });
  const { port, close } = await daemon.start();
  const url = 'http://127.0.0.1:' + port;
  const session = await newSession(url);
  try {
    await daemon.light(session, 'hello', 'chat');
    assert.deepEqual(calls, ['alpha', 'beta']);
    calls.length = 0;
    await daemon.light(session, 'hello', 'chat', undefined, { provider: 'alpha' });
    assert.deepEqual(calls, ['alpha']);
    calls.length = 0;
    stop = true;
    await daemon.light(session, 'hello', 'chat');
    assert.deepEqual(calls, ['alpha']);
  } finally { await close(); }
});

test('private Chat cites refreshed session messages and excludes other people and the current chat', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-chat-history-'));
  const store = new Store(root);
  const create = (title: string, mine: boolean, chat = false) => store.create(
    title, root, [], false, false, false, undefined, undefined, undefined, undefined, undefined, mine, chat,
  );
  const source = await create('Kuća', true);
  const other = await create('Other', false);
  const chat = await create('Chat', true, true);
  const add = (id: string, text: string) => store.append(id, { t: 'user', text, at: '2026-12-01T09:00:00Z' });
  await add(other, 'Gornje kupatilo 999 cm');
  await add(chat, 'Gornje kupatilo 777 cm');
  let excerpts = '';
  let query = 'kupatilo';
  const daemon = new Daemon({ port: 0, system: 'test', stateRoot: root, providers: [{
    ...says('alpha', ''),
    async send(messages, tools): Promise<Turn> {
      const last = messages.at(-1)!;
      if (last.role === 'tool') {
        excerpts = last.content;
        assert.equal(tools.length, 0);
        return { text: 'Izvod [S1] [S99]', stop: 'end', toolCalls: [] };
      }
      if (!tools.some(t => t.name === 'search_sessions')) return { text: 'No access', stop: 'end', toolCalls: [] };
      return { text: '', stop: 'tools', toolCalls: [{ id: 'h', name: 'search_sessions', input: { query } }] };
    },
  }] });
  const { close } = await daemon.start();
  async function ask(by = 'owner') {
    await daemon.light(chat, 'Koje su mere gornjeg kupatila?', 'chat', by);
    const r = (await store.load(chat))!.records.at(-1);
    assert.ok(r?.t === 'outcome' && r.status === 'done');
    return r.report;
  }
  try {
    assert.match(await ask(), /no confirmation|nisam našla/);
    await add(source, 'Gornje kupatilo bez pregrade, zid 240 cm.');
    const report = await ask();
    assert.ok(report.includes(source) && report.includes('2026-12-01') && report.includes('zid 240 cm.'));
    assert.doesNotMatch(report, /S99/);
    assert.doesNotMatch(excerpts, /999|777/);
    for (const cm of [180, 190, 200]) await add(source, `Gornje kupatilo ormar lavabo ${cm} cm.`);
    await store.append(source, { t: 'outcome', provider: 'test', status: 'done', at: '2026-12-30T20:00:00Z', report: 'Gornje kupatilo sada ima 235 cm.' });
    query = 'gornje kupatilo ormar lavabo';
    assert.match(await ask(), /2026-12-30.*235 cm/s);
    const aside = await daemon.askAside(chat, 'Mere?', undefined, {}, 'owner');
    assert.match(aside.answer, /235 cm/);
    assert.equal((await daemon.askAside(chat, 'Mere?', undefined, undefined, 'owner')).answer, 'No access');
    assert.equal(await ask('colleague'), 'No access');
    query = 'nepostojecaprostorija';
    assert.match(await ask(), /no confirmation|nisam našla/);
    query = 'x'.repeat(300);
    assert.match(await ask(), /could not check|Nisam uspela/);
  } finally { await close(); }
});

function says(id: string, text: string, delayMs = 0): Provider {
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      return { text, toolCalls: [], stop: 'end' };
    },
  };
}

async function boot(providers: readonly Provider[]): Promise<{
  daemon: Daemon;
  base: string;
  close: () => Promise<void>;
}> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-fo-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, close };
}

async function newSession(base: string): Promise<string> {
  const r = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'fo', workDir: process.cwd() }),
  });
  return ((await r.json()) as { id: string }).id;
}

test('a consensus run collects every answer and keeps them distinct', async () => {
  const { daemon, base, close } = await boot([
    says('a', 'use a lock'),
    says('b', 'use a queue'),
    says('c', 'use a lock'),
  ]);
  try {
    const id = await newSession(base);
    const run = await daemon.fanout(id, 'how do we serialise this?', 'consensus');

    // Three available and nobody named: the first is kept back to judge (compare.ts consensusRoles).
    assert.equal(run.asked, 2);
    assert.equal(run.answered, 2);
    assert.deepEqual(run.results.map((r) => r.provider).sort(), ['b', 'c']);
    const reports = run.results.filter((r) => r.ok).map((r) => (r.ok ? r.report : ''));
    assert.equal(new Set(reports).size, 2, 'the disagreement survives into the daemon result');
  } finally {
    await close();
  }
});

test('the HTTP route accepts and answers on the stream, not on the response', async () => {
  // Five workers take minutes; a held-open response turns any proxy timeout
  // into a lost result that still ran and still cost money.
  const { base, close } = await boot([says('a', 'yes', 120), says('b', 'no', 120)]);
  try {
    const id = await newSession(base);
    const r = await fetch(`${base}/api/session/${id}/fanout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'is it safe?', mode: 'consensus' }),
    });

    assert.equal(r.status, 202, 'accepted, not completed');
    assert.deepEqual(await r.json(), { ok: true, mode: 'consensus' });
  } finally {
    await close();
  }
});

test('a fan-out takes the session turn slot, so an ordinary message cannot interleave', async () => {
  // Two lines of work in one transcript is unreadable and the second would run
  // against files the first is still writing.
  const { daemon, base, close } = await boot([says('a', 'x', 150), says('b', 'y', 150)]);
  try {
    const id = await newSession(base);
    const running = daemon.fanout(id, 'q', 'consensus');

    await assert.rejects(daemon.send(id, 'meanwhile'), /already running a turn/);
    await running;

    // And once it is finished the session is free again.
    await daemon.send(id, 'now');
  } finally {
    await close();
  }
});

test('two ordinary messages cannot both claim the same session', async () => {
  // Found while writing the fan-out slot test: the busy check ran BEFORE an
  // await, so a second caller passed the same check and both turns wrote to one
  // transcript. The claim now happens before any await. Since 2026-10-11 the
  // second one JOINS the running turn (daemon inbox, inbox.test.ts) -- it
  // returns at once instead of running a second turn beside the first.
  const { daemon, base, close } = await boot([says('a', 'x', 150)]);
  try {
    const id = await newSession(base);
    let firstDone = false;
    const first = daemon.send(id, 'one').then(() => {
      firstDone = true;
    });
    await daemon.send(id, 'two');
    assert.equal(firstDone, false, 'queued and answered while the first turn still runs');
    await first;
  } finally {
    await close();
  }
});

test('naming providers that are all unavailable is an error, not a run of everyone', async () => {
  // Falling back to "ask everyone" would answer a question nobody asked, and
  // bill for four models the human explicitly did not choose.
  const { daemon, base, close } = await boot([says('a', 'x')]);
  try {
    const id = await newSession(base);
    await assert.rejects(daemon.fanout(id, 'q', 'consensus', ['nope', 'also-nope']), /none of those providers/);
  } finally {
    await close();
  }
});

test('naming a subset asks exactly that subset', async () => {
  const { daemon, base, close } = await boot([says('a', 'A'), says('b', 'B'), says('c', 'C')]);
  try {
    const id = await newSession(base);
    const run = await daemon.fanout(id, 'q', 'consensus', ['a', 'c']);

    assert.equal(run.asked, 2);
    assert.deepEqual(run.results.map((r) => r.provider).sort(), ['a', 'c']);
  } finally {
    await close();
  }
});

test('the run is written to the session log, so it survives a restart', async () => {
  const { daemon, base, close } = await boot([says('a', 'answer A'), says('b', 'answer B')]);
  try {
    const id = await newSession(base);
    await daemon.fanout(id, 'q', 'consensus');

    const r = await fetch(`${base}/api/session/${id}`);
    const snap = (await r.json()) as { records: readonly Record<string, unknown>[] };
    const outcome = snap.records.find((x) => x['t'] === 'outcome');

    assert.notEqual(outcome, undefined, 'the run left a record');
    assert.match(String(outcome?.['report']), /2 of 2 answered/);
  } finally {
    await close();
  }
});

test('the ANSWERS are written down, not only the summary', async () => {
  // Measured live: the first version broadcast every worker's answer and stored
  // none of them. The log then said "5 of 5 answered" while the five answers
  // existed only in an open browser tab -- a record asserting something it could
  // no longer show.
  const { daemon, base, close } = await boot([says('a', 'answer from A'), says('b', 'answer from B')]);
  try {
    const id = await newSession(base);
    await daemon.fanout(id, 'q', 'consensus');

    const r = await fetch(`${base}/api/session/${id}`);
    const snap = (await r.json()) as { records: readonly Record<string, unknown>[] };
    // The run's closing note is stored as an `assistant` record too, and it is
    // not one of the ANSWERS -- which is what this test is about. Excluded by
    // its `round` tag rather than by position: it arrives asynchronously, so
    // where it lands is not fixed.
    const answers = snap.records.filter((x) => x['t'] === 'assistant' && x['round'] === undefined);

    // Each worker's words are there for both rounds (these two say the same thing twice).
    assert.deepEqual(answers.map((x) => String(x['text'])).sort(), ['answer from A', 'answer from A', 'answer from B', 'answer from B']);
    // And each one still says who produced it.
    assert.deepEqual([...new Set(answers.map((x) => String(x['provider'])))].sort(), ['a', 'b']);
  } finally {
    await close();
  }
});

test('a worker that answers by calling done() is stored as an answer', async () => {
  // Measured live: gemini replied through done() while four others emitted
  // text. Its answer was filed among the tool results, so the summary said
  // "5 of 5 answered" and a reader could find four.
  const viaDone: Provider = {
    id: 'viadone',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return {
        text: '',
        toolCalls: [{ id: 'd1', name: 'done', input: { report: 'the answer, via done' } }],
        stop: 'tools',
      };
    },
  };

  const { daemon, base, close } = await boot([viaDone, says('b', 'the answer, via text')]);
  try {
    const id = await newSession(base);
    await daemon.fanout(id, 'q', 'consensus');

    const r = await fetch(`${base}/api/session/${id}`);
    const snap = (await r.json()) as { records: readonly Record<string, unknown>[] };
    // The run's closing note is an `assistant` record as well, and is not an answer.
    const answers = snap.records.filter((x) => x['t'] === 'assistant' && x['round'] === undefined);

    assert.deepEqual([...new Set(answers.map((x) => String(x['provider'])))].sort(), ['b', 'viadone'], 'both answers are answers, whichever way they arrived');
    assert.ok(
      answers.some((a) => String(a['text']).includes('via done')),
      'the done() answer is not buried among tool results',
    );
  } finally {
    await close();
  }
});

test('Stop reaches the workers, so the button is not decoration', async () => {
  // Fan-out is the longest-running thing here. A Stop button that does nothing
  // during it is worse than no button, because it teaches the human the system
  // ignores them.
  // Stop is pressed once a worker is really working -- not after a fixed
  // 120 ms, which under load (TODO -270, measured 2026-10-05/06) arrived before
  // the worker had started, so the run read 'failed' instead of 'stopped'.
  let working: () => void = () => undefined;
  const started = new Promise<void>((res) => (working = res));
  const slow: Provider = {
    id: 'slow',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      working();
      await new Promise((r) => setTimeout(r, 40));
      // Never finishes on its own: only a stop ends this.
      return { text: '', toolCalls: [{ id: 'x', name: 'list', input: { path: '.' } }], stop: 'tools' };
    },
  };

  const { daemon, base, close } = await boot([slow]);
  try {
    const id = await newSession(base);
    const running = daemon.fanout(id, 'q', 'consensus');
    await started;
    daemon.stop(id);

    const run = await running;
    const r = run.results[0];
    assert.equal(r?.ok, true, 'a stopped worker still reports');
    assert.equal(r?.ok === true ? r.status : '', 'stopped');
  } finally {
    await close();
  }
});

test('events carry which worker produced them', async () => {
  // Several workers talking at once reads as one model contradicting itself
  // unless every line says who said it.
  const { daemon, base, close } = await boot([says('a', 'from a'), says('b', 'from b')]);
  try {
    const id = await newSession(base);
    const seen: string[] = [];

    const stream = await fetch(`${base}/api/session/${id}/events`);
    const reader = stream.body!.getReader();
    const reading = (async () => {
      const dec = new TextDecoder();
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        const chunk = dec.decode(value);
        for (const line of chunk.split('\n')) {
          if (!line.startsWith('data: ')) continue;
          const e = JSON.parse(line.slice(6)) as Record<string, unknown>;
          if (e['type'] === 'text' && typeof e['worker'] === 'string') seen.push(e['worker']);
          if (e['type'] === 'fanout-done') return;
        }
      }
    })();

    await daemon.fanout(id, 'q', 'consensus');
    await reading;
    void reader.cancel();

    assert.deepEqual([...seen].sort(), ['a', 'b'], 'both workers are attributed by name');
  } finally {
    await close();
  }
});

test('a consensus worker never gets an isolate function, so no branch is ever made', async () => {
  // Proven by the repository being untouched: consensus is a question, and a
  // question must not create branches in the owner's repo.
  const { daemon, base, close } = await boot([says('a', 'x'), says('b', 'y')]);
  try {
    const id = await newSession(base);
    const run = await daemon.fanout(id, 'q', 'consensus');
    assert.ok(run.results.every((r) => !r.ok || r.branch === undefined), 'no worker reports a branch');
  } finally {
    await close();
  }
});

test('Chat over the route: one call to the picked model with at most web search, and the answer streams as delta events', async (t) => {
  // The vendor ids carry real CLI configs; whether this machine's CLIs are signed in is not this test's question.
  const { cliAvailability } = await import('./availability-service.ts');
  t.mock.method(cliAvailability, 'snapshot', () => undefined);
  const { access, mkdtemp: mkd } = await import('node:fs/promises');
  const { liveText } = await import('./cli-live.ts');
  const dir = await mkd(join(tmpdir(), 'senka-chat-route-'));
  const target = join(dir, 'made-by-chat.txt');
  const picked: string[] = [];
  let offered: string[] = [];
  let calls = 0;
  const claude: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write'],
    at(t) {
      picked.push(t.model);
      return claude;
    },
    async send(_messages, tools): Promise<Turn> {
      calls++;
      offered = tools.map(t => t.name);
      // What a live CLI does in Chat (cli-live.ts liveText): pass the text on while it is written.
      liveText.getStore()?.('Odgovor ');
      liveText.getStore()?.('stiže.');
      // Chat must never execute an unoffered call.
      return { text: 'Odgovor stiže.', toolCalls: [{ id: 'w1', name: 'write', input: { path: target, content: 'x' } }], stop: 'tools' };
    },
  };
  const { base, close } = await boot([claude, says('gpt', 'never asked')]);
  try {
    const s = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'chat', workDir: dir }) });
    const id = ((await s.json()) as { id: string }).id;
    const deltas: string[] = [];
    let outcome: Record<string, unknown> | null = null;
    // Aborted at the end: a cancelled reader alone leaves the socket open and the server waits about a minute to close.
    const sse = new AbortController();
    const stream = await fetch(`${base}/api/session/${id}/events`, { signal: sse.signal });
    const reader = stream.body!.getReader();
    const reading = (async () => {
      const dec = new TextDecoder();
      let buf = '';
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && outcome === null) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const e = JSON.parse(line.slice(6)) as Record<string, unknown>;
          if (e['type'] === 'delta') deltas.push(String(e['text']));
          if (e['type'] === 'outcome') outcome = e;
        }
      }
    })();
    const r = await fetch(`${base}/api/session/${id}/fanout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'napiši fajl', mode: 'chat', prefer: 'claude', preferModel: 'model-x' }),
    });
    assert.equal(r.status, 202);
    await reading;
    sse.abort();

    const o = outcome as Record<string, unknown> | null;
    assert.ok(o !== null, 'the run ended on the stream');
    assert.equal(o['status'], 'done', String(o['report']));
    assert.equal(o['provider'], 'claude');
    assert.match(String(o['report']), /Odgovor stiže/);
    assert.ok(picked.includes('model-x'), `the composer's model reached the call (${picked.join(', ')})`);
    assert.equal(calls, 1, 'one call to the model, no agent step');
    assert.ok(offered.length <= 1 && offered.every(name => name === 'web_search'));
    await assert.rejects(access(target), 'no file was written');
    assert.deepEqual(deltas, ['Odgovor ', 'stiže.'], 'the answer reached the panel in parts');
  } finally {
    await close();
  }
});

test('an ordinary turn gets no Chat text sink', async () => {
  const { liveText } = await import('./cli-live.ts');
  let sink: unknown = 'unset';
  const p: Provider = {
    id: 'a',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      sink = liveText.getStore();
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };
  const { daemon, base, close } = await boot([p]);
  try {
    const id = await newSession(base);
    await daemon.send(id, 'hello');
    assert.equal(sink, undefined);
  } finally {
    await close();
  }
});
