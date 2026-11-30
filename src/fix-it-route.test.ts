/**
 * /api/session/:id/fix through a real daemon: the button's route hands a
 * failed turn to a DIFFERENT worker through the ordinary send path, and
 * refuses when there is nothing to fix.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { FIX_MARK, failureSignature } from './fix-it.ts';
import { repoRoot } from './worktree.ts';
import type { Provider } from './providers.ts';

/**
 * The permanent-fix folders this failure would get in Senka's REAL repository
 * (`<main checkout>-wt/permfixN-<signature>`), the place the daemon reaches
 * whatever its temporary state folder. Null outside a repository.
 */
async function permfixFolders(signature: string): Promise<number | null> {
  const main = await repoRoot(dirname(fileURLToPath(import.meta.url)));
  if (main === null) return null;
  const names = await readdir(`${main}-wt`).catch(() => [] as string[]);
  return names.filter((n) => /^permfix\d*-/.test(n) && n.endsWith(signature)).length;
}

const STALL = 'Ended by the stall check: web/app.css was read 12 times without changing in between, after being told at 8.';

function worker(id: string, seen: string[]): Provider {
  return {
    id,
    capabilities: [],
    async send() {
      seen.push(id);
      return { text: 'done', toolCalls: [], stop: 'end' as const };
    },
  };
}

test('fix hands a stalled Gemini turn to another worker, and refuses when nothing failed', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-fix-'));
  const seen: string[] = [];
  const daemon = new Daemon({ port: 0, stateRoot, providers: [worker('gemini', seen), worker('claude', seen)], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const store = new Store(stateRoot);
    // Outside any repository: a finished turn there starts no auto-commit.
    const id = await store.create('fix', await mkdtemp(join(tmpdir(), 'senka-fix-work-')), []);
    const at = new Date().toISOString();
    await store.append(id, { t: 'user', at, text: 'popravi mobilni prikaz' });
    await store.append(id, { t: 'outcome', at, provider: 'gemini', status: 'failed', report: STALL });

    const preview = (await (await fetch(`${base}/api/session/${id}/fix`)).json()) as Record<string, unknown>;
    assert.equal(preview['ok'], true);
    assert.equal(preview['prefer'], 'claude', 'never the vendor that stalled');
    assert.equal(preview['attempt'], 1);
    assert.equal(preview['limit'], 2, 'the panel shows the daemon limit, not its own copy');
    assert.equal(preview['kind'], 'stall');
    assert.equal(preview['permanent'], false, 'a daemon not told to (opts.permanentFixes) never offers a permanent fix');
    assert.equal(seen.length, 0, 'GET only says what would happen');

    // A click carrying a plan other than the one the daemon would run now --
    // the button was drawn before something changed -- starts nothing.
    const stale = await fetch(`${base}/api/session/${id}/fix`, { method: 'POST', body: JSON.stringify({ prefer: 'gemini', attempt: 1 }) });
    assert.equal(stale.status, 409);
    assert.match(String(((await stale.json()) as { error: string }).error), /things changed since the button was drawn/);
    assert.equal(seen.length, 0, 'a stale click reached no worker');
    assert.equal(((await store.load(id))?.records ?? []).filter((x) => x.t === 'user').length, 1, 'and wrote no brief');

    // Measured 2026-10-15: this very click made one `permfixN-stall-8efcd3f8`
    // worktree and branch in the real repository per proof run -- 102 of them.
    const signature = failureSignature('stall', STALL);
    const before = await permfixFolders(signature);
    const r = await fetch(`${base}/api/session/${id}/fix`, { method: 'POST', body: JSON.stringify({ prefer: 'claude', attempt: 1 }) });
    assert.equal(r.status, 200);
    assert.equal(await permfixFolders(signature), before, 'the click left no worktree in the real repository');
    assert.ok(seen.includes('claude'), 'the fix reached the other worker');
    assert.ok(!seen.includes('gemini'), 'and not the one that failed');

    const snap = await store.load(id);
    const users = (snap?.records ?? []).filter((x) => x.t === 'user') as { text: string }[];
    assert.equal(users.length, 2);
    assert.ok(users[1]!.text.startsWith(FIX_MARK), 'logged as the recovery brief');
    assert.match(users[1]!.text, /popravi mobilni prikaz/, 'carrying the original task');

    // The fix turn finished: there is nothing left to fix.
    const after = await fetch(`${base}/api/session/${id}/fix`, { method: 'POST', body: '{}' });
    assert.equal(after.status, 409);
    assert.equal(((await after.json()) as { ok: boolean }).ok, false);

    const unknown = await fetch(`${base}/api/session/00000000-0000-4000-8000-000000000000/fix`, { method: 'POST', body: '{}' });
    assert.equal(unknown.status, 404);
  } finally {
    await close();
  }
});

test('a fix runs at least at the class of the turn it continues, whatever its brief reads like', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-fix-class-'));
  const seen: string[] = [];
  const daemon = new Daemon({ port: 0, stateRoot, providers: [worker('gemini', seen), worker('claude', seen)], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const store = new Store(stateRoot);
    const id = await store.create('fix', await mkdtemp(join(tmpdir(), 'senka-fix-class-work-')), []);
    const at = new Date().toISOString();
    await store.append(id, { t: 'user', at, text: 'hi' });
    await store.append(id, { t: 'route', at, klass: 'frontier', provider: 'gemini', reason: 'test' } as never);
    await store.append(id, { t: 'outcome', at, provider: 'gemini', status: 'failed', report: STALL });

    const r = await fetch(`${base}/api/session/${id}/fix`, { method: 'POST', body: JSON.stringify({ prefer: 'claude', attempt: 1 }) });
    assert.equal(r.status, 200);
    const routes = ((await store.load(id))?.records ?? []).filter((x) => x.t === 'route') as { klass: string; provider: string }[];
    assert.equal(routes.length, 2, 'the fix turn wrote its own route line');
    assert.equal(routes[1]!.provider, 'claude');
    assert.equal(routes[1]!.klass, 'frontier', 'not re-guessed from the brief');
  } finally {
    await close();
  }
});
