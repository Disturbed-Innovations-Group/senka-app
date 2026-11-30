/**
 * Sub-sessions (subsessions.ts): the pure parts, then the whole chain through
 * a real daemon -- 10 sub-sessions under one task, at most 8 running, Stop on
 * the task, delete of the task with its count.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { ChildQueue, descendants, treeTotals, MAX_RUNNING_CHILDREN } from './subsessions.ts';
import { wishWithinShare } from './balance.ts';
import { withParent, type McpRegistry } from './mcp.ts';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

test('queue: of 10 children at most 8 run, the rest wait and start as slots free', () => {
  const running = new Set<string>();
  // Counted per parent, as the daemon does: P's children are c*, Q's are q*.
  const q = new ChildQueue((p) => [...running].filter((id) => id.startsWith(p === 'P' ? 'c' : 'q')).length);
  const said = [...Array(10).keys()].map((i) => q.offer('P', `c${i}`, () => running.add(`c${i}`)));
  console.log(`offered 10: ${said.filter((x) => x === 'started').length} started, ${said.filter((x) => x === 'queued').length} queued`);
  assert.equal(MAX_RUNNING_CHILDREN, 8);
  assert.equal(running.size, 8);
  assert.deepEqual(said.slice(8), ['queued', 'queued']);
  assert.ok(q.isQueued('c8') && q.isQueued('c9'));

  running.delete('c0');
  q.drain('P');
  assert.equal(running.size, 8, 'one freed slot starts exactly one');
  assert.ok(running.has('c8') && !q.isQueued('c8'));
  assert.equal(q.waitingUnder('P'), 1);

  // The limit is per parent: another task's children start at once.
  assert.equal(q.offer('Q', 'q0', () => running.add('q0')), 'started');
});

test('queue: clear empties the line, so a slot freed while stopping starts nothing; drop takes one out', () => {
  const running = new Set<string>(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  const q = new ChildQueue(() => running.size);
  q.offer('P', 'x', () => running.add('x'));
  q.offer('P', 'y', () => running.add('y'));
  assert.deepEqual(q.clear('P'), ['x', 'y']);
  running.clear();
  q.drain('P');
  assert.equal(running.size, 0, 'nothing starts after Stop');
  running.add('a').add('b').add('c').add('d').add('e').add('f').add('g').add('h');
  q.offer('P', 'z', () => running.add('z'));
  assert.equal(q.drop('z'), true);
  assert.equal(q.isQueued('z'), false);
  assert.equal(q.drop('z'), false);
});

test('descendants: every level, parents first, a cycle cut', () => {
  const m = new Map([['b', 'a'], ['c', 'a'], ['d', 'b'], ['x', 'other'], ['a', 'd']]);
  assert.deepEqual(descendants(m, 'a'), ['b', 'c', 'd']);
  assert.deepEqual(descendants(m, 'other'), ['x']);
  assert.deepEqual(descendants(m, 'c'), []);
});

test('tree tokens: the main task carries its own plus every sub-session, each counted once', () => {
  const rows = [
    { id: 'main', tokens: 1000 },
    { id: 'a', parent: 'main', tokens: 200 }, // done
    { id: 'b', parent: 'main', tokens: 30 }, // stopped
    { id: 'a1', parent: 'a', tokens: 4 },
    { id: 'lone', tokens: 7 },
    { id: 'orphan', parent: 'gone', tokens: 5 },
  ];
  const t = treeTotals(rows);
  console.log(`main: own 1000 + children 200+30+4 = ${t.get('main')?.tokens}`);
  assert.deepEqual(t.get('main'), { tokens: 1234, children: 3 });
  assert.deepEqual(t.get('a'), { tokens: 204, children: 1 });
  assert.equal(t.has('lone'), false);
  assert.equal(t.has('b'), false);
});

test('model wish: honoured within the Spend share, otherwise the auto pick decides', () => {
  const shares = { claude: 50, gpt: 50 };
  assert.equal(wishWithinShare('gpt', shares, { claude: 600, gpt: 400 }), true, 'under its share');
  assert.equal(wishWithinShare('gpt', shares, { claude: 300, gpt: 700 }), false, 'over its share');
  assert.equal(wishWithinShare('kimi', shares, {}), false, 'share 0 while balancing');
  assert.equal(wishWithinShare('kimi', {}, { claude: 9 }), true, 'balancing off: the wish stands');
  assert.equal(wishWithinShare('gpt', shares, {}), true, 'no history yet');
});

test('withParent: senka_start / senka_fanout get the calling session as parent, over the model\'s own', async () => {
  const seen: Record<string, unknown>[] = [];
  const tool = (server: string, bareName: string) => ({ name: `mcp__${server}__${bareName}`, server, bareName, description: '', parameters: {} });
  const reg = {
    tools: [tool('senka', 'senka_start'), tool('senka', 'senka_fanout'), tool('senka', 'senka_status'), tool('other', 'senka_start')],
    connected: [], failed: [],
    call: async (_n: string, args: Record<string, unknown>) => { seen.push(args); return { ok: true, content: '' }; },
    retryFailed: async () => {}, visibleTo: () => reg, close: async () => {},
  } as unknown as McpRegistry;
  const v = withParent(reg, 'S1');
  await v.call('mcp__senka__senka_start', { prompt: 'x', parent: 'forged' });
  await v.call('mcp__senka__senka_fanout', { prompt: 'x' });
  await v.call('mcp__senka__senka_status', { session: 'y' });
  await v.call('mcp__other__senka_start', { prompt: 'x' });
  assert.deepEqual(seen.map((a) => a['parent']), ['S1', 'S1', undefined, undefined]);
});

test('personal folder is inherited by every descendant even while the parent is filtered out', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('  function sessionFolder(');
  const end = src.indexOf('  function folderFor(', start);
  const folder = new Function(src.slice(start, end) + '; return sessionFolder')();
  const rows = [{ id: 'main' }, { id: 'sub', parent: 'main' }, { id: 'leaf', parent: 'sub' }, { id: 'loose' }];
  const all = new Map(rows.map((r) => [r.id, r]));
  assert.deepEqual(rows.map((r) => folder(r, all, { main: 'house' })), ['house', 'house', 'house', '']);
  assert.equal(folder(rows[2], all, { main: 'interior' }), 'interior');
  assert.equal(folder(rows[2], all, {}), '');
});

test('personal folder window lives inside the shell, where the colours are, and is not dressed as the search field', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('  function folderDialog(');
  const dialog = src.slice(start, src.indexOf('  function renderFolderChips(', start));
  assert.ok(dialog.includes("$('.fo-shell').append(dialog)"));
  assert.doesNotMatch(dialog, /fo-rail-find/);
});

test('rail: sub-sessions nest under their main task, oldest first, the tree shows its tokens', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('  function nestSessions(');
  const end = src.indexOf('  function renderSessions(');
  const nest = new Function(`${src.slice(start, end)}; return nestSessions;`)() as (r: unknown[]) => { row: { id: string }; depth: number }[];
  const out = nest([
    { id: 'm', at: '1' },
    { id: 'b', parent: 'm', at: '3' },
    { id: 'a', parent: 'm', at: '2' },
    { id: 'a1', parent: 'a', at: '4' },
    { id: 'z', at: '0' },
    { id: 'loop1', parent: 'loop2', at: '5' },
    { id: 'loop2', parent: 'loop1', at: '6' },
  ]);
  assert.deepEqual(out.map((n) => `${n.row.id}:${n.depth}`), ['m:0', 'a:1', 'a1:2', 'b:1', 'z:0', 'loop1:0', 'loop2:1']);
});

test('rail: filtering a parent and an intermediate session keeps only their visible descendants nested', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('  function nestSessions(');
  const end = src.indexOf('  function renderSessions(');
  const nest = new Function(`${src.slice(start, end)}; return nestSessions;`)() as
    (shown: unknown[], all: unknown[]) => { row: { id: string }; depth: number }[];
  const a = { id: 'a', parent: 'main', at: '2' };
  const b = { id: 'b', parent: 'main', at: '3' };
  const c = { id: 'c', parent: 'middle', at: '5' };
  const other = { id: 'other' };
  const shown = [b, other, a, c];
  const all = [...shown, { id: 'main', done: true }, { id: 'middle', parent: 'main', at: '4', done: true }];
  assert.deepEqual(nest(shown, all).map(({ row, depth }) => [row.id, depth]), [
    ['a', 1], ['b', 1], ['c', 2], ['other', 0],
  ]);
});

test('rail: a folded task hides its sub-sessions, unfolding brings them back, and both remember the order', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('  function nestSessions(');
  const end = src.indexOf('  function renderSessions(');
  const lib = new Function(`${src.slice(start, end)}; return { nestSessions, foldSessions, moveSession };`)() as {
    nestSessions: (r: unknown[], all?: unknown[]) => { row: { id: string }; depth: number }[];
    foldSessions: (n: unknown[], c: Set<string>) => { row: { id: string }; depth: number; kids: boolean }[];
    moveSession: (shown: string[], old: string[], id: string, target: string, after: boolean) => string[];
  };
  const nested = lib.nestSessions([
    { id: 'm', at: '1' }, { id: 'a', parent: 'm', at: '2' }, { id: 'a1', parent: 'a', at: '3' }, { id: 'z', at: '0' },
  ]);
  const ids = (c: Set<string>) => lib.foldSessions(nested, c).map((n) => `${n.row.id}${n.kids ? '+' : ''}`);
  assert.deepEqual(ids(new Set()), ['m+', 'a+', 'a1', 'z']);
  assert.deepEqual(ids(new Set(['m'])), ['m+', 'z']);
  assert.deepEqual(ids(new Set(['a'])), ['m+', 'a+', 'z']);
  const filtered = lib.nestSessions(
    [{ id: 'm' }, { id: 'a', parent: 'm' }, { id: 'b', parent: 'hidden' }],
    [{ id: 'm' }, { id: 'a', parent: 'm' }, { id: 'b', parent: 'hidden' }, { id: 'hidden' }],
  );
  assert.deepEqual(lib.foldSessions(filtered, new Set(['m'])).map((n) => n.row.id), ['m', 'b']);
  const order = ['a', 'b', 'c'];
  assert.deepEqual(lib.moveSession(order, order, 'c', 'a', false), ['c', 'a', 'b']);
  assert.deepEqual(lib.moveSession(order, order, 'a', 'c', true), ['b', 'c', 'a']);
  assert.deepEqual(lib.moveSession(['a', 'b'], ['x', 'a', 'b'], 'a', 'a', false), ['x', 'a', 'b']);
  assert.deepEqual(lib.moveSession(['b', 'a'], ['b', 'x', 'a'], 'a', 'b', false), ['a', 'x', 'b']);
});

// --- the whole chain, through a real daemon ---------------------------------

/** Holds every turn until Stop aborts it. */
const holding: Provider = {
  id: 'stub',
  capabilities: [],
  async send(_m, _t, _s, signal): Promise<Turn> {
    await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
    return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'released' } }], stop: 'tools' };
  },
};

