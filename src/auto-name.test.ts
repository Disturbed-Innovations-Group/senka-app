/**
 * The daemon's own name for a session the worker never named: read strictly,
 * asked once, and never written over a name somebody else gave.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { askName, hasRename, namePrompt, parseName, readName, requestFor, AUTO_NAME_TRIES } from './auto-name.ts';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { Record_ } from './state.ts';

const run = promisify(execFile);

test('a name is read only from one clean TITLE line', () => {
  assert.deepEqual(parseName('TITLE: Panel sesija\nTASK: prikazati model i trajanje uz svaku sesiju u listi'), {
    title: 'Panel sesija',
    task: 'prikazati model i trajanje uz svaku sesiju u listi',
  });
  assert.deepEqual(parseName('**TITLE:** "Topaz refund".'), { title: 'Topaz refund' }, 'emphasis, quotes and a period are not part of the name');
  assert.equal(parseName('I would call it Topaz refund'), null, 'prose is no name');
  assert.equal(parseName('TITLE: <name>\nTASK: <task>'), null, 'the template echoed back is no name');
  assert.equal(parseName('TITLE: A\nTITLE: B'), null, 'two names are none');
  assert.equal(parseName('TITLE: '), null);
});

test('a sentence is refused, not cut into a name', () => {
  assert.equal(parseName('TITLE: Trenutno na sajtu, u redu, sa strane imamo prikazane sesije'), null, 'over 6 words');
  assert.equal(parseName(`TITLE: ${'x'.repeat(49)}`), null, 'over 48 characters');
  assert.deepEqual(parseName('TITLE: Elements Reference Sheet hover bug'), { title: 'Elements Reference Sheet hover bug' }, 'five words is still a name');
});

test('a refusal names the rule that fired', () => {
  const why = (t: string) => { const r = readName(t); return r.ok ? null : r.why; };
  assert.equal(why('nothing'), '0 TITLE lines');
  assert.equal(why('TITLE: A\nTITLE: B'), '2 TITLE lines');
  assert.equal(why('TITLE: jedan dva tri četiri pet šest sedam'), 'TITLE is 7 words (max 6)');
  assert.match(why(`TITLE: ${'x'.repeat(49)}`) ?? '', /49 characters/);
});

test('a bad task line costs the task, not the name', () => {
  assert.deepEqual(parseName(`TITLE: Kling migracija\nTASK: ${'y'.repeat(200)}`), { title: 'Kling migracija' });
  assert.deepEqual(parseName('TITLE: Kling migracija'), { title: 'Kling migracija' });
});

test('the prompt carries the request and the two-line format', () => {
  const p = namePrompt('zašto sesija nema ime');
  assert.match(p, /zašto sesija nema ime/);
  assert.match(p, /TITLE: <name>/);
  assert.match(p, /TASK: <task>/);
});

test('any rename counts as named, and the first message is what is named', () => {
  const at = '2026-10-02T00:00:00Z';
  const recs = [
    { t: 'session', at, title: 'x' },
    { t: 'user', at, text: 'first ask' },
    { t: 'user', at, text: 'second ask' },
  ] as unknown as Record_[];
  assert.equal(hasRename(recs), false);
  assert.equal(requestFor(recs, 'now'), 'first ask');
  assert.equal(requestFor([], 'now'), 'now', 'a brand-new session is named from the message just sent');
  assert.equal(hasRename([...recs, { t: 'rename', at, title: 'n', by: 'model' }] as unknown as Record_[]), true);
  assert.equal(hasRename([...recs, { t: 'rename', at, title: 'n' }] as unknown as Record_[]), true, 'the owner too');
});

const vendor = (id: string, reply: string | Error | 'hang') => {
  const calls = { n: 0 };
  const provider: Provider = {
    id,
    capabilities: [],
    async send(_m, _t, _s, signal): Promise<Turn> {
      calls.n++;
      if (reply === 'hang') return new Promise<never>((_, rej) => signal?.addEventListener('abort', () => rej(new Error('aborted'))));
      if (reply instanceof Error) throw reply;
      return { text: reply, toolCalls: [], stop: 'end' };
    },
  };
  return { pick: { provider, tuning: { model: `${id}-model` } }, provider, calls };
};

test('vendors are asked in order, and the second only when the first gives no name', async () => {
  const a = vendor('kimi', 'no idea');
  const b = vendor('deepseek', 'TITLE: Naziv sesije\nTASK: zašto Senka ne daje ime sesiji');
  const got = await askName([a.pick, b.pick], 'req', { timeoutMs: 500 });
  assert.equal(got.ok, true);
  assert.equal(got.ok && got.title, 'Naziv sesije');
  assert.equal(got.ok && got.id, 'deepseek');

  const c = vendor('kimi', 'TITLE: Prvi');
  const d = vendor('deepseek', 'TITLE: Drugi');
  await askName([c.pick, d.pick], 'req', { timeoutMs: 500 });
  assert.equal(d.calls.n, 0, 'one name is needed; the second vendor is not billed for it');
});

test('a hung vendor costs its timeout and askName never rejects', async () => {
  const a = vendor('kimi', 'hang');
  const b = vendor('deepseek', new Error('HTTP 503'));
  const t0 = Date.now();
  const got = await askName([a.pick, b.pick], 'req', { timeoutMs: 60 });
  assert.ok(Date.now() - t0 < 1000);
  assert.equal(got.ok, false);
  assert.match(!got.ok ? got.error : '', /kimi: no answer within 60 ms; deepseek: HTTP 503/);
  assert.deepEqual(await askName([], 'req'), { ok: false, error: 'no vendor available to name the session' });
});

// ------------------------------------------------------------ in the daemon

/** Resolved once the worker's own rename has been handled (its next call). */
let workerNamed: () => void = () => {};
const workerHasNamed = (): Promise<void> => new Promise((r) => { workerNamed = r; });

