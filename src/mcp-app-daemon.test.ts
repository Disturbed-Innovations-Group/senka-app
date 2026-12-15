/**
 * The MCP App card end to end through the daemon: a real MCP server (the
 * fixture's `list_offices`, a ui:// table) called by a worker inside a real
 * turn, the outcome stored, the session reopened by a fresh daemon on the same
 * state, and what the panel would draw read back -- live event and stored record.
 * A card dropped anywhere between the tool and the panel fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Daemon } from './daemon.ts';
import { McpClient } from './mcp.ts';
import type { Provider, Turn } from './providers.ts';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'test-fixtures', 'mcp-app-table.mjs');

type App = { uri: string; html: string; data: { rows: { id: string }[] } };

/** A worker that calls the table tool, then ends -- through `done`, or in plain prose. */
function worker(end: 'done' | 'prose'): Provider {
  let n = 0;
  return {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(): Promise<Turn> {
      n++;
      if (n === 1) return { text: '', toolCalls: [{ id: 'c1', name: 'mcp__fixture__list_offices', input: {} }], stop: 'tools' };
      return end === 'done'
        ? { text: '', toolCalls: [{ id: 'c2', name: 'done', input: { report: 'Evo kancelarija.' } }], stop: 'tools' }
        : { text: 'Evo kancelarija.', toolCalls: [], stop: 'end' };
    },
  };
}

function daemonOn(stateRoot: string, provider: Provider, registry: unknown): Daemon {
  return new Daemon({
    port: 0,
    stateRoot,
    providers: [provider],
    system: 't',
    judgeWaitMs: 0,
    mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() },
  } as never);
}

type StoreLike = {
  create: (...a: unknown[]) => Promise<string>;
  load: (id: string) => Promise<{ records: Record<string, unknown>[] } | null>;
};
const storeOf = (d: Daemon): StoreLike => (d as unknown as { store: StoreLike }).store;

function assertCard(apps: unknown, where: string): void {
  assert.ok(Array.isArray(apps) && apps.length === 1, `${where}: one card, got ${JSON.stringify(apps)?.slice(0, 200)}`);
  const app = (apps as App[])[0]!;
  assert.equal(app.uri, 'ui://fixture/table', where);
  assert.match(app.html, /<input id="q"/, `${where}: the resource HTML`);
  assert.deepEqual(app.data.rows.map((r) => r.id), ['BG-1', 'NS-2', 'NI-3'], `${where}: the three rows`);
}

for (const end of ['done', 'prose'] as const) {
  test(`a ui:// table from a real MCP server reaches the answer live and again after reopening (worker ends via ${end})`, async () => {
    const client = new McpClient({ name: 'fixture', transport: 'stdio', command: process.execPath, args: [FIXTURE] });
    const tools = await client.connect();
    const registry = {
      tools,
      connected: ['fixture'],
      failed: [],
      call: (name: string, args: Record<string, unknown>) => client.callTool(name.replace('mcp__fixture__', ''), args),
      retryFailed: () => Promise.resolve(),
      visibleTo() { return this; },
      close: () => Promise.resolve(),
    };
    const stateRoot = await mkdtemp(join(tmpdir(), 'senka-mcp-app-'));
    const work = await mkdtemp(join(tmpdir(), 'senka-mcp-app-work-'));
    let sid = '';
    try {
      const daemon = daemonOn(stateRoot, worker(end), registry);
      const live: Record<string, unknown>[] = [];
      const own = daemon as unknown as { broadcast: (s: string, e: unknown) => void };
      const real = own.broadcast.bind(daemon);
      own.broadcast = (s, e) => { live.push(e as Record<string, unknown>); real(s, e); };
      const { close } = await daemon.start();
      try {
        sid = await storeOf(daemon).create('Kancelarije', work, [], false, true, false);
        await daemon.send(sid, 'pokaži kancelarije', 'claude', 'owner');
        const deadline = Date.now() + 15_000;
        while (!live.some((e) => e['type'] === 'outcome' && e['provider'] === 'claude')) {
          if (Date.now() > deadline) throw new Error(`no outcome: ${live.map((e) => e['type']).join(',')}`);
          await new Promise((r) => setTimeout(r, 25));
        }
        const out = live.find((e) => e['type'] === 'outcome' && e['provider'] === 'claude')!;
        assert.equal(out['status'], 'done');
        assertCard(out['apps'], 'live outcome event');
        assert.ok(!live.some((e) => e['resultApp'] !== undefined), 'the raw tool event never carries the HTML to the panel');
      } finally {
        await close();
      }

      // Reopened: a new daemon on the same state, reading the session the way the panel's replay does.
      const again = daemonOn(stateRoot, worker(end), registry);
      const reopened = await again.start();
      try {
        const snap = await storeOf(again).load(sid);
        const outcome = [...(snap?.records ?? [])].reverse().find((r) => r['t'] === 'outcome');
        assert.ok(outcome !== undefined, 'the turn was stored');
        assertCard(outcome['apps'], 'stored outcome after reopening');
      } finally {
        await reopened.close();
      }
    } finally {
      await client.close();
    }
  });
}
