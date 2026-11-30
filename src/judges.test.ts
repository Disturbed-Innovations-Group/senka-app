/**
 * The judges: a class is read only from a literal CLASS line, every judge is
 * asked at once on its own clock, a failure is a vote that says why, and the
 * result can only move a class up.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { askJudges, councilClass, highest, judgeContext, judgePrompt, judgeWaitFrom, parseClass, parseVote, JUDGE_IDS, JUDGE_WAIT_MS, NAMER_IDS } from './judges.ts';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';

const run = promisify(execFile);

const judge = (id: string, send: (sys: string, signal?: AbortSignal) => Promise<{ text: string }>) => ({
  provider: {
    id,
    capabilities: [],
    send: async (_m: unknown, _t: unknown, sys: string, signal?: AbortSignal) => ({ ...(await send(sys, signal)), toolCalls: [], stop: 'end' as const }),
  },
  tuning: { model: `${id}-model` },
});

test('a class is read only from a literal CLASS line that agrees with itself', () => {
  assert.equal(parseClass('CLASS: HARD'), 'hard');
  assert.equal(parseClass('**CLASS: frontier**'), 'frontier');
  assert.equal(parseClass('I think this is hard.'), null, 'prose is no vote');
  assert.equal(parseClass('CLASS: <LIGHT|STANDARD|HARD|FRONTIER>'), null, 'the template echoed back is no vote');
  assert.equal(parseClass('CLASS: HARD or FRONTIER'), null);
  assert.equal(parseClass('CLASS: HARD\nCLASS: LIGHT'), null, 'two classes are none');
  assert.equal(parseClass('CLASS: HARD\nCLASS: HARD'), 'hard', 'repeated agreement is fine');
});

test('highest never goes down, and ignores missing votes', () => {
  assert.equal(highest('standard'), 'standard');
  assert.equal(highest('standard', 'light', undefined), 'standard', 'a lower vote cannot lower the class');
  assert.equal(highest('light', 'hard', 'standard'), 'hard');
  assert.equal(highest('hard', 'frontier'), 'frontier');
});

test('the prompt names every class, says length is no signal, carries the context and asks for JSON', () => {
  const p = judgePrompt('fix the login', 'Person: the login page throws 500');
  for (const c of ['LIGHT', 'STANDARD', 'HARD', 'FRONTIER']) assert.match(p, new RegExp(`${c}:`));
  assert.match(p, /fix the login/);
  assert.match(p, /Length is NOT a signal/);
  assert.match(p, /the login page throws 500/);
  assert.match(p, /"klass":"light\|standard\|hard\|frontier"/);
  assert.doesNotMatch(judgePrompt('x'), /Conversation so far/, 'no empty context block');
});

test('a vote is read from one JSON object, or the older CLASS line, never guessed', () => {
  assert.deepEqual(parseVote('{"klass":"standard","risk":"none","reason":"one page"}'), { klass: 'standard', reason: 'one page' });
  assert.deepEqual(parseVote('```json\n{"klass":"HARD","risk":"production"}\n```'), { klass: 'hard', risk: 'production' });
  assert.equal(parseVote('{"klass":"medium"}'), null, 'not a class');
  assert.equal(parseVote('{"klass": standard}'), null, 'broken JSON is no vote');
  assert.deepEqual(parseVote('CLASS: LIGHT'), { klass: 'light' });
  assert.equal(parseVote('probably hard'), null);
});

test('the council of three: majority, else median; one vote alone never below standard', () => {
  assert.equal(councilClass([]), null);
  assert.equal(councilClass(['light']), 'standard');
  assert.equal(councilClass(['hard']), 'hard');
  assert.equal(councilClass(['light', 'light', 'hard']), 'light', 'two agree: majority');
  assert.equal(councilClass(['standard', 'hard', 'standard']), 'standard');
  assert.equal(councilClass(['light', 'standard', 'frontier']), 'standard', 'all differ: the middle');
  assert.equal(councilClass(['light', 'hard']), 'hard', 'two that differ: the higher');
  assert.equal(councilClass(['standard', 'standard']), 'standard');
});

test('the judges see the exchanges before the request, not the request twice', () => {
  const recs = [
    { t: 'user', text: 'sredi Teams stranicu' },
    { t: 'assistant', text: 'evo plana' },
    { t: 'route' },
    { t: 'user', text: 'ok, uradi' },
  ];
  assert.equal(judgeContext(recs, 'ok, uradi'), 'Person: sredi Teams stranicu\nAssistant: evo plana');
  assert.equal(judgeContext([], 'x'), '');
});

test('two judges that agree settle it: the third is cancelled, not waited for', async () => {
  let aborted = false;
  const t0 = Date.now();
  const votes = await askJudges(
    [
      judge('claude', (_s, signal) => new Promise<never>((_, rej) => signal?.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); }))),
      judge('kimi', async () => ({ text: '{"klass":"standard"}' })),
      judge('deepseek', async () => ({ text: '{"klass":"standard"}' })),
    ],
    'task',
    { timeoutMs: 5000, quorum: 2 },
  );
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(aborted, true);
  assert.equal(votes[0]?.skipped, true);
  assert.match(votes[0]?.error ?? '', /two judges agreed/);
  assert.deepEqual(votes.slice(1).map((v) => v.klass), ['standard', 'standard']);
});

test('judges are asked at once: a hung one costs its timeout, not the others\' time', async () => {
  const t0 = Date.now();
  const votes = await askJudges(
    [
      judge('kimi', () => new Promise<never>(() => {})),
      judge('deepseek', async () => ({ text: 'CLASS: HARD' })),
    ],
    'task',
    { timeoutMs: 80 },
  );
  const took = Date.now() - t0;
  assert.ok(took < 1000, `resolved in ${took} ms`);
  assert.equal(votes[0]?.id, 'kimi');
  assert.match(votes[0]?.error ?? '', /no answer within 80 ms/);
  assert.equal(votes[0]?.klass, undefined);
  assert.equal(votes[1]?.klass, 'hard');
  assert.equal(votes[1]?.model, 'deepseek-model');
});

test('a timed-out judge is cancelled, not left running', async () => {
  let aborted = false;
  await askJudges(
    [judge('kimi', (_s, signal) => new Promise<never>(() => { signal?.addEventListener('abort', () => { aborted = true; }); }))],
    'task',
    { timeoutMs: 30 },
  );
  assert.equal(aborted, true);
});

test('a failure is a vote that says why, never a silent absence, and askJudges never rejects', async () => {
  const votes = await askJudges(
    [
      judge('kimi', async () => { throw new Error('HTTP 401 unauthorized'); }),
      judge('deepseek', async () => ({ text: 'probably HARD' })),
    ],
    'task',
    { timeoutMs: 500 },
  );
  assert.equal(votes.length, 2);
  assert.match(votes[0]?.error ?? '', /401/);
  assert.match(votes[1]?.error ?? '', /unreadable reply/);
  assert.ok(votes.every((v) => v.klass === undefined));
});

test('Stop reaches every judge', async () => {
  const outer = new AbortController();
  const seen: string[] = [];
  const pending = askJudges(
    [
      judge('kimi', (_s, signal) => new Promise<never>((_, rej) => signal?.addEventListener('abort', () => { seen.push('kimi'); rej(new Error('aborted')); }))),
      judge('deepseek', (_s, signal) => new Promise<never>((_, rej) => signal?.addEventListener('abort', () => { seen.push('deepseek'); rej(new Error('aborted')); }))),
    ],
    'task',
    { timeoutMs: 5000, signal: outer.signal },
  );
  outer.abort();
  const votes = await pending;
  assert.deepEqual(seen.sort(), ['deepseek', 'kimi']);
  assert.ok(votes.every((v) => v.error === 'stopped'));
});

test('a Stop keeps the vote and the tokens of a judge that already answered', async () => {
  const outer = new AbortController();
  const fast = {
    provider: { id: 'kimi', capabilities: [], send: async () => ({ text: 'CLASS: HARD', toolCalls: [], stop: 'end' as const, usage: { inputTokens: 200, outputTokens: 9 } }) },
    tuning: { model: 'k3' },
  };
  const pending = askJudges(
    [fast, judge('deepseek', (_s, signal) => new Promise<never>((_, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted')))))],
    'task',
    { timeoutMs: 5000, signal: outer.signal },
  );
  await new Promise((r) => setTimeout(r, 30));
  outer.abort();
  const votes = await pending;
  assert.equal(votes[0]?.klass, 'hard', 'the answer that arrived is kept');
  assert.equal(votes[0]?.usage?.inputTokens, 200, 'and its tokens still reach the meter');
  assert.equal(votes[1]?.error, 'stopped');
});

test('no judges means no votes, at once', async () => {
  assert.deepEqual(await askJudges([], 'task'), []);
});

test('a wait that is not a number of ms falls back to the default, never to 0', () => {
  assert.equal(judgeWaitFrom(undefined), JUDGE_WAIT_MS);
  assert.equal(judgeWaitFrom(''), JUDGE_WAIT_MS);
  assert.equal(judgeWaitFrom('abc'), JUDGE_WAIT_MS);
  assert.equal(judgeWaitFrom('-5'), JUDGE_WAIT_MS);
  assert.equal(judgeWaitFrom('3000'), 3000);
  assert.equal(judgeWaitFrom('0'), 0, 'an explicit 0 is an explicit off');
});

// ------------------------------------------------------------ in the daemon

/** Worker and supervisor in one double, told apart by the system prompt. */
function worker() {
  const seen = { gate: 0, work: 0 };
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[], _tools, system): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) {
        if ((messages[0]?.content ?? '').includes('Give the agent its DIRECTION')) {
          seen.gate++;
          return { text: 'VERDICT: PROCEED\nDIRECTION: look first', toolCalls: [], stop: 'end' };
        }
        return { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      }
      seen.work++;
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };
  return { provider, seen };
}

