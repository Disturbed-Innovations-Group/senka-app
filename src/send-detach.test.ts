/**
 * `POST /send` with `detach: true` answers once the turn has begun, not when
 * it ends (daemon.ts, the send route).
 *
 * Measured 2026-10-15 with five sessions running: the Senka app held six
 * connections to the daemon, four of them this POST, open 8 to 58 minutes.
 * Chromium opens six per host, so the next click on a session waited inside
 * the app and the panel said the daemon did not answer. What must hold:
 *   - detached, the POST answers while the turn is still running, the message
 *     is stored, and the session is listed as running;
 *   - not detached, the POST still waits for the turn's end -- tests and
 *     scripts read the finished turn right after it returns;
 *   - a refusal before the turn begins is still the POST's own answer;
 *   - the panel asks for it on every send that starts a turn.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';
import { turnEnded, type Record_ } from './state.ts';

const say = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });

function gate(): { open: () => void; wait: Promise<void> } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { open, wait };
}

async function boot(provider: Provider): Promise<{ base: string; close: () => Promise<void> }> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-detach-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, close };
}

const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

type Rec = Record<string, unknown>;
const records = async (base: string, id: string): Promise<readonly Rec[]> =>
  ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: readonly Rec[] }).records;

/** A provider whose turn holds until the test opens `release`. */
function held(): { provider: Provider; called: ReturnType<typeof gate>; release: ReturnType<typeof gate> } {
  const called = gate();
  const release = gate();
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      called.open();
      await release.wait;
      return say('done');
    },
  };
  return { provider, called, release };
}

test('detached: /send answers while the turn runs, with the message stored and the session running', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-detach-work-'));
  const h = held();
  const { base, close } = await boot(h.provider);
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    const res = await post(`${base}/api/session/${id}/send`, { text: 'start', detach: true });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    // The turn has not finished: the provider is still held.
    assert.ok((await records(base, id)).some((r) => r['t'] === 'user' && r['text'] === 'start'), 'the message is stored');
    assert.ok(!(await records(base, id)).some((r) => r['t'] === 'outcome'), 'answered before the outcome');
    const status = (await (await fetch(`${base}/api/status`)).json()) as { running: string[] };
    assert.ok(status.running.includes(id), 'listed as running, so the panel keeps its working state');

    h.release.open();
    let outcomes: Rec[] = [];
    for (const t0 = Date.now(); Date.now() - t0 < 10_000; ) {
      outcomes = (await records(base, id)).filter((r) => r['t'] === 'outcome');
      if (outcomes.length > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(outcomes[0]?.['report'], 'done', 'the turn still ran to its end');
  } finally {
    h.release.open();
    await close();
  }
});

test('not detached: /send still waits for the turn to end', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-detach-work-'));
  const h = held();
  const { base, close } = await boot(h.provider);
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    let answered = false;
    const sent = post(`${base}/api/session/${id}/send`, { text: 'start' }).then((r) => {
      answered = true;
      return r;
    });
    await h.called.wait;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(answered, false, 'still open while the turn runs');
    h.release.open();
    assert.equal((await sent).status, 200);
    assert.ok((await records(base, id)).some((r) => r['t'] === 'outcome'), 'the outcome is there when it returns');
  } finally {
    h.release.open();
    await close();
  }
});

test('detached: a turn that breaks after the answer still ends, with exactly one outcome', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-detach-work-'));
  const called = gate();
  const release = gate();
  const provider: Provider = {
    id: 'alpha',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      called.open();
      await release.wait;
      throw new Error('vendor exploded');
    },
  };
  const { base, close } = await boot(provider);
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'start', detach: true })).status, 200);
    release.open();
    let outcomes: Rec[] = [];
    let running = true;
    for (const t0 = Date.now(); Date.now() - t0 < 10_000; ) {
      outcomes = (await records(base, id)).filter((r) => r['t'] === 'outcome');
      running = ((await (await fetch(`${base}/api/status`)).json()) as { running: string[] }).running.includes(id);
      if (outcomes.length > 0 && !running) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(running, false, 'the session is free again');
    assert.equal(outcomes.length, 1, 'the failure is in the log once, not twice');
  } finally {
    release.open();
    await close();
  }
});

test('detached: a message joining a running turn is answered as queued', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-detach-work-'));
  const h = held();
  const { base, close } = await boot(h.provider);
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] })).json()) as { id: string };
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'start', detach: true })).status, 200);
    await h.called.wait;
    const joined = await post(`${base}/api/session/${id}/send`, { text: 'also this', detach: true });
    assert.equal(joined.status, 200);
    assert.deepEqual(await joined.json(), { ok: true, queued: true });
  } finally {
    h.release.open();
    await close();
  }
});

test('turnEnded judges the accepted turn, not the newest one', () => {
  const u = (at: string, midTurn?: true): Record_ => ({ t: 'user', at, text: 'x', ...(midTurn ? { midTurn } : {}) }) as Record_;
  const o = (at: string): Record_ => ({ t: 'outcome', at, provider: 'a', status: 'done', report: 'r' }) as Record_;
  const f = (at: string): Record_ => ({ t: 'flush', at, ats: [at] }) as Record_;
  // Still running, a message added mid-turn: not ended.
  assert.equal(turnEnded([u('1'), u('2', true)], '1'), false);
  // Its outcome written: ended.
  assert.equal(turnEnded([u('1'), o('2')], '1'), true);
  // Ended, and an inbox flush began a turn that is still running: the
  // accepted turn is ended -- the live one must not get a "failed" outcome.
  assert.equal(turnEnded([u('1'), o('2'), f('3')], '1'), true);
  // A later ordinary turn began: ended.
  assert.equal(turnEnded([u('1'), o('2'), u('3')], '1'), true);
  // The record is not there: nothing to write onto.
  assert.equal(turnEnded([u('9')], '1'), true);
});

test('detached: a refusal before the turn begins is still the answer', async () => {
  const h = held();
  const { base, close } = await boot(h.provider);
  try {
    const res = await post(`${base}/api/session/no-such-session/send`, { text: 'start', detach: true });
    assert.notEqual(res.status, 200, 'an unknown session is not answered as sent');
  } finally {
    h.release.open();
    await close();
  }
});

test('the panel detaches every send that starts a turn', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  const bodies = [...app.matchAll(/host\.api\(`\/api\/session\/\$\{id\}\/send`, \{[\s\S]*?body: JSON\.stringify\(\{([^\n]*)\}\)/g)].map((m) => m[1]!);
  assert.equal(bodies.length, 3, 'the three send sites: composer, resume, Playbook start');
  for (const b of bodies) assert.match(b, /detach: true/, `detached: ${b}`);
});
