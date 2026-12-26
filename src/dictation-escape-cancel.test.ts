/**
 * Escape or the X while dictating throws the clip away; Escape otherwise is left alone.
 * Runs the REAL recorder block of web/app.js (from `let recorder` to the wiring
 * section) with a fake document, microphone and host.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

async function harness() {
  const src = await readFile(APP, 'utf8');
  const a = src.indexOf('let recorder = null;');
  const b = src.indexOf('// ------------------------------------------------------------------ wiring');
  assert.ok(a !== -1 && b > a, 'the recorder block moved in web/app.js');
  let handler: (ev: unknown) => void = () => {};
  const doc = { addEventListener: (_t: string, fn: (ev: unknown) => void) => { handler = fn; } };
  const cls = new Set<string>();
  const micBtn = { classList: { add: (c: string) => cls.add(c), remove: (c: string) => cls.delete(c) } };
  const input = { value: 'abc', focus() {} };
  const mute = new AbortController();
  const active = new Set<unknown>();
  const root = {
    senkaMicrophone: () => mute.signal,
    senkaCapture: (stream: unknown, open: boolean) => open ? active.add(stream) : active.delete(stream),
  };
  const calls = { api: 0, trackStops: 0, recordedBytes: 0 };
  const host = {
    api: async (path: string, request: { body: Blob }) => {
      assert.equal(path, '/api/transcribe');
      calls.api++;
      calls.recordedBytes += request.body.size;
      return { text: 'spoken' };
    },
  };
  class FakeRecorder {
    state = 'inactive'; mimeType = 'audio/webm';
    ondataavailable: ((ev: { data: Blob }) => void) | null = null;
    onstop: (() => Promise<void>) | null = null;
    readonly stream: unknown;
    constructor(stream: unknown) { this.stream = stream; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob(['recorded audio']) });
      void this.onstop?.();
    }
  }
  const nav = { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => { calls.trackStops++; } }] }) } };
  // What is seen while it records (showVoice): open while the box is taken, and the X of the moment.
  const seen = { open: 0, drop: null as (() => void) | null };
  const showVoice = () => {
    let open = true;
    seen.open++;
    return { busy: (onDrop: () => void) => { seen.drop = onDrop; }, close: () => { if (open) seen.open--; open = false; } };
  };
  const make = new Function('root', 'document', 'navigator', 'MediaRecorder', 'micBtn', 'input', 'host', 'grow', 'turn', 'location', 'showVoice',
    `${src.slice(a, b)}; return toggleMic;`);
  const toggleMic = make(root, doc, nav, FakeRecorder, micBtn, input, host, () => {}, () => {}, {}, showVoice) as () => Promise<void>;
  const press = (key: string) => {
    let prevented = false;
    handler({ key, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  return { toggleMic, press, cls, input, calls, tick, mute, active, seen };
}

test('mute releases a pending or active dictation and drops a late transcript', async () => {
  for (const at of ['permission', 'recording', 'answer']) {
    const h = await harness();
    const pending = h.toggleMic();
    if (at !== 'permission') {
      await pending;
      assert.equal(h.active.size, 1);
    }
    if (at === 'answer') void h.toggleMic();
    h.mute.abort();
    await pending;
    await h.tick();
    await h.toggleMic();
    assert.equal(h.active.size, 0);
    assert.equal(h.calls.trackStops, 1);
    assert.equal(h.cls.has('fo-rec'), false);
    assert.equal(h.calls.api, at === 'answer' ? 1 : 0);
    assert.equal(h.input.value, 'abc');
    assert.equal(h.seen.open, 0, 'the box is given back');
  }
});

test('the X while the words are being written drops them and gives the box back', async () => {
  const h = await harness();
  await h.toggleMic();
  assert.equal(h.seen.open, 1);
  void h.toggleMic();
  h.seen.drop!();
  await h.tick();
  assert.equal(h.calls.api, 1);
  assert.equal(h.input.value, 'abc');
  assert.equal(h.seen.open, 0);
});

test('two late microphone grants leave one dictation and release both devices', async () => {
  const h = await harness();
  await Promise.all([h.toggleMic(), h.toggleMic()]);
  assert.equal(h.active.size, 1);
  assert.equal(h.calls.trackStops, 1);
  h.mute.abort();
  await h.tick();
  assert.equal(h.active.size, 0);
  assert.equal(h.calls.trackStops, 2);
  assert.equal(h.calls.api, 0);
});

test('Escape cancel: while recording it stops, turns the mic off and transcribes nothing', async () => {
  const h = await harness();
  await h.toggleMic();
  assert.ok(h.cls.has('fo-rec'));
  assert.equal(h.press('Escape'), true);
  await h.tick();
  assert.equal(h.calls.api, 0, 'no transcription');
  assert.equal(h.input.value, 'abc', 'chat text unchanged');
  assert.equal(h.cls.has('fo-rec'), false, 'mic indicator off');
  assert.equal(h.calls.trackStops, 1, 'microphone released');
});

test('Escape cancel: Escape when not recording does nothing', async () => {
  const h = await harness();
  assert.equal(h.press('Escape'), false);
  await h.toggleMic();
  assert.equal(h.press('a'), false);
  assert.equal(h.cls.has('fo-rec'), true);
  assert.equal(h.calls.api, 0);
});

test('Escape cancel: a normal stop (click) still transcribes into the box', async () => {
  const h = await harness();
  await h.toggleMic();
  await h.toggleMic();
  await h.tick();
  assert.equal(h.calls.api, 1);
  assert.equal(h.calls.recordedBytes, 'recorded audio'.length);
  assert.equal(h.input.value, 'abc spoken');
  assert.equal(h.seen.open, 0, 'the text is back in the box');
});

test('Escape cancel: a cancelled clip does not poison the next recording', async () => {
  const h = await harness();
  await h.toggleMic();
  h.press('Escape');
  await h.tick();
  await h.toggleMic();
  await h.toggleMic();
  await h.tick();
  assert.equal(h.calls.api, 1);
});