function voter(id: string, reply: string | Error) {
  const calls = { n: 0 };
  const provider: Provider = {
    id,
    capabilities: [],
    async send(): Promise<Turn> {
      calls.n++;
      if (reply instanceof Error) throw reply;
      return { text: reply, toolCalls: [], stop: 'end', usage: { inputTokens: 200, outputTokens: 20 } };
    },
  };
  return { provider, calls };
}

async function routed(text: string, judges: Provider[], prefer?: string, extra: Record<string, unknown> = {}, after?: (base: string) => Promise<void>) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-judge-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-judge-'));
  await run('git', ['init', '-q'], { cwd: work });
  await run('git', ['config', 'user.email', 't@t'], { cwd: work });
  await run('git', ['config', 'user.name', 't'], { cwd: work });
  await writeFile(join(work, 'README.md'), 'x\n');
  await run('git', ['add', 'README.md'], { cwd: work });
  await run('git', ['commit', '-q', '-m', 'init'], { cwd: work });
  const w = worker();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [w.provider], supervisors: [w.provider], judges, judgeWaitMs: 500, system: 't', ...extra });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, { text, ...(prefer !== undefined ? { prefer } : {}) });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, unknown>[] };
    if (after !== undefined) await after(base);
    return { records: snap.records, seen: w.seen };
  } finally {
    await close();
  }
}

