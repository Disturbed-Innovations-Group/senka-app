/**
 * The local Whisper behind the wake word (web/wake.js). A module worker so a
 * two-second recognition never freezes the panel.
 *
 * transformers.js is loaded from the CDN at a pinned version (app.js and the
 * daemon stay free of a new dependency); the model is downloaded once and
 * cached by the browser. Whisper-tiny at full precision only: the quantized
 * variants misheard "Senka" as "Sanka" when measured (5/7 against 7/7).
 * WebGPU first, WASM when the GPU path is missing or fails.
 *
 * Audio arrives here and goes nowhere else; this file makes no request but
 * the library and model downloads.
 */

import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.0';

const MODEL = 'onnx-community/whisper-tiny';
let asr = null;
let loading = null;

async function load() {
  const progress = (p) => {
    if (p?.status === 'progress' && typeof p.progress === 'number') {
      self.postMessage({ type: 'progress', pct: Math.round(p.progress) });
    }
  };
  const devices = 'gpu' in navigator ? ['webgpu', 'wasm'] : ['wasm'];
  let lastError = null;
  for (const device of devices) {
    try {
      asr = await pipeline('automatic-speech-recognition', MODEL, { dtype: 'fp32', device, progress_callback: progress });
      self.postMessage({ type: 'ready', device });
      return;
    } catch (e) {
      lastError = e;
      console.warn(`wake-worker: ${device} failed, trying the next`, e);
    }
  }
  self.postMessage({ type: 'error', error: String(lastError?.message ?? lastError) });
}

self.onmessage = async (ev) => {
  const m = ev.data ?? {};
  if (m.type === 'load') {
    loading ??= load();
    return;
  }
  if (m.type === 'audio') {
    await loading;
    if (asr === null) {
      self.postMessage({ type: 'result', armSeq: m.armSeq, error: 'model not loaded', ms: 0 });
      return;
    }
    const t = performance.now();
    try {
      // Six tokens are enough to see a name at the start of an utterance and
      // cut decoding time by a third (measured 2026-10-14).
      const r = await asr(m.pcm, { language: 'serbian', task: 'transcribe', max_new_tokens: 6 });
      self.postMessage({ type: 'result', armSeq: m.armSeq, text: r.text, ms: Math.round(performance.now() - t) });
    } catch (e) {
      self.postMessage({ type: 'result', armSeq: m.armSeq, error: String(e?.message ?? e), ms: Math.round(performance.now() - t) });
    }
  }
};