let rid = 1;
async function call(base: string, name: string, args: Record<string, unknown>) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: rid++, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = (await r.json()) as { result: { isError: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] } };
  return body.result;
}

async function until(what: string, ok: () => boolean, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('daemon: done on a task marks its whole tree; to-do brings back only the task', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subdone-'));
  const store = new Store(stateRoot);
  const open = (title: string, parent?: string) =>
    store.create(title, stateRoot, [], false, true, true, undefined, undefined, undefined, parent);
  const task = await open('task');
  const sub = await open('sub', task);
  const subSub = await open('sub of sub', sub);
  const other = await open('other task');
  const daemon = new Daemon({ port: 0, stateRoot, providers: [holding], system: 'test system' });
  const { port, close } = await daemon.start();
  const mark = async (done: boolean) =>
    (await (await fetch(`http://127.0.0.1:${port}/api/session/${task}/done`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ done }),
    })).json()) as { also: string[] };
  const flags = async () => Promise.all([task, sub, subSub, other].map(async (id) => (await store.load(id))?.done === true));
  try {
    assert.deepEqual((await mark(true)).also.sort(), [sub, subSub].sort());
    assert.deepEqual(await flags(), [true, true, true, false]);
    assert.deepEqual((await mark(false)).also, []);
    assert.deepEqual(await flags(), [false, true, true, false]);
  } finally {
    await close();
  }
});