test('a judge that says HARD lifts a standard turn, the supervisor is called, and the route is STORED', async () => {
  const kimi = voter('kimi', 'CLASS: HARD');
  const deepseek = voter('deepseek', new Error('HTTP 503'));
  const { records, seen } = await routed('sredi da se kartice ne duplaju', [kimi.provider, deepseek.provider]);
  const route = records.find((r) => r['t'] === 'route') as Record<string, any> | undefined;
  assert.ok(route !== undefined, 'the route is in the session log, so a reload still shows it');
  assert.equal(route['keyword'].klass, 'standard', 'the keywords saw nothing');
  assert.equal(route['klass'], 'hard', 'one judge saying hard is enough');
  assert.equal(route['supervised'], true);
  assert.deepEqual(route['judges'].map((j: any) => [j.id, j.klass ?? null]), [['kimi', 'hard'], ['deepseek', null]]);
  assert.match(route['judges'][1].error, /503/, 'the failed judge says why');
  assert.equal(route['laya'], null, 'Laya was not configured, and that reads as not asked');
  assert.equal(seen.gate, 1, 'the supervisor was asked for direction');
});

test('a real risk in the request is a floor the judges cannot vote under', async () => {
  const kimi = voter('kimi', 'CLASS: LIGHT');
  const deepseek = voter('deepseek', 'CLASS: LIGHT');
  const { records } = await routed('run the migration on production', [kimi.provider, deepseek.provider]);
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['keyword'].klass, 'hard');
  assert.equal(route['klass'], 'hard');
  assert.equal(route['judges'][0].klass, 'light');
  assert.match(route['reason'], /council light, floor hard/);
});

