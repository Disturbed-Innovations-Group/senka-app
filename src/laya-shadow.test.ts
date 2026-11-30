/**
 * Laya shadow mode: what it writes, what it refuses to write, and -- the part
 * that matters most -- that nothing it does can reach a turn.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LayaShadow, SCHEMA, CHECKPOINT, parseAnswer, type ShadowInput, type ShadowRecord, type Shadow } from './laya-shadow.ts';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const INPUT: ShadowInput = {
  sessionId: 's-1',
  text: 'migrate the billing schema on production',
  source: 'auto',
  keywordKlass: 'hard',
  provider: 'claude',
};

/** A shadow whose lines land in an array, with a controllable clock. */
function harness(fetchFn: typeof fetch, extra: { failureGapMs?: number; timeoutMs?: number; endpoint?: string } = {}) {
  const lines: ShadowRecord[] = [];
  let clock = 1_000_000;
  const shadow = new LayaShadow({
    file: 'unused',
    fetch: fetchFn,
    now: () => clock,
    write: async (line) => {
      lines.push(JSON.parse(line) as ShadowRecord);
    },
    ...extra,
  });
  return { shadow, lines, tick: (ms: number) => (clock += ms) };
}

const reply = (status: number, body: unknown): typeof fetch =>
  (async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as typeof fetch;

const GOOD = {
  answers: { klass: { type: 'choice', choice: 'hard', probabilities: { light: 0.08, standard: 0.32, hard: 0.5, frontier: 0.1 }, confidence: 0.17 } },
  routing: { model: 'english', repo: 'C:\\Users\\x\\.claude\\laya\\senka-klass' },
};

test('an answer from stock laya-serve is no opinion: the wrong checkpoint is an error, said by name', async () => {
  // Measured 2026-10-03: stock laya-serve answers `typed-decisions` with the hub
  // checkpoint and the same routing.model; only routing.repo tells them apart.
  const stock = { ...GOOD, routing: { model: 'typed-decisions', repo: 'convaiinnovations/laya/typed-decisions' } };
  const { shadow } = harness(reply(200, stock));
  const { answer } = await shadow.decide!('fix the typo');
  assert.ok('error' in answer && /wrong checkpoint: convaiinnovations\/laya\/typed-decisions/.test(answer.error));
  const { shadow: bare } = harness(reply(200, { answers: GOOD.answers, routing: { model: 'typed-decisions' } }));
  const none = await bare.decide!('fix the typo');
  assert.ok('error' in none.answer && /no routing\.repo/.test(none.answer.error), 'an answer that cannot say where it came from is not trusted either');
  // A local hub cache path (models--convaiinnovations--laya) is NOT the hub id.
  const { shadow: cached } = harness(reply(200, { ...GOOD, routing: { model: 'x', repo: 'C:\\Users\\x\\.cache\\huggingface\\hub\\models--convaiinnovations--laya\\snapshots\\a\\senka' } }));
  assert.ok(!('error' in (await cached.decide!('x')).answer));
});

test('every request names the fine-tuned checkpoint, never letting the router pick a stock one', async () => {
  let sent: { model?: unknown } | undefined;
  const capture = (async (_url: unknown, init?: { body?: unknown }) => {
    sent = JSON.parse(String(init?.body)) as { model?: unknown };
    return new Response(JSON.stringify(GOOD), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const { shadow } = harness(capture);
  await shadow.decide!('fix the typo');
  assert.equal(sent?.model, CHECKPOINT);
  assert.equal(CHECKPOINT, 'typed-decisions', 'the name laya_serve_senka.py registers the checkpoint under');
});

test('an answer is written with the keyword class beside it, and without the words', async () => {
  const { shadow, lines } = harness(reply(200, GOOD));
  await shadow.record(INPUT);

  assert.equal(lines.length, 1);
  const r = lines[0]!;
  assert.equal(r.schema, SCHEMA, 'every record says which question and order it answered');
  assert.equal(r.layaKlass, 'hard');
  assert.deepEqual(r.layaP, { light: 0.08, standard: 0.32, hard: 0.5, frontier: 0.1 });
  assert.equal(r.layaConfidence, 0.17);
  assert.equal(r.checkpoint, 'english');
  assert.equal(r.keywordKlass, 'hard');
  assert.equal(r.provider, 'claude');
  assert.equal(r.source, 'auto');
  assert.equal(r.textLen, INPUT.text.length);
  assert.match(r.textHash, /^[0-9a-f]{12}$/);
  assert.equal(r.error, undefined);
  assert.ok(!JSON.stringify(r).includes('billing'), 'the request text never reaches the log');
});

test('a server that is not running is a record that says so', async () => {
  const refused = (async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  }) as typeof fetch;
  const { shadow, lines } = harness(refused);
  await shadow.record(INPUT);

  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.error, 'unavailable: ECONNREFUSED');
  assert.equal(lines[0]!.layaKlass, undefined);
});

test('a server that hangs is cut off at the timeout, for real', async () => {
  // A real socket that accepts and never answers: the AbortSignal path is
  // exercised end to end rather than simulated.
  const server = createServer(() => {});
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  try {
    const { shadow, lines } = harness(fetch, { timeoutMs: 150, endpoint: `http://127.0.0.1:${port}/v1/systemone` });
    const t0 = Date.now();
    await shadow.record(INPUT);
    assert.ok(Date.now() - t0 < 2000, 'returned promptly after the timeout');
    assert.equal(lines[0]!.error, 'timeout after 150 ms');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('an HTTP error and a malformed answer are errors, never half-filled records', async () => {
  const a = harness(reply(400, { detail: 'bad questions' }));
  await a.shadow.record(INPUT);
  assert.match(a.lines[0]!.error ?? '', /^HTTP 400/);

  const b = harness(reply(200, { answers: { klass: { choice: 'hard', probabilities: { light: 0.1, hard: 0.9 }, confidence: 0.2 } } }));
  await b.shadow.record(INPUT);
  assert.equal(b.lines[0]!.error, 'probability for "standard" missing or not a number');
  assert.equal(b.lines[0]!.layaP, undefined);
});

test('parseAnswer refuses a class that was not offered', () => {
  const r = parseAnswer({ answers: { klass: { choice: 'fast', probabilities: {}, confidence: 0.5 } } });
  assert.deepEqual(r, { error: 'unexpected choice "fast"' });
});

test('failures are throttled, and the ones skipped are counted on the next record', async () => {
  const down = (async () => {
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const { shadow, lines, tick } = harness(down, { failureGapMs: 60_000 });

  await shadow.record(INPUT);
  tick(1_000);
  await shadow.record(INPUT);
  tick(1_000);
  await shadow.record(INPUT);
  assert.equal(lines.length, 1, 'three failures inside the gap write one line');

  tick(60_000);
  await shadow.record(INPUT);
  assert.equal(lines.length, 2);
  assert.equal(lines[1]!.suppressed, 2, 'the two skipped calls are not lost silently');
});

test('a recovery reports the outage it ended, and the next outage is news again', async () => {
  let up = false;
  const flaky = (async (...a: Parameters<typeof fetch>) => {
    if (up) return reply(200, GOOD)(...a);
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  }) as typeof fetch;
  const { shadow, lines, tick } = harness(flaky, { failureGapMs: 60_000 });

  await shadow.record(INPUT); // written
  tick(1_000);
  await shadow.record(INPUT); // suppressed
  tick(1_000);
  up = true;
  await shadow.record(INPUT); // success carries the 1 skipped
  assert.equal(lines[1]!.layaKlass, 'hard');
  assert.equal(lines[1]!.suppressed, 1, 'the skipped call is reported when the outage ends, not days later');

  up = false;
  tick(1_000);
  await shadow.record(INPUT);
  assert.equal(lines.length, 3, 'a new outage inside the old gap is written at once');
  assert.equal(lines[2]!.suppressed, undefined);
});

test('a different kind of failure is not hidden behind a steady one', async () => {
  let n = 0;
  const mixed = (async (...a: Parameters<typeof fetch>) => {
    if (n++ === 0) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    return reply(200, { answers: { klass: { choice: 'fast' } } })(...a);
  }) as typeof fetch;
  const { shadow, lines, tick } = harness(mixed, { failureGapMs: 60_000 });
  await shadow.record(INPUT);
  tick(1_000);
  await shadow.record(INPUT);
  assert.deepEqual(lines.map((l) => l.error), ['unavailable: ECONNREFUSED', 'unexpected choice "fast"']);
});

test('lines the disk refused are counted on the next line that is written', async () => {
  let fail = 2;
  const lines: ShadowRecord[] = [];
  const shadow = new LayaShadow({
    file: 'unused',
    fetch: reply(200, GOOD),
    write: async (line) => {
      if (fail-- > 0) throw new Error('ENOSPC');
      lines.push(JSON.parse(line) as ShadowRecord);
    },
  });
  await shadow.record(INPUT);
  await shadow.record(INPUT);
  await shadow.record(INPUT);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.lostBefore, 2, 'the gap is visible in the file itself');
});

test('a disk that refuses the write does not reach the caller', async () => {
  const shadow = new LayaShadow({
    file: 'unused',
    fetch: reply(200, GOOD),
    write: async () => {
      throw new Error('EACCES');
    },
  });
  await assert.doesNotReject(shadow.record(INPUT));
  await assert.doesNotReject(shadow.record(INPUT));
});

test('a fetch that throws synchronously still resolves', async () => {
  const shadow = new LayaShadow({
    file: 'unused',
    fetch: (() => {
      throw new Error('boom');
    }) as unknown as typeof fetch,
    write: async () => {},
  });
  await assert.doesNotReject(shadow.record(INPUT));
});

test('overlapping records are both written whole, into a folder that did not exist', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'laya-shadow-'));
  const file = join(dir, 'nested', 'laya-shadow.jsonl');
  let n = 0;
  // Answers resolve in REVERSE order of the calls. Lines land in the order the
  // answers do (each carries its own ts); what must hold is that neither is
  // lost or interleaved while the two writes overlap.
  const slowFirst = (async () => {
    const mine = n++;
    await new Promise((r) => setTimeout(r, mine === 0 ? 60 : 0));
    return new Response(JSON.stringify(GOOD), { status: 200 });
  }) as typeof fetch;
  const shadow = new LayaShadow({ file, fetch: slowFirst });
  await Promise.all([
    shadow.record({ ...INPUT, sessionId: 'first' }),
    shadow.record({ ...INPUT, sessionId: 'second' }),
  ]);
  const ids = (await readFile(file, 'utf8')).trim().split('\n').map((l) => (JSON.parse(l) as ShadowRecord).sessionId);
  assert.deepEqual(ids.sort(), ['first', 'second'], 'both written, nothing lost to the queue');
});

// ------------------------------------------------------------ through the daemon

function scripted(id: string, turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return turns[i++] ?? { text: 'nothing further', toolCalls: [], stop: 'end' };
    },
  };
}
const done = (report: string): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name: 'done', input: { report } }],
  stop: 'tools',
});

