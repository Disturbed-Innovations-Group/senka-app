/**
 * The creative switch through the whole daemon (owner, 2026-11-19): Senka
 * proposes, only a person's click turns it on, the reviewer runs only on
 * `/review`, the work runs at least `hard`, `done` needs a saved scene and a
 * render looked at, and a folder that holds code turns it off.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';

// 1x1 PNG, base64 -- the "render" the worker writes and opens.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

type Rec = { t: string; at: string; [k: string]: unknown };

/** A worker that saves a scene with a c4d command, renders, looks, and hands both in; and a supervisor that passes. */
function worker(dir: string, opts: { skipScene?: () => boolean } = {}) {
  let n = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[], _tools, system): Promise<Turn> {
      if (system.startsWith('You are the supervisor')) return { text: 'VERDICT: PASS', toolCalls: [], stop: 'end' };
      const last = messages[messages.length - 1];
      const tools = messages.filter((m) => m.role === 'tool').length;
      const sinceUser = (() => {
        let k = 0;
        for (let i = messages.length - 1; i >= 0 && messages[i]?.role !== 'user'; i--) if (messages[i]?.role === 'tool') k++;
        return k;
      })();
      void tools;
      n++;
      const scene = join(dir, 'scene.c4d');
      // The render goes where the person is shown it (visual-proof.ts).
      const shown = /^Files saved for the person go in: (.+)$/m.exec(system)?.[1] ?? dir;
      const render = join(shown, 'still.png');
      const visual = [{ what: 'the lines', image: render }];
      if (last?.role === 'user') {
        // c4d in the command: what drovesScene recognises.
        return { text: '', toolCalls: [{ id: `b${n}`, name: 'bash', input: { command: `cd "${dir.replace(/\\/g, '/')}" && echo c4d-scene-${n} > scene.c4d && echo ${PNG_B64} | base64 -d > still.png && mkdir -p "${shown.replaceAll(sep, '/')}" && cp still.png "${render.replaceAll(sep, '/')}"` } }], stop: 'tools' };
      }
      if (sinceUser === 1) return { text: '', toolCalls: [{ id: `v${n}`, name: 'view_media', input: { path: render } }], stop: 'tools' };
      if (sinceUser === 2) return { text: '', toolCalls: [{ id: `p${n}`, name: 'publish_page', input: { title: 'Lines', id: 'lines', gallery: { items: [{ title: 'Lines', now: [render] }] } } }], stop: 'tools' };
      // A first `done` without the scene, when asked to: the creative proof must refuse it.
      if (opts.skipScene?.() === true) return { text: '', toolCalls: [{ id: `d${n}`, name: 'done', input: { report: 'done, saved', visual } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: `d${n}`, name: 'done', input: { report: 'done', scene, render, visual } }], stop: 'tools' };
    },
  };
  return provider;
}

async function daemonWith(p: Provider) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-creative-d-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [p], supervisors: [p], system: 't', todoFile: join(stateRoot, 'TODO.md'), judgeWaitMs: 0 });
  const { close } = await daemon.start();
  const store = (daemon as unknown as { store: { create: (...a: unknown[]) => Promise<string>; load: (id: string) => Promise<{ creative: boolean; records: Rec[] } | null> } }).store;
  return { daemon, store, close };
}

const after = (rs: readonly Rec[], i: number) => rs.slice(i);

test('propose -> click -> strong model, no reviewer, scene+render proof -> /review runs it -> code in the folder turns it off', async () => {
  const scenes = await mkdtemp(join(tmpdir(), 'senka-scenes-'));
  let refuseOnce = false;
  const p = worker(scenes, { skipScene: () => (refuseOnce ? ((refuseOnce = false), true) : false) });
  const { daemon, store, close } = await daemonWith(p);
  try {
    const sid = await store.create('lines', scenes, [], false, false, false);

    // 1. An ordinary turn that drove Cinema 4D: Senka proposes, nothing switches.
    await daemon.send(sid, 'build the leaf lines', 'claude', 'owner');
    let s = (await store.load(sid))!;
    const first = s.records.filter((r) => r.t === 'outcome').pop();
    assert.match(String(first?.['report']), /"send":"\/creative on"/, 'the proposal with its button');
    assert.equal(s.creative, false, 'a proposal is not an "on"');

    // 2. Proposed once: the next ordinary turn does not repeat it.
    await daemon.send(sid, 'again', 'claude', 'owner');
    s = (await store.load(sid))!;
    assert.doesNotMatch(String(s.records.filter((r) => r.t === 'outcome').pop()?.['report']), /creative on/);

    // 3. The click is the person's `/creative on`; no turn runs for it.
    const outcomesBefore = s.records.filter((r) => r.t === 'outcome').length;
    await daemon.send(sid, '/creative on', 'claude', 'owner');
    s = (await store.load(sid))!;
    assert.equal(s.creative, true);
    assert.equal(s.records.filter((r) => r.t === 'outcome').length, outcomesBefore, 'the click alone runs no turn');

    // 4. A creative turn: at least hard, no gate and no review, and a `done`
    //    without the scene is refused before the one with it passes.
    let mark = s.records.length;
    refuseOnce = true;
    await daemon.send(sid, 'move the start to 18s 15f', 'claude', 'owner');
    s = (await store.load(sid))!;
    let turn = after(s.records, mark);
    const route = turn.find((r) => r.t === 'route');
    assert.ok(['hard', 'frontier'].includes(String(route?.['klass'])), `creative runs hard+: ${String(route?.['klass'])}`);
    assert.equal(turn.filter((r) => r.t === 'supervisor').length, 0, 'no gate, no review without a request');
    const results = turn.filter((r) => r.t === 'result' && typeof r['detail'] === 'string');
    assert.ok(results.some((r) => /No `scene` was given/.test(String(r['detail']))), 'done without a scene refused');
    assert.ok(turn.some((r) => r.t === 'tool' && r['name'] === 'proof' && /creative work/.test(String(r['input']))), 'the creative proof ran');
    assert.equal(turn.filter((r) => r.t === 'outcome').pop()?.['status'], 'done');

    // 5. `/review`: the reviewer runs on request.
    mark = s.records.length;
    await daemon.send(sid, '/review check the timing', 'claude', 'owner');
    s = (await store.load(sid))!;
    turn = after(s.records, mark);
    const review = turn.find((r) => r.t === 'supervisor' && r['stage'] === 'review');
    assert.equal(review?.['verdict'], 'PASS', `review on request: ${JSON.stringify(turn.filter((r) => r.t === 'supervisor'))}`);

    // 6. The folder turns out to hold code: the switch turns itself off, said in the log.
    await mkdir(join(scenes, 'scripts'), { recursive: true });
    await writeFile(join(scenes, 'scripts', 'proof.ps1'), 'exit 0\n', 'utf8');
    mark = s.records.length;
    await daemon.send(sid, 'one more', 'claude', 'owner');
    s = (await store.load(sid))!;
    assert.equal(s.creative, false);
    assert.ok(after(s.records, mark).some((r) => r.t === 'notice' && r['source'] === 'creative'), 'the turn-off is in the log');
  } finally {
    await close();
  }
});

test('only a person switches it: the same words from the supervisor change nothing', async () => {
  const scenes = await mkdtemp(join(tmpdir(), 'senka-scenes-'));
  const { daemon, store, close } = await daemonWith(worker(scenes));
  try {
    const sid = await store.create('lines', scenes, [], false, false, false);
    await daemon.send(sid, '/creative on', 'claude', 'supervisor');
    assert.equal((await store.load(sid))!.creative, false);
  } finally {
    await close();
  }
});
