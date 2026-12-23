import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { TeamMcpClient, withTeamTools } from './hub-mcp.ts';
import type { McpRegistry, McpTool } from './mcp.ts';

/**
 * Owner, 2026-12-03: a team member works without asking in their OWN Senka too.
 * On the member's computer the member is that Senka's owner (their turns carry
 * by 'owner'); the team owner's Stvorio reaches them as a shared server through
 * the team hub (withTeamTools), and its calls run on the team owner's computer
 * with the team owner's key, so the app counts them in the same daily total.
 * `appMember` is not this path: it is the app's verified claim on ITS chat turn
 * (daemon.ts sets it only for kind 'copilot'), never on an ordinary session.
 */
test("a team member in their own Senka works on the owner's shared Stvorio through the same door, with no question; a colleague on that Senka gets none of it", async (t) => {
  const tool = (server: string, bareName: string): McpTool => ({
    name: `mcp__${server}__${bareName}`,
    server,
    bareName,
    description: bareName,
    parameters: { type: 'object', properties: {} },
  });
  // The member's own servers: none of the team owner's.
  const own: McpRegistry = {
    tools: [tool('notes', 'write')],
    connected: ['notes'],
    failed: [],
    call: async (name) => ({ text: `own:${name}`, images: [] }),
    retryFailed: () => Promise.resolve(),
    visibleTo: (owner) => (owner ? own : hidden),
    close: () => Promise.resolve(),
  };
  const hidden: McpRegistry = {
    tools: [],
    connected: [],
    failed: [],
    call: (name) => Promise.reject(new Error(`unknown MCP tool: ${name}`)),
    retryFailed: () => Promise.resolve(),
    visibleTo: () => hidden,
    close: () => Promise.resolve(),
  };
  // What the team owner ticked for the team (read from the hub): the app server only.
  const team = new TeamMcpClient({ target: () => null });
  (team as unknown as { cache: unknown }).cache = {
    at: Date.now(),
    servers: [{ name: 'app', tools: [{ name: 'generate_video', description: '', inputSchema: {} }, { name: 'list_canvas', description: '', inputSchema: {} }] }],
  };
  const relayed: string[] = [];
  const folder = 'shared-folder';
  team.call = async (server, bare, args) => {
    assert.equal(args['project_id'], folder, 'the shared canvas uses the folder bound to this session');
    relayed.push(`${server}/${bare}`);
    return { text: `team:${server}/${bare}`, images: [] };
  };
  const reg = withTeamTools(own, team);

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-member-own-'));
  t.after(() => rm(stateRoot, { recursive: true, force: true }));
  await writeFile(join(stateRoot, 'copilot-dispatch-bindings.json'), JSON.stringify({
    'member-own-senka': { threadId: 'shared-thread', projectId: folder, generator: 'video' },
  }));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    system: 'test',
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'Stvorio', mcpServer: 'app' } },
  }) as unknown as {
    mcpFor(reg: McpRegistry, by: string | undefined, records: unknown[], session: string, route: unknown): McpRegistry;
  };

  const member = daemon.mcpFor(reg, 'owner', [], 'Member session', { sessionId: 'member-own-senka', copilot: false });
  const names = member.tools.map((t) => t.name);
  assert.deepEqual(names.filter((n) => n.startsWith('mcp__app__')), ['mcp__app__list_canvas', 'mcp__app__run_in_copilot', 'mcp__app__judge_result', 'mcp__app__keep_original'], 'looks directly, spends through the room door: no budget tool, no price step');
  assert.ok(names.includes('mcp__notes__write'), 'their own servers stay');
  assert.equal((await member.call('mcp__app__list_canvas', {})).text, 'team:app/list_canvas', "runs on the team owner's computer");
  await assert.rejects(member.call('mcp__app__generate_video', {}), /use mcp__app__run_in_copilot/);
  assert.deepEqual(relayed, ['app/list_canvas']);

  // Someone else using the member's Senka: nothing that was shared with the member.
  const colleague = daemon.mcpFor(reg, 'gost', [], 'Guest session', { sessionId: 'guest', copilot: false });
  assert.deepEqual(colleague.tools.map((t) => t.name), []);
  await assert.rejects(colleague.call('mcp__app__list_canvas', {}), /unknown MCP tool/);
  assert.deepEqual(relayed, ['app/list_canvas'], 'nothing reached the team owner for the colleague');
});
