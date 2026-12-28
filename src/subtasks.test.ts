/**
 * Subtasks (owner, 2026-11-19): the Multi menu's Subtasks verb splits a
 * session's work into sub-sessions on different models, when -- and only
 * when -- the message asks for the work; their commits come back into the
 * main task's branch, and the main task writes one summary.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { ChildQueue, MAX_DEPTH, MAX_RUNNING_IN_TREE, MAX_SPLIT_ITEMS, assignProviders, depthOf, rootOf } from './subsessions.ts';
import { asksForSplit, conversationPlans, lastAnswer, parseSplit, planSplit } from './split-plan.ts';
import type { Record_ } from './state.ts';
import { Daemon } from './daemon.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';

test('limits: depth 3, 10 per split, 16 running in one tree', () => {
  assert.equal(MAX_DEPTH, 3);
  assert.equal(MAX_SPLIT_ITEMS, 10);
  assert.equal(MAX_RUNNING_IN_TREE, 16);
  const parentOf = new Map([['b', 'a'], ['c', 'b'], ['d', 'c']]);
  assert.equal(depthOf(parentOf, 'a'), 1);
  assert.equal(depthOf(parentOf, 'c'), 3);
  assert.equal(depthOf(parentOf, 'd'), 4);
  assert.equal(rootOf(parentOf, 'd'), 'a');
  assert.equal(depthOf(new Map([['x', 'y'], ['y', 'x']]), 'x'), 2, 'a cycle is cut');
});

test('queue: the 17th running subtask of one tree waits, though its own parent has room; a freed slot starts it', () => {
  const parentOf = new Map<string, string>();
  const running = new Set<string>();
  const q = new ChildQueue(
    (p) => [...running].filter((id) => parentOf.get(id) === p).length,
    8,
    (p) => [...running].filter((id) => rootOf(parentOf, id) === rootOf(parentOf, p)).length < MAX_RUNNING_IN_TREE,
  );
  // One main task R with three subtasks, each splitting into 8 (all within the 8 per parent).
  for (const mid of ['m1', 'm2', 'm3']) parentOf.set(mid, 'R');
  const said: string[] = [];
  for (const mid of ['m1', 'm2', 'm3']) {
    for (let i = 0; i < 8; i++) {
      const id = `${mid}-${i}`;
      parentOf.set(id, mid);
      said.push(q.offer(mid, id, () => running.add(id)));
    }
  }
  console.log(`24 offered under 3 parents of one tree: ${running.size} running, ${24 - running.size} waiting; the 17th said "${said[16]}"`);
  assert.equal(running.size, 16);
  assert.equal(said[16], 'queued');
  assert.equal(q.waitingUnder('m3'), 8);
  // A slot freed under m1 starts the first waiting one, under m3.
  running.delete('m1-0');
  q.drainAll();
  assert.equal(running.size, 16);
  assert.ok(running.has('m3-0'));
});

test('models: different ones in turn, only those within their Spend share', () => {
  // Shares pa 34 / pb 33 / pc 33; pa used 75 % (over), pb 0, pc 25 %.
  const shares = { pa: 34, pb: 33, pc: 33 };
  const used = { pa: 900, pc: 300 };
  const got = assignProviders(5, ['pa', 'pb', 'pc'], shares, used);
  console.log(`5 subtasks over pa (over its share), pb, pc -> ${got.join(', ')}`);
  assert.deepEqual(got, ['pb', 'pc', 'pb', 'pc', 'pb']);
  assert.ok(!got.includes('pa'), 'a model over its share gets nothing');
  assert.deepEqual(assignProviders(3, ['pa', 'pb', 'pc'], {}, {}), ['pa', 'pb', 'pc'], 'no shares set: every model in turn');
  assert.deepEqual(assignProviders(2, ['pa'], { pa: 0, pb: 100 }, {}), [undefined, undefined], 'none within its share: the auto pick decides');
});

test('planner answer: [] is "not asked", 11 subtasks are refused, a list passes', () => {
  assert.deepEqual(parseSplit('[]'), { ok: true, tasks: [] });
  assert.deepEqual(parseSplit('```json\n[ ]\n```'), { ok: true, tasks: [] });
  const eleven = parseSplit(JSON.stringify(Array.from({ length: 11 }, (_, i) => `task ${i}`)));
  assert.equal(eleven.ok, false);
  assert.match(eleven.ok ? '' : eleven.why, /11 subtasks, more than the 10/);
  assert.deepEqual(parseSplit('["a","b"]'), { ok: true, tasks: ['a', 'b'] });
});

// --- the whole chain, through a real daemon and a real repository -----------

const SUBTASK_MARK = 'The owner switched Subtasks on';

function lastUserText(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m.role === 'user') return typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  }
  return '';
}

// Four minutes: a split of ten took over 90 s while other checks ran (2026-12-28, on development too).
async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 240_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('daemon: Subtasks on + a free sentence splits; off does not; on + an unclear sentence answers normally; commits come home, one summary, depth 4 and 11 items refused', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'senka-subt-'));
  const g = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'config', 'user.email', 't@t');
  g(repo, 'config', 'user.name', 't');
  g(repo, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(repo, 'README.md'), 'repo\n', 'utf8');
  g(repo, 'add', 'README.md');
  g(repo, 'commit', '-qm', 'init');
  g(repo, 'branch', 'development');

  let planned = 0;
  const served = new Map<string, string>(); // file -> provider that made it
  const stub = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(messages, _tools, system): Promise<Turn> {
      const said = lastUserText(messages);
      const done = (report: string): Turn => ({ text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report } }], stop: 'tools' });
      if (String(system ?? '').includes(SUBTASK_MARK)) {
        planned++;
        const instruction = said.split('INSTRUCTION:').pop() ?? said;
        return done(/uradi|odradi/i.test(instruction) ? JSON.stringify(['Napravi a.txt', 'Napravi b.txt', 'Napravi c.txt']) : '[]');
      }
      const sub = /Napravi (\w+\.txt)[\s\S]*own worktree (.+?) on branch /.exec(said);
      if (sub !== null) {
        const [, file, dir] = sub as unknown as [string, string, string];
        await writeFile(join(dir, file), `${file} by ${id}\n`, 'utf8');
        g(dir, 'add', file);
        g(dir, 'commit', '-qm', `add ${file}`);
        served.set(file, id);
        return done(`${file} done`);
      }
      if (said.includes('All 3 subtasks')) return done('ZBIRNI izvestaj: a, b i c su gotovi.');
      return done('OBICAN odgovor');
    },
  });

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subt-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub('pa'), stub('pb'), stub('pc')], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const children = async (parent: string) => {
    const st = (await (await fetch(`${base}/api/status`)).json()) as { sessions: { id: string; parent?: string }[] };
    return st.sessions.filter((s) => s.parent === parent).map((s) => s.id);
  };
  const outcomes = async (id: string) => {
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: { t: string; report?: string; status?: string }[] };
    return snap.records.filter((r) => r.t === 'outcome');
  };
  try {
    const made = await post('/api/session', { title: 'main task', workDir: repo, seedMessage: 'improve it', goal: 'improve it', doneWhen: 'done', scope: [], proveBeforeDone: false });
    const parent = ((await made.json()) as { id: string }).id;
    // The single merge is the main task's; the test does not reach a queue.
    await post(`/api/session/${parent}/mode`, { autoMerge: false });

    // 1. Button OFF: the same sentence is an ordinary turn, nothing is split.
    assert.equal((await post(`/api/session/${parent}/send`, { text: 'hajde podeli ovo i uradi' })).status < 300, true);
    await until('the ordinary answer', async () => (await outcomes(parent)).some((o) => o.report === 'OBICAN odgovor'));
    assert.equal(planned, 0, 'no planner without the button');
    assert.deepEqual(await children(parent), []);
    console.log('button off + "hajde podeli ovo i uradi" -> ordinary answer, 0 subtasks, planner not asked');

    // 2. Button ON, a sentence that does not ask for the work: no split, answered as usual.
    const before = (await outcomes(parent)).length;
    assert.equal((await post(`/api/session/${parent}/fanout`, { mode: 'subtasks', text: 'šta misliš, da li je ovo dobar plan?' })).status, 202);
    await until('the second ordinary answer', async () => (await outcomes(parent)).filter((o) => o.report === 'OBICAN odgovor').length === 2);
    assert.equal(planned, 1);
    assert.deepEqual(await children(parent), []);
    assert.equal((await outcomes(parent)).length, before + 1);
    console.log('button on + an unclear question -> planner said [], ordinary answer, 0 subtasks');

    // 3. Button ON, in the owner's own words: split, on different models, commits come home, one summary.
    assert.equal((await post(`/api/session/${parent}/fanout`, { mode: 'subtasks', text: 'ok, hajde ovo sve odradi' })).status, 202);
    await until('the summary', async () => (await outcomes(parent)).some((o) => o.report?.startsWith('ZBIRNI') === true));
    // A busy machine may answer /api/status from an older snapshot (STATUS_COLD_WAIT_MS).
    let kids: string[] = [];
    await until('three subtasks in the list', async () => (kids = await children(parent)).length === 3);
    console.log(`button on + "ok, hajde ovo sve odradi" -> ${kids.length} subtasks; made by ${[...served].map(([f, p]) => `${f}:${p}`).join(', ')}`);
    assert.equal(new Set(served.values()).size, 3, 'three subtasks, three different models');
    const snap = (await (await fetch(`${base}/api/session/${parent}`)).json()) as { records: { t: string; provider?: string; text?: string; branch?: string; workDir?: string }[] };
    const notes = snap.records.filter((r) => r.t === 'assistant' && r.provider === 'subtasks').map((r) => r.text ?? '');
    assert.equal(notes.length, 3, 'one note per finished subtask in the main task');
    assert.match(notes[2]!, /\[3 of 3 finished\]/);
    const moved = snap.records.filter((r) => r.t === 'moved').pop();
    assert.ok(moved?.workDir !== undefined && moved.branch !== undefined, 'the main task got a branch of its own');
    const log = g(moved.workDir, 'log', '--format=%s', `development..${moved.branch}`).stdout.trim().split('\n').sort();
    console.log(`main task branch ${moved.branch}: ${JSON.stringify(log)}`);
    assert.deepEqual(log, ['add a.txt', 'add b.txt', 'add c.txt'], 'every subtask\'s commit is in the main task\'s branch');
    assert.equal(g(repo, 'log', '--format=%s', 'development').stdout.trim(), 'init', 'nothing reached the integration branch on its own');
    const kidSnap = (await (await fetch(`${base}/api/session/${kids[0]}`)).json()) as { autoMerge?: boolean };
    assert.equal(kidSnap.autoMerge, false, 'a subtask never merges by itself');

    // 4. Limits: a subtask splitting 11 is refused; a 4th level is refused.
    const eleven = await post(`/api/session/${kids[0]}/split`, { tasks: Array.from({ length: 11 }, (_, i) => `t${i}`) });
    const elevenBody = (await eleven.json()) as { error?: string };
    assert.equal(eleven.status, 409);
    assert.match(elevenBody.error ?? '', /11 subtasks asked, at most 10/);
    const lvl3 = await post('/api/session', { title: 'level 3', workDir: repo, parent: kids[0] });
    assert.equal(lvl3.status, 200, 'level 3 is allowed');
    const third = ((await lvl3.json()) as { id: string }).id;
    const lvl4 = await post('/api/session', { title: 'level 4', workDir: repo, parent: third });
    const lvl4Body = (await lvl4.json()) as { error?: string };
    assert.equal(lvl4.status, 400);
    console.log(`11 subtasks -> ${eleven.status} (${elevenBody.error}); level 4 -> ${lvl4.status} (${lvl4Body.error})`);
    const mainSplit = await post(`/api/session/${parent}/split`, { tasks: ['x'] });
    assert.equal(mainSplit.status, 409, 'a main task splits only through the Subtasks button');
  } finally {
    await close();
  }
});

// --- fix round 1: a restart in the middle, and two subtasks on the same line ---

type Rec = { t: string; provider?: string; text?: string; report?: string; status?: string; branch?: string; workDir?: string };

async function gitRepo(): Promise<{ repo: string; g: (cwd: string, ...args: string[]) => { status: number | null; stdout: string } }> {
  const repo = await mkdtemp(join(tmpdir(), 'senka-subt2-'));
  const g = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
  g(repo, 'init', '-q', '-b', 'main');
  g(repo, 'config', 'user.email', 't@t');
  g(repo, 'config', 'user.name', 't');
  g(repo, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(repo, 'README.md'), 'repo\n', 'utf8');
  g(repo, 'add', 'README.md');
  g(repo, 'commit', '-qm', 'init');
  g(repo, 'branch', 'development');
  return { repo, g };
}

function allText(messages: readonly unknown[]): string {
  return messages.map((m) => String((m as { content?: unknown }).content ?? '')).join('\n');
}

const done = (report: string): Turn => ({ text: '', toolCalls: [{ id: `c${Math.random()}`, name: 'done', input: { report } }], stop: 'tools' });

function rig(base: string) {
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const records = async (id: string) => ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
  const children = async (parent: string) => {
    const st = (await (await fetch(`${base}/api/status`)).json()) as { sessions: { id: string; parent?: string; title: string }[] };
    return st.sessions.filter((s) => s.parent === parent).sort((a, b) => a.title.localeCompare(b.title)).map((s) => s.id);
  };
  return { post, records, children };
}

let rpcId = 1;
async function mcpCall(base: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }),
  });
  return ((await r.json()) as { result: { isError: boolean; content: { text: string }[] } }).result;
}

test('daemon restart in the middle of a split: a subtask still may not merge, the commits still come home, one summary', async () => {
  const { repo, g } = await gitRepo();
  const plan = (system: unknown, said: string): Turn | null =>
    String(system ?? '').includes(SUBTASK_MARK) ? done(/uradi/i.test(said.split('INSTRUCTION:').pop() ?? '') ? JSON.stringify(['Napravi a.txt', 'Napravi b.txt']) : '[]') : null;
  // Daemon 1: the subtasks start, then hold until stopped (the daemon "dies" with them running).
  const holding = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(messages, _t, system, signal): Promise<Turn> {
      const p = plan(system, lastUserText(messages));
      if (p !== null) return p;
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
      return done('stopped');
    },
  });
  const merges: string[] = [];
  let summaries = 0;
  // Daemon 2: a subtask continued after the restart commits, asks to merge, and reports what it was told.
  const working = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(messages, _t, system): Promise<Turn> {
      const p = plan(system, lastUserText(messages));
      if (p !== null) return p;
      const last = messages[messages.length - 1] as { role: string; content: string };
      const text = allText(messages);
      if (lastUserText(messages).includes('All 2 subtasks')) {
        summaries++;
        return done('ZBIRNI posle restarta');
      }
      if (last.role === 'tool' && text.includes('nastavi')) {
        merges.push(last.content);
        return done(`merge said: ${last.content}`);
      }
      const m = /Napravi (\w+\.txt)[\s\S]*?own worktree (.+?) on branch (\S+),/.exec(text);
      if (m !== null && lastUserText(messages).includes('nastavi')) {
        const [, file, dir, branch] = m as unknown as [string, string, string, string];
        await writeFile(join(dir, file), `${file}\n`, 'utf8');
        g(dir, 'add', file);
        g(dir, 'commit', '-qm', `add ${file}`);
        return { text: '', toolCalls: [{ id: 'm1', name: 'submit_merge', input: { branch } }], stop: 'tools' };
      }
      return done('OBICAN odgovor');
    },
  });

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subt2-state-'));
  const d1 = new Daemon({ port: 0, stateRoot, providers: [holding('pa'), holding('pb')], system: 'test system' });
  const s1 = await d1.start();
  const r1 = rig(`http://127.0.0.1:${s1.port}`);
  const inner1 = d1 as unknown as { busy: Set<string>; splits: Map<string, unknown>; splitOf: Map<string, string> };
  let parent = '';
  let kids: string[] = [];
  try {
    const made = await r1.post('/api/session', { title: 'main task', workDir: repo, seedMessage: 'improve it', goal: 'improve it', doneWhen: 'done', scope: [], proveBeforeDone: false });
    parent = ((await made.json()) as { id: string }).id;
    await r1.post(`/api/session/${parent}/mode`, { autoMerge: false });
    assert.equal((await r1.post(`/api/session/${parent}/fanout`, { mode: 'subtasks', text: 'podeli ovo i uradi' })).status, 202);
    await until('2 subtasks running', async () => (kids = await r1.children(parent)).length === 2 && kids.every((k) => inner1.busy.has(k)));
    // The restart: the memory is gone, the turns die with the daemon.
    inner1.splits.clear();
    inner1.splitOf.clear();
    for (const k of kids) await r1.post(`/api/session/${k}/stop`, {});
    await until('daemon 1 idle', () => kids.every((k) => !inner1.busy.has(k)));
  } finally {
    await s1.close();
  }

  const d2 = new Daemon({ port: 0, stateRoot, providers: [working('pa'), working('pb')], system: 'test system' });
  const s2 = await d2.start();
  const base2 = `http://127.0.0.1:${s2.port}`;
  const r2 = rig(base2);
  try {
    for (const k of kids) {
      const r = await mcpCall(base2, 'senka_send', { session: k, text: 'nastavi' });
      assert.equal(r.isError, false, r.content[0]?.text);
    }
    await until('the summary after the restart', async () => (await r2.records(parent)).some((r) => r.report === 'ZBIRNI posle restarta'));
    await new Promise((r) => setTimeout(r, 1500));
    console.log(`after the restart, each subtask's submit_merge was told: ${JSON.stringify(merges)}`);
    assert.equal(merges.length, 2);
    for (const m of merges) assert.match(m, /this is a subtask/, 'submit_merge refused for a subtask after the restart');
    const recs = await r2.records(parent);
    const moved = recs.filter((r) => r.t === 'moved').pop();
    assert.ok(moved?.workDir !== undefined && moved.branch !== undefined);
    const log = g(moved.workDir, 'log', '--format=%s', `development..${moved.branch}`).stdout.trim().split('\n').sort();
    const asked = recs.filter((r) => r.t === 'user' && (r.text ?? '').includes('All 2 subtasks of this task')).length;
    console.log(`main task branch after the restart: ${JSON.stringify(log)}; summary turns asked ${asked}, answered ${summaries}; development: ${g(repo, 'log', '--format=%s', 'development').stdout.trim()}`);
    assert.deepEqual(log, ['add a.txt', 'add b.txt']);
    assert.equal(g(repo, 'log', '--format=%s', 'development').stdout.trim(), 'init', 'development untouched');
    assert.equal(asked, 1, 'exactly one summary turn');
    assert.equal(summaries, 1);
  } finally {
    await s2.close();
  }
});

test('daemon: two subtasks change the same line -- one comes home, the other is named with its file and keeps its commit, nothing half-applied', async () => {
  const { repo, g } = await gitRepo();
  let summaryText = '';
  const stub = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(messages, _t, system): Promise<Turn> {
      const said = lastUserText(messages);
      if (String(system ?? '').includes(SUBTASK_MARK)) return done(JSON.stringify(['Promeni README u A', 'Promeni README u B']));
      if (said.includes('All 2 subtasks')) {
        summaryText = said;
        return done('ZBIRNI sa sudarom');
      }
      const m = /Promeni README u (\w)[\s\S]*?own worktree (.+?) on branch /.exec(said);
      if (m !== null) {
        const [, letter, dir] = m as unknown as [string, string, string];
        await writeFile(join(dir, 'README.md'), `${letter}\n`, 'utf8');
        g(dir, 'add', 'README.md');
        g(dir, 'commit', '-qm', `README ${letter}`);
        return done(`README ${letter}`);
      }
      return done('OBICAN odgovor');
    },
  });
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subt3-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub('pa'), stub('pb')], system: 'test system' });
  const { port, close } = await daemon.start();
  const r = rig(`http://127.0.0.1:${port}`);
  try {
    const made = await r.post('/api/session', { title: 'main task', workDir: repo, seedMessage: 'improve it', goal: 'improve it', doneWhen: 'done', scope: [], proveBeforeDone: false });
    const parent = ((await made.json()) as { id: string }).id;
    await r.post(`/api/session/${parent}/mode`, { autoMerge: false });
    assert.equal((await r.post(`/api/session/${parent}/fanout`, { mode: 'subtasks', text: 'hajde ovo sve uradi' })).status, 202);
    await until('the summary', async () => (await r.records(parent)).some((x) => x.report === 'ZBIRNI sa sudarom'));
    let kids: string[] = [];
    await until('two subtasks in the list', async () => (kids = await r.children(parent)).length === 2);
    const moved = (await r.records(parent)).filter((x) => x.t === 'moved').pop();
    assert.ok(moved?.workDir !== undefined && moved.branch !== undefined);
    const home = moved.workDir;
    const picking = g(home, 'rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD').status;
    const readme = g(home, 'show', `${moved.branch}:README.md`).stdout;
    const status = g(home, 'status', '--porcelain').stdout.trim();
    const log = g(home, 'log', '--format=%s', `development..${moved.branch}`).stdout.trim();
    // Whichever finished first comes home; the test does not choose which.
    const lost = log === 'README A' ? 'B' : 'A';
    const second = `wip/session-${kids[lost === 'B' ? 1 : 0]!.slice(0, 8)}`;
    const kept = g(repo, 'log', '-1', '--format=%s', second).stdout.trim();
    console.log(`conflict: CHERRY_PICK_HEAD exit ${picking}; README in the main branch ${JSON.stringify(readme)}; status ${JSON.stringify(status)}; main branch commits ${JSON.stringify(log)}; ${second} still holds ${JSON.stringify(kept)}`);
    console.log(`summary turn was told: ${JSON.stringify(summaryText.split('\n').filter((l) => l.startsWith('- ')))}`);
    assert.notEqual(picking, 0, 'no cherry-pick in progress');
    assert.doesNotMatch(readme, /<<<<<<<|>>>>>>>/, 'no conflict markers');
    assert.equal(status, '', 'the main task\'s worktree is clean');
    assert.match(log, /^README [AB]$/, 'only the subtask without a conflict is in the main branch');
    assert.match(summaryText, new RegExp(`/2 Promeni README u ${lost}: NOT brought in -- conflict in README[.]md`), 'the summary turn names the subtask and the file');
    assert.equal(kept, `README ${lost}`, 'the conflicting subtask keeps its commit on its own branch');
  } finally {
    await close();
  }
});

// --- owner 2026-11-21: "napravi subtaskove za svih 5 planova" became an ordinary turn, silently ---

test('asksForSplit: subtasks or a split asked in so many words, Serbian and English; a "no" or a plain question is not', () => {
  for (const yes of [
    'ajde napravi subtaskove za svih 5 planova, i u svakom subtasku ispisi detaljni plan',
    'podeli ovo i uradi',
    'Razdeli posao na podzadatke',
    'napravi podsesije za svaki plan',
    'split this into subtasks',
    'please split the work up',
  ]) assert.equal(asksForSplit(yes), true, yes);
  for (const no of [
    'šta misliš, da li je ovo dobar plan?',
    'ok, hajde ovo sve odradi',
    'nemoj da deliš na subtaskove, uradi sam',
    'ne pravi subtaskove',
    'bez podele, molim',
    "don't split it",
    'do not split this, just fix it',
    'split the string on commas',
    'delimo li ovo?',
  ]) assert.equal(asksForSplit(no), false, no);
});

test('conversationPlans: every plan of the log, oldest first, once each; the planner gets them all', async () => {
  const at = (m: number) => `2026-11-21T10:0${m}:00.000Z`;
  const records = [
    { t: 'user', at: at(0), text: 'pet planova' },
    { t: 'outcome', at: at(1), provider: 'p', status: 'done', report: 'Planovi su ispod.', plan: 'PLAN-A: 1. a 2. b' },
    { t: 'user', at: at(2), text: 'izvrsni plan za 5' },
    { t: 'outcome', at: at(3), provider: 'p', status: 'done', report: 'Plan 5 je ispod.', plan: 'PLAN-B: 1. c' },
    { t: 'outcome', at: at(4), provider: 'p', status: 'done', report: 'isto', plan: 'PLAN-B: 1. c' },
    { t: 'outcome', at: at(5), provider: 'p', status: 'done', report: 'Blokada plana 5.' },
  ] as Record_[];
  const plans = conversationPlans(records);
  assert.equal(plans.length, 2);
  assert.match(plans[0]!, /PLAN-A/);
  assert.match(plans[1]!, /PLAN-B/);

  const dir = await mkdtemp(join(tmpdir(), 'senka-plans-'));
  let task = '';
  let sys = '';
  const provider: Provider = {
    id: 'planner',
    capabilities: [],
    async send(messages, _tools, system): Promise<Turn> {
      task = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
      sys = String(system ?? '');
      return { text: '[]', toolCalls: [], stop: 'end' };
    },
  };
  const r = await planSplit({ instruction: 'napravi subtaskove za oba plana', context: lastAnswer(records) ?? '', plans, asked: true, provider, ctx: { workDir: dir, scope: [] }, system: 's' });
  console.log(`planner input with 2 plans:\n${task}`);
  assert.match(task, /PLANS in this conversation \(2\)[\s\S]*PLAN-A[\s\S]*PLAN-B[\s\S]*PREVIOUS ANSWER[\s\S]*Blokada plana 5[\s\S]*INSTRUCTION:\nnapravi subtaskove/);
  assert.match(sys, /ASKED IN SO MANY WORDS/);
  assert.deepEqual(r.ok ? r.tasks : r.why, [], 'the parser still reads [] -- the daemon decides what it means');
});

test('conversationPlans on the shape of session a48302e0: five plans in one 7 212-char plan, an executive plan of 5 160, a last answer with none -> all five reach the planner, nothing dropped', () => {
  // The real log (measured 2026-11-21): the five plans are "## 1." .. "## 5." of ONE outcome.plan, four answers before the message.
  const section = (i: number) => `## ${i}. Plan ${i}\n${'korak '.repeat(230)}\n`;
  const five = [1, 2, 3, 4, 5].map(section).join('\n').padEnd(7212, '.');
  const records = [
    { t: 'user', at: '2026-11-18T19:18:33.800Z', text: 'Start the Playbook' },
    { t: 'outcome', at: '2026-11-18T20:15:33.732Z', provider: 'gpt', status: 'done', report: 'r'.repeat(552), plan: five },
    { t: 'user', at: '2026-11-18T20:43:09.731Z', text: 'plan 5' },
    { t: 'outcome', at: '2026-11-18T20:57:29.480Z', provider: 'gpt', status: 'done', report: 'r'.repeat(135), plan: 'x'.repeat(5160) },
    { t: 'outcome', at: '2026-11-19T09:17:16.066Z', provider: 'deepseek', status: 'done', report: 'r'.repeat(918) },
    { t: 'outcome', at: '2026-11-21T12:44:02.358Z', provider: 'gpt', status: 'done', report: 'r'.repeat(666) },
  ] as Record_[];
  const plans = conversationPlans(records);
  const dropped = plans.filter((p) => p.startsWith('(older plans left out')).length;
  const sections = (plans.join('\n').match(/(?:^|\) )## [1-5]\. /gm) ?? []).length;
  console.log(`plans ${plans.length}, dropped ${dropped}, lengths ${plans.map((p) => p.length).join(', ')}, "## n." sections ${sections}`);
  assert.equal(dropped, 0);
  assert.equal(plans.length, 2);
  assert.equal(sections, 5, 'all five plans are in what the planner gets');
  assert.equal(plans[0]!.length, 7212 + '(2026-11-18T20:15:33.732Z) '.length, 'the five-plan record is given whole');
});

test('daemon: Subtasks on + "napravi subtaskove" splits at once with every plan; a planner that makes none is said in the session and in the log, never an ordinary turn', async () => {
  const { repo, g } = await gitRepo();
  const plannerTasks: string[] = [];
  const stub = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(messages, _tools, system): Promise<Turn> {
      const said = allText(messages);
      const sys = String(system ?? '');
      if (sys.includes('ASKED IN SO MANY WORDS')) {
        plannerTasks.push(said);
        const instruction = said.split('INSTRUCTION:').pop() ?? '';
        return done(/ODBIJ/.test(instruction) ? '[]' : JSON.stringify(['Napravi a.txt', 'Napravi b.txt']));
      }
      // The intent check would have said "not asked": the explicit path must not depend on it.
      if (sys.includes(SUBTASK_MARK)) return done('[]');
      const sub = /Napravi (\w+\.txt)[\s\S]*own worktree (.+?) on branch /.exec(said);
      if (sub !== null) {
        const [, file, dir] = sub as unknown as [string, string, string];
        await writeFile(join(dir, file), `${file} by ${id}\n`, 'utf8');
        g(dir, 'add', file);
        g(dir, 'commit', '-qm', `add ${file}`);
        return done(`${file} done`);
      }
      if (said.includes('All 2 subtasks')) return done('ZBIRNI izvestaj');
      const last = lastUserText(messages);
      if (last.includes('daj plan A')) return { text: '', toolCalls: [{ id: 'pa', name: 'done', input: { report: 'Plan A je ispod.', plan: 'PLAN-A: 1. a.txt' } }], stop: 'tools' };
      if (last.includes('daj plan B')) return { text: '', toolCalls: [{ id: 'pb', name: 'done', input: { report: 'Plan B je ispod.', plan: 'PLAN-B: 1. b.txt' } }], stop: 'tools' };
      return done('OBICAN odgovor');
    },
  });
  const logs: string[] = [];
  const err = console.error;
  console.error = (...a: unknown[]) => {
    logs.push(a.map(String).join(' '));
    err(...a);
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subt3-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub('pa'), stub('pb'), stub('pc')], system: 'test system' });
  const { port, close } = await daemon.start();
  const { post, records, children } = rig(`http://127.0.0.1:${port}`);
  const outcomes = async (id: string) => (await records(id)).filter((r) => r.t === 'outcome');
  try {
    const made = await post('/api/session', { title: 'five plans', workDir: repo, seedMessage: 'plans', goal: 'plans', doneWhen: 'done', scope: [], proveBeforeDone: false });
    const parent = ((await made.json()) as { id: string }).id;
    await post(`/api/session/${parent}/mode`, { autoMerge: false });
    for (const [i, ask] of ['daj plan A', 'daj plan B'].entries()) {
      await post(`/api/session/${parent}/send`, { text: ask });
      await until(ask, async () => (await outcomes(parent)).filter((o) => /^Plan [AB] je ispod/.test(o.report ?? '')).length === i + 1);
    }
    // 1. Asked for, but the planner makes none: said in the session, no ordinary turn, a log line naming the mode.
    const before = (await outcomes(parent)).length;
    assert.equal((await post(`/api/session/${parent}/fanout`, { mode: 'subtasks', text: 'napravi subtaskove ODBIJ' })).status, 202);
    await until('the refusal', async () => (await outcomes(parent)).some((o) => o.provider === 'subtasks'));
    const refusal = (await outcomes(parent)).find((o) => o.provider === 'subtasks');
    console.log(`refused: ${refusal?.status} -- ${refusal?.report}`);
    assert.equal(refusal?.status, 'failed');
    assert.match(refusal?.report ?? '', /asked for subtasks, but the planner \(\w+\) made none/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await outcomes(parent)).length, before + 1, 'nothing else ran: no ordinary turn');
    assert.ok(!(await outcomes(parent)).some((o) => o.report === 'OBICAN odgovor'));
    const line = logs.find((l) => l.startsWith(`subtasks ${parent}: Subtasks was selected`));
    console.log(`log: ${line}`);
    assert.match(line ?? '', /Subtasks was selected \(the message asked for subtasks\); nothing was split: the planner \(\w+\) returned no subtasks/);
    assert.ok(!logs.some((l) => l.includes('ODBIJ')), 'the message itself never reaches the log');
    assert.match(plannerTasks[0] ?? '', /PLANS in this conversation \(2\)[\s\S]*PLAN-A[\s\S]*PLAN-B/, 'the planner saw both plans, not only the last answer');

    // 2. Asked for: split at once, though the intent check would have said [].
    assert.equal((await post(`/api/session/${parent}/fanout`, { mode: 'subtasks', text: 'ajde napravi subtaskove za oba plana' })).status, 202);
    await until('the summary', async () => (await outcomes(parent)).some((o) => o.report === 'ZBIRNI izvestaj'));
    let kids: string[] = [];
    await until('two subtasks in the list', async () => (kids = await children(parent)).length === 2);
    console.log(`"ajde napravi subtaskove za oba plana" -> ${kids.length} subtasks; planner input had ${(plannerTasks[1] ?? '').match(/--- PLAN \d ---/g)?.length ?? 0} plans`);
    assert.equal(kids.length, 2);
    assert.match(plannerTasks[1] ?? '', /PLAN-A[\s\S]*PLAN-B/);
  } finally {
    console.error = err;
    await close();
  }
});

// --- Scatter merged into Subtasks (owner, 2026-12-19): one mode splits work; the old name is an alias ---

test('daemon: the old Scatter name is Split work -- a given list is split as given with no planner, one instruction is always split (the next planner takes over when the first is down), and a list past the limit is folded, none dropped', async () => {
  const { repo } = await gitRepo();
  let planned = 0;
  const plannerSystems: string[] = [];
  const stub = (id: string, downWhenPlanning = false): Provider => ({
    id,
    capabilities: [],
    async send(messages, _tools, system): Promise<Turn> {
      if (String(system ?? '').includes(SUBTASK_MARK)) {
        if (downWhenPlanning) throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'slow down');
        planned++;
        plannerSystems.push(String(system));
        return done(JSON.stringify(['Napravi p.txt', 'Napravi q.txt']));
      }
      return done(/\(Subtask \d+ of \d+ of a larger task/.test(lastUserText(messages)) ? 'subtask done' : 'ZBIRNI');
    },
  });
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subt-alias-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub('pa', true), stub('pb')], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const { post, records } = rig(base);
  /** The task text each subtask of the newest split was started with, in order. */
  const started = async (parent: string): Promise<string[]> => {
    const split = (await records(parent)).filter((r) => r.t === 'split').pop() as unknown as { children: string[] };
    const texts: string[] = [];
    for (const child of split.children) {
      const first = (await records(child)).find((r) => r.t === 'user');
      texts.push((first?.text ?? '').split('\n\n(Subtask')[0]!.replace(/\n\(Subtask[\s\S]*$/, '').trim());
    }
    return texts;
  };
  const summaries = async (parent: string) => (await records(parent)).filter((r) => r.t === 'outcome' && r.report === 'ZBIRNI').length;
  try {
    const made = await post('/api/session', { title: 'main task', workDir: repo, seedMessage: 'x', goal: 'x', doneWhen: 'done', scope: [], proveBeforeDone: false });
    const parent = ((await made.json()) as { id: string }).id;
    await post(`/api/session/${parent}/mode`, { autoMerge: false });

    // 1. What trigger_scatter.ps1 still sends: the old name with its own task list.
    const first = await post(`/api/session/${parent}/fanout`, { mode: 'scatter', text: 'two things', tasks: ['Napravi a.txt', 'Napravi b.txt'] });
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { ok: true, mode: 'subtasks' }, 'answered under the name of the mode that runs it');
    await until('the first summary', async () => (await summaries(parent)) === 1);
    assert.equal(planned, 0, 'a list the caller made is split as given: no planner is asked');
    assert.deepEqual(await started(parent), ['Napravi a.txt', 'Napravi b.txt']);
    assert.ok(!(await records(parent)).some((r) => r.t === 'fanout'), 'no Scatter run is written any more');

    // 2. The old name with ONE instruction: always split, as Scatter did -- even a sentence
    //    Subtasks alone would read as "not asking for the work". pa is down for planning; pb plans.
    assert.equal((await post(`/api/session/${parent}/fanout`, { mode: 'scatter', text: 'šta misliš o ovome?' })).status, 202);
    await until('the second summary', async () => (await summaries(parent)) === 2);
    assert.equal(planned, 1, 'the next model planned after the first was rate limited');
    assert.match(plannerSystems[0]!, /ASKED IN SO MANY WORDS/, 'no intent check under the old name');
    assert.deepEqual(await started(parent), ['Napravi p.txt', 'Napravi q.txt']);

    // 3. One task per line, more than one split makes: folded into the limit, every line still there.
    const lines = Array.from({ length: 12 }, (_, i) => `stavka ${i + 1}`);
    assert.equal((await post(`/api/session/${parent}/fanout`, { mode: 'scatter', text: lines.join('\n') })).status, 202);
    await until('the third summary', async () => (await summaries(parent)) === 3);
    const folded = await started(parent);
    assert.equal(folded.length, MAX_SPLIT_ITEMS);
    assert.deepEqual(folded.flatMap((t) => t.match(/stavka \d+/g) ?? []), lines, 'no line was dropped, and the order is the one typed');
    assert.equal(planned, 1, 'typed lines are the list: no planner');

    // The menu's own name with a list of its own is split the same way.
    assert.equal((await post(`/api/session/${parent}/fanout`, { mode: 'subtasks', text: 'i ovo', tasks: ['Napravi z.txt'] })).status, 202);
    await until('the fourth summary', async () => (await summaries(parent)) === 4);
    assert.deepEqual(await started(parent), ['Napravi z.txt']);
  } finally {
    await close();
  }
});
