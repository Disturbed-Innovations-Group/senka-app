import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, type PolicyContext } from './policy.ts';
import { roomRenderTools } from './spend-budget.ts';
import { MEDIA_SHOWN, throughCopilot } from './copilot-dispatch.ts';
import { withServerOf, type McpRegistry, type McpTool } from './mcp.ts';
import { selectTools } from './toolset.ts';
import type { ToolDefinition } from './tools.ts';

const ctx = (extra: Partial<PolicyContext> = {}): PolicyContext =>
  ({ workDir: process.cwd(), approved: new Set(), autoApprove: true, ...extra } as unknown as PolicyContext);
/** A Copilot room turn: the owner's (in the app chat or Senka's panel) or a team member's the app verified (no shell). */
const room = (member = false): PolicyContext => ctx({ copilot: true, copilotSpend: { server: 'stvorio' }, ...(member ? { shell: false } : {}) } as Partial<PolicyContext>);

const tool = (server: string, bareName: string): McpTool => ({ name: `mcp__${server}__${bareName}`, server, bareName, description: '', parameters: {} });

/**
 * A fake app server with the real one's rule (Stvorio mcp-spend-gate.ts): ONE daily total per
 * account, whatever door or key a call comes through; a call over the limit is refused with the
 * one message that asks the owner, and nothing else ever is.
 */
function appServer(limit: number, price: number) {
  const calls: string[] = [];
  const state = { spent: 0 };
  const tools = ['generate_image', 'generate_video', 'list_canvas', 'prepare_spend_budget', 'open_spend_budget', 'get_spend_budget'].map((b) => tool('stvorio', b));
  const reg = {
    tools: [...tools, tool('blender', 'render')], connected: ['stvorio', 'blender'], failed: [],
    async call(name: string, args: Record<string, unknown>) {
      calls.push(name);
      if (!/__generate_/.test(name)) return { text: `ran:${name}`, images: [] };
      if (state.spent + price > limit) {
        throw new Error(`Error (daily_limit): This call costs ${price} credits and this account has already used ${state.spent} of its ${limit}-credit daily MCP limit, so it would go over the limit. Nothing was run or spent. Ask the owner whether to raise the daily limit, or wait for the next day.`);
      }
      state.spent += price;
      return { text: `job for ${String(args['prompt'] ?? '')}`, images: [] };
    },
    retryFailed: () => Promise.resolve(),
    visibleTo(owner: boolean): McpRegistry {
      if (owner) return reg;
      // config/mcp.json: both servers are the owner's only
      return { ...reg, tools: [], connected: [], call: (n: string) => Promise.reject(new Error(`unknown MCP tool: ${n}`)), visibleTo: () => reg.visibleTo(false) } as unknown as McpRegistry;
    },
    close: () => Promise.resolve(),
  } as unknown as McpRegistry;
  return { reg, calls, state };
}

test('1. local files the owner named go to Copilot without a card', () => {
  for (const file of ['dnevna_1.png', 'outside-the-session.jpg']) {
    const local_files = [join(tmpdir(), 'outside-work', file)];
    for (const renders of [true, false]) {
      const call = { tool: 'mcp__stvorio__run_in_copilot', input: { request: 'r', generator: 'image', renders, local_files } };
      assert.equal(decide(call, ctx()).kind, 'deny', 'an unnamed location stays outside scope');
      assert.equal(decide(call, ctx({ readFence: { named: local_files, server: 'stvorio' }, autoApprove: false })).kind, 'allow', 'a named file needs no card');
    }
  }
});

test('the door renders straight away: nothing priced, nothing opened, no budget tool shown, nobody asked', async () => {
  const { reg, calls } = appServer(10_000, 351);
  const ran: Array<{ request: unknown; renders: boolean }> = [];
  const door = throughCopilot(reg, 'stvorio', 'Stvorio', async (a, renders) => { ran.push({ request: a['request'], renders }); return { text: 'done', images: [] }; });
  const dispatch = door.tools.find((t) => t.bareName === 'run_in_copilot')!;
  assert.match(dispatch.description, /renders: true right away -- never ask the person/);
  assert.doesNotMatch(dispatch.description, /prepare_spend_budget/);
  assert.deepEqual(door.tools.map((t) => t.name), ['mcp__stvorio__list_canvas', 'mcp__blender__render', 'mcp__stvorio__run_in_copilot']);
  await door.call('mcp__stvorio__run_in_copilot', { request: 'render the first video, draft', generator: 'video', renders: true });
  await door.call('mcp__stvorio__run_in_copilot', { request: 'list the canvas', generator: 'image' });
  assert.deepEqual(ran, [{ request: 'render the first video, draft', renders: true }, { request: 'list the canvas', renders: false }]);
  assert.deepEqual(calls, [], 'no prepare_spend_budget, no open_spend_budget');
  await assert.rejects(door.call('mcp__stvorio__generate_image', {}), /use mcp__stvorio__run_in_copilot/);
  await assert.rejects(door.call('mcp__stvorio__open_spend_budget', {}), /use mcp__stvorio__run_in_copilot/);
});

