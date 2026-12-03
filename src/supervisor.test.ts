/**
 * The supervisor: direction before hard work, review after it, fix rounds on a
 * failed review, a person told after the last one -- and never a pass without
 * a literal verdict.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { clipReport, displayFix, parseVerdict, gatePrompt, reviewPrompt, fixTask, ask, MAX_FIX_ROUNDS, GATE_VERDICTS, REVIEW_VERDICTS } from './supervisor.ts';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';

const run = promisify(execFile);

test('a verdict is read only from a literal VERDICT line', () => {
  assert.deepEqual(parseVerdict('VERDICT: PASS', REVIEW_VERDICTS), { verdict: 'PASS', body: '' });
  assert.equal(parseVerdict('**VERDICT: FIX**\n1. add a test', REVIEW_VERDICTS)?.verdict, 'FIX');
  assert.equal(parseVerdict('VERDICT: FIX\n1. add a test', REVIEW_VERDICTS)?.body, '1. add a test');
  assert.equal(parseVerdict('Looks good, I would pass this.', REVIEW_VERDICTS), null, 'prose is never a pass');
  assert.equal(parseVerdict('The verdict is pass', REVIEW_VERDICTS), null);
});

test('the prompt\'s own template echoed back is not a verdict', () => {
  const echoed = 'VERDICT: PASS   -- when the report and the evidence show the task is done and proven\nVERDICT: FIX    -- otherwise';
  assert.equal(parseVerdict(echoed, REVIEW_VERDICTS), null);
  assert.equal(parseVerdict('VERDICT: PASS/FIX', REVIEW_VERDICTS), null);
});

test('a verdict the stage does not use is no verdict, and two verdicts are none', () => {
  assert.equal(parseVerdict('VERDICT: PROCEED', REVIEW_VERDICTS), null, 'PROCEED at review is not a pass');
  assert.equal(parseVerdict('VERDICT: PASS', GATE_VERDICTS), null);
  assert.equal(parseVerdict('VERDICT: PASS\nbut also\nVERDICT: FIX', REVIEW_VERDICTS), null);
  assert.equal(parseVerdict('VERDICT: FIX\n1. x\nVERDICT: FIX', REVIEW_VERDICTS)?.verdict, 'FIX', 'repeated agreement is fine');
});

test('a hung or empty supervisor moves to the next one, and the answer says who failed', async () => {
  const hung = { provider: { id: 'claude', capabilities: [], send: () => new Promise<never>(() => {}) }, tuning: { model: 'x' } };
  const empty = { provider: { id: 'gpt', capabilities: [], send: async () => ({ text: '  ', toolCalls: [], stop: 'end' as const }) }, tuning: { model: 'y' } };
  const good = { provider: { id: 'gemini', capabilities: [], send: async () => ({ text: 'VERDICT: PASS', toolCalls: [], stop: 'end' as const }) }, tuning: { model: 'z' } };
  const r = await ask([hung, empty, good], 'p', REVIEW_VERDICTS, 50);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.asked.provider, 'gemini');
    assert.match(r.asked.fellThrough ?? '', /claude: timed out/);
    assert.match(r.asked.fellThrough ?? '', /gpt: empty reply/);
  }
});

test('the prompts carry what the supervisor needs, and nothing it cannot use', () => {
  const g = gatePrompt({ task: 'fix the auth check', klass: 'hard', workDir: '/w' });
  assert.match(g, /VERDICT: PROCEED/);
  assert.match(g, /fix the auth check/);
  const r = reviewPrompt({ task: 't', klass: 'frontier', direction: 'look at auth.ts', report: 'did it', files: ['a.ts'], added: 3, removed: 1, proof: 'pass', round: 1 });
  assert.match(r, /a\.ts/);
  assert.match(r, /\+3 -1/);
  assert.match(r, /look at auth\.ts/);
  assert.match(r, /tests\/typecheck passed/);
  assert.match(fixTask('1. x', 2), new RegExp(`round 2 of ${MAX_FIX_ROUNDS}`));
});

/**
 * One double plays both parts, told apart by the system prompt the daemon sends:
 * the supervisor's starts "You are the supervisor".
 */
