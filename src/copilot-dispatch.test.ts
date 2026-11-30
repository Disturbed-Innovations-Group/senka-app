import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appMap, throughCopilot } from './copilot-dispatch.ts';
import type { McpRegistry, McpTool } from './mcp.ts';

const tool = (server: string, bareName: string): McpTool => ({
  name: `mcp__${server}__${bareName}`,
  server,
  bareName,
  description: bareName,
  parameters: { type: 'object', properties: {} },
});

function registry(): { reg: McpRegistry; calls: string[] } {
  const calls: string[] = [];
  const tools = [tool('stvorio', 'generate_video'), tool('stvorio', 'list_canvas'), tool('other', 'read')];
  const reg: McpRegistry = {
    tools,
    connected: ['stvorio', 'other'],
    failed: [],
    async call(name) {
      calls.push(name);
      return { text: name, images: [] };
    },
    retryFailed: () => Promise.resolve(),
    visibleTo: () => reg,
    close: () => Promise.resolve(),
  };
  return { reg, calls };
}

test('ordinary turns look and organise with the free Stvorio tools themselves; what spends is one Copilot dispatch; other MCP servers stay intact', async () => {
  const { reg, calls } = registry();
  const dispatched: Record<string, unknown>[] = [];
  const wrapped = throughCopilot(reg, 'stvorio', 'Stvorio', async (args) => {
    dispatched.push(args);
    return { text: 'finished in Copilot', images: [] };
  });

  assert.deepEqual(wrapped.tools.map((t) => t.name), ['mcp__stvorio__list_canvas', 'mcp__other__read', 'mcp__stvorio__run_in_copilot']);
  const door = wrapped.tools[2]!.description;
  assert.match(door, /attached to the same Senka message are forwarded.*automatically/);
  assert.match(door, /default MCP folder/);
  assert.match(door, /call those yourself, in any folder of the account, without asking/);
  assert.equal((await wrapped.call('mcp__stvorio__run_in_copilot', { request: 'make it', generator: 'video' })).text, 'finished in Copilot');
  assert.deepEqual(dispatched, [{ request: 'make it', generator: 'video' }]);
  await wrapped.call('mcp__other__read', {});
  await wrapped.call('mcp__stvorio__list_canvas', {});
  assert.deepEqual(calls, ['mcp__other__read', 'mcp__stvorio__list_canvas'], 'a free tool runs with no room in between');
  await assert.rejects(() => wrapped.call('mcp__stvorio__generate_video', {}), /unknown MCP tool/);
});

test('the map names only the tools the turn holds, and says what does not exist', () => {
  const map = appMap('stvorio', 'Stvorio', ['list_projects', 'list_canvas', 'create_folder', 'check_job']);
  assert.deepEqual([...new Set(map.match(/mcp__stvorio__[a-z_]+/g))].sort(),
    ['check_job', 'create_folder', 'list_canvas', 'list_projects', 'run_in_copilot'].map((t) => `mcp__stvorio__${t}`).sort());
  assert.match(map, /one person/);
  assert.match(map, /Deleting does not exist/);
  assert.match(map, /Not built yet either: .*event.*profile/, 'no event or profile tool on this connection: named as missing');
  assert.doesNotMatch(appMap('stvorio', 'Stvorio', ['list_events', 'get_profile']), /Not built yet/);
});

test('bez foldera leaves Stvorio to resolve the shared default folder', async () => {
  const { reg } = registry();
  const oldMcpDefaultFolder = 'folder-from-resolveMcpDestination';
  let received: Record<string, unknown> | null = null;
  const wrapped = throughCopilot(reg, 'stvorio', 'Stvorio', async (args) => {
    received = args;
    return { text: String(args['project_id'] ?? oldMcpDefaultFolder), images: [] };
  });

  const result = await wrapped.call('mcp__stvorio__run_in_copilot', {
    request: 'napravi video',
    generator: 'video',
  });

  assert.equal(result.text, oldMcpDefaultFolder);
  assert.equal(received !== null && 'project_id' in received, false, 'Senka must not invent a second default before Stvorio resolves it');
});

test('a person who cannot see the owner-only app server gets no synthetic Copilot door either', () => {
  const { reg } = registry();
  const otherOnly: McpRegistry = {
    ...reg,
    tools: reg.tools.filter((t) => t.server !== 'stvorio'),
    connected: ['other'],
  };
  const wrapped = throughCopilot(otherOnly, 'stvorio', 'Stvorio', async () => ({ text: '', images: [] }));
  assert.deepEqual(wrapped.tools.map((t) => t.name), ['mcp__other__read']);
});