/** The session records of the last turnWith(), for tests that read what the daemon wrote. */
let lastRecords: { t: string; [k: string]: unknown }[] = [];

async function turnWith(shadow: Shadow, body: Record<string, unknown>): Promise<string | undefined> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-laya-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-laya-work-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [scripted('alpha', [done('finished')])],
    system: 't',
    layaShadow: shadow,
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, body);
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: { t: string; status?: string }[] };
    lastRecords = snap.records;
    return snap.records.find((r) => r.t === 'outcome')?.status;
  } finally {
    await close();
  }
}

test('the daemon tells the shadow about every turn, auto and explicit', async () => {
  const seen: ShadowInput[] = [];
  const spy: Shadow = { record: async (i) => void seen.push(i) };

  assert.equal(await turnWith(spy, { text: 'list the files in src' }), 'done');
  assert.equal(await turnWith(spy, { text: 'list the files in src', prefer: 'alpha' }), 'done');

  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.source, 'auto');
  assert.equal(seen[0]!.keywordKlass, 'light');
  assert.equal(seen[1]!.source, 'explicit');
  assert.equal(seen[1]!.keywordKlass, 'light', 'classified on the explicit path too, so the two compare');
  assert.equal(seen[1]!.provider, 'alpha');
});

test('a shadow that throws or rejects does not touch the turn', async () => {
  const throwing: Shadow = {
    record: () => {
      throw new Error('sync boom');
    },
  };
  const rejecting: Shadow = { record: async () => Promise.reject(new Error('async boom')) };
  const hanging: Shadow = { record: () => new Promise<void>(() => {}) };

  assert.equal(await turnWith(throwing, { text: 'fix the typo' }), 'done');
  assert.equal(await turnWith(rejecting, { text: 'fix the typo' }), 'done');
  assert.equal(await turnWith(hanging, { text: 'fix the typo' }), 'done', 'never awaited: a shadow that never answers changes nothing');
});

