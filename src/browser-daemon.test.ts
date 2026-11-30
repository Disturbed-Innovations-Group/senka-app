/**
 * The browser through the whole daemon: a turn's worker is OFFERED the tools,
 * an owner turn (loopback) opens a local page, reads it, sees a screenshot as
 * an image on its tool message, cannot open the daemon's own port, and the
 * browser is gone when the session is deleted.
 *
 * Scripted provider, real daemon, real headless browser (skipped, loudly, on a
 * machine with none).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { findBrowser, CLOSE_BUDGET_MS } from './browser.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

const found = findBrowser();
const skip = 'why' in found ? `NO BROWSER ON THIS MACHINE -- daemon browser test skipped: ${found.why}` : false;
if (skip !== false) console.error(skip);

interface Seen {
  offered: string[];
  results: { content: string; images: number }[];
  calls: number;
}

function scripted(steps: readonly { name: string; input: Record<string, unknown> }[]): Provider & Seen {
  const offered: string[] = [];
  const results: { content: string; images: number }[] = [];
  let step = 0;
  const p = {
    id: 'scripted',
    capabilities: [] as readonly string[],
    offered,
    results,
    calls: 0,
    async send(messages: readonly Message[], tools: readonly ToolDefinition[]): Promise<Turn> {
      p.calls++;
      offered.length = 0;
      offered.push(...tools.map((t) => t.name));
      results.length = 0;
      for (const m of messages) if (m.role === 'tool') results.push({ content: m.content, images: m.images?.length ?? 0 });
      const s = steps[step++];
      if (s !== undefined) return { text: '', toolCalls: [{ id: `c${step}`, name: s.name, input: s.input }], stop: 'tools' };
      return { text: 'finished', toolCalls: [], stop: 'end' };
    },
  };
  return p;
}

test('daemon: an owner turn drives the browser end to end; the daemon port is refused; delete closes it', { skip, timeout: 480_000 }, async () => {
  const page = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Probe</title><h1>daemon browser probe</h1><button>Go</button>'));
  await new Promise<void>((r) => page.listen(0, '127.0.0.1', r));
  const addr = page.address();
  const pageUrl = `http://127.0.0.1:${typeof addr === 'object' && addr !== null ? addr.port : 0}/`;

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-browser-daemon-'));
  // The daemon's own port is only known after start; the step reads it lazily.
  let daemonUrl = '';
  const steps = [
    { name: 'browser_open', input: { url: pageUrl } },
    { name: 'browser_snapshot', input: {} },
    { name: 'browser_screenshot', input: {} },
    { name: 'browser_open', get input() { return { url: `${daemonUrl}/api/status` }; } },
  ];
  const p = scripted(steps);
  const daemon = new Daemon({ port: 0, stateRoot, providers: [p], system: 'test system' });
  const { port, close } = await daemon.start();
  daemonUrl = `http://127.0.0.1:${port}`;
  try {
    const status = (await (await fetch(`${daemonUrl}/api/status`)).json()) as { browser?: { available?: boolean } };
    assert.equal(status.browser?.available, true, 'status reports the browser');

    const id = await new Store(stateRoot).create('browser probe', process.cwd(), []);
    const res = await fetch(`${daemonUrl}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'open the probe page and look at it' }),
    });
    assert.equal(res.status, 200);

    const logPath = join(stateRoot, 'sessions', `${id}.jsonl`);
    const deadline = Date.now() + 180_000;
    while (p.calls < steps.length + 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.ok(p.calls >= steps.length + 1, `the turn did not reach the end (calls ${p.calls}); log:\n${await readFile(logPath, 'utf8').catch(() => '')}`);

    for (const t of ['browser_open', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_screenshot', 'browser_console', 'browser_eval']) {
      assert.ok(p.offered.includes(t), `${t} offered to the worker`);
    }
    const [open, snap, shot, daemonOpen] = p.results;
    assert.match(open?.content ?? '', /status: 200/, 'the owner opened a loopback page');
    assert.match(snap?.content ?? '', /daemon browser probe/);
    assert.match(snap?.content ?? '', /\[1\] button "Go"/);
    assert.equal(shot?.images, 1, 'the screenshot rides the tool message as an image');
    assert.match(daemonOpen?.content ?? '', /refused by the browser guard.*Senka's own/, `the daemon's own port is unreachable: ${daemonOpen?.content}`);

    const profiles = join(stateRoot, 'browser');
    assert.equal((await readdir(profiles)).length, 1, 'one browser for the session');
    const del = await fetch(`${daemonUrl}/api/session/${id}`, { method: 'DELETE' });
    assert.equal(del.status, 200);
    // close() kills, waits for the exit, then removes the profile; on a loaded
    // machine that takes longer than any fixed guess, so wait its own budget.
    const gone = Date.now() + CLOSE_BUDGET_MS;
    while ((await readdir(profiles)).length > 0 && Date.now() < gone) await new Promise((r) => setTimeout(r, 200));
    assert.equal((await readdir(profiles)).length, 0, 'deleting the session closed its browser and removed the profile');
  } finally {
    await close();
    page.close();
  }
});