test('after the room returns media: shown, not reviewed; the worker goes on when steps remain and ends when none do', async () => {
  const { reg } = appServer(10_000, 4);
  const reply = (media: boolean) => ['Stvorio Copilot finished in session t1.', 'destination: p1 / image', ...(media ? ['media: [{"url":"https://s3.example/a.png","kind":"image"}]'] : []), '', 'Gotovo.'].join('\n');
  let media = true;
  const door = throughCopilot(reg, 'stvorio', 'Stvorio', async () => ({ text: reply(media), images: [] }));
  const rendered = await door.call('mcp__stvorio__run_in_copilot', { request: 'render', generator: 'image', renders: true });
  assert.ok(rendered.text.includes(MEDIA_SHOWN));
  assert.match(MEDIA_SHOWN, /Do not download it or open it to review/);
  assert.match(MEDIA_SHOWN, /still has steps, go on.*nothing is left, call done/);
  media = false;
  const read = await door.call('mcp__stvorio__run_in_copilot', { request: 'list the canvas', generator: 'image' });
  assert.equal(read.text, reply(false));
});

test('every door may spend with no question: an ordinary session, the owner in a room, a verified team member in a room', () => {
  const spenders = ['generate_image', 'generate_video', 'upscale_image', 'call_stvorio', 'some_new_billing_tool', 'edit_video'];
  for (const [door, c] of [['owner, ordinary session', ctx()], ['owner, Copilot room', room()], ['team member, Copilot room', room(true)]] as const) {
    for (const t of spenders) assert.equal(decide({ tool: `mcp__stvorio__${t}`, input: {} }, c).kind, 'allow', `${door}: ${t}`);
    // nothing needs a budget, so a model never opens one
    const open = decide({ tool: 'mcp__stvorio__open_spend_budget', input: {} }, c);
    assert.equal(open.kind, 'deny', door);
    assert.match(open.kind === 'deny' ? open.reason : '', /no budget is needed/);
  }
  // a member's room still runs no shell and no other server's tool
  assert.equal(decide({ tool: 'bash', input: { command: 'ls' } }, room(true)).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__blender__render', input: {} }, room(true)).kind, 'deny');
  // a turn for someone else outside a room gets no app tool either
  assert.equal(decide({ tool: 'mcp__stvorio__generate_image', input: {} }, ctx({ shell: false } as Partial<PolicyContext>)).kind, 'deny');
});

test('a verified team member\'s room sees the owner\'s app server and nothing else of the owner\'s', async () => {
  const { reg, calls } = appServer(10_000, 4);
  const member = withServerOf(reg.visibleTo(false), reg, 'stvorio');
  assert.deepEqual(member.tools.map((t) => t.server).filter((s, i, a) => a.indexOf(s) === i), ['stvorio']);
  assert.deepEqual(member.connected, ['stvorio']);
  assert.equal((await member.call('mcp__stvorio__generate_image', { prompt: 'p' })).text, 'job for p');
  await assert.rejects(member.call('mcp__blender__render', {}), /unknown MCP tool/);
  assert.deepEqual(calls, ['mcp__stvorio__generate_image']);
  // anyone else's view (not a member's room) keeps the owner's servers hidden
  assert.deepEqual(reg.visibleTo(false).tools, []);
});

test('one daily total through every door: under it nothing is asked whatever the size, the call over it is the only one that comes back', async () => {
  const { reg, calls, state } = appServer(1_000, 351);
  // The room a door request lands in, the owner's room typed in Senka's panel, and a member's room in the app chat.
  const ownerRoom = reg;
  const memberRoom = withServerOf(reg.visibleTo(false), reg, 'stvorio');
  const door = throughCopilot(reg, 'stvorio', 'Stvorio', async (a) => ownerRoom.call('mcp__stvorio__generate_video', { prompt: a['request'] }));
  assert.match((await door.call('mcp__stvorio__run_in_copilot', { request: 'door', generator: 'video', renders: true })).text, /job for door/);
  assert.match((await ownerRoom.call('mcp__stvorio__generate_video', { prompt: 'panel' })).text, /job for panel/);
  const over = memberRoom.call('mcp__stvorio__generate_video', { prompt: 'member' });
  await assert.rejects(over, /daily_limit.*702 of its 1000-credit daily MCP limit.*Ask the owner whether to raise the daily limit/);
  assert.equal(state.spent, 702);
  assert.deepEqual(calls.filter((c) => /spend_budget/.test(c)), [], 'no door priced or opened anything');
});

test('the room is always offered the image and video generators, whatever the request says', () => {
  const mk = (name: string, description = ''): ToolDefinition => ({ name, description, parameters: { type: 'object', properties: {} } });
  const appTools = ['generate_image', 'generate_video', 'list_canvas', 'list_models', 'get_generator_state'].map((b) => mk(`mcp__stvorio__${b}`, b));
  const noise = Array.from({ length: 60 }, (_, i) => mk(`mcp__other__tool_${i}`, 'about the living room interior renders and reference images'));
  const offered = (c: PolicyContext): string[] =>
    selectTools([mk('read')], [...appTools, ...noise], 'Run the generation now for the living room', 12, 40_000, roomRenderTools(c)).tools.map((t) => t.name);
  for (const c of [room(), room(true)]) {
    const roomTools = offered(c);
    assert.ok(roomTools.includes('mcp__stvorio__generate_image'));
    assert.ok(roomTools.includes('mcp__stvorio__generate_video'));
  }
  assert.deepEqual(roomRenderTools(ctx()), [], 'an ordinary turn names none');
  assert.deepEqual(roomRenderTools({ copilot: true }), [], 'a room with no app server names none');
});