test('Laya routes: it raises the turn, its frontier is capped at hard, and the log shows it', async () => {
  const seen: { input: ShadowInput; answered: unknown }[] = [];
  const laya: Shadow = {
    decide: async () => ({ answer: { layaKlass: 'frontier', layaP: { light: 0.05, frontier: 0.9 }, layaConfidence: 0.8 }, latencyMs: 5 }),
    record: async (input, answered) => void seen.push({ input, answered }),
  };
  assert.equal(await turnWith(laya, { text: 'list the files in src' }), 'done');
  // Wait for the unawaited log write.
  for (let i = 0; i < 50 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen[0]?.input.keywordKlass, 'light');
  assert.equal(seen[0]?.input.finalKlass, 'hard', 'raised, but its frontier never buys the strongest model');
  assert.equal(seen[0]?.input.raised, true);
  assert.equal(seen[0]?.input.lowered, false);
  assert.ok(seen[0]?.answered, 'the log reuses the answer that routed the turn, it does not ask again');
});

test('Laya routes DOWN below hard: a keyword-standard turn it calls light runs light', async () => {
  const seen: ShadowInput[] = [];
  const laya: Shadow = {
    decide: async () => ({ answer: { layaKlass: 'light', layaP: { light: 0.95, standard: 0.03 }, layaConfidence: 0.9 }, latencyMs: 5 }),
    record: async (i) => void seen.push(i),
  };
  assert.equal(await turnWith(laya, { text: 'fix the typo' }), 'done');
  for (let i = 0; i < 50 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen[0]?.keywordKlass, 'standard');
  assert.equal(seen[0]?.finalKlass, 'light');
  assert.equal(seen[0]?.lowered, true);
});

