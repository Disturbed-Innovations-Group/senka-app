/**
 * Live voice over the owner's ChatGPT subscription (src/voice-chatgpt.ts).
 *
 * The sound never passes through Senka: the microphone goes to OpenAI as a
 * WebRTC track and her voice comes back as one, with the browser's own echo
 * cancelling between them. The daemon carries the offer and its answer; one
 * socket (src/live-relay.ts) then brings what was heard and said and the tool
 * calls of the mind behind the voice, and takes the answers back.
 *
 * The hooks are the Google voice's (voice-live.js openLive), so voice.js does
 * not know which of the two is talking. What differs is where a state comes
 * from: OpenAI sends sound, not "turn complete", so she is `speaking` while
 * her track is loud, and what she was saying is over once it has been quiet
 * for QUIET_MS.
 *
 * Every ending goes through one shutdown(), as there: the microphone, the
 * peer connection and the socket are released together, and closing the
 * socket is what ends the talk on Senka's side and with OpenAI.
 */

import { rmsOf } from './vad.js';
import { answerCalls, askLive, LiveVoiceError, withTimeout } from './voice-live.js';

/** Her track above this is her talking (measured 2026-12-19: silence on the track is 0, her quietest word about 0.02). */
const VOICE_FLOOR = 0.006;
/** This long without a sound and what she was saying is over: longer than a breath between two sentences. */
const QUIET_MS = 900;
/** The mind's turn ended: how long her answer may take to start before the turn counts as one with no words. */
const ANSWER_MS = 5000;
/** The close code the daemon gives a talk that ran out of the subscription's limit (voice-chatgpt.ts). */
const LIMIT_CODE = 4000;

/** `done` and `part` as one line: what she has said since the owner last spoke. */
const joined = (done, part) => (done !== '' && part !== '' ? `${done} ${part}` : done + part);

