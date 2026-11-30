/**
 * Escape while dictating throws the clip away; Escape otherwise is left alone.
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
  const calls = { api: 0, trackStops: 0 };
  const host = { api: async () => { calls.api++; return { text: 'spoken' }; } };
  class FakeRecorder {
    state = 'inactive'; mimeType = 'audio/webm'; ondataavailable: unknown; onstop: (() => Promise<void>) | null = null;
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; void this.onstop?.(); }
  }
  const nav = { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: () => { calls.trackStops++; } }] }) } };
  const make = new Function('document', 'navigator', 'MediaRecorder', 'micBtn', 'input', 'host', 'grow', 'turn', 'location',
    `${src.slice(a, b)}; return toggleMic;`);
  const toggleMic = make(doc, nav, FakeRecorder, micBtn, input, host, () => {}, () => {}, {}) as () => Promise<void>;
  const press = (key: string) => {
    let prevented = false;
    handler({ key, preventDefault: () => { prevented = true; } });
    return prevented;
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  return { toggleMic, press, cls, input, calls, tick };
}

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
  assert.equal(h.input.value, 'abc spoken');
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