test('Laya never lowers a turn the keywords call hard', async () => {
  const seen: ShadowInput[] = [];
  const laya: Shadow = {
    decide: async () => ({ answer: { layaKlass: 'light', layaP: { light: 0.99 }, layaConfidence: 0.95 }, latencyMs: 5 }),
    record: async (i) => void seen.push(i),
  };
  assert.equal(await turnWith(laya, { text: 'run the billing migration on production' }), 'done');
  for (let i = 0; i < 50 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(seen[0]?.keywordKlass, 'hard');
  assert.equal(seen[0]?.finalKlass, 'hard');
  assert.equal(seen[0]?.lowered, false);
});

test('Laya that never answers delays the turn by the wait at most, and routes nothing', async () => {
  const seen: ShadowInput[] = [];
  const stuck: Shadow = {
    decide: () => new Promise(() => {}),
    record: async (i) => void seen.push(i),
  };
  // Proven by what happened, not by the clock: a fixed 8 s measured the
  // machine (under load the turn alone took longer, 2026-10-06), and even a
  // control turn in the same run swung 4.5 s -> 13.5 s. A Laya waited for
  // without a bound never answers, so the turn finishing at all is the bound
  // working -- and the route line must say the wait ran out, not that Laya routed.
  assert.equal(await turnWith(stuck, { text: 'list the files in src' }), 'done');
  const route = lastRecords.find((r) => r.t === 'route') as { laya?: { error?: string; klass?: string } } | undefined;
  assert.match(String(route?.laya?.error), /no answer within \d+ ms/, 'bounded by the routing wait, not by Laya');
  assert.equal(route?.laya?.klass, undefined, 'and Laya routed nothing');
});

test('a decide that rejects or throws is no opinion, never a failed turn', async () => {
  const rejecting: Shadow = { decide: () => Promise.reject(new Error('boom')), record: async () => {} };
  const throwing: Shadow = {
    decide: () => {
      throw new Error('sync boom');
    },
    record: async () => {},
  };
  assert.equal(await turnWith(rejecting, { text: 'list the files in src' }), 'done');
  assert.equal(await turnWith(throwing, { text: 'list the files in src' }), 'done');
});

test('an answer that arrives after the wait is logged as late', async () => {
  const seen: ShadowInput[] = [];
  const slow: Shadow = {
    decide: () =>
      new Promise((r) =>
        setTimeout(() => r({ answer: { layaKlass: 'hard', layaP: { light: 0, standard: 0, hard: 1, frontier: 0 }, layaConfidence: 1 }, latencyMs: 2600 }), 2600),
      ),
    record: async (i) => void seen.push(i),
  };
  assert.equal(await turnWith(slow, { text: 'list the files in src' }), 'done');
  for (let i = 0; i < 200 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen[0]?.missedWait, true);
  assert.equal(seen[0]?.finalKlass, 'light', 'routed on keywords, Laya was too late to move it');
});

test('an explicit model choice still asks Laya, and Laya can still raise its class', async () => {
  // Owner's call, 2026-09-26: naming a model picks WHO works, not how demanding
  // the task is. Before this an explicit turn never asked Laya.
  let asked = 0;
  const seen: ShadowInput[] = [];
  const laya: Shadow = {
    decide: async () => {
      asked++;
      return { answer: { layaKlass: 'frontier', layaP: { light: 0.05, frontier: 0.9 }, layaConfidence: 0.8 }, latencyMs: 5 };
    },
    record: async (i) => void seen.push(i),
  };
  assert.equal(await turnWith(laya, { text: 'list the files in src', prefer: 'alpha' }), 'done');
  for (let i = 0; i < 50 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(asked, 1, 'asked once, for routing; the log reuses that answer');
  assert.equal(seen[0]?.source, 'explicit');
  assert.equal(seen[0]?.provider, 'alpha', 'the named model stays the worker');
  assert.equal(seen[0]?.finalKlass, 'hard', 'and Laya moved the class, as on an auto turn (frontier capped at hard)');
});

test('a request over the server limit is cut before sending, never answered with 413', async () => {
  let sent: { state?: { request?: string } } | undefined;
  const capture = (async (_url: unknown, init?: { body?: unknown }) => {
    sent = JSON.parse(String(init?.body)) as { state?: { request?: string } };
    return new Response(JSON.stringify(GOOD), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const { shadow } = harness(capture);
  await shadow.decide!('x'.repeat(125_000));
  assert.equal(sent?.state?.request?.length, 48_000);
});