/** Same arguments and same returned session as openLive, plus `plan`: how much of the subscription was used when the talk opened. */
export async function openTalk({ authToken, sessionId, hooks, greet, idleMs }) {
  let stream = null;
  let ctx = null;
  let pc = null;
  let ws = null;
  let speaker = null;
  let idleTimer = null;
  let meterTimer = null;
  let answerTimer = null;
  let ended = false;
  /** Her track is loud, or was within QUIET_MS. */
  let speaking = false;
  let loudAt = 0;
  /** A tap cut her off: her sound stays off until what was cut is over. */
  let muted = false;
  /** The owner's mute (the button on her icon): she does not hear and is not heard, and the talk stays open. */
  let hushed = false;
  /** The owner's microphone button: she does not hear, and still speaks and stays in the talk. */
  let micOff = false;
  /** The mind behind the voice has a turn open (the daemon's `brain` events). */
  let thinking = false;
  /** The owner's utterance being heard, and its number (voice.js tells an order from the words before it by that). */
  let hearing = false;
  let heard = '';
  let ownerTurn = 0;
  let saidDone = '';
  let saidPart = '';
  let finalLine = null;

  /** Restart the silence clock: the owner spoke, tapped, a tool answered or the worker reported. */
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

  /** Release everything. `reason` set means the talk died on its own: report it once. */
  function shutdown(reason, kind) {
    if (ended) return;
    ended = true;
    heard = saidDone = saidPart = '';
    finalLine = null;
    clearTimeout(idleTimer);
    clearTimeout(answerTimer);
    clearInterval(meterTimer);
    if (speaking) hooks.sound?.(null);
    for (const t of stream?.getTracks() ?? []) t.stop();
    pc?.close();
    if (speaker !== null) {
      speaker.muted = true;
      speaker.pause();
      speaker.srcObject = null;
    }
    void ctx?.close().catch(() => {});
    if (ws && ws.readyState <= 1) ws.close();
    if (reason) hooks.closed(reason, kind);
  }
  /** A failure before the session was handed over: release, then throw. */
  function failOpening(err) {
    shutdown(null);
    return err instanceof LiveVoiceError ? err : new LiveVoiceError('audio', String(err?.message ?? err));
  }

  function send(obj) {
    if (ws?.readyState === 1) {
      ws.send(JSON.stringify(obj));
      return true;
    }
    return false;
  }

  function unmute() {
    muted = false;
    if (speaker !== null) speaker.muted = hushed;
  }

  // The microphone first: no talk is opened on the subscription for an owner who cannot be heard.
  hooks.signal?.throwIfAborted();
  hooks.signal?.addEventListener('abort', () => shutdown(null), { once: true });
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    if (ended) {
      for (const track of stream.getTracks()) track.stop();
      hooks.signal.throwIfAborted();
    }
  } catch (e) {
    throw failOpening(new LiveVoiceError('mic', `Microphone access was refused (${e?.name ?? e}).`));
  }

  let micMeter = null;
  let voiceMeter = null;
  try {
    ctx = new AudioContext();
    // Created after awaits, when the click may no longer count as a gesture (as voice-live.js): resumed, and checked.
    await ctx.resume();
    hooks.signal?.throwIfAborted();
    if (ctx.state !== 'running') throw new LiveVoiceError('audio', 'The browser is holding audio back. Tap the circle to start it.');
    micMeter = ctx.createAnalyser();
    voiceMeter = ctx.createAnalyser();
    micMeter.fftSize = voiceMeter.fftSize = 1024;
    ctx.createMediaStreamSource(stream).connect(micMeter);

    pc = new RTCPeerConnection();
    pc.addTrack(stream.getAudioTracks()[0], stream);
    speaker = new Audio();
    pc.ontrack = (ev) => {
      if (ended) return;
      // Played by an element: a remote track wired only into an AudioContext stays silent in Chromium.
      speaker.srcObject = ev.streams[0];
      speaker.muted = muted || hushed;
      speaker.play().catch((e) => shutdown(`the browser would not play her voice (${e?.name ?? e})`));
      // Beside the speakers, never between them: her voice does not depend on the meter.
      ctx.createMediaStreamSource(ev.streams[0]).connect(voiceMeter);
    };
    // OpenAI's side expects its events channel in the offer (measured with it); Senka's events come over her own socket.
    pc.createDataChannel('oai-events');
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc);
    hooks.signal?.throwIfAborted();
  } catch (e) {
    throw failOpening(e instanceof LiveVoiceError ? e : new LiveVoiceError('audio', `Could not start audio (${e?.message ?? e}).`));
  }

  let grant;
  try {
    grant = await askLive(authToken, { ...(sessionId ? { sessionId } : {}), sdp: pc.localDescription.sdp }, hooks.signal);
    hooks.signal?.throwIfAborted();
    if (typeof grant.sdp !== 'string' || typeof grant.token !== 'string') throw new LiveVoiceError('rejected', 'Senka answered without a talk.');
  } catch (e) {
    throw failOpening(e);
  }

  // ---------------------------------------------------------------- the socket to Senka

  ws = new WebSocket(`${location.origin.replace(/^http/, 'ws')}${grant.url}?access_token=${encodeURIComponent(grant.token)}`);
  const closeWhy = (ev) => ev.reason || `the connection to Senka closed (${ev.code})`;
  const lost = new Promise((_, reject) => {
    ws.onerror = () => reject(new LiveVoiceError('socket', 'the connection to Senka failed'));
    ws.onclose = (ev) => reject(new LiveVoiceError(ev.code === LIMIT_CODE ? 'limit' : 'socket', closeWhy(ev)));
  });
  lost.catch(() => {}); // read by the races below; alone it is not an unhandled rejection
  ws.onmessage = (ev) => {
    if (ended) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (e) {
      console.warn('live voice: unreadable message from Senka');
      return;
    }
    if (msg.senkaWarn) hooks.said(msg.senkaWarn);
    else if (msg.toolCall) void answerTools(msg.toolCall.functionCalls ?? []);
    else if (msg.brain) mind(msg.brain === 'started');
    else if (msg.transcript) transcript(msg.transcript);
  };

  try {
    await withTimeout(Promise.race([lost, new Promise((resolve) => (ws.onopen = resolve))]), 10_000, 'Senka did not open the talk in time');
    hooks.signal?.throwIfAborted();
    await pc.setRemoteDescription({ type: 'answer', sdp: grant.sdp });
    hooks.signal?.throwIfAborted();
    await withTimeout(Promise.race([lost, connected(pc)]), 15_000, 'the sound connection to OpenAI did not open in time');
    hooks.signal?.throwIfAborted();
  } catch (e) {
    throw failOpening(e instanceof LiveVoiceError ? e : new LiveVoiceError('socket', `Could not connect the sound (${e?.message ?? e}).`));
  }

  ws.onerror = () => {};
  ws.onclose = (ev) => shutdown(closeWhy(ev), ev.code === LIMIT_CODE ? 'limit' : undefined);
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') shutdown('the sound connection to OpenAI was lost');
  };
  for (const t of stream.getAudioTracks()) t.onended = () => shutdown('the microphone stopped');

  async function answerTools(calls) {
    const answers = await answerCalls(hooks, grant, calls);
    if (ended) return;
    // A picture of the screen travels with its answer: the mind reads it as part of the tool's result.
    send({ toolResponse: { functionResponses: answers.map(({ image, ...r }) => (image === null ? r : { ...r, image })) } });
    touch(); // the silence so far was the tool working, not the owner gone
  }

  function mind(started) {
    thinking = started;
    clearTimeout(answerTimer);
    if (speaking) return; // the end of what she is saying decides
    hooks.state(started ? 'thinking' : 'listening');
    // A turn that ends with no word from her still ends: voice.js clears the busy hands on it.
    if (!started) answerTimer = setTimeout(() => !ended && !speaking && hooks.turnEnd?.(false), ANSWER_MS);
  }

  function transcript(t) {
    if (ended || hushed) return;
    if (typeof t.text === 'string' && finalLine?.role === t.role && finalLine.text === t.text) return;
    finalLine = typeof t.text === 'string' ? t : null;
    if (t.role === 'user') {
      touch();
      unmute(); // the owner talking starts a new exchange: whatever a tap muted is over
      if (!hearing) {
        hearing = true;
        heard = '';
        saidDone = '';
        saidPart = '';
        ownerTurn++;
      }
      if (typeof t.text === 'string') {
        // The pieces read better than the whole (measured 2026-12-19: "čuješ?" came whole as "čuje š?"): the whole only when no piece came.
        if (heard.trim() === '') heard = t.text;
        hearing = false;
      } else heard += t.delta ?? '';
      if (heard.trim() !== '') hooks.heard(heard.trim(), ownerTurn, !hearing);
      return;
    }
    if (muted) return;
    if (typeof t.text === 'string') {
      saidDone = joined(saidDone, t.text.trim());
      saidPart = '';
    } else saidPart += t.delta ?? '';
    const line = joined(saidDone, saidPart.trim());
    if (line !== '') hooks.said(line);
  }

  // ---------------------------------------------------------------- the two meters

  const buf = new Float32Array(1024);
  meterTimer = setInterval(() => {
    micMeter.getFloatTimeDomainData(buf);
    hooks.level(rmsOf(buf));
    voiceMeter.getFloatTimeDomainData(buf);
    const rms = rmsOf(buf);
    const now = performance.now();
    if (rms > VOICE_FLOOR) loudAt = now;
    if (muted) {
      if (now - loudAt > QUIET_MS) unmute(); // what the tap cut is over
      return;
    }
    if (!speaking) {
      if (rms <= VOICE_FLOOR) return;
      speaking = true;
      clearTimeout(answerTimer);
      hooks.state('speaking');
    }
    if (now - loudAt <= QUIET_MS) {
      hooks.sound?.(rms);
      return;
    }
    speaking = false;
    hooks.sound?.(null);
    // A word between two steps of the mind is not the end of its turn.
    if (thinking) hooks.state('thinking');
    else {
      hooks.turnEnd?.(true);
      hooks.state('listening');
    }
  }, 50);

  hooks.state('listening');
  touch();
  // Woken by name (web/wake.js): the owner is waiting for a sign she heard.
  if (greet) send({ tell: '[WAKE]' });

  return {
    plan: { usedPercent: typeof grant.usedPercent === 'number' ? grant.usedPercent : null },
    /** The worker finished: let the voice say what came of it. False when the talk is gone. */
    report(text) {
      touch();
      return send({ tell: `[SENKA] ${text}` });
    },
    /** Tell the voice something the owner did on screen (sent or cancelled the task by tap). */
    tell(text) {
      touch();
      return send({ tell: text });
    },
    /**
     * Stop talking now (a tap on the circle).
     * shortcut: the cut is local -- her sound is off until she falls quiet, OpenAI is not told to stop.
     * Upgrade when the events channel is measured to take `response.cancel`.
     */
    interrupt() {
      touch();
      hooks.cut?.();
      muted = true;
      speaker.muted = true;
      if (speaking) {
        speaking = false;
        hooks.sound?.(null);
      }
      hooks.state('listening');
    },
    mute(on) {
      hushed = on;
      for (const t of stream.getAudioTracks()) t.enabled = !on && !micOff; // a disabled track sends silence
      if (speaker !== null) speaker.muted = on || muted;
      touch();
    },
    /** The owner's microphone on or off; her voice and the talk are untouched. */
    mic(on) {
      micOff = !on;
      for (const t of stream.getAudioTracks()) t.enabled = on && !hushed;
      touch();
    },
    close() {
      shutdown(null);
    },
  };
}

/** The offer is sent whole, with its candidates: there is no second message to trickle them in. */
function gathered(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve());
    setTimeout(resolve, 3000);
  });
}

function connected(pc) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (pc.connectionState === 'connected') resolve();
      else if (pc.connectionState === 'failed') reject(new LiveVoiceError('socket', 'the sound connection to OpenAI failed'));
    };
    pc.addEventListener('connectionstatechange', check);
    check();
  });
}
