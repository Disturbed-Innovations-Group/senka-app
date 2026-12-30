/**
 * Live voice: a real-time spoken conversation. openLive asks the daemon which
 * voice runs; the ChatGPT one (the default) is voice-rtc.js, and the rest of
 * this file is the other: Gemini Live (src/live-voice.ts explains why, with
 * the measurements).
 *
 * The daemon hands this module a single-use token and the session setup
 * (POST /api/voice/live); the Gemini key never reaches the page. From then on
 * it is one WebSocket: microphone audio streams up as 16 kHz PCM, the voice
 * streams down as 24 kHz PCM and is played the moment it arrives. Gemini's
 * own voice-activity detection decides when the owner stopped talking, and
 * when the owner talks over the answer it says `interrupted` -- the queued
 * audio is dropped at once, which is what makes it feel like a conversation
 * instead of a phone menu.
 *
 * The voice has no hands. Real work goes through the `send_to_senka` tool,
 * which voice.js answers by submitting the task through the SAME composer a
 * human uses; the worker's finished report comes back through report(), and
 * the voice says what came of it.
 *
 * Every way the session can end -- End, a failure while opening, Gemini's
 * goAway, the socket dropping, the microphone going away -- goes through one
 * shutdown(), so the microphone, both audio contexts and the socket are
 * released together and `closed` is reported exactly once (silent-failure-
 * hunter 2026-10-13 found a goAway that left the mic streaming behind a strip
 * that said "stopped").
 *
 * The pure parts (resampling, PCM encoding, base64) are exported for
 * src/live-voice.test.ts.
 */

import { rmsOf } from './vad.js';
import { openTalk } from './voice-rtc.js';

/** Gemini Live wants 16-bit PCM at 16 kHz in, and sends 24 kHz out. */
export const IN_RATE = 16000;
export const OUT_RATE = 24000;
/** How much microphone audio goes in one message: small enough to feel live. */
const SEND_MS = 80;
/** No microphone block within this long after start means capture is not running. */
const MIC_WATCHDOG_MS = 2000;
/**
 * A live session bills per minute and keeps the microphone hot. Nobody
 * speaking for this long ends it -- unless the worker is still busy, when
 * the silence is the owner waiting for the report (hooks.keepAlive).
 */
export const IDLE_MS = 120_000;

/** Linear resampling of one Float32 block from `from` Hz to `to` Hz. */
export function resample(input, from, to) {
  if (from === to) return input;
  const ratio = from / to;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const f = pos - i0;
    out[i] = input[i0] * (1 - f) + input[i1] * f;
  }
  return out;
}

/** Linear resampling that carries the input position across microphone blocks. */
export function streamResampler(from, to) {
  if (from === to) return (input) => input;
  let position = 0;
  let previous = 0;
  return (input) => {
    if (input.length === 0) return input;
    const last = (input.length - 1) * to;
    const count = Math.max(0, Math.floor((last - position) / from) + 1);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++, position += from) {
      const index = Math.floor(position / to);
      const fraction = position / to - index;
      const left = index < 0 ? previous : input[index];
      const right = input[Math.min(index + 1, input.length - 1)];
      out[i] = left * (1 - fraction) + right * fraction;
    }
    position -= input.length * to;
    previous = input[input.length - 1];
    return out;
  };
}

/** Float32 [-1, 1] to little-endian 16-bit PCM bytes. */
export function floatToPcm16(samples) {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return bytes;
}

/** Little-endian 16-bit PCM bytes to Float32 [-1, 1]. */
export function pcm16ToFloat(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(Math.floor(bytes.byteLength / 2));
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 0x8000;
  return out;
}

export function bytesToBase64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

export function base64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * How loud the voice is while it plays, 20 times a second, for the corner
 * figure's mouth: `onSound(rms)`, then `onSound(null)` once it stops.
 */
export function soundMeter(analyser, onSound, every = 50) {
  const buf = new Float32Array(analyser.fftSize);
  let timer = null;
  return {
    start() {
      if (timer !== null) return;
      timer = setInterval(() => {
        analyser.getFloatTimeDomainData(buf);
        onSound(rmsOf(buf));
      }, every);
    },
    stop() {
      if (timer === null) return;
      clearInterval(timer);
      timer = null;
      onSound(null);
    },
  };
}