function actor(reviews: readonly string[], id = 'claude') {
  const seen = { gate: 0, review: 0, work: 0, directions: 0 };
  let reviewIdx = 0;
  let file = 0;
  const provider: Provider = {
    id,
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages: readonly Message[], _tools, system): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) {
        const prompt = messages[0]?.content ?? '';
        if (prompt.includes('Give the agent its DIRECTION')) {
          seen.gate++;
          return { text: 'VERDICT: PROCEED\nDIRECTION: start with src/a.ts\nRISKS: auth\nPROOF: a test', toolCalls: [], stop: 'end' };
        }
        seen.review++;
        return { text: reviews[reviewIdx++] ?? 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      }
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        return { text: '', toolCalls: [{ id: `d${seen.work}`, name: 'done', input: { report: 'changed it' } }], stop: 'tools' };
      }
      // Counted once per round, at the round's first call.
      if (system.includes('SUPERVISOR DIRECTION')) seen.directions++;
      seen.work++;
      file++;
      return { text: '', toolCalls: [{ id: `w${file}`, name: 'write', input: { path: `src/out${file}.ts`, content: `export const v = ${file};\n` } }], stop: 'tools' };
    },
  };
  return { provider, seen };
}

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-sup-'));
  await run('git', ['init', '-q'], { cwd: dir });
  await run('git', ['config', 'user.email', 't@t'], { cwd: dir });
  await run('git', ['config', 'user.name', 't'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), 'x\n');
  await run('git', ['add', 'README.md'], { cwd: dir });
  await run('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

async function turn(provider: Provider, text: string, namers?: readonly Provider[]) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sup-state-'));
  const work = await repo();
  // The same double supervises, told apart by the system prompt it receives.
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], supervisors: [provider], system: 't', ...(namers !== undefined ? { namers } : {}) });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, { text });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as {
      records: { t: string; status?: string; by?: string; text?: string; report?: string; brief?: Record<string, string> }[];
    };
    // The fixture repo has nowhere to merge, and auto-merge says so once after
    // the turn (the worker's file is untracked, which no longer holds it).
    // A note about merging, not a turn: not what these tests read.
    return snap.records.filter((r) => r.status !== 'auto-merge-skipped');
  } finally {
    await close();
  }
}

test('a hard turn gets direction, a FIX sends it back once, and PASS ends it', async () => {
  const a = actor(['VERDICT: FIX\n1. add a test for the auth check', 'VERDICT: PASS']);
  const records = await turn(a.provider, 'fix the auth check in src/a.ts');
  assert.equal(a.seen.gate, 1, 'one gate, before the work');
  assert.equal(a.seen.review, 2, 'reviewed after the work and after the fix round');
  assert.equal(a.seen.work, 2, 'the original turn plus one fix round');
  assert.equal(a.seen.directions, 2, 'the direction reaches the worker in both rounds');
  const fix = records.filter((r) => r.t === 'user' && r.by === 'supervisor');
  assert.equal(fix.length, 1, 'the fix instructions are in the transcript, from "supervisor"');
  assert.match(fix[0]?.text ?? '', /add a test for the auth check/);
  assert.equal(records.filter((r) => r.t === 'outcome').at(-1)?.status, 'done');
});

test('after the last fix round the person is told, and the session wants attention', async () => {
  const a = actor(['VERDICT: FIX\n1. a', 'VERDICT: FIX\n1. b', 'VERDICT: FIX\n1. d', 'VERDICT: FIX\n1. never read: the cap is hard']);
  const records = await turn(a.provider, 'fix the auth check in src/a.ts');
  assert.equal(a.seen.work, 1 + MAX_FIX_ROUNDS);
  assert.equal(a.seen.review, 1 + MAX_FIX_ROUNDS, 'a hard cap: no review, no round after the last one');
  const last = records.filter((r) => r.t === 'outcome').at(-1);
  assert.equal(last?.status, 'rejected');
  assert.match(last?.report ?? '', /1\. d/);
  assert.doesNotMatch(last?.report ?? '', /never read/);
  // No model to write the brief (an injected daemon has no namers): the
  // five lines are still there, built from the reviewer's own last item.
  assert.equal(last?.brief?.['source'], 'fallback');
  assert.equal(last?.brief?.['problem'], 'Main objection: d.', 'English: the owner of an install reads English by default');
  assert.match(last?.brief?.['question'] ?? '', /accept the work/);
});

