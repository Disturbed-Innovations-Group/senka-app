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