export class LiveVoiceError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'LiveVoiceError';
    /** 'not-owner' | 'no-key' | 'rate' | 'rejected' | 'transport' | 'mic' | 'audio' | 'socket' | 'limit' | 'no-codex' | 'not-chatgpt' */
    this.reason = reason;
    /** True when no other voice may take the talk over (set for the ChatGPT voice, by openLive). */
    this.final = false;
  }
}

/** Ask the daemon for a live talk (POST /api/voice/live). A refusal is a LiveVoiceError with the daemon's own reason. */
export async function askLive(authToken, body, signal) {
  const res = await fetch('/api/voice/live', {
    signal,
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authToken ? { authorization: `Bearer ${authToken}` } : {}) },
    body: JSON.stringify(body),
  }).catch((e) => {
    throw new LiveVoiceError('transport', `Senka did not answer: ${e?.message ?? e}`);
  });
  const grant = await res.json().catch(() => ({}));
  if (!res.ok) throw new LiveVoiceError(grant.reason ?? 'rejected', grant.error ?? `HTTP ${res.status}`);
  return grant;
}

/**
 * Answer the voice's tool calls, for either voice: voice.js does the work, this
 * only forwards. Each answer is { id, name, response: { result }, image } --
 * `image` a picture of the screen the tool answered with, or null.
 */
export async function answerCalls(hooks, grant, calls) {
  const answers = [];
  for (const fc of calls) {
    let result;
    let image = null;
    try {
      if (fc.name === 'propose_task') {
        result = await hooks.propose(fc.args ?? {});
      } else if (fc.name === 'send_to_senka') {
        // The gate lives in hooks.send (voice.js): it carries out only
        // what was proposed, and only after the owner said to go.
        result = await hooks.send();
      } else {
        // The voice's eyes (Senka's own session tools, over /mcp) and the
        // stop proposal: voice.js answers them, this file only forwards.
        result = await hooks.tool(fc.name, fc.args ?? {}, grant.hands);
        if (result !== null && typeof result === 'object') {
          image = result.image ?? null;
          result = result.result;
        }
      }
    } catch (e) {
      // Said to the voice, so it tells the owner instead of claiming success.
      result = `failed: ${e?.message ?? e}`;
    }
    answers.push({ id: fc.id, name: fc.name, response: { result }, image });
  }
  return answers;
}

/**
 * Open a live voice session. Resolves once Gemini has accepted the setup and
 * the microphone is streaming; rejects with a LiveVoiceError otherwise, having
 * released everything it opened.
 *
 * hooks:
 *   state(s, detail)             'listening' | 'speaking' | 'thinking'
 *   heard(text, turn)            what the owner said (input transcription, growing), and which utterance
 *   said(text)                   what the voice said (output transcription, growing)
 *   level(rms)                   microphone level, for the circle
 *   sound(rms | null)            how loud the voice is right now; null when it stopped
 *   propose(args) -> string      a task for one session, for the owner to approve; nothing is sent
 *   send() -> Promise<string>    carry out the approved proposal; refuses without the owner's go
 *   tool(name, args) -> string   every other tool the voice calls: its eyes (over /mcp) and propose_stop
 *   turnEnd(spoke)               the voice's turn ended (Gemini's turnComplete); `spoke` is false
 *                                for a turn with no sound in it -- the gap between two tool calls
 *   keepAlive() -> boolean       true while the worker is busy: silence then is not idleness
 *   closed(reason, kind)         the session ended without close() being called (once); kind 'limit'
 *                                when the ChatGPT subscription ran out, and `reason` is then the
 *                                sentence for the owner
 */
