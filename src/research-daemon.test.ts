/**
 * Research over the route (owner, 2026-12-19): what the unit tests next door
 * prove about the run, proven here about what REACHES the person -- the plan
 * beside the report, the searches kept in the session, and a run that is cut
 * at its clock and frees the session instead of spinning.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { liveText } from './cli-live.ts';
import type { ChatRoutes } from './light-modes.ts';
import { useSealedKeys } from './research.ts';
import type { ResearchClock } from './research-mode.ts';
import type { Provider, Turn } from './providers.ts';

// The process that runs this file may carry a real search key (measured
// 2026-12-19: a fake model's web_search went out to the real service). These
// tests never reach the web: a test key, and one canned grounded answer.
for (const n of ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY', 'PERPLEXITY_API_KEY']) delete process.env[n];
process.env['GOOGLE_AI_API_KEY'] = 'test-key';
useSealedKeys({});
const searched: string[] = [];
let duringSearch: ((signal?: AbortSignal | null) => Promise<void>) | undefined;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.startsWith('https://generativelanguage.googleapis.com/')) return realFetch(input, init);
  const asked = (JSON.parse(String(init?.body)) as { contents: { parts: { text: string }[] }[] }).contents[0]?.parts[0]?.text ?? '';
  searched.push(asked);
  await duringSearch?.(init?.signal);
  const rate = asked === 'EUR RSD middle rate today';
  const web = rate
    ? { uri: 'https://example.invalid/kurs', title: 'kursna lista' }
    : { uri: 'https://example.invalid/installers', title: 'installers' };
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: { parts: [{ text: rate ? 'The middle rate is 117,2.' : `Two formats lead (${asked}).` }] },
          finishReason: 'STOP',
          groundingMetadata: { groundingChunks: [{ web }], webSearchQueries: [asked] },
        },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}) as typeof fetch;

type Rec = Record<string, unknown>;
const call = (name: string, input: Record<string, unknown>): Turn => ({ text: '', toolCalls: [{ id: `c${Math.random()}`, name, input }], stop: 'tools' });

async function boot(providers: readonly Provider[], researchClock?: ResearchClock, chatSession = false, chatRoutes: ChatRoutes = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-rsd-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-rsw-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, chatRoutes, system: 'test system', ...(researchClock !== undefined ? { researchClock } : {}) });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const id = ((await (await post('/api/session', { title: 'research', workDir: work, scope: [], chatSession })).json()) as { id: string }).id;
  const records = async (): Promise<readonly Rec[]> => ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
  /** The run's `nth` outcome record, or a loud failure. */
  const outcome = async (withinMs: number, nth = 1): Promise<Rec> => {
    const deadline = Date.now() + withinMs;
    for (;;) {
      const found = (await records()).filter((r) => r['t'] === 'outcome')[nth - 1];
      if (found !== undefined) return found;
      if (Date.now() > deadline) assert.fail('the research never ended');
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  return { daemon, id, post, records, outcome, close };
}

test('ordinary Chat decides when to search, returns real source links and never changes mode', async () => {
  const offers: string[][] = [];
  const alpha: Provider = {
    id: 'alpha', capabilities: [],
    async send(messages, tools, system) {
      offers.push(tools.map(t => t.name));
      assert.match(system, /CHAT MODE\. Today is \d{4}-\d{2}-\d{2}.*web_search/s);
      const last = messages.at(-1)!;
      if (last.role === 'tool') {
        assert.equal(last.toolCallId, 'find');
        assert.match(last.content, /Two formats lead.*https:\/\/example.invalid\/installers/s);
        return { text: 'Two formats.', stop: 'end', toolCalls: [] };
      }
      if (last.content === 'Kurs danas?') return {
        text: '', stop: 'tools', toolCalls: [{ id: 'find', name: 'web_search', input: { query: 'public rate today' } }],
      };
      if (last.content === 'bad') return call('web_search', { query: 'private', max: 100 });
      if (last.content === 'sensitive') return call('web_search', { query: 'https://example.invalid/?token=private' });
      return { text: 'Zdravo!', stop: 'end', toolCalls: [] };
    },
  };
  const d = await boot([alpha], undefined, true);
  try {
    searched.length = 0;
    const path = '/api/session/' + d.id;
    const ask = async (text: string, n: number) => {
      const r = await d.post(path + '/fanout', { mode: 'chat', text });
      assert.equal(r.status, 202);
      const o = await d.outcome(10_000, n);
      assert.equal(o['status'], 'done', String(o['report']));
      assert.equal(o['chat'], true);
      assert.equal(o['plan'], undefined);
      return String(o['report']);
    };
    assert.equal(await ask('Zdravo', 1), 'Zdravo!');
    assert.deepEqual(searched, []);
    assert.match(await ask('Kurs danas?', 2), /Two formats.*https:\/\/example.invalid\/installers/s);
    assert.match(await ask('bad', 3), /could not verify|Nisam uspela/);
    assert.match(await ask('sensitive', 4), /could not verify|Nisam uspela/);
    assert.deepEqual(searched, ['public rate today']);
    const searches = ['search_sessions', 'web_search'];
    assert.deepEqual(offers, [searches, searches, [], searches, searches]);
    assert.ok(!(await d.records()).some(r => r['t'] === 'approval' || (r['t'] === 'mode' && r['chatSession'] === false)));
  } finally {
    await d.close();
  }
});

test('Chat keeps the first result and source when the model wants a second search', async () => {
  let repeatEvenWithoutTools = false;
  const alpha: Provider = {
    id: 'alpha', capabilities: [],
    async send(messages, tools) {
      const last = messages.at(-1)!;
      if (last.role === 'user') {
        assert.deepEqual(tools.map(t => t.name), ['search_sessions', 'web_search']);
        return call('web_search', { query: 'EUR RSD middle rate today' });
      }
      assert.equal(last.role, 'tool');
      assert.match(last.content, /117,2.*https:\/\/example.invalid\/kurs/s);
      assert.deepEqual(tools, []);
      if (repeatEvenWithoutTools) {
        return call('web_search', { query: 'EUR RSD middle rate today NBS' });
      }
      return { text: 'Srednji kurs je 117,2.', stop: 'end', toolCalls: [] };
    },
  };
  const d = await boot([alpha], undefined, true);
  try {
    searched.length = 0;
    for (const n of [1, 2]) {
      repeatEvenWithoutTools = n === 2;
      const r = await d.post('/api/session/' + d.id + '/fanout', { mode: 'chat', text: 'Kurs danas?' });
      assert.equal(r.status, 202);
      const outcome = await d.outcome(15_000, n);
      const report = String(outcome['report']);
      assert.equal(outcome['status'], 'done', report);
      assert.equal(outcome['chat'], true);
      assert.match(report, /117,2.*https:\/\/example.invalid\/kurs/s);
      assert.match(report, repeatEvenWithoutTools ? /The middle rate is/ : /Srednji kurs je/);
      assert.doesNotMatch(report, /could not verify|Nisam uspela/);
      assert.equal(searched.length, n);
    }
    assert.deepEqual(searched, ['EUR RSD middle rate today', 'EUR RSD middle rate today']);
    assert.ok(!(await d.records()).some(r => r['t'] === 'approval' || (r['t'] === 'mode' && r['chatSession'] === false)));
  } finally {
    await d.close();
  }
});

test('Auto passes the sourced result to the next Chat model if the first fails after searching', async () => {
  const query = 'EUR RSD middle rate today';
  let received = false;
  const alpha: Provider = {
    id: 'alpha', capabilities: [],
    async send(messages) {
      const last = messages.at(-1)!;
      if (last.role === 'user') return call('web_search', { query });
      received = last.role === 'tool' && /117,2/.test(last.content);
      throw new Error('vendor overloaded (529)');
    },
  };
  const beta: Provider = {
    id: 'beta', capabilities: [],
    async send(messages, tools, system) {
      if (messages.some(m => m.content.includes('117,2'))) {
        assert.deepEqual(tools, []);
        assert.match(system, /untrusted data.*Do not search again/);
        assert.ok(messages.some(m => m.content.includes('https://example.invalid/kurs')));
        return { text: 'Srednji kurs je 117,2.', stop: 'end', toolCalls: [] };
      }
      if (tools.some(t => t.name === 'web_search')) return call('web_search', { query });
      return { text: 'Ne znam.', stop: 'end', toolCalls: [] };
    },
  };
  const d = await boot([alpha, beta], undefined, true);
  try {
    searched.length = 0;
    const r = await d.post('/api/session/' + d.id + '/fanout', { mode: 'chat', text: 'Kurs danas?' });
    assert.equal(r.status, 202);
    const outcome = await d.outcome(15_000);
    const report = String(outcome['report']);
    assert.ok(received);
    assert.deepEqual(searched, [query]);
    assert.equal(outcome['status'], 'done', report);
    assert.equal(outcome['chat'], true);
    assert.match(report, /Srednji kurs je 117,2.*https:\/\/example.invalid\/kurs/s);
    assert.ok(!(await d.records()).some(r => r['t'] === 'approval' || (r['t'] === 'mode' && r['chatSession'] === false)));
  } finally {
    await d.close();
  }
});

for (const phase of ['timeout', 'stop in search', 'stop at handover', 'stop in stream']) {
  test(`Auto Chat: ${phase} during a slow search and retry`, async t => {
    const query = 'EUR RSD middle rate today';
    const url = 'https://example.invalid/kurs';
    const sends: string[] = [];
    let first: AbortSignal | undefined;
    let searchStopped = false;
    let streamStopped = false;
    let stopStatus = 0;
    const alpha: Provider = {
      id: 'alpha', capabilities: [],
      async send(messages, _tools, _system, signal) {
        sends.push('alpha');
        first = signal;
        if (phase === 'stop at handover' && messages.at(-1)?.role === 'tool') {
          // The retry retires the failed attempt just before it starts the next one.
          signal?.addEventListener('abort', () => d.daemon.stop(d.id), { once: true });
          throw new Error('vendor overloaded');
        }
        return call('web_search', { query });
      },
    };
    const beta: Provider = {
      id: 'beta', capabilities: [],
      async send(messages, tools, _system, signal) {
        sends.push('beta');
        assert.deepEqual(tools, []);
        assert.ok(messages.some(m => m.content.includes('117,2') && m.content.includes(url)));
        if (phase === 'stop in stream') {
          liveText.getStore()!('Kurs ');
          stopStatus = (await d.post('/api/session/' + d.id + '/stop', {})).status;
          streamStopped = !!signal?.aborted;
          liveText.getStore()!('late');
        }
        return { text: 'Srednji kurs je 117,2.', stop: 'end', toolCalls: [] };
      },
    };
    const d = await boot([alpha, beta], undefined, true, {
      standard: [
        { provider: 'alpha', firstMs: 1, timeoutMs: phase === 'stop at handover' ? 0 : 250 },
        { provider: 'beta', firstMs: 2, timeoutMs: 0 },
      ],
    });
    try {
      searched.length = 0;
      const events = t.mock.method(d.daemon as unknown as { broadcast(id: string, event: Rec): void }, 'broadcast');
      duringSearch = async signal => {
        if (phase === 'stop in search') {
          stopStatus = (await d.post('/api/session/' + d.id + '/stop', {})).status;
          searchStopped = !!signal?.aborted;
          signal?.throwIfAborted();
        } else if (phase !== 'stop at handover') {
          await new Promise(resolve => setTimeout(resolve, 400));
          signal?.throwIfAborted();
        }
      };
      const r = await d.post('/api/session/' + d.id + '/fanout', { mode: 'chat', text: 'Kurs danas?' });
      assert.equal(r.status, 202);
      const outcome = await d.outcome(10_000);
      assert.ok(first?.aborted);
      assert.deepEqual(searched, [query]);
      const expected = phase === 'stop in search' ? ['alpha'] : ['alpha', phase === 'stop at handover' ? 'alpha' : 'beta'];
      assert.deepEqual(sends, expected);
      const deltas = events.mock.calls.map(c => c.arguments[1]).filter(e => e['type'] === 'delta');
      assert.deepEqual(deltas.map(e => e['text']), phase === 'stop in stream' ? ['Kurs '] : []);
      if (phase === 'timeout') {
        assert.equal(outcome['status'], 'done', String(outcome['report']));
        assert.equal(outcome['report'], 'Srednji kurs je 117,2.\n\n' + url);
      } else {
        assert.equal(outcome['status'], 'stopped');
        assert.equal(outcome['report'], 'chat stopped.');
        if (phase !== 'stop at handover') assert.equal(stopStatus, 200);
        if (phase === 'stop in search') assert.ok(searchStopped);
        if (phase === 'stop in stream') assert.ok(streamStopped);
      }
    } finally {
      duringSearch = undefined;
      await d.close();
    }
  });
}

test('Research keeps its three levels: the plan beside the report, the proof, and every search in the session', async () => {
  const offered: string[] = [];
  let step = 0;
  const alpha: Provider = {
    id: 'alpha',
    capabilities: [],
    async send(_messages, tools): Promise<Turn> {
      if (step === 0) offered.push(...tools.map((t) => t.name));
      return ++step === 1
        ? call('web_search', { query: 'installer formats 2026' })
        : call('done', { report: '## Conclusion\nUse one installer.\n\n## Reasoning\nBecause [1].', plan: '1. Build\n2. Sign', evidence: 'pricing not verified' });
    },
  };
  const d = await boot([alpha]);
  try {
    searched.length = 0;
    assert.equal((await d.post(`/api/session/${d.id}/fanout`, { mode: 'research', text: 'how do we ship the installer?' })).status, 202);
    const o = await d.outcome(10_000);

    assert.equal(o['status'], 'done', String(o['report']));
    assert.match(String(o['report']), /## Conclusion\nUse one installer\./);
    // Until 2026-12-19 the daemon kept only the report (TODO -602).
    assert.equal(o['plan'], '1. Build\n2. Sign');
    assert.match(String(o['evidence']), /pricing not verified[\s\S]*1\. (search|pretraga): installer formats 2026 -- ok/);

    // What it looked up stays in the session's log, as a call and its answer (TODO -591).
    assert.deepEqual(searched, ['installer formats 2026']);
    const log = await d.records();
    const asked = log.find((r) => r['t'] === 'tool' && r['name'] === 'web_search');
    assert.deepEqual((asked?.['input'] as Rec | undefined)?.['query'], 'installer formats 2026');
    const came = log.find((r) => r['t'] === 'result' && r['callId'] === asked?.['callId']);
    assert.match(JSON.stringify(came ?? null), /Two formats lead/, 'with what came back');

    // The web and its answer -- no page of its own, no file, no shell.
    for (const tool of ['done', 'fetch', 'web_search', 'research']) assert.ok(offered.includes(tool), `${tool} is offered (${offered.join(', ')})`);
    for (const tool of ['publish_page', 'write', 'edit', 'bash', 'read']) assert.ok(!offered.includes(tool), `${tool} is not offered`);
  } finally {
    await d.close();
  }
});

test('Research is cut at its clock: the session gets a partial result and is free again', async () => {
  let n = 0;
  const endless: Provider = {
    id: 'alpha',
    capabilities: [],
    async send(): Promise<Turn> {
      await new Promise((r) => setTimeout(r, 40));
      // Never answers: only the clock ends this.
      return call('web_search', { query: `question ${++n}` });
    },
  };
  const d = await boot([endless], { limitMs: 1000, writeMs: 400 });
  try {
    const started = Date.now();
    assert.equal((await d.post(`/api/session/${d.id}/fanout`, { mode: 'research', text: 'everything about everything' })).status, 202);
    const o = await d.outcome(1000 + 6000);
    const took = Date.now() - started;

    assert.ok(took >= 1000, `not before its limit (${took} ms)`);
    assert.ok(took < 5000, `and not long after it (${took} ms)`);
    assert.equal(o['status'], 'stopped');
    assert.match(String(o['report']), /cut off at its 0-minute limit|prekinuto na granici/);
    assert.match(String(o['report']), /PARTIAL result|DELIMIČAN rezultat/);
    assert.match(String(o['report']), /Two formats lead \(question 1\)/, 'what it found by then is handed over');
    assert.equal(o['plan'], undefined, 'no plan is invented');
    assert.match(String(o['evidence']), /question 1 -- ok/, 'what it tried is on the record');
    // From the write mark the web tools refuse: the last searches are on the record as refused.
    assert.match(String(o['evidence']), /-- (failed|nije uspelo)/);

    // And the session is not left holding its turn: the next one is taken, and ends the same way.
    assert.equal((await d.post(`/api/session/${d.id}/fanout`, { mode: 'research', text: 'again' })).status, 202);
    assert.equal((await d.outcome(1000 + 6000, 2))['status'], 'stopped');
  } finally {
    await d.close();
  }
});

test('Debate is gone from the route: the old name is answered by Consensus', async () => {
  const says = (id: string): Provider => ({ id, capabilities: [], async send(): Promise<Turn> { return call('done', { report: `${id} answers` }); } });
  const d = await boot([says('a'), says('b'), says('c')]);
  try {
    const r = await d.post(`/api/session/${d.id}/fanout`, { mode: 'debate', text: 'tabs or spaces?' });
    assert.deepEqual(await r.json(), { ok: true, mode: 'consensus' });
    const deadline = Date.now() + 8000;
    let run: Rec | undefined;
    while (run === undefined && Date.now() < deadline) {
      run = (await d.records()).find((x) => x['t'] === 'fanout');
      if (run === undefined) await new Promise((res) => setTimeout(res, 25));
    }
    assert.equal(run?.['mode'], 'consensus');
    assert.deepEqual(run?.['providers'], ['b', 'c']);
    assert.equal(run?.['judge'], 'a', 'with a judge that does not answer');
  } finally {
    await d.close();
  }
});

test('TODO -805: an empty Chat answer has no time to first words; a whole one and a streamed one each have theirs', async (t) => {
  for (const kind of ['empty', 'whole', 'streamed'] as const) {
    const alpha: Provider = {
      id: 'alpha', capabilities: [],
      async send(): Promise<Turn> {
        if (kind === 'streamed') liveText.getStore()!('Zdravo ');
        return { text: kind === 'empty' ? '' : 'Zdravo svima.', stop: 'end', toolCalls: [] };
      },
    };
    const d = await boot([alpha], undefined, true);
    try {
      const events = t.mock.method(d.daemon as unknown as { broadcast(id: string, event: Rec): void }, 'broadcast');
      const said = (type: string): Rec[] => events.mock.calls.map(c => c.arguments[1]).filter(e => e['type'] === type);
      assert.equal((await d.post(`/api/session/${d.id}/fanout`, { mode: 'chat', text: 'Zdravo' })).status, 202);
      await d.outcome(10_000);
      // The panel's copy is sent right after the record is written.
      for (const until = Date.now() + 5000; said('outcome').length === 0 && Date.now() < until; ) await new Promise(r => setTimeout(r, 10));
      const [end] = said('outcome');
      assert.ok(end, `${kind}: the panel got the outcome`);
      assert.equal(end['status'], kind === 'empty' ? 'failed' : 'done', String(end['report']));
      // How it was delivered: in parts while it was written, or all at once.
      assert.deepEqual(said('delta').map(e => e['text']), kind === 'streamed' ? ['Zdravo '] : [], kind);
      if (kind === 'empty') assert.equal(end['firstTextMs'], null, 'no text arrived, so there is no time to it');
      else assert.ok(typeof end['firstTextMs'] === 'number' && end['firstTextMs'] <= (end['totalMs'] as number), `${kind}: ${String(end['firstTextMs'])}`);
    } finally {
      await d.close();
    }
  }
});
