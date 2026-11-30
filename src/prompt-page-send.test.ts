import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';

const FOLDER = '2cc2a5be-e82e-4596-b389-4234c6abecad';
const ID = `prompt-${FOLDER}`;
const TEXT = 'Wide shot of #ref1 on a roof.\n\nSlow dolly in, warm dusk light.';

interface Pages {
  publish(input: Record<string, unknown>, who: Record<string, unknown>): Promise<{ meta: { token: string } }>;
  data(id: string): Promise<{ data: Record<string, unknown> }>;
}

/** The page's own script pressing "Pošalji": a set through /p/<id>/data with the share token, from the sandboxed origin. */
const press = (port: number, token: string, value: unknown): Promise<Response> =>
  fetch(`http://127.0.0.1:${port}/p/${ID}/data?t=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', origin: 'null' },
    body: JSON.stringify({ action: 'set', key: 'sendRequest', value }),
  });

async function until(read: () => Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await read())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

test('the prompt page\'s Pošalji sends exactly the shown version to the app and records it; a failing tool is said on the page', async () => {
  const calls: Record<string, unknown>[] = [];
  let fail = false;
  const tool = { name: 'mcp__app__create_stvorio_prompt', server: 'app', bareName: 'create_stvorio_prompt', description: '', inputSchema: { type: 'object' } };
  const registry = {
    tools: [tool],
    connected: ['app'],
    failed: [],
    call: async (name: string, args: Record<string, unknown>) => {
      assert.equal(name, tool.name);
      calls.push(args);
      if (fail) throw new Error('folder not found');
      return { text: JSON.stringify({ open_path: `/video-generator/${FOLDER}`, replaced_pending_prompt: true }), images: [] };
    },
    retryFailed: () => Promise.resolve(),
    visibleTo() { return this; },
    close: () => Promise.resolve(),
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-prompt-send-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [],
    system: 't',
    judgeWaitMs: 0,
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: 'app' } },
    copilotPost: async () => ({}),
    mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() },
  } as never);
  const { port, close } = await daemon.start();
  const pages = (daemon as unknown as { pages: Pages }).pages;
  try {
    const { meta } = await pages.publish({
      id: ID,
      title: 'Roof',
      html: '<p>prompt</p>',
      data: {
        draft: { folderId: FOLDER, generator: 'video' },
        versions: [{ n: 1, text: 'first draft', at: 'x', from: 'senka' }, { n: 2, text: TEXT, at: 'x', from: 'person' }],
        current: 2,
        refs: [{ tag: '#ref1', url: 'https://a/cat.png', from: 'upload' }, { tag: '#image1', url: 'https://a/held.png', from: 'generator' }],
        published: [],
      },
    }, { actor: 'senka' });
    const state = async (): Promise<Record<string, unknown>> => (await pages.data(ID)).data;
    const sendState = async (): Promise<string> => String(((await state())['sendRequest'] as { state?: unknown } | undefined)?.state);

    const r = await press(port, meta.token, { id: 's-1', version: 2, generator: 'video', at: 'x', state: 'queued' });
    assert.equal(r.status, 200);
    await until(async () => (await sendState()) === 'done');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!['prompt'], TEXT, 'the text that went is the text the page shows, character for character');
    assert.equal(calls[0]!['project_id'], FOLDER);
    assert.equal(calls[0]!['generator'], 'video');
    assert.deepEqual(calls[0]!['reference_images'], ['https://a/cat.png'], 'a picture the generator already holds is not attached again');
    const published = (await state())['published'] as Record<string, unknown>[];
    assert.deepEqual(published.map((p) => [p['version'], p['generator'], p['openPath'], p['replacedPending'], p['text']]), [[2, 'video', `/video-generator/${FOLDER}`, true, TEXT]]);

    // A note or a highlight written by the page sends nothing again.
    await fetch(`http://127.0.0.1:${port}/p/${ID}/data?t=${encodeURIComponent(meta.token)}`, { method: 'POST', headers: { 'content-type': 'text/plain', origin: 'null' }, body: JSON.stringify({ action: 'set', key: 'note', value: 'hi' }) });
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(calls.length, 1);

    fail = true;
    await press(port, meta.token, { id: 's-2', version: 2, generator: 'video', at: 'x', state: 'queued' });
    await until(async () => (await sendState()) === 'failed');
    assert.match(String(((await state())['sendRequest'] as { error?: unknown }).error), /folder not found/);
    assert.equal(((await state())['published'] as unknown[]).length, 1, 'a failed send is not recorded as sent');

    // Asked for a version the page does not have: said, and nothing is called.
    await press(port, meta.token, { id: 's-3', version: 7, generator: 'video', at: 'x', state: 'queued' });
    await until(async () => (await sendState()) === 'failed');
    assert.match(String(((await state())['sendRequest'] as { error?: unknown }).error), /v7/);
    assert.equal(calls.length, 2);
  } finally {
    await close();
  }
});
