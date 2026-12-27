/**
 * A side question while a turn runs (docs/PLAN-usputno-pitanje.md): answered by
 * its own call with no tools, never seen by the worker, never replayed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';
import { toMessages, type Record_, type SessionSnapshot } from './state.ts';

const say = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });
const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
type Rec = Record<string, unknown>;

test('a side question is answered apart: the worker never sees it, the inbox stays empty, no turn is added', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-btw-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-btw-work-'));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let called!: () => void;
  const started = new Promise<void>((r) => (called = r));
  const seen: string[] = [];
  const asideTools: number[] = [];
  let calls = 0;
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages, tools, system): Promise<Turn> {
      calls++;
      if (calls === 1) {
        seen.push(...messages.map((m) => String(m.content)));
        called();
        await held;
        seen.push(...messages.map((m) => String(m.content)));
        return say('the task is done');
      }
      asideTools.push(tools.length);
      assert.match(system, /REPLY LANGUAGE: Serbian/);
      assert.ok(messages.some((m) => String(m.content).includes('start the task')), 'the side call sees the session so far');
      return say('Because B was cheaper.');
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const saved = await fetch(`${base}/api/profile/language`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lang: 'sr' }) });
    assert.equal(saved.status, 200);
    const idle = await post(`${base}/api/session/${id}/btw`, { text: 'why?' });
    assert.equal(idle.status, 409, 'nothing runs: send it as an ordinary message');
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'start the task', detach: true })).status, 200);
    await started;
    const [a, b] = await Promise.all([post(`${base}/api/session/${id}/btw`, { text: 'Why did you pick B?' }), post(`${base}/api/session/${id}/btw`, { text: 'and again?' })]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409], 'one side question at a time');
    const ok = (await (a.status === 200 ? a : b).json()) as Rec;
    assert.equal(ok['answer'], 'Because B was cheaper.');
    assert.deepEqual(asideTools, [0], 'the side call has no tools');
    release();
    for (let i = 0; i < 100; i++) {
      const recs = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
      if (recs.some((r) => r['t'] === 'outcome')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const recs = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
    assert.ok(!seen.some((s) => s.includes('Why did you pick B?')), 'the worker never got the question');
    assert.equal(recs.filter((r) => r['t'] === 'user').length, 1, 'no message was added to the turn');
    assert.equal(recs.filter((r) => r['t'] === 'outcome').length, 1);
    const aside = recs.filter((r) => r['t'] === 'aside');
    assert.equal(aside.length, 1);
    assert.equal(aside[0]!['question'], 'Why did you pick B?');
    assert.equal(aside[0]!['provider'], 'alpha');
  } finally {
    await close();
  }
});

test('toMessages never replays a side question', () => {
  const snap = {
    records: [
      { t: 'user', at: 'u1', text: 'go' },
      { t: 'aside', at: 'a1', question: 'why?', answer: 'because', provider: 'x', tokens: 3 },
    ] as unknown as Record_[],
  } as unknown as SessionSnapshot;
  const text = toMessages(snap).map((m) => String(m.content)).join('\n');
  assert.ok(text.includes('go'));
  assert.ok(!text.includes('why?') && !text.includes('because'));
});

test('the panel asks aside only while a turn runs, takes /btw, draws the answer, and Settings has the model', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const css = await readFile(new URL('../web/app.css', import.meta.url), 'utf8');
  const settings = await readFile(new URL('../web/settings.js', import.meta.url), 'utf8');
  assert.match(app, /\/api\/session\/\$\{id\}\/btw/);
  assert.match(app, /if \(fromComposer && btw && joining && attached\.length === 0\) return askAside\(btw\[1\]\);/);
  assert.match(app, /btwBtn\.hidden = !\(state\.busy && typed\)/);
  assert.match(app, /case 'aside':/);
  assert.match(app, /r\.t === 'aside'/);
  assert.match(app, /settings\.load\(\)\?\.preferAside/);
  assert.match(css, /\.fo-aside \{/);
  assert.match(settings, /key: 'preferAside'/);
});

test('Chat while a turn runs: answered on the stream with at most web search, the turn goes on untouched', async () => {
  const { liveText } = await import('./cli-live.ts');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-btwchat-state-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-btwchat-work-'));
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let called!: () => void;
  const started = new Promise<void>((r) => (called = r));
  const chats: { tools: string[]; system: string; said: string }[] = [];
  let first = true;
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(messages, tools, system): Promise<Turn> {
      if (first) {
        first = false;
        called();
        await held;
        return say('the task is done');
      }
      chats.push({ tools: tools.map(t => t.name), system, said: messages.map((m) => String(m.content)).join('\n') });
      liveText.getStore()?.('Zdra');
      liveText.getStore()?.('vo.');
      return say('Zdravo.');
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const sse = new AbortController();
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const records = async (): Promise<Rec[]> => ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
    await post(`${base}/api/session/${id}/send`, { text: 'start the task', detach: true });
    await started;
    const before = (await records()).filter((r) => r['t'] !== 'aside').length;
    const events: Rec[] = [];
    const stream = await fetch(`${base}/api/session/${id}/events`, { signal: sse.signal });
    const reading = (async () => {
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of stream.body!) {
        buf += dec.decode(chunk as Uint8Array, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const l of lines) if (l.startsWith('data: ')) events.push(JSON.parse(l.slice(6)) as Rec);
        if (events.filter((e) => e['type'] === 'aside').length === 2) return;
      }
    })();
    for (const q of ['prvo pitanje', 'drugo pitanje']) {
      const r = await post(`${base}/api/session/${id}/btw`, { text: q, chat: true });
      assert.equal(r.status, 200);
      assert.equal(((await r.json()) as Rec)['answer'], 'Zdravo.');
    }
    await reading;
    // All of it happened while the worker was still held.
    const mine = events.filter((e) => String(e['type']).startsWith('aside'));
    assert.deepEqual(mine.map((e) => e['text'] ?? e['answer']), ['Zdra', 'vo.', 'Zdravo.', 'Zdra', 'vo.', 'Zdravo.']);
    assert.ok(!events.some((e) => ['tool', 'result', 'plan', 'outcome'].includes(String(e['type']))), 'no step, no tool, no plan');
    assert.ok(chats.every(c => c.tools.every(name => name === 'web_search')));
    assert.match(chats[0]!.system, /CHAT MODE/);
    assert.match(chats[1]!.said, /prvo pitanje\nZdravo\.\ndrugo pitanje$/, 'the chat remembers what was said in it');
    assert.equal((await records()).filter((r) => r['t'] !== 'aside').length, before, 'nothing but the asides was written');
    release();
    for (let i = 0; i < 200 && !(await records()).some((r) => r['t'] === 'outcome'); i++) await new Promise((r) => setTimeout(r, 50));
    const end = (await records()).filter((r) => r['t'] === 'outcome');
    assert.equal(end.length, 1);
    assert.match(String(end[0]!['report']), /the task is done/);
  } finally {
    release();
    sse.abort();
    await close();
  }
});

test('the composer empties on the click; refused words come back, taken ones do not', async () => {
  const app = (await readFile(new URL('../web/app.js', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const at = app.indexOf('  async function askAside(');
  const fn = app.slice(at, app.indexOf('\n  }\n', at) + 4);
  const run = async (status: number | null): Promise<{ during: string; drawnDuring: number; after: string; ok: boolean }> => {
    const input = { value: ' gde smo stali? ' };
    const drawn = new Set<unknown>();
    let during = 'never sent';
    let drawnDuring = 0;
    const host = {
      api: async () => {
        during = input.value;
        drawnDuring = drawn.size;
        if (status !== null) throw Object.assign(new Error('no'), { status });
      },
    };
    const box = (): unknown => {
      const el = { remove: () => drawn.delete(el) };
      drawn.add(el);
      return el;
    };
    const none = (): void => undefined;
    const ask = new Function('input', 'host', 'asideBox', 'state', 'settings', 'modelSel', 'modelIdSel', 'effortSel', 'grow', 'updateResume', 'pinLog', 'turn', 'settleAside', 'tr', `let asideOpen = null;\n${fn}\nreturn askAside;`)(
      input, host, box, { sessionId: 's1' }, null, { value: '' }, { value: '' }, { value: '' }, none, none, none, none, none, (en: string) => en,
    ) as (q: string, chat: boolean) => Promise<boolean>;
    const ok = await ask(input.value, true);
    return { during, drawnDuring, after: input.value, ok };
  };
  assert.deepEqual(await run(null), { during: '', drawnDuring: 1, after: '', ok: true });
  assert.deepEqual(await run(409), { during: '', drawnDuring: 1, after: 'gde smo stali?', ok: false });
  assert.deepEqual(await run(502), { during: '', drawnDuring: 1, after: '', ok: true });
});
