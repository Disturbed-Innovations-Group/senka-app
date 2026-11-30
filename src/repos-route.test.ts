/**
 * The picker's folder list (daemon.ts `/api/repos`, recent-repos.ts) holds ONLY
 * what the owner added by hand.
 *
 * Measured 2026-10-01: session creation used to write every `workDir` into the
 * list, so each session worktree and System32 showed up in the picker. Now a
 * session writes nothing there; `POST /api/repos` is the one way in, and a
 * save that did not happen is said rather than answered "ok".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const idle: Provider = {
  id: 'claude',
  capabilities: ['shell', 'repo', 'write', 'judgement'],
  async send(): Promise<Turn> {
    return { text: 'ok', toolCalls: [], stop: 'end' };
  },
};

async function boot(): Promise<{ base: string; stateRoot: string; close: () => Promise<void> }> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-repos-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [idle], system: 't' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, stateRoot, close };
}

const post = async (u: string, b: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
  const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
};
const repos = async (base: string): Promise<string[]> => ((await (await fetch(`${base}/api/repos`)).json()) as { repos: string[] }).repos;

test('a session does not put its folder in the picker; adding one by hand does', async () => {
  const { base, close } = await boot();
  try {
    const work = await mkdtemp(join(tmpdir(), 'senka-repos-work-'));
    const made = await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    assert.equal(made.status, 200);
    assert.equal((await repos(base)).includes(work), false, 'a session workDir is not offered');

    const typed = await mkdtemp(join(tmpdir(), 'senka-repos-typed-'));
    const added = await post(`${base}/api/repos`, { repo: typed });
    assert.equal(added.status, 200);
    assert.equal(added.body['ok'], true);
    assert.deepEqual(await repos(base), [typed], 'only the folder added by hand');

    const empty = await post(`${base}/api/repos`, { repo: '  ' });
    assert.equal(empty.status, 400);
  } finally {
    await close();
  }
});

test('a save that did not happen is said, not answered "ok"', async () => {
  // A FOLDER where the list file belongs: rememberRepo cannot write it, on any OS.
  const { base, stateRoot, close } = await boot();
  try {
    await mkdir(join(stateRoot, 'typed-repos.json'), { recursive: true });
    const r = await post(`${base}/api/repos`, { repo: '/some/where' });
    assert.equal(r.status, 500);
    assert.equal(r.body['ok'], false);
  } finally {
    await close();
  }
});