test('the rejection carries a five-line brief written from the reviewer\'s items (reject-brief.ts)', async () => {
  const a = actor(['VERDICT: FIX\n1. a', 'VERDICT: FIX\n1. b', 'VERDICT: FIX\n1. src/a.ts nema test za auth proveru']);
  const asked: string[] = [];
  const briefer: Provider = {
    id: 'kimi',
    capabilities: [],
    async send(messages: readonly Message[]): Promise<Turn> {
      const prompt = String(messages[0]?.content ?? '');
      // The same roster names sessions; that ask is not this test's.
      if (prompt.includes('TITLE: <name>')) return { text: 'TITLE: Auth provera', toolCalls: [], stop: 'end' };
      asked.push(prompt);
      return {
        text: [
          'DONE: Radnik je izmenio proveru prijave.',
          'PROBLEM: Za proveru prijave u src/a.ts i dalje ne postoji test.',
          'WHY: Recenzent ne prihvata rad bez testa koji dokazuje da provera radi.',
          'PROPOSAL: Predlažem da se uradi samo ono što recenzent traži i doda taj jedan test.',
          'QUESTION: Da li da dodam test ili prihvatate rad kakav jeste?',
        ].join('\n'),
        toolCalls: [],
        stop: 'end',
      };
    },
  };
  const records = await turn(a.provider, 'fix the auth check in src/a.ts', [briefer]);
  const last = records.filter((r) => r.t === 'outcome').at(-1);
  assert.equal(last?.status, 'rejected');
  assert.equal(asked.length, 1, 'asked once, at the end of the chain');
  assert.match(asked[0] ?? '', /src\/a\.ts nema test za auth proveru/, 'the brief is made from the real items');
  assert.match(asked[0] ?? '', /fix the auth check in src\/a\.ts/, "and from the owner's task");
  assert.equal(last?.brief?.['source'], 'model');
  assert.equal(last?.brief?.['problem'], 'Za proveru prijave u src/a.ts i dalje ne postoji test.');
  assert.match(last?.report ?? '', /What is left:/, 'the raw report the buttons read is unchanged');
});

test('a review nobody can read is neither a pass nor the worker\'s fault', async () => {
  // Unparseable is the SUPERVISOR's failure: recorded as NOT reviewed, the work
  // stays done, and no fix round is billed to the worker for it.
  const a = actor(['Looks fine to me.']);
  const records = await turn(a.provider, 'fix the auth check in src/a.ts');
  assert.equal(a.seen.work, 1, 'no fix round');
  assert.equal(records.filter((r) => r.t === 'outcome').at(-1)?.status, 'done');
  assert.ok(
    records.some((r) => r.t === 'supervisor' && (r as { verdict?: string }).verdict === 'UNAVAILABLE' && /unparseable/.test((r as { text?: string }).text ?? '')),
    'said, not silently accepted',
  );
});

test('an unparseable or item-less reply moves to the next supervisor', async () => {
  const mk = (id: string, text: string) => ({
    provider: { id, capabilities: [], send: async () => ({ text, toolCalls: [], stop: 'end' as const }) },
    tuning: { model: id },
  });
  const r = await ask([mk('a', 'I think it is fine'), mk('b', 'VERDICT: FIX'), mk('c', 'VERDICT: FIX\n1. add a test')], 'p', REVIEW_VERDICTS);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.asked.provider, 'c');
    assert.match(r.asked.fellThrough ?? '', /a: unparseable/);
    assert.match(r.asked.fellThrough ?? '', /b: FIX with no items/);
  }
});

test('a fix round that grows no file is still reviewed, so the last FIX cannot end as a pass', async () => {
  // Round 1 edits the SAME file to the same length: nothing grows.
  const seen = { review: 0, work: 0 };
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages, _t, system): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) {
        const prompt = messages[0]?.content ?? '';
        if (prompt.includes('Give the agent its DIRECTION')) return { text: 'VERDICT: PROCEED\nDIRECTION: x', toolCalls: [], stop: 'end' };
        seen.review++;
        return { text: seen.review === 1 ? 'VERDICT: FIX\n1. rename v to w' : 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      }
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') return { text: '', toolCalls: [{ id: `d${seen.work}`, name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      seen.work++;
      const content = seen.work === 1 ? 'export const v = 1;\n' : 'export const w = 1;\n';
      return { text: '', toolCalls: [{ id: `w${seen.work}`, name: 'write', input: { path: 'src/same.ts', content } }], stop: 'tools' };
    },
  };
  const records = await turn(provider, 'fix the auth check in src/a.ts');
  assert.equal(seen.review, 2, 'the fix round was reviewed even though no file grew');
  assert.ok(records.some((r) => r.t === 'supervisor' && (r as { verdict?: string }).verdict === 'PASS'));
  // Every review names who did the work, not only who judged it.
  const reviews = records.filter((r) => r.t === 'supervisor' && (r as { stage?: string }).stage === 'review');
  assert.ok(reviews.length > 0);
  for (const r of reviews) assert.equal((r as { worker?: string }).worker, 'claude', 'a review line names its worker');
});

