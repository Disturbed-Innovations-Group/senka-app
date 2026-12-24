/**
 * Local wake-word recognition in a module worker. A phoneme model can recover
 * a short call whose greeting and name Whisper merges. It runs first on the
 * CPU where Whisper is slower. Only library and model files are fetched.
 */

import { AutoFeatureExtractor, AutoModelForCTC, pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.0';
import { IN_RATE } from './voice-live.js';
import { isWakePronunciation, isWakeWord } from './wake.js';

const MODEL = 'onnx-community/whisper-base';
const PHONE_MODEL = 'onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX';
const PHONE_REVISION = 'c69750f5043e5e1f8a71ab95dd3b98338c280c92';
let asr = null;
let phonemes = null;
let phoneFirst = false;
let loading = null;

async function loadPhonemes(devices, progress_callback) {
  const options = { revision: PHONE_REVISION, progress_callback };
  const response = await fetch(`https://huggingface.co/${PHONE_MODEL}/resolve/${PHONE_REVISION}/vocab.json`);
  if (!response.ok) throw new Error(`phoneme vocabulary download returned ${response.status}`);
  const vocabulary = Object.fromEntries(Object.entries(await response.json()).map(([phone, id]) => [id, phone]));
  const extract = await AutoFeatureExtractor.from_pretrained(PHONE_MODEL, options);
  let lastError;
  for (const device of devices) {
    try {
      const model = await AutoModelForCTC.from_pretrained(PHONE_MODEL, {
        ...options, device, dtype: device === 'webgpu' ? 'q4f16' : 'q8',
      });
      return async (pcm) => {
        const { logits } = await model(await extract(pcm));
        const width = logits.dims.at(-1);
        const scores = logits.data;
        const phones = [];
        let previous = -1;
        // CTC repeats phones between blank frames. Collapse repeats and blanks.
        for (let offset = 0; offset < scores.length; offset += width) {
          let best = 0;
          for (let id = 1; id < width; id++) {
            if (scores[offset + id] > scores[offset + best]) best = id;
          }
          if (best !== previous && best !== model.config.pad_token_id) phones.push(vocabulary[best]);
          previous = best;
        }
        return phones.join(' ');
      };
    } catch (e) {
      lastError = e;
      console.warn(`wake-worker: phoneme model on ${device} failed`, e);
    }
  }
  throw lastError;
}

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
    } catch (e) {
      lastError = e;
      console.warn(`wake-worker: ${device} failed, trying the next`, e);
      continue;
    }
    let warning;
    try {
      phonemes = await loadPhonemes(devices, progress);
      phoneFirst = device === 'wasm';
    } catch (e) {
      warning = `Short-call recognition is limited: ${String(e?.message ?? e)}`;
      console.warn('wake-worker: phoneme model unavailable', e);
    }
    self.postMessage({ type: 'ready', device, warning });
    return;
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
      const shortCall = phonemes && m.pcm.length <= 2 * IN_RATE;
      // Whisper takes much longer on the CPU. An exact short call can skip it there.
      let phones = shortCall && phoneFirst ? await phonemes(m.pcm) : '';
      let text = '';
      if (!isWakePronunciation(phones)) {
        // Six tokens are enough to see a name at the start of an utterance.
        ({ text } = await asr(m.pcm, { language: 'serbian', task: 'transcribe', max_new_tokens: 6 }));
        if (shortCall && !phoneFirst && !isWakeWord(text)) phones = await phonemes(m.pcm);
      }
      self.postMessage({ type: 'result', armSeq: m.armSeq, text, phones, ms: Math.round(performance.now() - t) });
    } catch (e) {
      self.postMessage({ type: 'result', armSeq: m.armSeq, error: String(e?.message ?? e), ms: Math.round(performance.now() - t) });
    }
  }
};
