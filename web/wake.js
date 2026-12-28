/**
 * Wake word: say "Senka" and voice mode starts (owner, 2026-10-14: "da je
 * aktiviram glasom... a da ne troši pare, da ne prisluškuje stalno").
 *
 * Nothing here talks to any server. While armed, the microphone is read on
 * this page only: a level gate (createSegmenter) waits for a short utterance,
 * and only that utterance -- 0.3 to 4 seconds of it -- is handed to a local
 * recognizer in a Web Worker (wake-worker.js). Silence costs nothing, and no
 * audio leaves the machine until the name is heard. Only then does voice.js open the paid live
 * session (voice-live.js).
 *
 * Local counters record completed recognition, matches and latency. Those
 * tell a microphone interruption apart from a transcription of the wrong word.
 *
 * Words said after the name in the same breath are dropped, deliberately:
 * the live voice greets ("Reci?") and the owner says it again. Forwarding the
 * clip would send audio before the owner hears that Senka is listening.
 *
 * The dot on the voice button is this module's status, and it must never
 * claim more than is true: every failure -- the model not loading, the
 * recognizer failing repeatedly, the microphone going quiet or away -- ends
 * in 'error' with the reason (silent-failure-hunter 2026-10-14).
 */

import { resample, IN_RATE } from './voice-live.js';

/**
 * The name as Whisper writes it: Senka, or the vocative Senko, in Latin or
 * Cyrillic. NOT senke/senki/senku -- "senka" is also the word for shadow, and
 * "dodaj senke" is everyday talk in a 3D product; each false wake would open
 * a paid session and stream audio.
 */
const WAKE_RE = /(^|[^\p{L}])(senk|šenk|сенк)[aoао](?![\p{L}])/iu;

export function isWakeWord(text) {
  return WAKE_RE.test(String(text ?? ''));
}

const HEY_PHONES = /^(?:h|ɦ|x|f) (?:e|ɛ|i|ɪ|ei|ɛi|uei|ø)(?: (?:j|i|l|r|ɾ|ð)){0,2}$/u;
const NAME_PHONES = /^(?:s|ʃ) (?:e|ɛ|iɛ) (?:n|ŋ) k (?:a|ɑ|ɐ|o)$/u;

export function isWakePronunciation(phones = '') {
  // The vowels distinguish Senka from Sanka, Sinka and the plural senke.
  const parts = phones.replace(/[1-5ːˑ]/gu, '').split(' ');
  const name = parts.slice(-5).join(' ');
  const greeting = parts.slice(0, -5).join(' ');
  return NAME_PHONES.test(name) && (greeting === '' || HEY_PHONES.test(greeting));
}

export const SEGMENT = Object.freeze({
  /** RMS above which a frame is speech, and below which it is silence (hysteresis). */
  speech: 0.02,
  silence: 0.012,
  /** Silence after speech that ends an utterance. */
  endSilenceMs: 500,
  /** Shorter than this is a click or a cough; longer is a sentence, not a call. */
  minMs: 300,
  maxMs: 4000,
  /** A sentence said in one breath is checked this far in: the name leads it. */
  headMs: 1800,
  /** Steady noise above the gate never ends; after this the gate starts over. */
  stuckMs: 10_000,
});

/**
 * A pure level gate. feed(rms, now) answers:
 *   'start'  speech began: start keeping audio
 *   'head'   it is still going after headMs: check what was said so far (once)
 *   'end'    a short utterance ended: check it
 *   'drop'   it ended but was too short or too long: throw the audio away
 *   null     nothing changed
 */
export function createSegmenter(cfg = SEGMENT) {
  let inSpeech = false;
  let startedAt = 0;
  let silentSince = null;
  let headSent = false;
  return {
    feed(rms, now) {
      if (!inSpeech) {
        if (rms >= cfg.speech) {
          inSpeech = true;
          startedAt = now;
          silentSince = null;
          headSent = false;
          return 'start';
        }
        return null;
      }
      if (rms >= cfg.speech) silentSince = null;
      else if (rms <= cfg.silence && silentSince === null) silentSince = now;
      if (silentSince !== null && now - silentSince >= cfg.endSilenceMs) {
        inSpeech = false;
        const length = silentSince - startedAt;
        return length >= cfg.minMs && length <= cfg.maxMs ? 'end' : 'drop';
      }
      if (now - startedAt >= cfg.stuckMs) {
        inSpeech = false;
        return 'drop';
      }
      if (!headSent && silentSince === null && now - startedAt >= cfg.headMs) {
        headSent = true;
        return 'head';
      }
      return null;
    },
    get speaking() {
      return inSpeech;
    },
  };
}

/** Audio kept from just before speech crosses the gate, so the "S" is not cut off. */
const PREROLL_MS = 250;
/** Hard ceiling on what is buffered for one utterance (drops anything longer). */
const BUFFER_MS = SEGMENT.maxMs + SEGMENT.endSilenceMs + PREROLL_MS;
/** This many failed recognitions in a row means the recognizer is broken, not unlucky. */
export const MAX_RECOGNITION_ERRORS = 3;
/** No microphone block for this long means capture stopped without saying so. */
const MIC_SILENT_MS = 3000;

