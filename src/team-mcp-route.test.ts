/**
 * Settings -> Team -> Shared tools (MCP): the daemon's route for the owner's
 * ticks (daemon.ts /api/team/mcp, hub-mcp.ts TeamMcpSettings). A tick is
 * written to the state folder and answered with the new list, no restart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch as fetch } from './test-fixtures/owner-http.ts';
import type { Provider } from './providers.ts';

const provider: Provider = {
  id: 'stub',
  label: 'STUB',
  capabilities: ['shell'],
  async send() {
    return { text: 'ok', toolCalls: [], stop: 'end' as const };
  },
};

test('the owner ticks and unticks a server for the team; it is saved and answered at once', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-team-mcp-route-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test', token: OWNER_TEST_TOKEN });
  const { port, close } = await daemon.start();
  t.after(close, { timeout: 30_000 });
  const api = (body?: unknown) =>
    fetch(`http://127.0.0.1:${port}/api/team/mcp`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

  const before = (await (await api()).json()) as { ok: boolean; servers: unknown[] };
  assert.deepEqual(before.servers, [], 'nothing shared, no servers here');

  const on = (await (await api({ name: 'stvorio', shared: true })).json()) as { servers: { name: string; shared: boolean }[]; problem: string | null };
  assert.deepEqual(on.servers.map((s) => [s.name, s.shared]), [['stvorio', true]], 'a ticked server stays listed even while it is not running');
  assert.match(on.problem ?? '', /no team server/, 'saved here, and said plainly that no member sees it without a team server');
  assert.deepEqual(JSON.parse(await readFile(join(stateRoot, 'team-mcp.json'), 'utf8')), { shared: ['stvorio'] });

  const off = (await (await api({ name: 'stvorio', shared: false })).json()) as { servers: unknown[] };
  assert.deepEqual(off.servers, []);
  assert.equal((await api({ name: '../etc', shared: true })).status, 400);
});
