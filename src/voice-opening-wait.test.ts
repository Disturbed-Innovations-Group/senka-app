/**
 * The first word after a quiet wait (web/live-mic-worklet.js, the 'opening-mic' processor).
 *
 * Owner, on opening the voice: "kliknem i mogu da joj kažem", and what is said goes to her at
 * once ("interakcija bude momentalna"). The microphone records from the click, and once the peer
 * is connected the recording is handed over 1.25x faster than it was made. That is right for
 * WORDS said while connecting, and voice-chatgpt.test.ts holds it.
 *
 * These tests hold the other everyday cases: the owner clicks, says nothing for the second and a
 * half the connection takes, and speaks as soon as it is there -- or says a word, pauses, and goes
 * on. A real microphone is never digitally silent, so what was recorded meanwhile is the room. If
 * the room is played to the peer first, the word arrives late by nearly the whole wait -- the very
 * delay the opening was built to remove -- and the answer is late by as much.
 *
 * Real numbers on purpose (48 kHz, 128-sample blocks, the 15 s queue voice-live.js asks for):
 * the toy rate of the other test cannot show a delay measured in milliseconds.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

const RATE = 48_000;
const QUANTUM = 128;
/** A quiet room after the browser's noise suppression: about -66 dBFS, forty times under the worklet's own "this is a word" level (0.012). */
const ROOM = 0.0005;
/** Above this a sample (or a block's RMS) is the owner's voice, far from the room. */
const LOUD = 0.05;
/** The connection takes this long and the owner waits it out in silence. */
const WAIT_QUANTA = Math.floor((1.5 * RATE) / QUANTUM);
/** Then one short word... */
const WORD_QUANTA = Math.round((0.4 * RATE) / QUANTUM);
/** ...and the room again, long enough for any hand-over to finish. */
const AFTER_QUANTA = Math.round((2 * RATE) / QUANTUM);
/** Room for a short lead-in kept before the word; the wait itself was 1500 ms. */
const MAX_LATE_MS = 400;

const rms = (block: Float32Array): number => {
  let sum = 0;
  for (const v of block) sum += v * v;
  return Math.sqrt(sum / block.length);
};

const loudSamples = (block: Float32Array): number => {
  let n = 0;
  for (const v of block) if (Math.abs(v) > LOUD) n++;
  return n;
};

/** The real processor, the queue voice-live.js asks for, and the same room every run. */
async function openingMic() {
  const source = await readFile(join(WEB, 'live-mic-worklet.js'), 'utf8');
  const messages: unknown[] = [];
  const base = class { port = { postMessage: (m: any) => m?.level === undefined && messages.push(m) }; };
  let processor: any;
  new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(base, (name: string, ctor: any) => {
    if (name === 'opening-mic') processor = new ctor({ processorOptions: { seconds: 15 } });
  }, RATE);
  assert.ok(processor, 'the opening microphone is registered');
  let seed = 12345;
  const room = (): Float32Array => {
    const block = new Float32Array(QUANTUM);
    for (let i = 0; i < QUANTUM; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      block[i] = (seed / 0xffffffff - 0.5) * 2 * ROOM;
    }
    return block;
  };
  const feed = (input: Float32Array): Float32Array => {
    const out = new Float32Array(QUANTUM);
    assert.equal(processor.process([[input]], [[out]]), true, 'the recording is not given up');
    return out;
  };
  /** `seconds` of microphone: `said(n)` is the owner's voice at sample n, null where there is only the room. Returns what the peer got. */
  const run = (seconds: number, connectAt: number, said: (n: number) => number | null): Float32Array => {
    const heard = new Float32Array(seconds * RATE);
    for (let n = 0; n < heard.length; n += QUANTUM) {
      if (n === connectAt * RATE) processor.port.onmessage({ data: 'connected' });
      const block = room();
      for (let i = 0; i < QUANTUM; i++) block[i] = said(n + i) ?? block[i]!;
      heard.set(feed(block), n);
    }
    return heard;
  };
  return { messages, room, feed, run, connect: () => processor.port.onmessage({ data: 'connected' }) };
}