test('daemon: 10 sub-sessions -> 8 run, 2 wait; a freed slot starts the next; Stop ends the tree; delete takes it with the count', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-sub-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-subw-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [holding], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const inner = daemon as unknown as { busy: Set<string>; childQueue: { waitingUnder(p: string): number; isQueued(id: string): boolean } };
  try {
    const made = await fetch(`${base}/api/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'main task', workDir: work, seedMessage: 'split it', goal: 'split it', doneWhen: 'all parts done', scope: [] }),
    });
    const parent = ((await made.json()) as { id: string }).id;

    const kids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await call(base, 'senka_start', { prompt: `part ${i}`, parent });
      assert.equal(r.isError, false, r.content[0]?.text);
      kids.push(r.structuredContent?.['session'] as string);
    }
    const runningKids = () => kids.filter((k) => inner.busy.has(k)).length;
    await until('8 running', () => runningKids() === 8);
    console.log(`after 10 senka_start: running ${runningKids()}, waiting ${inner.childQueue.waitingUnder(parent)}`);
    assert.equal(inner.childQueue.waitingUnder(parent), 2);
    const waiting = kids.filter((k) => inner.childQueue.isQueued(k));
    assert.deepEqual(waiting, kids.slice(8), 'the last two wait, in order');
    // A sub-session opened without a folder works in its parent's.
    const kid0 = (await (await fetch(`${base}/api/session/${kids[0]}`)).json()) as { workDir?: string };
    assert.equal(kid0.workDir, work);

    // One child stopped: its slot goes to the first in line.
    const one = await fetch(`${base}/api/session/${kids[0]}/stop`, { method: 'POST' });
    assert.equal(one.status, 200);
    await until('the 9th starts', () => inner.busy.has(kids[8]!));
    assert.equal(runningKids(), 8);
    assert.equal(inner.childQueue.waitingUnder(parent), 1);
    console.log(`after one child stopped: running ${runningKids()}, waiting ${inner.childQueue.waitingUnder(parent)}`);

    // The rail: the main task counts all 10 below it.
    const st = (await (await fetch(`${base}/api/status`)).json()) as { sessions: { id: string; parent?: string; children?: number }[] };
    assert.equal(st.sessions.find((s) => s.id === parent)?.children, 10);
    assert.equal(st.sessions.filter((s) => s.parent === parent).length, 10);

    // Stop on the main task: every child stops, the line is emptied.
    const stopped = (await (await fetch(`${base}/api/session/${parent}/stop`, { method: 'POST' })).json()) as Record<string, unknown>;
    assert.equal(stopped['unstarted'], 1);
    assert.equal(inner.childQueue.waitingUnder(parent), 0);
    await until('nothing runs', () => runningKids() === 0);
    await new Promise((r) => setTimeout(r, 300));
    console.log(`after Stop on the task: running ${runningKids()}, waiting ${inner.childQueue.waitingUnder(parent)}, stop said ${JSON.stringify(stopped)}`);
    assert.equal(runningKids(), 0, 'no slot freed by the stop started a waiting child');
    assert.equal(inner.busy.has(kids[9]!), false);

    // Delete: refused without the count, refused with a wrong one, done with the true one.
    const bare = await fetch(`${base}/api/session/${parent}`, { method: 'DELETE' });
    const bareBody = (await bare.json()) as { children?: number; error?: string };
    assert.equal(bare.status, 409);
    assert.equal(bareBody.children, 10);
    const wrong = await fetch(`${base}/api/session/${parent}?children=9`, { method: 'DELETE' });
    assert.equal(wrong.status, 409);
    const right = await fetch(`${base}/api/session/${parent}?children=10`, { method: 'DELETE' });
    assert.equal(right.status, 200);
    console.log(`delete: bare -> 409 (${bareBody.error}); children=9 -> ${wrong.status}; children=10 -> ${right.status}`);
    for (const id of [parent, ...kids]) {
      assert.equal((await fetch(`${base}/api/session/${id}`)).status, 404, `${id} is gone`);
    }
  } finally {
    await close();
  }
});

async function mainTask(base: string, work: string, parent?: string): Promise<string> {
  const r = await fetch(`${base}/api/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'main task', workDir: work, seedMessage: 'split it', goal: 'split it', doneWhen: 'all parts done', scope: [], ...(parent !== undefined ? { parent } : {}) }),
  });
  assert.ok(r.ok, `POST /api/session -> ${r.status}`);
  return ((await r.json()) as { id: string }).id;
}

