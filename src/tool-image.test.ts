/**
 * A tool that returns an image, from the tool result to three vendors.
 *
 * The eyes half of the desktop work: a screenshot tool is useless if the pixels
 * it returns never reach the model. Measured 2026-09-24, before this: an image
 * content block from an MCP server became the literal string `[image]` and the
 * bytes were dropped, and no tool result carried an image field at all.
 *
 * Every converter is CALLED, never read, and the base64 is looked for on the
 * OUTPUT -- the same discipline images.test.ts settled on after source-matching
 * tests passed while nothing reached the wire.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Message } from './providers.ts';

/** One tool turn whose result carries a picture. */
const toolWithImage: Message[] = [
  {
    role: 'tool',
    content: 'here is the screen',
    toolCallId: 'call-1',
    images: [{ mime: 'image/png', base64: 'UE5H' }],
  },
];

test('anthropic keeps the image INSIDE the tool_result', async () => {
  const { toAnthropic } = await import('./providers.ts');
  const body = JSON.stringify(toAnthropic(toolWithImage));

  assert.ok(body.includes('UE5H'), 'the base64 is in the request');
  assert.match(body, /"type":"tool_result"/, 'it is a tool_result');
  assert.match(body, /"type":"image"/, 'with an image block');
  assert.match(body, /"media_type":"image\/png"/);
  // Anthropic takes an array of blocks as tool_result content, so no extra
  // user turn is synthesised: exactly one message comes out.
  assert.equal(toAnthropic(toolWithImage).length, 1, 'no synthetic user turn');
});

test('openai sends the tool text, then the image as a following user turn', async () => {
  const { toOpenAI } = await import('./providers.ts');
  const out = toOpenAI(toolWithImage, 'sys') as { role: string; content: unknown }[];
  const body = JSON.stringify(out);

  assert.ok(body.includes('UE5H'), 'the base64 is in the request');
  assert.match(body, /data:image\/png;base64,UE5H/, 'as a data URL in that dialect');
  // system, tool, then the synthetic user turn carrying the pixels.
  const tool = out.find((m) => m.role === 'tool');
  assert.notEqual(tool, undefined, 'the tool result is present as text');
  const users = out.filter((m) => m.role === 'user');
  assert.equal(users.length, 1, 'and one user turn follows with the image');
});

