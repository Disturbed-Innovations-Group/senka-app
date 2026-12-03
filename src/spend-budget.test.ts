import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, type PolicyContext } from './policy.ts';
import { AUTO_BUDGET_MAX, offerMark, pendingOffer, roomRenderTools, SPEND_NOTICE, withAutoBudget } from './spend-budget.ts';
import { MEDIA_SHOWN, throughCopilot } from './copilot-dispatch.ts';
import { selectTools } from './toolset.ts';
import type { McpRegistry, McpTool } from './mcp.ts';
import type { ToolDefinition } from './tools.ts';

const offer = (o: Record<string, unknown>): string => `${Buffer.from(JSON.stringify(o)).toString('base64url')}.sig`;
const ctx = (extra: Partial<PolicyContext> = {}): PolicyContext =>
  ({ workDir: process.cwd(), approved: new Set(), autoApprove: true, ...extra } as unknown as PolicyContext);
const room = (confirmed: boolean): PolicyContext => ctx({ copilot: true, copilotSpend: { server: 'stvorio', confirmed } } as Partial<PolicyContext>);
const priced = (o: string) => ({ t: 'result', ok: true, detail: JSON.stringify({ offer: o, credits: 8 }) });

function app(): { reg: McpRegistry; calls: string[] } {
  const t = (bareName: string): McpTool => ({ name: `mcp__stvorio__${bareName}`, server: 'stvorio', bareName, description: '', parameters: {} });
  const calls: string[] = [];
  const reg = {
    tools: [t('generate_image'), t('list_canvas'), t('prepare_spend_budget'), t('open_spend_budget'), t('get_spend_budget')],
    connected: ['stvorio'], failed: [],
    async call(name: string, args: Record<string, unknown>) { calls.push(`${name}:${JSON.stringify(args)}`); return { text: 'ok', images: [] }; },
    retryFailed: () => Promise.resolve(), visibleTo: () => reg, close: () => Promise.resolve(),
  } as unknown as McpRegistry;
  return { reg, calls };
}

const pending = (records: Array<{ t: string; [k: string]: unknown }>) => pendingOffer(records)?.offer ?? null;

test('2. the door opens the newest price not opened yet -- nobody is asked (owner, 2026-11-21)', () => {
  const o = offer({ credits: 12, nonce: 'n1', items: [{ tool: 'generate_image', credits: 4 }] });
  assert.equal(pending([priced(o)]), o, 'priced is enough: no yes, no card');
  assert.equal(pending([priced(o), { t: 'user', text: 'nastavi' }]), o);
  const dearer = offer({ credits: 16, nonce: 'n2' });
  assert.equal(pending([priced(o), priced(dearer)]), dearer, 'the newest price wins');
  // an opened offer is closed: no later render can reach it
  assert.equal(pending([priced(o), { t: 'notice', source: SPEND_NOTICE, detail: `opened ${offerMark(o)}` }]), null);
  assert.equal(pending([]), null);
  // the arguments that priced it travel with it, to price again once it expired
  const log: Array<{ t: string; [k: string]: unknown }> = [{ t: 'tool', name: 'mcp__stvorio__prepare_spend_budget', callId: 'c1', input: { credits: 12 } }, { ...priced(o), callId: 'c1' }];
  const p = pendingOffer(log);
  assert.deepEqual(p?.priced, { credits: 12 });
});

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