export async function openLive({ token: authToken, sessionId, hooks, greet = false, idleMs = IDLE_MS, prepare }) {
  const attempt = new AbortController();
  const signal = hooks.signal ? AbortSignal.any([hooks.signal, attempt.signal]) : attempt.signal;
  signal.throwIfAborted();
  hooks = { ...hooks, signal };
  let ctx, stream, node, output, timer, watchdog, stopReply;
  let listening = false;
  let enabled = true;
  let rejectOpening;
  const failed = new Promise((_, reject) => { rejectOpening = reject; });
  const fail = () => rejectOpening(new LiveVoiceError('socket', 'The connection did not open in time. The recording was discarded. Try again.'));
  const mic = {
    set(on) {
      enabled = on;
      for (const t of stream?.getAudioTracks() ?? []) t.enabled = on;
      for (const t of output?.getAudioTracks() ?? []) t.enabled = on;
      node?.port.postMessage(on ? 'unmute' : 'mute');
    },
    stop() {
      if (node) node.onprocessorerror = null;
      for (const t of stream?.getTracks() ?? []) t.stop();
      for (const t of output?.getTracks() ?? []) t.stop();
      if (node) node.port.onmessage = null;
      void ctx?.close().catch(() => {});
    },
  };
  hooks.startingMic?.(mic);
  signal.addEventListener('abort', () => rejectOpening(signal.reason), { once: true });

  async function capture() {
    // Ask on the click. A first-time permission prompt does not use up the connection timeout.
    const device = navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    }).then(s => {
      if (signal.aborted) {
        for (const track of s.getTracks()) track.stop();
        signal.throwIfAborted();
      }
      stream = s;
      timer = setTimeout(fail, 15_000);
      for (const track of s.getAudioTracks()) {
        track.enabled = enabled;
        track.onended = () => rejectOpening(new LiveVoiceError('mic', 'The microphone stopped working.'));
      }
    }, e => { throw new LiveVoiceError('mic', `Microphone access was refused (${e?.name ?? e}).`); });
    ctx = new AudioContext();
    await Promise.all([device, ctx.resume(), ctx.audioWorklet.addModule('/live-mic-worklet.js')]);
    signal.throwIfAborted();
    if (ctx.state !== 'running') throw new LiveVoiceError('audio', 'The browser is holding audio back. Tap the circle to start it.');
    const destination = ctx.createMediaStreamDestination();
    output = destination.stream;
    node = new AudioWorkletNode(ctx, 'opening-mic', { outputChannelCount: [1], processorOptions: { seconds: 15, checkHello: !!hooks.greeting } });
    node.onprocessorerror = () => rejectOpening(new LiveVoiceError('audio', 'Recording was interrupted. Try again.'));
    if (!enabled) mic.set(false);
    await new Promise(resolve => {
      watchdog = setTimeout(() => rejectOpening(new LiveVoiceError('mic', 'The microphone is not sending sound. Try again.')), MIC_WATCHDOG_MS);
      node.port.onmessage = ({ data }) => {
        if (signal.aborted) return;
        if (data === 'overflow') return fail();
        if (data?.level !== undefined) return hooks.level(data.level);
        if (data instanceof Float32Array) {
          hooks.greeting?.(resample(data, ctx.sampleRate, IN_RATE), () => {
            if (!signal.aborted && enabled) node.port.postMessage('hello');
          });
        }
        // A reply that lost the race to the connection is not spoken: she already listens.
        if (data === 'reply' && !listening) stopReply = hooks.reply(() => node.port.postMessage('finished'));
        if (data === 'first') {
          clearTimeout(watchdog);
          hooks.state('listening', '');
          resolve();
        }
      };
      ctx.createMediaStreamSource(stream).connect(node);
      node.connect(destination);
    });
    return { ...mic, ctx, stream, node, output };
  }

  try {
    const [input, grant] = await Promise.race([failed, Promise.all([
      capture(), askLive(authToken, sessionId ? { sessionId } : {}, signal), prepare?.(),
    ])]);
    signal.throwIfAborted();
    const options = { authToken, sessionId, hooks, greet, idleMs, input, grant };
    const session = await Promise.race([failed, grant.engine === 'chatgpt' ? openTalk(options) : openGoogle(options)]);
    // She listens from here: the local reply bought its time. Left playing, the open
    // microphone would hand her own words to the real voice as the owner's.
    listening = true;
    stopReply?.();
    node.onprocessorerror = () => {
      session.close();
      hooks.closed('Recording was interrupted.');
    };
    return session;
  } catch (e) {
    attempt.abort();
    mic.stop();
    const error = e instanceof LiveVoiceError ? e : new LiveVoiceError('audio', String(e?.message ?? e));
    // A sentence already being recorded must never silently move to another service.
    if (node || error.reason === 'transport') error.final = true;
    throw error;
  } finally {
    clearTimeout(timer);
    clearTimeout(watchdog);
    hooks.startingMic?.(null);
  }
}