test('gemini sends the functionResponse, then the image as inlineData', async () => {
  const { toGemini } = await import('./providers.ts');
  const out = toGemini(toolWithImage) as { role: string; parts: unknown[] }[];
  const body = JSON.stringify(out);

  assert.ok(body.includes('UE5H'), 'the base64 is in the request');
  assert.match(body, /"inlineData":\{"mimeType":"image\/png"/);
  assert.match(body, /"functionResponse"/, 'the text result is still a functionResponse');
  assert.equal(out.length, 2, 'functionResponse turn, then the image turn');
});

test('a tool result with no image is unchanged in every format', async () => {
  // Almost every tool result is text. Adding the image path must not disturb
  // the ordinary case.
  const { toAnthropic, toOpenAI, toGemini } = await import('./providers.ts');
  const plain: Message[] = [{ role: 'tool', content: 'done', toolCallId: 'c1' }];

  assert.equal(toAnthropic(plain).length, 1);
  assert.equal(toGemini(plain).length, 1);
  // system + the single tool message, no trailing user turn.
  assert.equal((toOpenAI(plain, 'sys') as unknown[]).length, 2);
});

test('the MCP client turns an image content block into attached bytes', async () => {
  // callTool is where a server's image block used to become `[image]`. This
  // exercises the parsing directly on a fake send, so the shape is measured
  // rather than asserted about.
  const { McpClient } = await import('./mcp.ts');

  const client = new McpClient({ name: 'fake', transport: 'stdio' });
  // Replace the wire with a canned tools/call answer holding one image block.
  (client as unknown as { send: (m: string, p: unknown) => Promise<unknown> }).send = async () => ({
    content: [
      { type: 'text', text: 'screenshot taken' },
      { type: 'image', data: 'SU1H', mimeType: 'image/png' },
    ],
  });

  const r = await client.callTool('shot', {});
  assert.equal(r.images.length, 1, 'the image block became one attachment');
  assert.equal(r.images[0]?.base64, 'SU1H', 'with its bytes');
  assert.equal(r.images[0]?.mime, 'image/png', 'and its type');
  assert.match(r.text, /screenshot taken/, 'the text block is kept');
  assert.match(r.text, /image returned below/, 'and the image is announced in the text');
});

test('a non-image, non-text block keeps a named placeholder', async () => {
  // An audio or resource block has no bytes we forward, so it must still be
  // named rather than silently vanish -- the failure this whole area guards.
  const { McpClient } = await import('./mcp.ts');
  const client = new McpClient({ name: 'fake', transport: 'stdio' });
  (client as unknown as { send: (m: string, p: unknown) => Promise<unknown> }).send = async () => ({
    content: [{ type: 'audio' }],
  });

  const r = await client.callTool('speak', {});
  assert.equal(r.images.length, 0);
  assert.match(r.text, /\[audio\]/);
});

test('a daemon restart replays two MCP tool images in order and a missing sidecar is explicit to another provider', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { Daemon } = await import('./daemon.ts');
  const { Store } = await import('./state.ts');
  const { digest, read } = await import('./images.ts');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-tool-img-'));
  const workDir = await mkdtemp(join(tmpdir(), 'senka-tool-img-work-'));
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const gif = 'R0lGODlhAQABAIABAAAAAP///yH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
  const expected = [{ mime: 'image/png', base64: png }, { mime: 'image/gif', base64: gif }];
  const fingerprints = expected.map((image) => digest(Buffer.from(image.base64, 'base64')));
  let calls = 0;
  const tool = 'mcp__fixture__get_image';
  const registry = {
    tools: [{ name: tool, server: 'fixture', bareName: 'get_image', description: 'get an image', parameters: { type: 'object', properties: {} } }],
    connected: ['fixture'], failed: [],
    call: async () => {
      calls++;
      return { text: '[image returned below]', images: [expected[0], { mime: 'image/png', base64: 'corrupt!' }, expected[1]] };
    },
    retryFailed: async () => {},
    visibleTo() { return this; },
    close: async () => {},
  };
  const post = async (port: number, path: string, body: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(res.ok, true, await res.clone().text());
    return await res.json();
  };
  const stop = { text: 'done', toolCalls: [], stop: 'end' as const };
  const first = new Daemon({
    port: 0, stateRoot, system: 'test', judgeWaitMs: 0,
    mcpRoster: { registryFor: async () => registry, close: async () => {} } as never,
    providers: [{
      id: 'claude', capabilities: ['shell'],
      async send(messages) {
        if (!messages.some((m) => m.role === 'tool' && m.toolCallId === 'picture')) {
          return { text: '', toolCalls: [{ id: 'picture', name: tool, input: {}, signature: 'fixture-signature' }], stop: 'tools' };
        }
        const live = messages.find((m) => m.toolCallId === 'picture');
        assert.deepEqual(live?.images, expected);
        assert.match(live?.content ?? '', /1 invalid tool image.*omitted/);
        return stop;
      },
    }],
  });
  const a = await first.start();
  let id = '';
  try {
    const session = await post(a.port, '/api/session', { title: 'image resume test', workDir, scope: [] }) as { id: string };
    id = session.id;
    await post(a.port, `/api/session/${id}/send`, { text: 'get the picture', prefer: 'claude' });
  } finally {
    await a.close();
  }
  const store = new Store(stateRoot);
  const records = await store.allRecords(id);
  const index = records?.findIndex((r) => r.t === 'result' && r.callId === 'picture') ?? -1;
  const record = records?.[index];
  assert.equal(record?.t, 'result');
  if (record?.t !== 'result') throw new Error('missing image tool result');
  assert.equal(record.toolImageIds?.length, 2);
  assert.equal(record.toolImagesMissing, 1);
  const journal = await readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8');
  assert.ok(!journal.includes(png) && !journal.includes(gif));
  assert.equal(await read(stateRoot, id, record.toolImageIds![0]!), null, 'the attachment route cannot open tool images');

  const seen: Message[][] = [];
  const second = new Daemon({
    port: 0, stateRoot, system: 'test', judgeWaitMs: 0,
    providers: ['claude', 'gpt'].map((id) => ({
      id, capabilities: ['shell'] as const,
      async send(messages: readonly Message[]) {
        seen.push([...messages]);
        if (id === 'claude' && !messages.some((m) => m.toolCallId === 'recover')) {
          return { text: '', toolCalls: [{ id: 'recover', name: 'history', input: { from: index, to: index, includeImages: true } }], stop: 'tools' as const };
        }
        return stop;
      },
    })),
  });
  const b = await second.start();
  try {
    await post(b.port, `/api/session/${id}/send`, { text: 'continue', prefer: 'claude' });
    const replay = seen[0]?.find((m) => m.role === 'tool' && m.toolCallId === 'picture');
    assert.deepEqual(replay?.images?.map((image) => digest(Buffer.from(image.base64, 'base64'))), fingerprints);
    assert.deepEqual(replay?.images?.map((image) => image.mime), expected.map((image) => image.mime));
    assert.equal(seen[0]?.find((m) => m.toolCalls?.[0]?.id === 'picture')?.toolCalls?.[0]?.signature, 'fixture-signature');
    assert.match(replay?.content ?? '', /1 tool image.*not available/);
    const recovered = seen[1]?.find((m) => m.role === 'tool' && m.toolCallId === 'recover');
    assert.deepEqual(recovered?.images, expected);
    assert.match(recovered?.content ?? '', /1 tool image.*no longer available/);

    await rm(join(stateRoot, 'images', id, 'tool', `${record.toolImageIds![0]}.type`));
    await post(b.port, `/api/session/${id}/send`, { text: 'continue with another provider', prefer: 'gpt' });
    const fallback = seen.at(-1)?.find((m) => m.role === 'user' && m.content.startsWith('[tool result]') && m.images !== undefined);
    assert.deepEqual(fallback?.images, [expected[1]]);
    assert.match(fallback?.content ?? '', /2 tool image.*not available/);
    assert.equal(calls, 1, 'the tool was called only in the original turn');
  } finally {
    await b.close();
  }
});
