/**
 * The mirror end to end through the daemon (app-mirror.ts, daemon.ts mirrorToApp). Measured
 * 2026-11-10 before this: not one of the app's Copilot sessions was linked to a Senka session
 * -- the mirror looked for the registry in `this.mcp`, which stays null when the per-repository
 * roster (the default) serves MCP, and returned without a word.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const FOLDER = '7d0c3b1e-2a4f-4c6b-9e8d-1f2a3b4c5d6e';
const THREAD = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const JOB = 'e7ae1ab9-1111-4222-8333-944455566677';
const URL = 'https://s3.example/videos/harbour.mp4';
const PROMPT = 'Shot 1: harbour at dawn.\n\nCamera: slow dolly in.';

/** The app's own answers, in the shape it sends them (mcp-server mediaToPayload / handleCheckJob). */
const submitted = (destination: string): string =>
  `Submitted. This runs in the background.\njob_id: ${JOB}\nPoll it with check_job(job_id: "${JOB}").\nmodel: seedance-2.0-pro\ndestination: ${destination}`;
const COMPLETED = JSON.stringify({ job_id: JOB, status: 'completed', progress: 100, result: { wasabiUrl: URL, videoUrl: URL, status: 'completed' } }, null, 2);

function app(destination: string) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const tool = (name: string) => ({ name: `mcp__app__${name}`, server: 'app', bareName: name, description: name, parameters: { type: 'object', properties: {} } });
  const registry = {
    tools: [tool('generate_video'), tool('check_job'), tool('list_models'), tool('sync_copilot_session')],
    connected: ['app'],
    failed: [],
    call: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      const bare = name.replace('mcp__app__', '');
      const text = bare === 'generate_video' ? submitted(destination) : bare === 'check_job' ? COMPLETED : bare === 'list_models' ? '{"models": []}' : '{"ok": true}';
      return { text, images: [] };
    },
    retryFailed: () => Promise.resolve(),
    visibleTo() { return this; },
    close: () => Promise.resolve(),
  };
  return { registry, calls };
}

/** A worker that reads the models, renders, polls the job once, and answers. */
function renderer(): Provider {
  let n = 0;
  return {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(): Promise<Turn> {
      n++;
      if (n === 1) return { text: '', toolCalls: [{ id: 'c0', name: 'mcp__app__list_models', input: {} }], stop: 'tools' };
      if (n === 2) return { text: '', toolCalls: [{ id: 'c1', name: 'mcp__app__generate_video', input: { prompt: PROMPT, model: 'seedance-2.0-pro', duration: 5 } }], stop: 'tools' };
      if (n === 3) return { text: '', toolCalls: [{ id: 'c2', name: 'mcp__app__check_job', input: { job_id: JOB } }], stop: 'tools' };
      return { text: 'Video je gotov.', toolCalls: [], stop: 'end' };
    },
  };
}

async function daemonWith(registry: unknown, before?: (stateRoot: string) => Promise<void>) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-app-mirror-'));
  await before?.(stateRoot);
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [renderer()],
    system: 't',
    judgeWaitMs: 0,
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: 'app' } },
    copilotPost: async () => ({ ok: true }),
    mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() },
  } as never);
  const { close } = await daemon.start();
  const store = (daemon as unknown as { store: { create: (...a: unknown[]) => Promise<string>; append: (id: string, r: Record<string, unknown>) => Promise<void> } }).store;
  return { daemon, stateRoot, store, close };
}

async function until(read: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!read()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const lastSync = (calls: { name: string; args: Record<string, unknown> }[]) => [...calls].reverse().find((c) => c.name === 'mcp__app__sync_copilot_session')?.args;
const contents = (args: Record<string, unknown> | undefined): string[] => ((args?.['messages'] ?? []) as { content: string }[]).map((m) => m.content);

test('a Copilot session opened on an event\'s folder renders INTO that folder and is mirrored into its own thread, without what was typed in the app', async () => {
  const { registry, calls } = app('France 2026 / Funko');
  const { daemon, stateRoot, store, close } = await daemonWith(registry, async (root) => {
    await writeFile(join(root, 'copilot-bridge-places.json'), '{}', 'utf8');
  });
  try {
    const work = join(stateRoot, 'copilot-work', 'France 2026', 'Funko');
    await mkdir(work, { recursive: true });
    const sid = await store.create('Video · Funko', work, [], false, true, false);
    // A turn typed in the app's panel: already on the site, so never sent back.
    await store.append(sid, { t: 'user', at: '2026-11-10T09:00:00.000Z', text: 'BRIEF + ono što je kucano', shown: 'kucano na sajtu' });
    await store.append(sid, { t: 'assistant', at: '2026-11-10T09:00:01.000Z', provider: 'claude', text: 'odgovor u panelu' });
    await (daemon as unknown as { recordCopilotPlace: (s: string, p: unknown) => Promise<void> }).recordCopilotPlace(sid, { event: 'France 2026', folder: 'Funko', generator: 'video', threadId: THREAD, folderId: FOLDER });
    await daemon.send(sid, 'upali MCP i napravi video', 'claude', 'owner', undefined, undefined, 'copilot');
    await until(() => contents(lastSync(calls)).some((c) => c.startsWith('Result from App')));
    const gen = calls.find((c) => c.name === 'mcp__app__generate_video')!;
    assert.equal(gen.args['project_id'], FOLDER, 'the render goes into the session\'s own folder');
    const sync = lastSync(calls)!;
    assert.equal(sync['project_id'], FOLDER);
    assert.equal(sync['thread_id'], THREAD, 'into its own thread: nothing archived, nothing made twice');
    assert.equal(sync['folder'], undefined);
    assert.equal(sync['generator'], 'video');
    const text = contents(sync);
    assert.ok(text.includes('upali MCP i napravi video'), 'typed in Senka');
    assert.ok(!text.some((c) => c.includes('kucano') || c === 'odgovor u panelu'), `typed in the app is not sent back: ${text.join(' | ')}`);
    assert.ok(text.some((c) => c.startsWith('Request to App: generate_video') && c.endsWith(PROMPT)));
    assert.ok(text.includes(`Result from App:\n${URL}`));
  } finally {
    await close();
  }
});
