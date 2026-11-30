import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const FOLDER = '7d0c3b1e-2a4f-4c6b-9e8d-1f2a3b4c5d6e';
const OTHER_FOLDER = '0f9e8d7c-6b5a-4433-8221-100ffeeddccb';
const TURN = 'e7ae1ab9-1111-4222-8333-944455566677';
const SESSION = 'rebind-session';

test('a changed generator or folder carries the bound room so the bridge can close and replace it', async () => {
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(): Promise<Turn> {
      return { text: 'idle', toolCalls: [], stop: 'end' };
    },
  };

  const registry = {
    tools: [{ name: 'mcp__app__generate_video', server: 'app', bareName: 'generate_video', description: 'generate_video', parameters: { type: 'object', properties: {} } }],
    connected: ['app'],
    failed: [],
    call: async () => ({ text: '{}', images: [] }),
    retryFailed: () => Promise.resolve(),
    visibleTo() { return this; },
    close: () => Promise.resolve(),
  };

  const dispatches: Record<string, unknown>[] = [];
  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (body['action'] === 'heartbeat') return { ok: true };
    if (body['action'] === 'claim') return { turn: null };
    if (body['action'] === 'dispatch') {
      dispatches.push(body);
      const n = dispatches.length;
      const sameTarget =
        body['threadId'] === 'thread-1' &&
        body['generator'] === 'video' &&
        body['projectId'] === undefined;
      return {
        ok: true,
        turnId: TURN,
        threadId: typeof body['threadId'] === 'string' && sameTarget ? body['threadId'] : `thread-${n}`,
        projectId: typeof body['projectId'] === 'string' ? body['projectId'] : FOLDER,
        generator: body['generator'],
        decision: body['threadId'] === undefined ? 'create' : sameTarget ? 'reuse' : 'replace',
      };
    }
    if (body['action'] === 'turn_status') return { ok: true, status: 'done', result: { reply: `answer ${dispatches.length}`, actions: [] } };
    return { ok: true };
  };

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-copilot-rebind-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [provider],
    system: 't',
    judgeWaitMs: 0,
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: 'app' } },
    copilotPost: post,
    mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() },
  } as never);
  const { close } = await daemon.start();
  try {
    const direct = daemon as unknown as {
      dispatchToCopilot(sessionId: string, title: string, input: Record<string, unknown>): Promise<unknown>;
    };

    await direct.dispatchToCopilot(SESSION, 'Rebind', { request: 'first video', generator: 'video' });
    await direct.dispatchToCopilot(SESSION, 'Rebind', { request: 'second video', generator: 'video' });
    await direct.dispatchToCopilot(SESSION, 'Rebind', { request: 'now an image', generator: 'image' });
    await direct.dispatchToCopilot(SESSION, 'Rebind', { request: 'image in another folder', generator: 'image', project_id: OTHER_FOLDER });

    assert.equal(dispatches.length, 4);
    assert.equal(dispatches[0]?.['threadId'], undefined, 'the first request has no room to reuse');
    assert.equal(dispatches[1]?.['threadId'], 'thread-1', 'same folder and same generator reuse the bound thread');
    assert.equal(dispatches[2]?.['threadId'], 'thread-1', 'the bridge needs the old video room so it can close and replace it');
    assert.equal(dispatches[3]?.['threadId'], 'thread-3', 'the bridge needs the old default-folder room so it can close and replace it');

    const bindings = JSON.parse(await readFile(join(stateRoot, 'copilot-dispatch-bindings.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(bindings[SESSION], { threadId: 'thread-4', projectId: OTHER_FOLDER, generator: 'image' }, 'the binding follows the latest room');
  } finally {
    await close();
  }
});