test('daemon: approving five plans starts five jobs, each under the session that approved them', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-approved-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-approved-work-'));
  const start = 'mcp__senka__senka_start';
  const approval = 'Plan approved. Carry it out to the end.';
  const started = new Set<number>();
  const jobs: string[] = [];
  let base = '';
  let competingChild = '';
  const registry: McpRegistry = {
    tools: [{ name: start, server: 'senka', bareName: 'senka_start', description: 'Start a Senka session', parameters: {} }],
    connected: ['senka'],
    failed: [],
    async call(_name, args) {
      const result = await call(base, 'senka_start', args);
      assert.equal(result.isError, false, result.content[0]?.text);
      jobs.push(String(result.structuredContent?.['session']));
      return { text: result.content[0]?.text ?? '', images: [] };
    },
    async retryFailed() {},
    visibleTo() { return this; },
    async close() {},
  };
  const provider: Provider = {
    id: 'stub',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const last = messages.at(-1);
      if (last?.role === 'user' && last.content === approval) {
        const toolCalls = Array.from({ length: 5 }, (_, i) => ({
          id: `start-${i}`, name: start, input: {
            prompt: `Implement approved plan ${i}`,
            ...(i === 0 ? {} : { parent: competingChild }),
          },
        }));
        return { text: '', toolCalls, stop: 'tools' };
      }
      const plan = last?.role === 'user' && /^Implement approved plan (\d)$/.exec(last.content);
      if (plan) started.add(Number(plan[1]));
      return { text: '', toolCalls: [{ id: 'finish', name: 'done', input: { report: 'done' } }], stop: 'tools' };
    },
  };
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [provider], system: `Test: use ${start} for each approved plan.`, judgeWaitMs: 0,
    mcpRoster: { registryFor: async () => registry, close: async () => {} } as never,
  });
  const { port, close } = await daemon.start();
  base = `http://127.0.0.1:${port}`;
  const post = (path: string, body: Record<string, unknown>) => fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const parent = await mainTask(base, work);
    competingChild = await mainTask(base, work, parent);
    assert.ok((await post(`/api/session/${parent}/mode`, { planOnly: true })).ok);
    assert.ok((await post(`/api/session/${parent}/mode`, { planOnly: false })).ok);
    assert.ok((await post(`/api/session/${parent}/send`, { text: approval })).ok);
    await until('all five approved plans start', () => started.size === 5, 10_000);
    assert.deepEqual([...started].sort(), [0, 1, 2, 3, 4]);
    assert.equal(jobs.length, 5);
    assert.equal(new Set(jobs).size, 5);
    const { sessions } = (await (await fetch(`${base}/api/status`)).json()) as { sessions: { id: string; parent?: string }[] };
    assert.deepEqual(jobs.map((id) => sessions.find((s) => s.id === id)?.parent), Array(5).fill(parent));
  } finally {
    await close();
  }
});