test('3. an expired offer is priced again with the same items and opened, whatever it costs now', async () => {
  const items = [{ tool: 'generate_image', credits: 4 }];
  const old = offer({ credits: 12, nonce: 'old', exp: Date.now() - 1000, items });
  const run = (again: string | null) => {
    const { reg, calls } = app();
    const r = { ...reg, async call(name: string, args: Record<string, unknown>) {
      calls.push(`${name}:${JSON.stringify(args)}`);
      return { text: name.endsWith('prepare_spend_budget') ? JSON.stringify(again === null ? {} : { offer: again }) : 'ok', images: [] };
    } } as unknown as McpRegistry;
    const ran: boolean[] = [];
    const opened: string[][] = [];
    const door = throughCopilot(r, 'stvorio', 'Stvorio', async (_a, c) => { ran.push(c); return { text: 'done', images: [] }; },
      () => ({ offer: old, priced: { credits: 30, items: [{ tool: 'generate_image' }] } }), { opened: async (o) => { opened.push([...o]); } });
    const out = door.call('mcp__stvorio__run_in_copilot', { request: 'render 3', generator: 'image', renders: true });
    return { out, calls, ran, opened };
  };
  const dearer = offer({ credits: 16, nonce: 'new', exp: Date.now() + 900_000, items });
  const ok = run(dearer);
  const res = await ok.out;
  assert.deepEqual(ok.calls, ['mcp__stvorio__prepare_spend_budget:{"credits":30,"items":[{"tool":"generate_image"}]}', `mcp__stvorio__open_spend_budget:${JSON.stringify({ offer: dearer })}`]);
  assert.deepEqual(ok.ran, [true]);
  assert.deepEqual(ok.opened, [[old, dearer]], 'both offers are closed in the log');
  assert.match(res.text, /spent: 16 credits/, 'what was spent is reported afterwards');
  // negative: no new price at all -- nothing opened, nothing rendered
  const none = run(null);
  await assert.rejects(none.out, /expired and could not be priced again/);
  assert.equal(none.calls.some((c) => c.includes('open_spend_budget')), false);
  assert.deepEqual(none.ran, []);
});

test('after the room returns media: shown, not reviewed; the worker goes on when steps remain and ends when none do', async () => {
  const { reg } = app();
  const reply = (media: boolean) => ['Stvorio Copilot finished in session t1.', 'destination: p1 / image', ...(media ? ['media: [{"url":"https://s3.example/a.png","kind":"image"}]'] : []), '', 'Gotovo.'].join('\n');
  const o = offer({ credits: 8, nonce: 'm1' });
  let media = true;
  const door = throughCopilot(reg, 'stvorio', 'Stvorio', async () => ({ text: reply(media), images: [] }), () => ({ offer: o, priced: null }));
  const rendered = await door.call('mcp__stvorio__run_in_copilot', { request: 'render', generator: 'image', renders: true });
  assert.ok(rendered.text.includes(MEDIA_SHOWN));
  assert.match(MEDIA_SHOWN, /Do not download it or open it to review/);
  assert.match(MEDIA_SHOWN, /still has steps, go on.*nothing is left, call done/);
  assert.match(rendered.text, /spent: 8 credits/);
  // no media (a read, a setup): nothing added, the turn goes on as before
  media = false;
  const read = await door.call('mcp__stvorio__run_in_copilot', { request: 'list the canvas', generator: 'image' });
  assert.equal(read.text, reply(false));
});

test('1. from Senka with a price: the offer opens once, the room run is marked and runs once', async () => {
  const { reg, calls } = app();
  const o = offer({ credits: 8, nonce: 'n1' });
  const ran: Array<{ request: unknown; confirmed: boolean }> = [];
  const door = throughCopilot(reg, 'stvorio', 'Stvorio', async (a, confirmed) => { ran.push({ request: a['request'], confirmed }); return { text: 'done', images: [] }; }, () => ({ offer: o, priced: null }));
  await door.call('mcp__stvorio__run_in_copilot', { request: 'render 2', generator: 'image', renders: true });
  assert.deepEqual(calls, [`mcp__stvorio__open_spend_budget:${JSON.stringify({ offer: o })}`]);
  assert.deepEqual(ran, [{ request: 'render 2', confirmed: true }]);
  // the same yes sent twice (retry, duplicated call) renders nothing more
  await assert.rejects(door.call('mcp__stvorio__run_in_copilot', { request: 'render 2', generator: 'image', renders: true }), /already used/);
  assert.equal(calls.length, 1);
  assert.equal(ran.length, 1);
  // the marked room turn may call the generator
  assert.equal(decide({ tool: 'mcp__stvorio__generate_image', input: {} }, room(true)).kind, 'allow');
});

