/**
 * The temporary "ćao, šta ti treba?" must buy time, not cost the owner's next
 * sentence. Once the real voice is ready, speech over that local reply has to
 * reach the peer even though the reply's `finished` message has not arrived.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const RATE = 48_000;
const QUANTUM = 128;

test('speech over the temporary greeting is heard as soon as either live voice is ready', async () => {
  const source = await readFile(join(WEB, 'live-mic-worklet.js'), 'utf8');

  for (const ready of ['connected', 'pcm']) {
    const messages: unknown[] = [];
    const base = class { port = { postMessage: (m: any) => m?.level === undefined && messages.push(m) }; };
    let processor: any;
    new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', source)(base, (name: string, ctor: any) => {
      if (name === 'opening-mic') processor = new ctor({ processorOptions: { seconds: 3, checkHello: true } });
    }, RATE);
    const post = (data: string) => processor.port.onmessage({ data });
    let at = 0;
    const feed = (input: Float32Array): Float32Array => {
      const out = new Float32Array(QUANTUM);
      assert.equal(processor.process([[input]], [[out]]), true);
      return out;
    };
    const greeting = () => Float32Array.from({ length: QUANTUM }, (_, i) => 0.1 * Math.sin((2 * Math.PI * 220 * (at++)) / RATE));

    // The recognizer confirms the short greeting and the local reply starts.
    for (let q = 0; q < Math.round((0.2 * RATE) / QUANTUM); q++) feed(greeting());
    for (let q = 0; q < Math.round((0.55 * RATE) / QUANTUM); q++) feed(new Float32Array(QUANTUM));
    assert.ok(messages.some((m) => m instanceof Float32Array), `${ready}: the greeting was offered to the recognizer`);
    post('hello');
    assert.ok(messages.includes('reply'), `${ready}: the temporary reply is playing`);

    // The real voice becomes ready before that reply ends. The owner responds
    // immediately; this block must not be discarded as sound from the reply.
    post(ready);
    messages.length = 0;
    const word = Float32Array.from({ length: QUANTUM }, (_, i) => 0.2 + i / 10_000);
    const out = feed(word);
    if (ready === 'pcm') {
      assert.equal(messages.length, 1, 'Google receives the new word without waiting for the local reply to finish');
      assert.deepEqual(messages[0], word);
    } else {
      assert.deepEqual(out, word, 'ChatGPT hears the new word without waiting for the local reply to finish');
    }
  }
});