test('a judge that names a real risk keeps the turn at hard', async () => {
  const kimi = voter('kimi', '{"klass":"standard","risk":"production"}');
  const deepseek = voter('deepseek', '{"klass":"standard","risk":"none"}');
  const { records } = await routed('sredi da se kartice ne duplaju', [kimi.provider, deepseek.provider]);
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['klass'], 'hard');
});

test('the judges may lower the keywords: a long dictation of one page is standard (owner, 2026-10-27)', async () => {
  // The Teams settings task: 3307 characters, keywords said frontier on
  // length alone, and Fable ran it at max depth.
  const brief = 'Na Teams stranici u settings-u stavi naziv tima i broj clanova u jedan red, a upitnik ikonicu pored naslova. '.repeat(30);
  const claude = voter('claude', '{"klass":"standard","risk":"none","reason":"preraspored jedne stranice"}');
  const kimi = voter('kimi', '{"klass":"standard","risk":"none"}');
  const deepseek = voter('deepseek', '{"klass":"hard","risk":"none"}');
  const { records, seen } = await routed(brief, [claude.provider, kimi.provider, deepseek.provider]);
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['keyword'].klass, 'standard', 'length is no longer a class');
  assert.equal(route['klass'], 'standard');
  assert.equal(route['supervised'], false);
  assert.equal(seen.gate, 0);
  assert.equal(route['judges'][0].reason, 'preraspored jedne stranice', 'the reason reaches the strip');
});

/** A Laya that says `klass` for every request, with no server behind it. */
const layaSays = (klass: string) => ({ record: async () => {}, decide: async () => ({ answer: { layaKlass: klass }, latencyMs: 3 }) });

test('Laya ALONE does not buy a supervisor: keywords and every judge saying lower outvote her', async () => {
  // Measured 2026-10-09 (session e2504334): three file reads went hard on
  // Laya's word alone, and the supervisor gate held the start for 8.4 s.
  const kimi = voter('kimi', 'CLASS: LIGHT');
  const deepseek = voter('deepseek', 'CLASS: LIGHT');
  const { records, seen } = await routed('sredi da se kartice ne duplaju', [kimi.provider, deepseek.provider], undefined, { layaShadow: layaSays('hard') });
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['keyword'].klass, 'standard');
  assert.equal(route['laya'].klass, 'hard', 'what Laya said is still on the strip');
  assert.equal(route['laya'].outvoted, true);
  assert.equal(route['laya'].raised, false);
  assert.equal(route['klass'], 'light', 'the council decides, and may go under the keywords');
  assert.equal(route['supervised'], false);
  assert.equal(seen.gate, 0, 'no supervisor asked');
  assert.match(route['reason'], /not voting -- the judges decide/);
});

