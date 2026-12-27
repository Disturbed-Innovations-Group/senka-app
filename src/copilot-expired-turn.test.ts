/**
 * To-do 830, measured 2026-12-26: a render sent to the room while Senka waited to restart was
 * claimed by nobody, the app marked it `expired`, and the session then waited 15 minutes for
 * that dead turn at every next render, also after the restart, and never sent a new one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';

const THREAD = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const FOLDER = '7d0c3b1e-2a4f-4c6b-9e8d-1f2a3b4c5d6e';
const OLD_TURN = 'e7ae1ab9-1111-4222-8333-000000000001';
const RENDER = { request: 'napravi film', generator: 'video', renders: true, targets: ['film'], must: ['isti kadar'], change: 'prvi put' };

/** The app: every dispatched turn is answered at once, except those `status` says otherwise about. */
function app(status: (turnId: string) => Record<string, unknown> | undefined = () => undefined) {
  const sent: Record<string, unknown>[] = [];
  const post = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    if (body['action'] === 'claim') return { turn: null };
    if (body['action'] === 'dispatch') {
      sent.push(body);
      return { ok: true, turnId: `e7ae1ab9-1111-4222-8333-${String(sent.length).padStart(12, '0')}`, threadId: THREAD, projectId: FOLDER, decision: 'create' };
    }
    if (body['action'] === 'turn_status') return { ok: true, ...(status(String(body['turnId'])) ?? { status: 'done', result: { reply: 'film je spreman' } }) };
    return { ok: true };
  };
  return { sent, post };
}

const options = (stateRoot: string, post: unknown, more: Record<string, unknown> = {}) => ({
  port: 0, stateRoot, providers: [], system: 't', judgeWaitMs: 0,
  copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: 'app' } },
  copilotPost: post,
  ...more,
}) as never;

interface Inside {
  dispatchToCopilot(session: string, title: string, input: Record<string, unknown>): Promise<{ text: string }>;
  planRestart(source: 'a newly shipped version'): string;
  cancelled: Set<string>;
  renderBooks: { read(session: string): Promise<{ pending?: { turnId: string } }>; edit(session: string, work: (b: { pending?: unknown }) => void): Promise<void> };
  store: { create(...a: unknown[]): Promise<string> };
}

test('an expired turn is dropped at once, also one remembered from before a restart, and the next render is sent', async () => {
  const { sent, post } = app((id) => (id === OLD_TURN ? { status: 'expired', error: 'not claimed within 3 minutes' } : undefined));
  const daemon = new Daemon(options(await mkdtemp(join(tmpdir(), 'senka-expired-')), post));
  const inside = daemon as unknown as Inside;
  const { close } = await daemon.start();
  /** Without the fix a call waits 15 minutes: ended here as the owner's Stop would. */
  const ask = async (session: string): Promise<string> => {
    const late = setTimeout(() => inside.cancelled.add(session), 30_000);
    try {
      return await inside.dispatchToCopilot(session, 'S', RENDER).then((r) => r.text, (e: Error) => `ERROR: ${e.message}`);
    } finally {
      clearTimeout(late);
      inside.cancelled.delete(session);
    }
  };
  try {
    // Sent by this process, taken by nobody.
    assert.match(await ask('own'), /^ERROR: App Copilot expired: not claimed within 3 minutes$/);
    assert.equal((await inside.renderBooks.read('own')).pending, undefined, 'the dead turn is forgotten');
    assert.match(await ask('own'), /film je spreman/);
    assert.equal(sent.length, 2, 'the next render is a new request');

    // Left on disk by an earlier process.
    await inside.renderBooks.edit('left', (b) => {
      b.pending = { turnId: OLD_TURN, threadId: THREAD, projectId: FOLDER, generator: 'video', at: new Date().toISOString(), targets: ['film'] };
    });
    assert.match(await ask('left'), /^ERROR: App Copilot expired: .*EARLIER request.*NOT sent/);
    assert.equal(sent.length, 2, 'the earlier one is looked up, nothing is sent beside it');
    assert.match(await ask('left'), /film je spreman/);
    assert.equal(sent.length, 3);
  } finally {
    await close();
  }
});

test('while Senka waits to restart nothing is sent to the room; the session goes on after the restart and sends it once', async () => {
  const { sent, post } = app();
  let onFirstCall = (): void => {};
  let asked = false;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[]): Promise<Turn> {
      if (asked || messages.at(-1)?.role === 'tool') return { text: 'Gotovo.', toolCalls: [], stop: 'end' };
      asked = true;
      onFirstCall();
      return { text: '', toolCalls: [{ id: 'd1', name: 'mcp__app__run_in_copilot', input: RENDER }], stop: 'tools' };
    },
  };
  const tool = (bareName: string) => ({ name: `mcp__app__${bareName}`, server: 'app', bareName, description: bareName, parameters: { type: 'object', properties: {} } });
  const registry = {
    tools: [tool('generate_video'), tool('list_canvas')], connected: ['app'], failed: [],
    call: async () => ({ text: '{}', images: [] }), retryFailed: () => Promise.resolve(), visibleTo() { return this; }, close: () => Promise.resolve(),
  };
  const more = { providers: [provider], mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() } };

  const before = await mkdtemp(join(tmpdir(), 'senka-drain-'));
  let left = (): void => {};
  const exited = new Promise<void>((r) => { left = r; });
  const first = new Daemon(options(before, post, { ...more, restartWhenIdle: true, restartCheckMs: 50, restartDeadlineMs: 3_000, exitForRestart: () => left() }));
  const inside = first as unknown as Inside;
  const one = await first.start();
  const after = await mkdtemp(join(tmpdir(), 'senka-drain-after-'));
  let sid = '';
  try {
    const work = join(before, 'repo');
    await mkdir(work, { recursive: true });
    sid = await inside.store.create('Film', work, [], false, true, false);
    // The new version arrives while the turn is under way, as on 2026-12-26.
    onFirstCall = () => void inside.planRestart('a newly shipped version');
    const turn = first.send(sid, 'napravi film', 'claude', 'owner');
    await exited;
    assert.equal(sent.length, 0, 'nobody would claim it, so it is not sent');
    // What the next process finds on disk: taken before this one is told to stop.
    await cp(before, after, { recursive: true });
    assert.equal(first.stop(sid).wasRunning, true);
    await turn;
    assert.equal(sent.length, 0, 'Stop ends the wait and sends nothing');
  } finally {
    await one.close();
  }

  onFirstCall = () => {};
  asked = false;
  const second = new Daemon(options(after, post, more));
  const two = await second.start();
  try {
    for (const until = Date.now() + 20_000; sent.length === 0 && Date.now() < until; ) await new Promise((r) => setTimeout(r, 50));
    assert.equal(sent.length, 1, 'the resumed session sends the request, once');
    assert.equal(sent[0]?.['senkaSessionId'], sid);
  } finally {
    await two.close();
  }
});