/** A worker that answers, optionally naming the session itself first. */
function worker(selfName?: string) {
  let named = false;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write', 'judgement'],
    async send(_messages: readonly Message[], tools): Promise<Turn> {
      if (selfName !== undefined && !named && tools.some((t) => t.name === 'rename_session')) {
        named = true;
        return { text: '', toolCalls: [{ id: 'r1', name: 'rename_session', input: { title: selfName } }], stop: 'tools' };
      }
      // Called again only after the rename tool's result -- the record is stored.
      if (named) workerNamed();
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };
  return provider;
}

async function session(namers: Provider[], opts: { selfName?: string; ownerName?: string; texts?: string[]; waitMs?: number } = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-name-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-name-'));
  await run('git', ['init', '-q'], { cwd: work });
  await run('git', ['config', 'user.email', 't@t'], { cwd: work });
  await run('git', ['config', 'user.name', 't'], { cwd: work });
  await writeFile(join(work, 'README.md'), 'x\n');
  await run('git', ['add', 'README.md'], { cwd: work });
  await run('git', ['commit', '-q', '-m', 'init'], { cwd: work });
  const w = worker(opts.selfName);
  const daemon = new Daemon({ port: 0, stateRoot, providers: [w], supervisors: [w], namers, judgeWaitMs: 0, system: 't' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json();
  try {
    const { id } = (await post('/api/session', { title: 'session', seedMessage: 'Trenutno na sajtu, u redu, sa strane imamo prikazane sesije', goal: 'Prikazati sesije', doneWhen: 'Sesije su prikazane i proverene', workDir: work, scope: [] })) as { id: string };
    if (opts.ownerName !== undefined) await post(`/api/session/${id}/rename`, { title: opts.ownerName });
    for (const text of opts.texts ?? ['Trenutno na sajtu, u redu, sa strane imamo prikazane sesije']) {
      await post(`/api/session/${id}/send`, { text });
    }
    // The ask runs in the background; give it a moment to land.
    // Polled to a deadline; with a worker that names itself, the whole wait
    // runs, so a late provisional name has every chance to (wrongly) land.
    const deadline = Date.now() + (opts.waitMs ?? 1000);
    let renames: Record<string, unknown>[] = [];
    while (Date.now() < deadline) {
      const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, unknown>[] };
      renames = snap.records.filter((r) => r['t'] === 'rename');
      if (renames.length > 0 && opts.selfName === undefined && opts.ownerName === undefined) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    return renames;
  } finally {
    await close();
  }
}

test('a session the worker never named gets the daemon\'s name and task, marked as a model\'s', async () => {
  const kimi = vendor('kimi', 'TITLE: Panel sesija\nTASK: prikazati model i trajanje rada uz svaku sesiju\nTAGS: sesije, prikaz, modeli');
  const renames = await session([kimi.provider]);
  assert.equal(renames.length, 1);
  assert.equal(renames[0]?.['title'], 'Panel sesija');
  assert.equal(renames[0]?.['task'], 'prikazati model i trajanje rada uz svaku sesiju');
  assert.deepEqual(renames[0]?.['autoTags'], ['sessions', 'display', 'models']);
  assert.equal(renames[0]?.['by'], 'model', 'never stored as the owner\'s name, so a worker or the pencil can still replace it');
});

test('asked once per session, not once per turn', async () => {
  const kimi = vendor('kimi', 'TITLE: Panel sesija');
  await session([kimi.provider], { texts: ['prvo', 'drugo', 'treće'] });
  assert.equal(kimi.calls.n, 1);
});

test('a worker that names the session itself has the last word', async () => {
  // Turn preparation outlasts a fast namer, so the provisional name lands
  // first and the worker's own replaces it -- the last rename wins on replay.
  const kimi = vendor('kimi', 'TITLE: Privremeno ime');
  const renames = await session([kimi.provider], { selfName: 'Ime od radnika' });
  assert.equal(renames.at(-1)?.['title'], 'Ime od radnika');
});

test('a name that arrives after the worker already named the session is dropped', async () => {
  // Answers only once the worker's own name is stored -- ordered by a signal,
  // not by a sleep, so a slow machine cannot reorder it.
  const named = workerHasNamed();
  const slow: Provider = {
    id: 'kimi',
    capabilities: [],
    async send(): Promise<Turn> {
      await named;
      return { text: 'TITLE: Zakasnelo ime', toolCalls: [], stop: 'end' };
    },
  };
  const renames = await session([slow], { selfName: 'Ime od radnika', waitMs: 1500 });
  assert.deepEqual(renames.map((r) => r['title']), ['Ime od radnika']);
});

test('a session the owner already named is never asked', async () => {
  const kimi = vendor('kimi', 'TITLE: Tuđe ime');
  const renames = await session([kimi.provider], { ownerName: 'Moje ime' });
  assert.equal(kimi.calls.n, 0);
  assert.deepEqual(renames.map((r) => r['title']), ['Moje ime']);
});

test('a failed ask is retried on the next turn', async () => {
  let n = 0;
  const flaky: Provider = {
    id: 'kimi',
    capabilities: [],
    async send(): Promise<Turn> {
      n++;
      if (n === 1) throw new Error('HTTP 503');
      return { text: 'TITLE: Drugi pokušaj', toolCalls: [], stop: 'end' };
    },
  };
  // Second message waits for the first ask to fail.
  const renames = await session([flaky], { texts: ['prvo', 'drugo'] });
  assert.equal(n, 2);
  assert.deepEqual(renames.map((r) => r['title']), ['Drugi pokušaj']);
});

test('a vendor that never answers in the format is given up on, not billed every turn', async () => {
  const kimi = vendor('kimi', 'Evo predloga: Panel sesija');
  const texts = Array.from({ length: AUTO_NAME_TRIES + 2 }, (_, i) => `poruka ${i}`);
  const renames = await session([kimi.provider], { texts });
  assert.equal(kimi.calls.n, AUTO_NAME_TRIES);
  assert.deepEqual(renames, []);
});

test('no namers, no ask: an injected daemon without them behaves as before', async () => {
  const renames = await session([]);
  assert.deepEqual(renames, []);
});