/**
 * The armed listener. hooks:
 *   wake()                 the name was heard
 *   status(s, detail)      'off' | 'loading' | 'armed' | 'needs-click' | 'error'
 *   stats({ runs, wakes, busySkips, lastMs, device })
 */
export function createWake(hooks) {
  let worker = null;
  let device = '';
  let modelWarning;
  let modelReady = false;
  let busy = false;
  let onGreeting = null;
  let queued = null;
  let errorsInARow = 0;
  const stats = { runs: 0, wakes: 0, busySkips: 0, lastMs: 0 };

  /** The one live capture, owned by the arm that built it: { stream, ctx, watch }. */
  let capture = null;
  let opening = null;
  let armed = false;
  let armSeq = 0;

  function report() {
    hooks.stats({ ...stats, device });
  }

  /** Drop a broken worker, so the next arm loads the model afresh instead of waiting on it forever. */
  function dropWorker() {
    worker?.terminate();
    worker = null;
    modelReady = false;
    busy = false;
    queued = null;
  }

  function recognize(pcm, seq) {
    busy = true;
    worker.postMessage({ type: 'audio', armSeq: seq, pcm }, [pcm.buffer]);
  }

  function recognizeQueued() {
    if (queued === null) return;
    const { pcm, seq } = queued;
    queued = null;
    if (armed && seq === armSeq) recognize(pcm, seq);
  }

  function fail(detail) {
    disarm();
    hooks.status('error', detail);
  }

  function ensureWorker() {
    if (worker !== null) return;
    const w = new Worker('/wake-worker.js', { type: 'module' });
    worker = w;
    w.onmessage = (ev) => {
      if (worker !== w) return;
      const m = ev.data ?? {};
      if (m.type === 'progress') {
        if (!modelReady && armed) hooks.status('loading', `Downloading the local speech model (once): ${m.pct}%`);
      } else if (m.type === 'ready') {
        modelReady = true;
        device = m.device;
        modelWarning = m.warning;
        report();
        if (armed) hooks.status('armed', modelWarning);
      } else if (m.type === 'result') {
        busy = false;
        if (m.armSeq === -1) {
          const yes = onGreeting;
          onGreeting = null;
          if (!m.error && /^(?:ćao|cao|čao|zdravo|hej|ћао|здраво|хеј)[,\s]+(?:senk[ao]|сенк[ао])[.?!\s]*$/iu.test(m.text?.trim())) yes?.();
          return recognizeQueued();
        }
        // A result for an arm that has since ended belongs to nobody.
        if (m.armSeq !== armSeq || !armed) return recognizeQueued();
        stats.runs++;
        stats.lastMs = m.ms;
        if (m.error) {
          console.warn('wake: local recognition failed', m.error);
          if (++errorsInARow >= MAX_RECOGNITION_ERRORS) {
            dropWorker();
            fail(`Local recognition keeps failing (${m.error}).`);
            return;
          }
        } else {
          errorsInARow = 0;
          // A miss says what was heard, so a deaf wake word can be explained.
          if (isWakeWord(m.text) || isWakePronunciation(m.phones)) {
            queued = null;
            stats.wakes++;
            report();
            hooks.wake();
            return;
          }
          console.debug(`wake: heard "${m.text}"${m.phones ? ` (${m.phones})` : ''} without a wake match`);
        }
        report();
        recognizeQueued();
      } else if (m.type === 'error') {
        // The model could not load (offline on first use, no WebGPU and no
        // WASM): said on the dot, not left as a silent "loading".
        console.warn('wake: the local model could not load', m.error);
        dropWorker();
        fail(`The local speech model could not load: ${m.error}`);
      }
    };
    w.onerror = (e) => {
      if (worker !== w) return;
      console.warn('wake: worker failed', e);
      dropWorker();
      fail('The local speech model stopped working.');
    };
    w.postMessage({ type: 'load' });
  }

  async function arm() {
    if (armed || opening) return;
    const seq = ++armSeq;
    const pending = { stop: null };
    opening = pending;
    errorsInARow = 0;
    try {
      ensureWorker();
    } catch (e) {
      dropWorker();
      fail(`Could not start the local speech model (${e?.message ?? e}).`);
      return;
    }
    // Everything this arm opens stays in locals until it is the arm that
    // counts: two overlapping arms must not overwrite or close each other's
    // microphone.
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (e) {
      if (opening === pending) opening = null;
      if (seq === armSeq) hooks.status('error', `Microphone access was refused (${e?.name ?? e}).`);
      return;
    }
    const stopStream = () => {
      for (const t of stream?.getTracks() ?? []) t.stop();
      stream = null;
    };
    if (seq !== armSeq) return stopStream();
    pending.stop = stopStream;
    let ctx;
    try {
      ctx = new AudioContext();
      await ctx.resume().catch(() => {});
      if (seq !== armSeq || ctx.state !== 'running') {
        // No gesture yet on this page load (armed from a saved setting):
        // the browser keeps audio off until the owner clicks anywhere.
        stopStream();
        void ctx.close().catch(() => {});
        if (seq === armSeq) hooks.status('needs-click', 'Click anywhere on the page to start listening for "Senka".');
        return;
      }
      await ctx.audioWorklet.addModule('/live-mic-worklet.js');
    } catch (e) {
      stopStream();
      void ctx?.close().catch(() => {});
      if (seq === armSeq) hooks.status('error', `Could not start the microphone (${e?.message ?? e}).`);
      return;
    } finally {
      if (opening === pending) opening = null;
    }
    if (seq !== armSeq) {
      stopStream();
      void ctx.close().catch(() => {});
      return;
    }

    const rate = ctx.sampleRate;
    const preroll = Math.round((rate * PREROLL_MS) / 1000);
    const limit = Math.round((rate * BUFFER_MS) / 1000);
    const seg = createSegmenter();
    let ring = [];
    let ringLen = 0;
    let kept = [];
    let keptLen = 0;
    let samples = 0;
    let lastSamples = 0;
    let stalledAt = null;

    let source;
    let node;
    try {
      source = ctx.createMediaStreamSource(stream);
      node = new AudioWorkletNode(ctx, 'live-mic-capture');
      source.connect(node);
      node.connect(ctx.destination); // pulled by the graph; the worklet outputs silence
    } catch (e) {
      stopStream();
      void ctx.close().catch(() => {});
      if (seq === armSeq) hooks.status('error', `Could not start the microphone (${e?.message ?? e}).`);
      return;
    }
    node.port.onmessage = (ev) => {
      if (!armed || seq !== armSeq) return;
      const block = ev.data;
      let sum = 0;
      for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
      // Queued callbacks can arrive together even though the audio was recorded in real time.
      samples += block.length;
      const verdict = seg.feed(Math.sqrt(sum / block.length), samples * 1000 / rate);

      if (verdict === 'start') {
        kept = ring;
        keptLen = ringLen;
        ring = [];
        ringLen = 0;
      }
      if (seg.speaking || verdict === 'end' || verdict === 'drop') {
        // 'head' sends a copy of what is kept; the utterance goes on.
        if (keptLen < limit) {
          kept.push(block);
          keptLen += block.length;
        }
      } else {
        ring.push(block);
        ringLen += block.length;
        while (ringLen - ring[0].length >= preroll) ringLen -= ring.shift().length;
      }

      if (verdict === 'end' || verdict === 'head') {
        const joined = new Float32Array(keptLen);
        let o = 0;
        for (const b of kept) {
          joined.set(b, o);
          o += b.length;
        }
        if (verdict === 'end') {
          kept = [];
          keptLen = 0;
        }
        if (!modelReady || worker === null) return;
        const pcm = resample(joined, rate, IN_RATE);
        // Remember one recent utterance while Whisper works, with no growing backlog.
        if (busy) {
          if (queued !== null) {
            stats.busySkips++;
            report();
          }
          queued = { pcm, seq };
        } else {
          recognize(pcm, seq);
        }
      } else if (verdict === 'drop') {
        kept = [];
        keptLen = 0;
      }
    };
    for (const t of stream.getAudioTracks()) {
      t.onended = () => {
        if (seq === armSeq && armed) fail('The microphone stopped.');
      };
    }
    // An interrupted or suspended context stops the worklet without ending
    // the track; only the absence of blocks shows it.
    const watch = setInterval(() => {
      if (seq !== armSeq || !armed) return;
      if (samples !== lastSamples) {
        lastSamples = samples;
        stalledAt = null;
        return;
      }
      // A delayed timer can run before queued audio messages after the page unblocks.
      const now = performance.now();
      stalledAt ??= now;
      if (now - stalledAt >= MIC_SILENT_MS) fail('The microphone went quiet (audio was interrupted).');
    }, 1000);

    capture = { stream, ctx, watch };
    armed = true;
    hooks.status(modelReady ? 'armed' : 'loading', modelReady ? modelWarning : 'Loading the local speech model…');
  }

  /** Stop listening and release the microphone. A loaded model is kept for the next arm. */
  function disarm(muted = false) {
    armSeq++;
    onGreeting = null;
    opening?.stop?.();
    opening = null;
    if (muted) dropWorker();
    armed = false;
    queued = null;
    if (capture !== null) {
      clearInterval(capture.watch);
      for (const t of capture.stream.getTracks()) t.stop();
      void capture.ctx.close().catch(() => {});
      capture = null;
    }
  }

  return {
    arm,
    disarm,
    // Reuse the local recognizer only if already loaded. Never download a model on a click.
    get greeting() {
      if (!modelReady || armed || busy) return null;
      return (pcm, yes) => {
        if (!modelReady || armed || busy) return;
        onGreeting = yes;
        recognize(pcm, -1);
      };
    },
    get armed() {
      return armed;
    },
  };
}
