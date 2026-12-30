/**
 * Microphone capture for live voice (web/voice-live.js): hands every input
 * block to the page as-is. Resampling and encoding happen there, where they
 * can be tested; this file only exists because an AudioWorklet must be loaded
 * from its own URL. It writes nothing to its output, so the node being wired
 * to the speakers (to keep the graph pulling it) plays silence.
 */
class LiveMicCapture extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) this.port.postMessage(channel.slice(0));
    return true;
  }
}

registerProcessor('live-mic-capture', LiveMicCapture);

// A block at this level may be the owner's voice. A third of the greeting's "this is a word"
// (0.012), so soft speech is never taken for the room and skipped.
const VOICE = 0.004;
// Seconds of the recording kept before and after a voice when the room between is skipped.
const LEAD = 0.25;
const HANG = 0.5;

// The RTC track must be silent until the peer can hear it. Recording and draining
// on the same audio thread also works when opening the peer stalls the page.
class OpeningMic extends AudioWorkletProcessor {
  constructor({ processorOptions: { seconds, checkHello } }) {
    super();
    this.queue = new Float32Array(sampleRate * seconds);
    this.checkHello = checkHello;
    this.levelPower = this.levelSize = 0;
    this.clear();
    this.port.onmessage = ({ data }) => {
      if (data === 'mute' || data === 'unmute') {
        this.checkHello = this.checking = false;
        this.muted = data === 'mute';
        this.clear();
      } else if (data === 'hello' && this.checking && !this.connected && !this.pcm) {
        // Discard only the confirmed greeting. A new word or a ready peer wins the race.
        this.checking = false;
        this.replying = true;
        this.clear();
        this.port.postMessage('reply');
      } else if (data === 'finished') {
        this.replying = false;
      } else if (data === 'pcm') {
        // Gemini accepts a burst of PCM. Its first block precedes all live blocks.
        for (let i = 0; i < this.tail; i += 1024) this.port.postMessage(this.queue.slice(i, Math.min(this.tail, i + 1024)));
        this.queue = null;
        this.pcm = true;
      } else if (data === 'connected') {
        this.connected = true;
      }
    };
  }

  /** Nothing recorded yet: the start, a mute, and a greeting answered here. */
  clear() {
    this.head = this.tail = this.lastSound = this.lastWord = 0;
    this.lastVoice = -Infinity;
    this.gaps = [];
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    if (!input?.length) return true;
    if (!this.started) {
      this.started = true;
      this.port.postMessage('first');
    }
    // The reply spoken here must not be recorded as the owner. Once the real voice listens the
    // page stops that reply (voice-live.js), so the next word does not wait for it to end.
    if (this.muted || (this.replying && !this.connected && !this.pcm)) return true;
    if (this.pcm) {
      this.port.postMessage(input.slice());
      return true;
    }
    const out = outputs[0][0];
    const q = this.queue;
    if (!q) {
      out.set(input);
      return true;
    }
    if (this.tail - this.head + input.length > q.length) {
      this.port.postMessage('overflow');
      return false;
    }
    let power = 0;
    for (const sample of input) {
      q[this.tail++ % q.length] = sample;
      if (Math.abs(sample) > 1 / 32768) this.lastSound = this.tail;
      power += sample * sample;
    }
    if (power > input.length * VOICE ** 2) {
      const from = this.tail - input.length;
      if (from - this.lastVoice > (HANG + LEAD) * sampleRate) this.gaps.push([this.lastVoice + HANG * sampleRate, from - LEAD * sampleRate]);
      this.lastVoice = this.tail;
    }
    if (!this.connected) {
      // The meters of the live voice start with its connection: until then the circle moves on this, about 20 times a second.
      this.levelPower += power;
      this.levelSize += input.length;
      if (this.levelSize >= sampleRate / 20) {
        this.port.postMessage({ level: Math.sqrt(this.levelPower / this.levelSize) });
        this.levelPower = this.levelSize = 0;
      }
      if (this.checkHello || this.checking) {
        if (power > input.length * 0.012 ** 2) {
          this.lastWord = this.tail;
          this.checking = false;
        }
        if (this.tail > sampleRate * 2) this.checkHello = false;
        if (this.checkHello && this.lastWord && this.tail - this.lastWord >= sampleRate * 0.45) {
          this.checkHello = false;
          this.checking = true;
          this.port.postMessage(this.queue.slice(0, this.tail));
        }
      }
      return true;
    }
    // Once everything left is digital silence, the next word can go live immediately.
    if (this.head >= this.lastSound) {
      this.queue = null;
      out.set(input);
      return true;
    }
    // A real microphone is never digitally silent. Played out, the room recorded while
    // connecting would hold every later word back by the wait: skip it, keep the voices.
    const gap = this.gaps[0];
    if (gap && this.head >= gap[0]) {
      this.head = Math.max(this.head, gap[1]);
      this.gaps.shift();
    } else if (this.head >= this.lastVoice + HANG * sampleRate) {
      this.head = Math.max(this.head, this.tail - LEAD * sampleRate);
    }
    // WebRTC runs at wall-clock speed. Catch up at 1.25x, then pass through.
    for (let i = 0; i < out.length; i++) {
      const pos = Math.floor(this.head);
      const f = this.head - pos;
      out[i] = q[pos % q.length] * (1 - f) + q[(pos + 1) % q.length] * f;
      this.head += Math.min(1.25, this.tail - this.head - (out.length - i - 1));
    }
    if (this.head === this.tail) this.queue = null;
    return true;
  }
}

registerProcessor('opening-mic', OpeningMic);