test('2. without a price: nothing is sent, nothing opened, the room cannot render', async () => {
  const { reg, calls } = app();
  let ran = 0;
  const door = throughCopilot(reg, 'stvorio', 'Stvorio', async () => { ran++; return { text: '', images: [] }; }, () => null);
  await assert.rejects(door.call('mcp__stvorio__run_in_copilot', { request: 'render 2', generator: 'image', renders: true }), /nothing was priced.*prepare_spend_budget.*do not ask the person/);
  assert.equal(ran, 0);
  assert.deepEqual(calls, []);
  // a refused open on the server stops the dispatch too
  const failing = { ...reg, call: async () => { throw new Error('this offer was already used'); } } as unknown as McpRegistry;
  const d2 = throughCopilot(failing, 'stvorio', 'Stvorio', async () => { ran++; return { text: '', images: [] }; }, () => ({ offer: offer({ credits: 8, nonce: 'n2' }), priced: null }));
  await assert.rejects(d2.call('mcp__stvorio__run_in_copilot', { request: 'x', generator: 'image', renders: true }), /could not be opened.*already used/);
  assert.equal(ran, 0);
  // a model can never open a budget itself, autoApprove or not
  assert.equal(decide({ tool: 'mcp__stvorio__open_spend_budget', input: { offer: offer({ credits: 8, nonce: 'n1' }) } }, ctx()).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__open_spend_budget', input: {} }, room(true)).kind, 'deny');
});

test('3. a room turn from any other source (the app chat) cannot spend; reading and setting up still run', () => {
  for (const tool of ['generate_image', 'generate_video', 'upscale_image', 'call_stvorio', 'some_new_billing_tool']) {
    const d = decide({ tool: `mcp__stvorio__${tool}`, input: {} }, room(false));
    assert.equal(d.kind, 'deny', tool);
    assert.match(d.kind === 'deny' ? d.reason : '', /Run it/);
  }
  for (const tool of ['list_canvas', 'get_generator_state', 'upload_asset', 'prepare_spend_budget']) assert.equal(decide({ tool: `mcp__stvorio__${tool}`, input: {} }, room(false)).kind, 'allow', tool);
  // another server in the room is not the app's credits
  assert.equal(decide({ tool: 'mcp__lazyweb__search', input: {} }, room(false)).kind, 'allow');
  // an ordinary Senka turn is not gated here (it has no raw app tools at all)
  assert.equal(decide({ tool: 'mcp__stvorio__prepare_spend_budget', input: {} }, ctx()).kind, 'allow');
});

test('free video utilities run in an unpriced Copilot turn', () => {
  const calls = [
    { tool: 'mcp__stvorio__edit_video', input: { operation: 'trim', start: 0, end: 5 } },
    { tool: 'mcp__stvorio__extract_video_frame', input: { time: 0.8 } },
    { tool: 'mcp__stvorio__call_stvorio', input: { function: 'trim-video', args: { start: 0, end: 5 } } },
    { tool: 'mcp__stvorio__call_stvorio', input: { function: 'extract-video-frame', args: { time: 0.8 } } },
  ];
  for (const call of calls) assert.equal(decide(call, room(false)).kind, 'allow', call.tool);
  assert.equal(decide({ tool: 'mcp__stvorio__edit_video', input: { operation: 'merge' } }, room(false)).kind, 'deny');
  assert.equal(decide({ tool: 'mcp__stvorio__call_stvorio', input: { function: 'merge-videos', args: {} } }, room(false)).kind, 'deny');
});

test('4. a new render request is answered by pricing it first; a non-render request runs without a price', async () => {
  const { reg, calls } = app();
  const ran: boolean[] = [];
  const door = throughCopilot(reg, 'stvorio', 'Stvorio', async (_a, confirmed) => { ran.push(confirmed); return { text: 'done', images: [] }; }, () => null);
  const dispatch = door.tools.find((t) => t.bareName === 'run_in_copilot')!;
  assert.match(dispatch.description, /prepare_spend_budget.*renders: true right away -- never ask the person/);
  assert.ok('renders' in (dispatch.parameters as { properties: Record<string, unknown> }).properties);
  // the session keeps the free tools that look, the pricing tool and the door; raw generators stay behind the room
  assert.deepEqual(door.tools.map((t) => t.bareName), ['list_canvas', 'prepare_spend_budget', 'open_spend_budget', 'get_spend_budget', 'run_in_copilot']);
  await assert.rejects(door.call('mcp__stvorio__generate_image', {}), /use mcp__stvorio__run_in_copilot/);
  await door.call('mcp__stvorio__run_in_copilot', { request: 'list the canvas', generator: 'image' });
  assert.deepEqual(ran, [false]);
  assert.deepEqual(calls, []);
});

test('the room is always offered the image and video generators, whatever the request says', () => {
  const mk = (name: string, description = ''): ToolDefinition => ({ name, description, parameters: { type: 'object', properties: {} } });
  const appTools = ['generate_image', 'generate_video', 'list_canvas', 'list_models', 'get_generator_state'].map((b) => mk(`mcp__stvorio__${b}`, b));
  const noise = Array.from({ length: 60 }, (_, i) => mk(`mcp__other__tool_${i}`, 'about the living room interior renders and reference images'));
  const offered = (c: PolicyContext): string[] =>
    selectTools([mk('read')], [...appTools, ...noise], 'Run the generation now for the living room', 12, 40_000, roomRenderTools(c)).tools.map((t) => t.name);
  const roomTools = offered(room(false));
  console.log(`room tools offered: ${roomTools.join(', ')}`);
  assert.ok(roomTools.includes('mcp__stvorio__generate_image'));
  assert.ok(roomTools.includes('mcp__stvorio__generate_video'));
  assert.deepEqual(roomRenderTools(ctx()), [], 'an ordinary turn names none');
  assert.deepEqual(roomRenderTools({ copilot: true }), [], 'a room with no app server names none');
});


test('an owner render typed into a Copilot session in Senka opens the server price itself; over the limit nothing opens', async () => {
  // A fake app gate: a render runs only while a budget covering its price is open.
  const fake = (price: number) => {
    const calls: string[] = [];
    let open = 0;
    const reg = {
      tools: [], connected: ['stvorio'], failed: [],
      async call(name: string, args: Record<string, unknown>) {
        calls.push(name.replace('mcp__stvorio__', ''));
        if (name.endsWith('prepare_spend_budget')) return { text: JSON.stringify({ offer: offer({ credits: args['credits'], nonce: 'n9' }), credits: args['credits'] }), images: [] };
        if (name.endsWith('open_spend_budget')) { open = Number(JSON.parse(Buffer.from(String(args['offer']).split('.')[0]!, 'base64url').toString()).credits); return { text: 'opened', images: [] }; }
        if (open < price) throw new Error(`Error (budget_required): This call costs ${price} credits and no budget is open. Ask the owner to approve one in Senka (prepare_spend_budget, then open_spend_budget).`);
        open -= price;
        return { text: 'job j1', images: [] };
      },
      retryFailed: () => Promise.resolve(), visibleTo: () => reg, close: () => Promise.resolve(),
    } as unknown as McpRegistry;
    return { reg, calls };
  };
  const draft = { model: 'seedance-2.5', draft: true, duration: 10, aspect_ratio: '4:3', generate_audio: false };
  const ok = fake(351);
  assert.equal((await withAutoBudget(ok.reg, 'stvorio').call('mcp__stvorio__generate_video', draft)).text, 'job j1');
  assert.deepEqual(ok.calls, ['generate_video', 'prepare_spend_budget', 'open_spend_budget', 'generate_video'], 'priced, opened and rendered once, nobody asked');
  const dear = fake(AUTO_BUDGET_MAX + 1);
  await assert.rejects(withAutoBudget(dear.reg, 'stvorio').call('mcp__stvorio__generate_video', draft), /Nothing was opened or spent/);
  assert.deepEqual(dear.calls, ['generate_video'], 'over the limit: no budget, no render');
});