test('a word said right after a quiet wait for the connection reaches the peer at once, not after the recorded room', async () => {
  const { messages, room, feed, connect } = await openingMic();
  const word = (q: number): Float32Array => Float32Array.from({ length: QUANTUM }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * (q * QUANTUM + i)) / RATE));

  // The click, then a second and a half of nothing but the room while the talk connects.
  let leaked = false;
  for (let q = 0; q < WAIT_QUANTA; q++) {
    const block = room();
    assert.ok(rms(block) < 0.012, 'the room is under the level the worklet itself takes for a word');
    if (feed(block).some((v) => v !== 0)) leaked = true;
  }
  assert.equal(leaked, false, 'nothing reaches the peer before it is connected');

  connect();

  // Connected: the owner speaks now.
  let firstLoud = -1;
  let saidIn = 0;
  let saidOut = 0;
  for (let q = 0; q < WORD_QUANTA + AFTER_QUANTA; q++) {
    const input = q < WORD_QUANTA ? word(q) : room();
    saidIn += loudSamples(input);
    const out = feed(input);
    saidOut += loudSamples(out);
    if (firstLoud === -1 && rms(out) > LOUD) firstLoud = q;
  }

  assert.deepEqual(messages, ['first'], 'one sign that the microphone runs, and no overflow');
  assert.notEqual(firstLoud, -1, 'the word reaches the peer');
  // Handed over a little faster is fine (1.25x leaves 0.8 of the samples); a word with its start cut off is not.
  assert.ok(saidOut >= 0.6 * saidIn, `the word arrives whole (${saidOut} loud samples out of ${saidIn} said)`);
  const lateMs = (firstLoud * QUANTUM * 1000) / RATE;
  assert.ok(
    lateMs <= MAX_LATE_MS,
    `the owner said nothing while connecting, so the word goes straight through; it reached the peer ${Math.round(lateMs)} ms late, behind the room recorded during the wait`,
  );
});

test('words said while connecting arrive whole and in order; only the room around them is skipped, then the microphone is live', async () => {
  const { messages, room, feed, run } = await openingMic();
  // Each said sample is STEP louder than the one before, so its place can be read on the peer's side.
  const STEP = 1e-5;
  const WORDS = [{ from: 1, to: 1.3, level: 0.1 }, { from: 2.8, to: 3.6, level: 0.5 }];
  const CONNECT = 3; // in the middle of the second word
  const said = (n: number): number | null => {
    const w = WORDS.find((x) => n >= x.from * RATE && n < x.to * RATE);
    return w ? w.level + STEP * (n - w.from * RATE) : null;
  };
  const heard = run(7, CONNECT, said);

  assert.deepEqual(messages, ['first']);
  assert.ok(heard.subarray(0, CONNECT * RATE).every((v) => v === 0), 'nothing reaches the peer before it is connected');
  // Runs of the voice on the peer's side, without the two samples at each edge that are mixed with the room.
  const runs: { at: number; values: Float32Array }[] = [];
  for (let i = 0; i < heard.length; i++) {
    if (heard[i]! <= LOUD) continue;
    let end = i;
    while (heard[end]! > LOUD) end++;
    runs.push({ at: i, values: heard.subarray(i + 2, end - 2) });
    i = end;
  }
  assert.equal(runs.length, WORDS.length, 'each word arrives once, in one piece');
  // Without the skip the words would start 800 ms and 2240 ms after the connection.
  for (const [k, lateMs] of [300, 1200].entries()) {
    const { at, values } = runs[k]!;
    const w = WORDS[k]!;
    const last = w.level + STEP * ((w.to - w.from) * RATE - 1);
    assert.ok(values[0]! <= w.level + 8 * STEP, `word ${k + 1} keeps its first sample (starts at ${values[0]}, said from ${w.level})`);
    assert.ok(values.at(-1)! >= last - 8 * STEP, `word ${k + 1} keeps its last sample (ends at ${values.at(-1)}, said to ${last})`);
    for (let i = 1; i < values.length; i++) {
      const step = values[i]! - values[i - 1]!;
      assert.ok(step > 0 && step <= 1.25 * STEP + 1e-6, `word ${k + 1}: no gap, repeat or reversal (step ${step} at ${i})`);
    }
    const late = ((at - CONNECT * RATE) * 1000) / RATE;
    assert.ok(late <= lateMs, `word ${k + 1} reached the peer ${Math.round(late)} ms after the connection (at most ${lateMs})`);
  }
  const now = room();
  assert.deepEqual(feed(now), now, 'the recording is used up: the microphone goes straight through');
});

test('a soft voice is not taken for the room', async () => {
  const { run } = await openingMic();
  // Under the greeting's "this is a word" level (0.012), sixteen times over the room.
  const SOFT = 0.008;
  const voiced = (v: number): boolean => Math.abs(v) > SOFT / 2;
  const said = (n: number): number | null => (n >= 0.5 * RATE && n < 1.5 * RATE ? SOFT * Math.sin((2 * Math.PI * 220 * n) / RATE) : null);
  const heard = run(6, 3, said);
  let saidIn = 0;
  for (let n = 0.5 * RATE; n < 1.5 * RATE; n++) if (voiced(said(n)!)) saidIn++;
  const first = heard.findIndex(voiced);
  assert.ok(heard.filter(voiced).length >= 0.75 * saidIn, 'the soft second arrives whole (1.25x leaves 0.8 of its samples)');
  assert.ok(first >= 3 * RATE && first <= 3.3 * RATE, `and first, without the half second of room before it (${first / RATE} s)`);
});