test('one judge answering decides alone, never below standard; Laya does not vote', async () => {
  const kimi = voter('kimi', 'CLASS: LIGHT');
  const deepseek = voter('deepseek', new Error('HTTP 503'));
  const { records, seen } = await routed('sredi da se kartice ne duplaju', [kimi.provider, deepseek.provider], undefined, { layaShadow: layaSays('hard') });
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['klass'], 'standard');
  assert.equal(route['laya'].outvoted, true);
  assert.equal(seen.gate, 0);
});

test('no judge answering: keywords and Laya decide as before', async () => {
  const kimi = voter('kimi', new Error('HTTP 503'));
  const { records } = await routed('sredi da se kartice ne duplaju', [kimi.provider], undefined, { layaShadow: layaSays('hard') });
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['klass'], 'hard');
  assert.match(route['reason'], /no judge answered, keywords decide/);
});

test('Laya keeps her raise when a judge agrees with her', async () => {
  const kimi = voter('kimi', 'CLASS: LIGHT');
  const deepseek = voter('deepseek', 'CLASS: HARD');
  const { records } = await routed('sredi da se kartice ne duplaju', [kimi.provider, deepseek.provider], undefined, { layaShadow: layaSays('hard') });
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['klass'], 'hard');
  assert.equal(route['supervised'], true);
});

test('the header pulse: green on a live /health, red once a REAL request failed though /health is ok', async () => {
  const { createServer } = await import('node:http');
  const health = createServer((_q, s) => void s.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}'));
  await new Promise<void>((r) => health.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(health.address() as { port: number }).port}/health`;
  try {
    const before: unknown[] = [];
    const laya = {
      healthUrl: url,
      record: async () => {},
      decide: async () => ({ answer: { error: 'HTTP 500: model not loaded' }, latencyMs: 4 }),
    };
    await routed('sredi da se kartice ne duplaju', [], undefined, { layaShadow: laya }, async (base) => {
      before.push(((await (await fetch(`${base}/api/status`)).json()) as { laya?: unknown }).laya);
    });
    const pulse = before[0] as { ok: boolean; error?: string };
    assert.equal(pulse.ok, false, '/health alone would have said green');
    assert.match(pulse.error ?? '', /last real request failed: HTTP 500/);
  } finally {
    health.close();
  }
});

test('a request frontier by its keywords is judged too: the council may lower it', async () => {
  const kimi = voter('kimi', 'CLASS: HARD');
  const deepseek = voter('deepseek', 'CLASS: HARD');
  const { records } = await routed('redesign the whole architecture from scratch', [kimi.provider, deepseek.provider]);
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['keyword'].klass, 'frontier');
  assert.equal(kimi.calls.n, 1);
  assert.equal(route['klass'], 'hard');
});

test('a model the person named is still judged: the name picks who works, not how hard the task is', async () => {
  // Owner's call, 2026-09-26. Before this a named model skipped the judges,
  // Laya and the supervisor, so a hard task on a named model ran unsupervised.
  const kimi = voter('kimi', 'CLASS: FRONTIER');
  const { records, seen } = await routed('sredi da se kartice ne duplaju', [kimi.provider], 'claude');
  const route = records.find((r) => r['t'] === 'route') as Record<string, any>;
  assert.equal(route['explicit'], true, 'the strip still says it was their choice');
  assert.equal(route['provider'], 'claude', 'and the named model is the worker');
  assert.equal(kimi.calls.n, 1, 'the judge was asked');
  assert.equal(route['klass'], 'frontier', 'and its vote counts');
  assert.equal(route['supervised'], true);
  assert.equal(seen.gate, 1, 'so the supervisor gave its direction');
});

test('three judges -- Claude on the subscription, Kimi, DeepSeek -- and Kimi never names (owner, 2026-10-27)', () => {
  assert.deepEqual([...JUDGE_IDS], ['claude', 'kimi', 'deepseek']);
  assert.equal(NAMER_IDS.includes('kimi'), false, 'naming spent its weekly quota (2026-10-25)');
});