test('a worker double is never drafted as a supervisor', async () => {
  // Measured 2026-09-24: before this, a scripted worker's next answer was
  // consumed by the gate, and plan-daemon.test.ts lost a plan update.
  let calls = 0;
  const worker: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write'],
    async send(): Promise<Turn> {
      calls++;
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
    },
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sup-state-'));
  const work = await repo();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [worker], system: 't' });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'fix the auth check' });
    assert.equal(calls, 1, 'only the worker call -- no gate, no review on the worker double');
  } finally {
    await close();
  }
});

test('a standard turn is never supervised', async () => {
  const a = actor([]);
  await turn(a.provider, 'rename the button label');
  assert.equal(a.seen.gate, 0);
  assert.equal(a.seen.review, 0);
});

test('an unreachable supervisor never blocks the work, and says it did not review', async () => {
  let calls = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(messages, _t, system): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) {
        const { ProviderFailure } = await import('./providers.ts');
        throw new ProviderFailure({ kind: 'transient', status: 503 }, 'down');
      }
      calls++;
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'src/x.ts', content: 'x\n' } }], stop: 'tools' };
    },
  };
  const records = await turn(provider, 'fix the auth check in src/a.ts');
  assert.equal(records.filter((r) => r.t === 'outcome').at(-1)?.status, 'done', 'the work stands');
  assert.ok(
    records.some((r) => r.t === 'supervisor' && /NOT reviewed/.test((r as { text?: string }).text ?? '')),
    'and the transcript -- not only the live panel -- says nobody reviewed it',
  );
  assert.ok(calls >= 2);
});

test('a named model is supervised by its class, and its fix round stays on the model the person named', async () => {
  // Owner's call, 2026-09-26: naming a model picks WHO works -- never whether
  // a hard task gets its supervisor. Before this a named model skipped the
  // gate and the review outright, and a fix round fell back to the first vendor.
  const kimi = actor([], 'kimi');
  const sup = actor(['VERDICT: FIX\n1. add a test for the auth check', 'VERDICT: PASS']);
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sup-state-'));
  const work = await repo();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [sup.provider, kimi.provider], supervisors: [sup.provider], system: 't' });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'fix the auth check in src/a.ts', prefer: 'kimi' });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
    const routes = snap.records.filter((r) => r['t'] === 'route');
    assert.equal(routes[0]?.['klass'], 'hard', 'classified although the person named the model');
    assert.equal(routes[0]?.['explicit'], true);
    assert.equal(routes[0]?.['provider'], 'kimi');
    assert.equal(routes[0]?.['supervised'], true);
    assert.equal(sup.seen.gate, 1, 'the supervisor gave its direction');
    assert.equal(sup.seen.review, 2, 'and reviewed the work and the fix');
    assert.equal(kimi.seen.work, 2, 'the named model did the work AND the fix round');
    assert.equal(sup.seen.work, 0, 'the first vendor never took over the fix');
    assert.equal(routes[1]?.['provider'], 'kimi', 'the fix round\'s route says so too');
  } finally {
    await close();
  }
});

test('a named model on a light task gets no supervisor: the class decides, not the name', async () => {
  const kimi = actor([], 'kimi');
  const sup = actor([]);
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sup-state-'));
  const work = await repo();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [sup.provider, kimi.provider], supervisors: [sup.provider], system: 't' });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'rename the button label', prefer: 'kimi' });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
    const route = snap.records.find((r) => r['t'] === 'route');
    assert.equal(route?.['klass'], 'standard');
    assert.equal(route?.['supervised'], false);
    assert.equal(sup.seen.gate + sup.seen.review, 0);
    assert.equal(kimi.seen.work, 1);
  } finally {
    await close();
  }
});

test('level A: a light task that changed files is reviewed, with no gate before it; a pinned vendor reviews its own work, warned', async () => {
  const sup = actor([]);
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sup-state-'));
  await writeFile(join(stateRoot, 'supervisor.json'), JSON.stringify({ everyTask: true, provider: 'claude', model: '' }));
  const work = await repo();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [sup.provider], supervisors: [sup.provider], system: 't' });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'rename the button label' });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
    assert.equal(snap.records.find((r) => r['t'] === 'route')?.['supervised'], false, 'still a light class: no gate');
    assert.equal(sup.seen.gate, 0);
    assert.equal(sup.seen.review, 1, 'but the finished work is reviewed');
    const said = snap.records.filter((r) => r['t'] === 'supervisor').map((r) => String(r['text'] ?? '')).join('\n');
    assert.match(said, /your chosen supervisor and reviewed its own vendor's work/);
  } finally {
    await close();
  }
});