async function openGoogle({ grant, hooks, greet, idleMs, input }) {
  if (typeof grant.token !== 'string') throw new LiveVoiceError(grant.reason ?? 'rejected', grant.error ?? 'Senka answered without a session');
  const { ctx: inCtx, stream, node } = input;
  let outCtx = null;
  let ws = null;
  let idleTimer = null;
  /** Set once: by close(), by a failure while opening, or by shutdown(). */
  let ended = false;
  let heard = '';
  let said = '';

  /** Restart the silence clock: the owner spoke, tapped, or the worker reported. */
  function touch() {
    clearTimeout(idleTimer);
    if (ended) return;
    idleTimer = setTimeout(() => {
      if (hushed || micOff || hooks.keepAlive?.() === true) {
        touch(); // the worker is still on it: waiting is not idling
        return;
      }
      shutdown(`ended after ${Math.round(idleMs / 1000)} s of silence`);
    }, idleMs);
  }

  /** Release everything. `reason` set means the session died on its own: report it once. */
  function shutdown(reason) {
    if (ended) return;
    ended = true;
    heard = said = '';
    clearTimeout(idleTimer);
    flushPlayback();
    input.stop();
    void outCtx?.close().catch(() => {});
    if (ws && ws.readyState <= 1) ws.close();
    if (reason) hooks.closed(reason);
  }
  /** A failure before the session was handed over: release, then throw. */
  function failOpening(err) {
    shutdown(null);
    return err instanceof LiveVoiceError ? err : new LiveVoiceError('audio', String(err?.message ?? err));
  }

  // ---------------------------------------------------------------- playback

  let playHead = 0;
  const playing = new Set();
  /** Set by a TAP interrupt only: the rest of the turn being cut off is not played. */
  let muted = false;
  /** The owner's mute (the button on her icon): she does not hear and is not heard. */
  let hushed = false;
  /** The owner's microphone button: she does not hear, and still speaks and stays in the talk. */
  let micOff = false;
  let out = null;
  let turnDone = false;
  /** Listens beside the speakers, never between them: the voice does not depend on it. */
  let analyser = null;
  let meter = null;

  function settleIfQuiet() {
    if (playing.size === 0 && turnDone) {
      turnDone = false;
      hooks.state('listening');
    }
  }

  function play(bytes) {
    if (muted || ended || outCtx === null) return;
    const pcm = pcm16ToFloat(bytes);
    if (pcm.length === 0) return;
    const buf = outCtx.createBuffer(1, pcm.length, OUT_RATE);
    buf.copyToChannel(pcm, 0);
    const src = outCtx.createBufferSource();
    src.buffer = buf;
    src.connect(out);
    src.connect(analyser);
    playHead = Math.max(playHead, outCtx.currentTime + 0.02);
    src.start(playHead);
    playHead += buf.duration;
    playing.add(src);
    meter.start();
    src.onended = () => {
      playing.delete(src);
      if (playing.size === 0) meter.stop();
      settleIfQuiet();
    };
    hooks.state('speaking');
  }

  function flushPlayback() {
    for (const s of playing) {
      try {
        s.stop();
      } catch {
        // already stopped
      }
    }
    playing.clear();
    playHead = 0;
    meter?.stop();
  }

  hooks.signal?.throwIfAborted();
  hooks.signal?.addEventListener('abort', () => shutdown(null), { once: true });
  try {
    outCtx = new AudioContext();
    out = outCtx.createGain();
    out.connect(outCtx.destination);
    analyser = outCtx.createAnalyser();
    analyser.fftSize = 1024;
    meter = soundMeter(analyser, (rms) => hooks.sound?.(rms));
    // Created after awaits (the token fetch, the permission prompt), when the
    // click that started voice mode may no longer count as a gesture: a
    // context left suspended plays nothing and captures nothing while the
    // strip says otherwise. Resumed, and checked.
    await Promise.all([outCtx.resume(), inCtx.resume()]);
    hooks.signal?.throwIfAborted();
    if (outCtx.state !== 'running' || inCtx.state !== 'running') {
      throw new LiveVoiceError('audio', 'The browser is holding audio back. Tap the circle to start it.');
    }
  } catch (e) {
    throw failOpening(e instanceof LiveVoiceError ? e : new LiveVoiceError('audio', `Could not start audio (${e?.message ?? e}).`));
  }

  // ---------------------------------------------------------------- socket

  // A path means Senka's own relay (src/live-relay.ts): same host, ws or wss.
  const base = grant.url.startsWith('/') ? `${location.origin.replace(/^http/, 'ws')}${grant.url}` : grant.url;
  ws = new WebSocket(`${base}?access_token=${encodeURIComponent(grant.token)}`);
  // ArrayBuffer, decoded synchronously: a Blob needs an awaited .text(), and
  // awaiting per message lets audio chunks finish decoding out of order.
  ws.binaryType = 'arraybuffer';
  /** Her turn ended since her last word: the next one starts after a space ("te.Video" was two answers, measured). */
  let saidTurnOver = false;
  let ownerTurn = 0;
  /** Whether the voice made a sound in the turn that is ending. */
  let spoke = false;

  const ready = new Promise((resolve, reject) => {
    const failOpen = (why) => reject(new LiveVoiceError('socket', why));
    ws.onopen = () => ws.send(JSON.stringify({ setup: grant.setup }));
    ws.onerror = () => failOpen('the live connection failed');
    ws.onclose = (ev) => failOpen(`the live connection closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`);
    ws.onmessage = (ev) => {
      const msg = parse(ev.data);
      if (msg?.setupComplete) resolve();
      else if (msg?.error) failOpen(msg.error.message ?? 'Gemini refused the session');
    };
  });

  try {
    await withTimeout(ready, 15_000, 'Gemini did not accept the session in time');
    hooks.signal?.throwIfAborted();
  } catch (e) {
    throw failOpening(e);
  }

  ws.onerror = () => {};
  ws.onclose = (ev) => shutdown(`the connection closed (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`);
  ws.onmessage = async (ev) => {
    if (ended) return;
    const msg = parse(ev.data);
    if (msg === null) return;
    if (msg.senkaWarn) {
      hooks.said(msg.senkaWarn);
      return;
    }
    if (msg.goAway) {
      // Gemini is about to end the session. Ended here, cleanly and visibly,
      // rather than half-open: a "stopped" strip over a live microphone is
      // the one state this must never reach.
      shutdown('Gemini ended the session (its time limit)');
      return;
    }
    if (msg.toolCall) {
      const answers = await answerCalls(hooks, grant, msg.toolCall.functionCalls ?? []);
      if (ended) return;
      send({ toolResponse: { functionResponses: answers.map(({ image, ...r }) => r) } });
      touch(); // the silence so far was the tool working, not the owner gone
      // Pictures of the screen a tool answered with: sent as video frames, after the answers.
      for (const { image } of answers) if (image !== null) send({ realtimeInput: { video: { data: image.base64, mimeType: image.mime } } });
      // Back to listening until the voice's answer arrives; play() moves it on.
      hooks.state('listening');
      return;
    }
    const sc = msg.serverContent;
    if (!sc || hushed) return;
    if (sc.interrupted) {
      hooks.cut?.();
      // The owner spoke over the answer. Gemini has already dropped the rest
      // of that turn; only what is queued here must stop. No mute: muting on
      // the server's word risked silencing the NEXT answer if no turnComplete
      // followed the cut.
      flushPlayback();
      hooks.state('listening');
    }
    if (sc.inputTranscription?.text) {
      touch();
      // The owner talking starts a new exchange: whatever a tap muted is over.
      muted = false;
      if (said !== '') {
        said = '';
        heard = '';
      }
      // A new owner utterance gets a new number: voice.js uses it to tell an
      // order given AFTER a proposal from the words that led to it.
      if (heard === '') ownerTurn++;
      heard += sc.inputTranscription.text;
      hooks.heard(heard.trim(), ownerTurn);
      if (ended) return; // A spoken mute may close the call in the middle of this packet.
    }
    for (const p of sc.modelTurn?.parts ?? []) {
      if (p.inlineData?.data && /^audio\//.test(p.inlineData.mimeType ?? 'audio/pcm')) {
        spoke = true;
        play(base64ToBytes(p.inlineData.data));
      }
    }
    if (sc.outputTranscription?.text && !muted) {
      if (saidTurnOver && said !== '' && !/\s$/.test(said)) said += ' ';
      saidTurnOver = false;
      said += sc.outputTranscription.text;
      hooks.said(said.trim());
    }
    if (sc.turnComplete || sc.generationComplete) {
      if (sc.turnComplete) {
        muted = false;
        heard = '';
        saidTurnOver = true;
        hooks.turnEnd?.(spoke);
        spoke = false;
      }
      turnDone = true;
      settleIfQuiet();
    }
  };

  function send(obj) {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  // ---------------------------------------------------------------- microphone

  try {
    let pending = [];
    let pendingLen = 0;
    const flushAt = Math.round((IN_RATE * SEND_MS) / 1000);
    const resampleMic = streamResampler(inCtx.sampleRate, IN_RATE);
    node.port.onmessage = (ev) => {
      if (ended) return;
      if (micOff || hushed) return; // nothing of the room leaves this computer
      if (!(ev.data instanceof Float32Array)) return; // a level sent before the worklet heard 'pcm'
      const block = resampleMic(ev.data);
      let sum = 0;
      for (let i = 0; i < ev.data.length; i++) sum += ev.data[i] * ev.data[i];
      hooks.level(Math.sqrt(sum / Math.max(1, ev.data.length)));
      pending.push(block);
      pendingLen += block.length;
      if (pendingLen < flushAt) return;
      const joined = new Float32Array(pendingLen);
      let o = 0;
      for (const b of pending) {
        joined.set(b, o);
        o += b.length;
      }
      pending = [];
      pendingLen = 0;
      send({ realtimeInput: { audio: { data: bytesToBase64(floatToPcm16(joined)), mimeType: `audio/pcm;rate=${IN_RATE}` } } });
    };
    node.port.postMessage('pcm');
    // The first block was already checked before opening the socket.
    for (const t of stream.getAudioTracks()) t.onended = () => shutdown('the microphone stopped');
  } catch (e) {
    throw failOpening(new LiveVoiceError('audio', `Could not start audio capture (${e?.message ?? e}).`));
  }

  hooks.state('listening');
  touch();
  if (greet) {
    // Woken by name (web/wake.js): the owner is waiting for a sign she heard.
    // The instruction (src/live-voice.ts) answers [WAKE] with a word or two.
    send({ clientContent: { turns: [{ role: 'user', parts: [{ text: '[WAKE]' }] }], turnComplete: true } });
  }

  return {
    /** The worker finished: let the voice say what came of it. False when the session is gone. */
    report(text) {
      touch();
      return send({ clientContent: { turns: [{ role: 'user', parts: [{ text: `[SENKA] ${text}` }] }], turnComplete: true } });
    },
    /** Tell the voice something the owner did on screen (sent or cancelled the task by tap). */
    tell(text) {
      touch();
      return send({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });
    },
    /** Stop talking now (a tap on the circle): the rest of this turn is not played. */
    interrupt() {
      touch();
      hooks.cut?.();
      flushPlayback();
      muted = true;
      hooks.state('listening');
    },
    mute(on) {
      hushed = on;
      input.set(!on && !micOff); // a disabled track sends silence
      out.gain.value = on ? 0 : 1;
      touch();
    },
    /** The owner's microphone on or off; her voice and the talk are untouched. */
    mic(on) {
      micOff = !on;
      input.set(on && !hushed);
      touch();
    },
    close() {
      shutdown(null);
    },
  };
}

const utf8 = new TextDecoder();

function parse(data) {
  try {
    const raw = typeof data === 'string' ? data : utf8.decode(data);
    return JSON.parse(raw);
  } catch (e) {
    console.warn('live voice: unreadable message from Gemini');
    return null;
  }
}

export function withTimeout(p, ms, why) {
  let timer;
  return Promise.race([p, new Promise((_, reject) => (timer = setTimeout(() => reject(new LiveVoiceError('socket', why)), ms)))]).finally(() => clearTimeout(timer));
}
