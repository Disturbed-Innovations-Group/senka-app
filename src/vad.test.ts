/**
 * The Conversation-mode VAD state machine (web/vad.js), driven by a scripted
 * sequence of RMS levels and timestamps exactly as it would be driven by an
 * AnalyserNode in the browser -- see that file's own header. Imported
 * directly rather than inlined: unlike app.js, voice.js/vad.js are loaded by
 * index.html as their own module (the push.js pattern), so real named exports
 * and a real Node import are both fine here, the same way settings.js is
 * tested.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

// A dynamic import with an explicit path, rather than a static one, because
// tsconfig.json's `include` is `src/**/*.ts` only (like every other test file
// here) and does not type-check web/*.js -- a static import of a plain .js
// module from outside that graph fails `tsc --noEmit` with "could not find a
// declaration file". vad.js has no types to lose by crossing that boundary
// dynamically: it is plain, dependency-free JS, the same way client.test.ts
// already reaches into web/ at runtime for app.js.
//
// pathToFileURL, not a bare path: Windows's `C:\...` is not a URL the ESM
// loader accepts directly (ERR_UNSUPPORTED_ESM_URL_SCHEME) -- measured
// running this file on this machine.
const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const { createVad, start, feed, rmsOf, DEFAULT_CONFIG } = await import(pathToFileURL(join(WEB, 'vad.js')).href);

test('stays in the speaking/listening phase while levels are above the speech threshold', () => {
  const s = start(createVad(), 0);
  feed(s, 0.1, 100);
  feed(s, 0.1, 200);
  assert.equal(s.phase, 'speaking');
  assert.equal(s.heardSpeech, true);
});

test('silence BEFORE any speech is heard does not start the stop timer', () => {
  const s = start(createVad(), 0);
  feed(s, 0.001, 500);
  feed(s, 0.001, 2000);
  assert.equal(s.phase, 'speaking', 'still waiting for the person to start talking');
  assert.equal(s.heardSpeech, false);
});

test('speech then ~1.2s of silence stops with reason "silence"', () => {
  const s = start(createVad({ silenceMs: 1200 }), 0);
  feed(s, 0.1, 100); // speech
  feed(s, 0.001, 200); // silence begins
  feed(s, 0.001, 1000); // 800ms of silence: not enough yet
  assert.equal(s.phase, 'speaking');
  feed(s, 0.001, 1401); // 1201ms since silence began at 200: enough
  assert.equal(s.phase, 'done');
  assert.equal(s.stopReason, 'silence');
});

test('a brief dip that never reaches the silence threshold does not reset or stop', () => {
  const s = start(createVad(), 0);
  feed(s, 0.1, 100); // speech
  feed(s, 0.017, 200); // between thresholds (0.012 < 0.017 < 0.02): dead zone
  feed(s, 0.1, 300); // speech again
  assert.equal(s.phase, 'speaking');
  assert.equal(s.silenceSince, null);
});

test('speech resuming during the silence window cancels the pending stop', () => {
  const s = start(createVad({ silenceMs: 1200 }), 0);
  feed(s, 0.1, 100);
  feed(s, 0.001, 200); // silence starts
  feed(s, 0.1, 900); // speaks again before 1200ms elapsed
  assert.equal(s.silenceSince, null, 'the silence timer is cancelled');
  feed(s, 0.001, 1000); // silence starts again, this time from 1000
  feed(s, 0.001, 2100); // 1100ms since the SECOND silence start: not yet enough
  assert.equal(s.phase, 'speaking');
  feed(s, 0.001, 2201); // 1201ms since 1000: enough
  assert.equal(s.phase, 'done');
  assert.equal(s.stopReason, 'silence');
});

test('the hard ceiling stops recording at maxMs regardless of activity', () => {
  const s = start(createVad({ maxMs: 5000 }), 0);
  feed(s, 0.1, 1000); // still speaking, well under the silence window
  feed(s, 0.1, 4999);
  assert.equal(s.phase, 'speaking');
  feed(s, 0.1, 5000);
  assert.equal(s.phase, 'done');
  assert.equal(s.stopReason, 'max');
});

test('the hard ceiling applies even during silence, before the silence window would have fired', () => {
  const s = start(createVad({ maxMs: 5000, silenceMs: 10_000 }), 0);
  feed(s, 0.1, 100);
  feed(s, 0.001, 200);
  feed(s, 0.001, 5000);
  assert.equal(s.phase, 'done');
  assert.equal(s.stopReason, 'max');
});

test('once done, further feed() calls are no-ops', () => {
  const s = start(createVad({ maxMs: 1000 }), 0);
  feed(s, 0.1, 1000);
  assert.equal(s.phase, 'done');
  const before = { ...s };
  feed(s, 0.1, 5000);
  assert.equal(s.phase, 'done');
  assert.equal(s.stopReason, before.stopReason);
});

test('feed() before start() (no startedAt) is a no-op rather than a crash', () => {
  const s = createVad();
  feed(s, 0.1, 100);
  assert.equal(s.phase, 'waiting');
});

// -------------------------------------------------------------------- rmsOf

test('rmsOf a silent (all-zero) buffer is 0', () => {
  assert.equal(rmsOf(new Float32Array(512)), 0);
});

test('rmsOf a constant-amplitude signal equals that amplitude', () => {
  const samples = new Float32Array(100).fill(0.5);
  assert.ok(Math.abs(rmsOf(samples) - 0.5) < 1e-9);
});

test('rmsOf treats positive and negative samples the same (it squares)', () => {
  const pos = new Float32Array(10).fill(0.3);
  const neg = new Float32Array(10).fill(-0.3);
  assert.equal(rmsOf(pos), rmsOf(neg));
});

test('rmsOf of an empty buffer is 0, not NaN', () => {
  assert.equal(rmsOf(new Float32Array(0)), 0);
});

// ------------------------------------------------------------------ defaults

test('DEFAULT_CONFIG keeps silenceThreshold below speechThreshold (hysteresis)', () => {
  assert.ok(DEFAULT_CONFIG.silenceThreshold < DEFAULT_CONFIG.speechThreshold);
});

test('DEFAULT_CONFIG silence window is ~1.2s and the ceiling is 60s, as specified', () => {
  assert.equal(DEFAULT_CONFIG.silenceMs, 1200);
  assert.equal(DEFAULT_CONFIG.maxMs, 60_000);
});

test('per-call config overrides merge onto the defaults without mutating them', () => {
  const s = createVad({ maxMs: 10 });
  assert.equal(s.cfg.maxMs, 10);
  assert.equal(s.cfg.speechThreshold, DEFAULT_CONFIG.speechThreshold);
  assert.equal(DEFAULT_CONFIG.maxMs, 60_000, 'the shared default object is untouched');
});