test('daemon: senka_fanout sub-sessions take the same 8 slots; Stop on the task leaves 0 running, 0 waiting', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subf-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-subfw-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [holding], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const inner = daemon as unknown as { busy: Set<string>; childQueue: { waitingUnder(p: string): number; isQueued(id: string): boolean } };
  try {
    const parent = await mainTask(base, work);
    const kids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const r = await call(base, 'senka_fanout', { prompt: `part ${i}`, parent, providers: ['stub'] });
      assert.equal(r.isError, false, r.content[0]?.text);
      kids.push(r.structuredContent?.['session'] as string);
    }
    const runningKids = () => kids.filter((k) => inner.busy.has(k)).length;
    await until('8 fan-outs running', () => runningKids() === 8);
    await new Promise((r) => setTimeout(r, 200));
    console.log(`after 10 senka_fanout: running ${runningKids()}, waiting ${inner.childQueue.waitingUnder(parent)}`);
    assert.equal(runningKids(), 8);
    assert.equal(inner.childQueue.waitingUnder(parent), 2);

    const stopped = (await (await fetch(`${base}/api/session/${parent}/stop`, { method: 'POST' })).json()) as Record<string, unknown>;
    assert.equal(inner.childQueue.waitingUnder(parent), 0);
    await until('no fan-out runs', () => runningKids() === 0);
    await new Promise((r) => setTimeout(r, 300));
    console.log(`after Stop on the task: running ${runningKids()}, waiting ${inner.childQueue.waitingUnder(parent)}, stop said ${JSON.stringify(stopped)}`);
    assert.equal(runningKids(), 0);
    assert.equal(stopped['unstarted'], 2);
  } finally {
    await close();
  }
});

