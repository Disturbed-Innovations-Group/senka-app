/**
 * /api/session/:id/repair through a real daemon: GET only looks, POST moves a
 * stale main checkout and answers with the scan as it is AFTER the click.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const idle: Provider = { id: 'claude', capabilities: [], async send() { return { text: 'done', toolCalls: [], stop: 'end' as const }; } };

test('repair: GET reports the stale checkout without moving it, POST moves it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-repair-'));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('checkout', '-q', '-b', 'development');
  await writeFile(join(dir, 'a.txt'), 'two', 'utf8');
  g('commit', '-qam', 'two');
  g('checkout', '-q', '--detach', 'main');
  const head = () => String(g('rev-parse', 'HEAD').stdout).trim();
  const dev = String(g('rev-parse', 'development').stdout).trim();
  const old = head();

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-repair-state-'));
  const ownDir = await mkdtemp(join(tmpdir(), 'senka-repair-own-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [idle], system: 'test system', ownDir });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const id = await new Store(stateRoot).create('repair', dir, []);

    const look = (await (await fetch(`${base}/api/session/${id}/repair`)).json()) as {
      ok: boolean; fixable: number; findings: { kind: string; fixable: boolean }[];
    };
    assert.equal(look.ok, true);
    assert.equal(look.fixable, 1, JSON.stringify(look));
    assert.equal(look.findings[0]?.kind, 'stale-checkout');
    assert.equal(head(), old, 'GET moved nothing');

    const r = await fetch(`${base}/api/session/${id}/repair`, { method: 'POST', body: '{}' });
    assert.equal(r.status, 200);
    const done = (await r.json()) as { fixable: number; outcomes: { kind: string; result: string; detail: string }[] };
    assert.equal(done.outcomes.find((o) => o.kind === 'stale-checkout')?.result, 'fixed');
    assert.equal(head(), dev, 'the checkout is on the development tip');
    assert.equal(done.fixable, 0, 'the answer is the scan after the click');

    const again = (await (await fetch(`${base}/api/session/${id}/repair`)).json()) as { fixable: number };
    assert.equal(again.fixable, 0, 'GET answers the fresh scan the click cached');

    const unknown = await fetch(`${base}/api/session/00000000-0000-4000-8000-000000000000/repair`);
    assert.equal(unknown.status, 404);
  } finally {
    await close();
  }
});
