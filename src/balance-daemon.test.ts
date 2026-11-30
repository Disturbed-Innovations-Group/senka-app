/**
 * The balance through the real daemon: shares set over HTTP, auto turns sent,
 * and the provider that actually ANSWERED counted -- not what the picker said
 * it would choose. A picker that is right while the router quietly ignores its
 * preference would pass every unit test in balance.test.ts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-balance-d-'));

function counting(id: string, calls: string[]): Provider {
  return {
    id,
    capabilities: [],
    async send(): Promise<Turn> {
      calls.push(id);
      return {
        text: '',
        toolCalls: [{ id: 'c1', name: 'done', input: { report: 'ok' } }],
        stop: 'tools',
        usage: { inputTokens: 900, outputTokens: 100, cachedTokens: 0 },
        model: 'test-model',
      };
    },
  };
}

const json = async (r: Response) => ({ status: r.status, body: (await r.json()) as Record<string, unknown> });

async function boot(stateRoot?: string) {
  const calls: string[] = [];
  const state = stateRoot ?? (await root());
  const daemon = new Daemon({ port: 0, stateRoot: state, providers: [counting('claude', calls), counting('gpt', calls)], system: 's' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const send = async (id: string, text: string) => {
    await fetch(`${base}/api/session/${id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
  };
  const session = async () =>
    ((await (await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', workDir: await root(), scope: [] }) })).json()) as { id: string }).id;
  const put = (shares: unknown) =>
    fetch(`${base}/api/balance`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ shares }) }).then(json);
  return { calls, base, send, session, put, close, state };
}

test('with no shares, auto keeps going to the first vendor', async () => {
  const d = await boot();
  try {
    const id = await d.session();
    for (let i = 0; i < 3; i++) await d.send(id, `fix typo ${i}`);
    assert.deepEqual(d.calls, ['claude', 'claude', 'claude']);
  } finally {
    await d.close();
  }
});

test('50/50 shares alternate the provider that answers, and the usage is counted', async () => {
  const d = await boot();
  try {
    const r = await d.put({ claude: 50, gpt: 50 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const id = await d.session();
    for (let i = 0; i < 4; i++) await d.send(id, `fix typo ${i}`);
    assert.deepEqual(d.calls, ['claude', 'gpt', 'claude', 'gpt']);

    const snap = (await json(await fetch(`${d.base}/api/balance`))).body as { used: Record<string, number>; shares: Record<string, number> };
    assert.deepEqual(snap.shares, { claude: 50, gpt: 50 });
    assert.equal(snap.used['claude'], 2000);
    assert.equal(snap.used['gpt'], 2000);
  } finally {
    await d.close();
  }
});

test('a 0 share keeps auto off that provider; shares and usage survive a restart', async () => {
  const first = await boot();
  try {
    await first.put({ claude: 0, gpt: 100 });
    const id = await first.session();
    for (let i = 0; i < 2; i++) await first.send(id, `fix typo ${i}`);
    assert.deepEqual(first.calls, ['gpt', 'gpt']);
  } finally {
    await first.close();
  }
  const disk = JSON.parse(await readFile(join(first.state, 'balance.json'), 'utf8')) as { shares: Record<string, number> };
  assert.deepEqual(disk.shares, { claude: 0, gpt: 100 });

  const again = await boot(first.state);
  try {
    const snap = (await json(await fetch(`${again.base}/api/balance`))).body as { used: Record<string, number> };
    assert.equal(snap.used['gpt'], 2000, 'the week of usage came back');
    const id = await again.session();
    await again.send(id, 'fix another typo');
    assert.deepEqual(again.calls, ['gpt']);
  } finally {
    await again.close();
  }
});

test('shares that do not add up to 100 are refused and change nothing', async () => {
  const d = await boot();
  try {
    await d.put({ claude: 70, gpt: 30 });
    const bad = await d.put({ claude: 70, gpt: 20 });
    assert.equal(bad.status, 400);
    assert.match(String(bad.body['error']), /add up to 100/);
    const snap = (await json(await fetch(`${d.base}/api/balance`))).body as { shares: Record<string, number> };
    assert.deepEqual(snap.shares, { claude: 70, gpt: 30 });
  } finally {
    await d.close();
  }
});