test('daemon: a model wish over its Spend share runs on the auto pick, one within its share on the wished model', async () => {
  const served = new Map<string, string>();
  const stub = (id: string): Provider => ({
    id,
    capabilities: [],
    async send(messages): Promise<Turn> {
      const m = /wish-(\w+)/.exec(JSON.stringify(messages));
      if (m !== null && !served.has(m[1]!)) served.set(m[1]!, id);
      return { text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
    },
  });
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subw2-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-subw2w-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub('pa'), stub('pb'), stub('pc')], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const bal = (daemon as unknown as { balance: { setShares(v: unknown): Promise<void>; record(p: string, n: number): Promise<void> } }).balance;
  try {
    // Spend: pa 34 %, pb 33 %, pc 33 %. Used: pa 75 % (over), pb 0 % (the auto pick), pc 25 % (under).
    await bal.setShares({ pa: 34, pb: 33, pc: 33 });
    await bal.record('pa', 900);
    await bal.record('pc', 300);
    const parent = await mainTask(base, work);
    for (const [tag, provider] of [['over', 'pa'], ['under', 'pc']] as const) {
      const r = await call(base, 'senka_start', { prompt: `wish-${tag} answer briefly`, parent, provider });
      assert.equal(r.isError, false, r.content[0]?.text);
    }
    await until('both answered', () => served.size === 2);
    console.log(`wished pa (over its share) -> ran on ${served.get('over')}; wished pc (within its share) -> ran on ${served.get('under')}`);
    assert.equal(served.get('over'), 'pb', 'over the share: the auto pick decides');
    assert.equal(served.get('under'), 'pc', 'within the share: the wish stands');
  } finally {
    await close();
  }
});

test('daemon: after a restart the tree is known before any rail read -- bare DELETE names the count, Stop reaches the children', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-subr-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-subrw-'));
  let parent = '';
  const kids: string[] = [];
  {
    const d = new Daemon({ port: 0, stateRoot, providers: [holding], system: 'test system' });
    const { port, close } = await d.start();
    const base = `http://127.0.0.1:${port}`;
    parent = await mainTask(base, work);
    for (let i = 0; i < 3; i++) kids.push(await mainTask(base, work, parent));
    await close();
  }
  const daemon = new Daemon({ port: 0, stateRoot, providers: [holding], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const inner = daemon as unknown as { busy: Set<string> };
  try {
    // No /api/status anywhere in this test.
    for (const k of kids) {
      const r = await call(base, 'senka_send', { session: k, text: 'go on' });
      assert.equal(r.isError, false, r.content[0]?.text);
    }
    await until('3 children running', () => kids.every((k) => inner.busy.has(k)));
    const bare = await fetch(`${base}/api/session/${parent}`, { method: 'DELETE' });
    const bareBody = (await bare.json()) as { children?: number };
    const stopped = (await (await fetch(`${base}/api/session/${parent}/stop`, { method: 'POST' })).json()) as { stoppedChildren?: number };
    console.log(`after restart: bare DELETE -> ${bare.status} children ${bareBody.children}; Stop -> stoppedChildren ${stopped.stoppedChildren}`);
    assert.equal(bare.status, 409);
    assert.equal(bareBody.children, 3);
    assert.equal(stopped.stoppedChildren, 3);
    await until('nothing runs', () => kids.every((k) => !inner.busy.has(k)));
  } finally {
    await close();
  }
});

test('rail: a redraw waits while a row is being dragged, and runs once the row is gone', () => {
  const src = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
  const start = src.indexOf('  function renderSessions(');
  const body = src.slice(start, src.indexOf('    // Drawn off-screen', start));
  let drawn = 0;
  const state = { dragRow: { isConnected: true }, dragMissed: false };
  const render = new Function('state', 'draw', `${body} draw(); } return renderSessions;`)(state, () => drawn++) as () => void;
  render();
  assert.deepEqual([drawn, state.dragMissed], [0, true]);
  state.dragRow.isConnected = false;
  render();
  assert.equal(drawn, 1);
});
