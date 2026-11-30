import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Daemon } from './daemon.ts';
import { pathOf as imagePath, store as storeImage } from './images.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

const THREAD = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const FOLDER = '7d0c3b1e-2a4f-4c6b-9e8d-1f2a3b4c5d6e';
const TURN = 'e7ae1ab9-1111-4222-8333-944455566677';

test('two ordinary Stvorio requests run through one bound Copilot session; a Stvorio tool that spends is never offered', async () => {
  const offered: string[][] = [];
  const toolResults: string[] = [];
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[], tools: readonly ToolDefinition[]): Promise<Turn> {
      offered.push(tools.map((t) => t.name));
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        toolResults.push(last.content);
        return { text: 'Gotovo kroz Stvorio Copilot.', toolCalls: [], stop: 'end' };
      }
      return {
        text: '',
        toolCalls: [{
          id: `dispatch-${offered.length}`,
          name: 'mcp__app__run_in_copilot',
          // Deliberately omit the parent message and its file paths: the
          // daemon, not a model remembering to copy prose, must forward them.
          input: { request: 'fill the requested generator inputs', generator: 'video' },
        }],
        stop: 'tools',
      };
    },
  };

  const rawCalls: string[] = [];
  const raw = (bareName: string) => ({ name: `mcp__app__${bareName}`, server: 'app', bareName, description: bareName, parameters: { type: 'object', properties: {} } });
  const registry = {
    tools: [raw('generate_video'), raw('list_canvas'), raw('sync_copilot_session')],
    connected: ['app'],
    failed: [],
    call: async (name: string) => {
      rawCalls.push(name);
      return { text: '{}', images: [] };
    },
    retryFailed: () => Promise.resolve(),
    visibleTo() { return this; },
    close: () => Promise.resolve(),
  };

  const bridgeCalls: Record<string, unknown>[] = [];
  let dispatches = 0;
  let waitStarted: (() => void) | undefined;
  let statusTimedOut = false;
  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    bridgeCalls.push(body);
    if (body['action'] === 'heartbeat') return { ok: true };
    if (body['action'] === 'claim') return { turn: null };
    if (body['action'] === 'dispatch') {
      dispatches++;
      return {
        ok: true,
        turnId: TURN,
        threadId: THREAD,
        projectId: FOLDER,
        generator: 'video',
        decision: dispatches === 1 ? 'create' : 'reuse',
      };
    }
    if (body['action'] === 'turn_status') {
      if (statusTimedOut) throw new Error('copilot: timed out after 30000ms');
      if (waitStarted !== undefined) {
        waitStarted();
        return new Promise(() => {});
      }
      return { ok: true, status: 'done', result: { reply: `child answer ${dispatches}`, actions: [] } };
    }
    return { ok: true };
  };

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-copilot-dispatch-'));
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
    const work = join(stateRoot, 'repo');
    await mkdir(work, { recursive: true });
    const store = (daemon as unknown as { store: { create: (...a: unknown[]) => Promise<string> } }).store;
    const direct = daemon as unknown as {
      dispatchToCopilot(sessionId: string, title: string, input: Record<string, unknown>): Promise<unknown>;
    };
    await Promise.all([
      direct.dispatchToCopilot('parallel-session', 'Parallel', { request: 'first', generator: 'video' }),
      direct.dispatchToCopilot('parallel-session', 'Parallel', { request: 'second', generator: 'video' }),
    ]);
    const parallel = bridgeCalls.filter((c) => c['action'] === 'dispatch' && c['senkaSessionId'] === 'parallel-session');
    assert.equal(parallel.length, 2);
    assert.equal(parallel[0]?.['threadId'], undefined);
    assert.equal(parallel[1]?.['threadId'], THREAD, 'parallel requests are serialized behind the first room binding');

    const sid = await store.create('Harbour', work, [], false, true, false);
    // Real files: every forwarded file is parsed and sent as a copy without hidden metadata (strip-meta.ts).
    const picture = await storeImage(stateRoot, sid, { mime: 'image/png', bytes: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64'), name: 'hero\nreference.png' });
    const clip = await storeImage(stateRoot, sid, { mime: 'video/mp4', bytes: Buffer.from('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', 'base64'), name: 'camera-blocking.mp4' });
    // The clip is cleaned by ffmpeg; the Linux worker has none, so there it travels as the picture alone (strip-meta.test.ts covers the clip).
    const ffmpegHere = spawnSync(process.env['SENKA_FFMPEG'] ?? 'ffmpeg', ['-version']).status === 0;
    await daemon.send(sid, 'sliku stavi kao start frame, a video u referentni slot', 'claude', 'owner', ffmpegHere ? [picture, clip] : [picture]);
    await daemon.send(sid, 'napravi drugi video', 'claude', 'owner');

    for (const names of offered) {
      assert.ok(names.includes('mcp__app__run_in_copilot'), names.join(','));
      assert.ok(!names.includes('mcp__app__generate_video'), names.join(','));
      // Free and the room's own (a session sync is set-up work): never the session's.
      assert.ok(!names.includes('mcp__app__sync_copilot_session'), names.join(','));
      assert.ok(names.includes('mcp__app__list_canvas'), 'looking is the session\'s own (owner, 2026-11-22)');
    }
    assert.deepEqual(rawCalls, [], 'the parent never reaches a raw app tool');
    const dispatched = bridgeCalls.filter((c) => c['action'] === 'dispatch' && c['senkaSessionId'] === sid);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0]?.['threadId'], undefined);
    assert.equal(dispatched[1]?.['threadId'], THREAD, 'the second request reuses the bound Copilot thread');
    assert.equal(dispatched[0]?.['request'], 'fill the requested generator inputs', 'local file metadata never pollutes the user message saved on the site');
    const sent = dispatched[0]?.['attachments'] as { path: string; file_name: string; content_type: string; size_bytes: number }[];
    const sentClip = ffmpegHere ? await readFile(sent[1]?.path ?? '') : Buffer.alloc(0);
    assert.deepEqual(sent.map(({ path: _p, ...rest }) => rest), [
      { file_name: 'hero reference.png', content_type: 'image/png', size_bytes: picture.bytes },
      ...(ffmpegHere ? [{ file_name: 'camera-blocking.mp4', content_type: 'video/mp4', size_bytes: sentClip.length }] : []),
    ], 'the daemon forwards both files even though the parent model omitted their paths');
    assert.ok(sent.every((a) => a.path.startsWith(dirname(imagePath(stateRoot, sid, picture.id)))), 'the clean copies live in the session store');
    assert.ok(!sent.some((a) => a.path === imagePath(stateRoot, sid, picture.id) || a.path === imagePath(stateRoot, sid, clip.id)), 'the copy sent is the cleaned one');
    assert.ok(!sentClip.includes('iPhone'), 'the clip lost its device tag');
    assert.equal(dispatched[1]?.['attachments'], undefined, 'a later message never re-uploads an earlier attachment');
    // A file on disk the owner approved (local_files): read from exactly that path, sent as a clean copy.
    const photo = join(work, 'dnevna_1.png');
    await writeFile(photo, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAA/mVYSWZNTQAqAAAACAAFAQ8AAgAAAAYAAABKARAAAgAAAA4AAABQATIAAgAAABQAAABeh2kABAAAAAEAAAByiCUABAAAAAEAAACYAAAAAEFwcGxlAGlQaG9uZSAxNSBQcm8AMjAyNjoxMToxOCAxMDoxMToxMgAAAZADAAIAAAAUAAAAhAAAAAAyMDI2OjExOjE4IDEwOjExOjEyAAAEAAEAAgAAAAJOAAAAAAIABQAAAAMAAADOAAMAAgAAAAJFAAAAAAQABQAAAAMAAADmAAAAAAAAACwAAAABAAAAMQAAAAEAAAABAAAAAQAAABQAAAABAAAAGwAAAAEAAAACAAAAAewebUAAAAAUSURBVHicYzwhJ8eADTBhFR20EgDQygEUPmOomQAAAABJRU5ErkJggg==', 'base64'));
    assert.ok((await readFile(photo)).includes('iPhone'), 'the photo carries a phone model before');
    await direct.dispatchToCopilot('local-session', 'Local', { request: 'use it', generator: 'image', local_files: [photo] });
    const local = bridgeCalls.filter((c) => c['action'] === 'dispatch' && c['senkaSessionId'] === 'local-session');
    const [file] = local[0]?.['attachments'] as { path: string; file_name: string; content_type: string }[];
    assert.equal(file?.file_name, 'dnevna_1.png');
    assert.equal(file?.content_type, 'image/png');
    assert.notEqual(file?.path, photo, 'the original is never what is sent');
    const clean = await readFile(file?.path ?? '');
    assert.ok(!clean.includes('iPhone') && !clean.includes('Apple') && !clean.includes('2026:11:18'), 'GPS block, phone and capture time are gone');
    await assert.rejects(direct.dispatchToCopilot('local-session', 'Local', { request: 'x', generator: 'image', local_files: ['dnevna_1.png'] }), /absolute/);
    assert.ok(toolResults.every((x) => x.includes(THREAD) && x.includes('child answer')), toolResults.join('\n'));

    const bindings = JSON.parse(await readFile(join(stateRoot, 'copilot-dispatch-bindings.json'), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(bindings[sid], { threadId: THREAD, projectId: FOLDER, generator: 'video' });

    const waiting = new Promise<void>((resolve) => { waitStarted = resolve; });
    const stoppedTurn = daemon.send(sid, 'pogledaj kanvas', 'claude', 'owner');
    await waiting;
    assert.equal(daemon.stop(sid).wasRunning, true);
    await stoppedTurn;
    const log = await readFile(join(stateRoot, 'sessions', `${sid}.jsonl`), 'utf8');
    assert.match(log, /"status":"stopped"/, 'Stop finishes even if the remote status call is still pending');

    statusTimedOut = true;
    await daemon.send(sid, 'ponovo pogledaj kanvas', 'claude', 'owner');
    const nextLog = await readFile(join(stateRoot, 'sessions', `${sid}.jsonl`), 'utf8');
    assert.match(nextLog, /"source":"interruption","detail":"Stopped waiting for mcp__app__run_in_copilot after 30 s\./);
  } finally {
    await close();
  }
});
