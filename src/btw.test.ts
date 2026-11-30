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
    async send(messages, tools): Promise<Turn> {
      calls++;
      if (calls === 1) {
        seen.push(...messages.map((m) => String(m.content)));
        called();
        await held;
        seen.push(...messages.map((m) => String(m.content)));
        return say('the task is done');
      }
      asideTools.push(tools.length);
      assert.ok(messages.some((m) => String(m.content).includes('start the task')), 'the side call sees the session so far');
      return say('Because B was cheaper.');
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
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
  assert.match(app, /if \(btw && joining && attached\.length === 0\) return askAside\(btw\[1\]\);/);
  assert.match(app, /btwBtn\.hidden = !\(state\.busy && typed\)/);
  assert.match(app, /case 'aside':/);
  assert.match(app, /r\.t === 'aside'/);
  assert.match(app, /settings\.load\(\)\?\.preferAside/);
  assert.match(css, /\.fo-aside \{/);
  assert.match(settings, /key: 'preferAside'/);
});