test('auto routing keeps a hard task off a small-share model, and the skip is on the record', async () => {
  // Owner's rule, 2026-10-31, generalized 2026-11-01: a model whose share is
  // below MAIN_SHARE (25) does fewer and lighter jobs, so one heavy turn
  // cannot burn its weekly limit. gpt has 10% here: the skip is what stands
  // between the hard task and it, and Kimi (30%, a main) finishes the work.
  const sup = actor([]);
  let gptCalls = 0;
  const gpt: Provider = {
    id: 'gpt',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(): Promise<Turn> {
      gptCalls++;
      return { text: '', toolCalls: [], stop: 'end' };
    },
  };
  // Claude is down, so the router falls through to gpt by the plain order.
  const { ProviderFailure } = await import('./providers.ts');
  const downClaude: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: 60_000 }, 'claude is rate limited');
    },
  };
  const kimi = actor([], 'kimi');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sup-state-'));
  const work = await repo();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [downClaude, gpt, kimi.provider], supervisors: [sup.provider], system: 't' });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    const saved = (await (await fetch(`${base}/api/balance`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ shares: { claude: 60, gpt: 10, kimi: 30 } }),
    })).json()) as { ok: boolean };
    assert.equal(saved.ok, true, 'the shares are saved');
    await post(`/api/session/${id}/send`, { text: 'fix the auth check in src/a.ts' });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
    const route = snap.records.find((r) => r['t'] === 'route');
    assert.equal(route?.['klass'], 'hard');
    assert.equal(gptCalls, 0, 'the small-share model never started');
    assert.equal(kimi.seen.work >= 1, true, 'the work was done by the next eligible vendor');
    const skipped = snap.records.find((r) => r['t'] === 'provider' && r['id'] === 'gpt' && r['event'] === 'failed');
    assert.match(String(skipped?.['detail'] ?? ''), /keeps hard work on the main models.*pick it explicitly/, 'the cap and its override are said on the record');
    assert.equal(
      snap.records.filter((r) => r['t'] === 'outcome' && r['status'] !== 'auto-merge-skipped').at(-1)?.['status'],
      'done',
    );
  } finally {
    await close();
  }
});

test('a hard task the person sends to Codex explicitly still runs on Codex', async () => {
  // The cap binds AUTO routing only: an explicit pick passes no skip, the
  // person's choice beats the cap (as everywhere else in routing).
  const sup = actor([]);
  const codex = actor([], 'gpt');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sup-state-'));
  const work = await repo();
  const daemon = new Daemon({ port: 0, stateRoot, providers: [sup.provider, codex.provider], supervisors: [sup.provider], system: 't' });
  const { port, close } = await daemon.start();
  try {
    const base = `http://127.0.0.1:${port}`;
    const post = async (u: string, b: unknown) =>
      (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
    const { id } = (await post('/api/session', { title: 't', workDir: work, scope: [] })) as { id: string };
    await post(`/api/session/${id}/send`, { text: 'fix the auth check in src/a.ts', prefer: 'gpt' });
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, any>[] };
    const route = snap.records.find((r) => r['t'] === 'route');
    assert.equal(route?.['provider'], 'gpt');
    assert.equal(route?.['explicit'], true);
    assert.equal(codex.seen.work >= 1, true, 'Codex did the work it was named for');
  } finally {
    await close();
  }
});

test('a long report reaches the reviewer whole up to the cap, and a cut is Senka\'s and says so', () => {
  const ok = 'a'.repeat(27_000);
  assert.equal(clipReport(ok), ok);
  const cut = clipReport('b'.repeat(40_000));
  assert.match(cut, /SENKA SHORTENED THIS TEXT: 10000 characters/);
  assert.ok(cut.startsWith('b') && cut.endsWith('b'));
});

test('visual work reaches the reviewer with what is shown, and an incomplete display is a fix item whatever the reviewer says', () => {
  const base = { task: 't', klass: 'hard' as const, direction: null, report: 'did it', files: [], added: 0, removed: 0, round: 0 };
  assert.ok(!reviewPrompt(base).includes('VISUAL WORK'));
  const r = reviewPrompt({ ...base, display: { shown: ['image: soba.png'], missing: ['zid: not on a page'], noChange: 'x' } });
  assert.match(r, /image: soba\.png/);
  assert.match(r, /MISSING: zid: not on a page/);
  assert.match(displayFix({ display: { shown: [], missing: ['zid: not on a page'] } }) ?? '', /\[WORKER\].*not on a page/);
  assert.equal(displayFix({ display: { shown: ['image: a'], missing: [] } }), null);
  assert.equal(displayFix({}), null);
});
