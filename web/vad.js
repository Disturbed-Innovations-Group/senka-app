/**
 * Voice-activity detection for Conversation mode: a pure state machine, no DOM
 * and no Web Audio, so it can be driven by a script of RMS levels in a test
 * exactly as it is driven by the microphone in the browser.
 *
 * The caller (voice.js) feeds it one RMS reading at a time (from an
 * AnalyserNode, roughly every animation frame) and a timestamp; it answers
 * what to do: keep listening, or stop because the person finished speaking,
 * or stop because the hard ceiling was hit.
 *
 * Two thresholds rather than one -- SPEECH and SILENCE -- with a small gap
 * between them (hysteresis), so a level hovering right at one number does not
 * flicker between "speaking" and "silent" many times a second. Once actual
 * speech has been heard, is what starts the silence timer at all: a person
 * who has not said anything yet is not "1.2 seconds of silence" away from
 * being cut off, they simply have not started.
 */

/** @typedef {'waiting'|'speaking'|'done'} VadPhase */

export const DEFAULT_CONFIG = Object.freeze({
  /** RMS (0..1) above which audio counts as speech. */
  speechThreshold: 0.02,
  /** RMS below which audio counts as silence. Lower than speechThreshold on purpose (hysteresis). */
  silenceThreshold: 0.012,
  /** How long silence must persist after speech before stopping. */
  silenceMs: 1200,
  /** Hard ceiling on total recording length, regardless of activity. */
  maxMs: 60_000,
});

/**
 * A fresh detector. `config` overrides merge onto DEFAULT_CONFIG, so a caller
 * can tune one knob (a noisier phone mic, a shorter max) without repeating
 * the rest.
 */
export function createVad(config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  return {
    cfg,
    startedAt: null,
    /** @type {VadPhase} */
    phase: 'waiting',
    /** Whether speech has been heard at all since start(). */
    heardSpeech: false,
    /** Timestamp the level last crossed into silence, or null while speaking/unset. */
    silenceSince: null,
  };
}

/** Begin timing a fresh recording. Mutates and returns the same state object. */
export function start(state, now) {
  state.startedAt = now;
  state.phase = 'speaking'; // "speaking" here means "listening", not "speech heard yet"
  state.heardSpeech = false;
  state.silenceSince = null;
  return state;
}

/**
 * Feed one RMS reading. Returns the updated state; `state.phase === 'done'`
 * and `state.stopReason` tell the caller to stop the recorder.
 *
 * `stopReason` is one of:
 *   'silence'  speech was heard, then enough silence followed
 *   'max'      the hard ceiling was reached, whatever the level was doing
 */
export function feed(state, rms, now) {
  if (state.phase === 'done' || state.startedAt === null) return state;

  const elapsed = now - state.startedAt;
  if (elapsed >= state.cfg.maxMs) {
    state.phase = 'done';
    state.stopReason = 'max';
    return state;
  }

  if (rms >= state.cfg.speechThreshold) {
    state.heardSpeech = true;
    state.silenceSince = null;
    return state;
  }

  if (rms <= state.cfg.silenceThreshold) {
    if (!state.heardSpeech) return state; // silent before anyone has spoken: not a stop condition
    if (state.silenceSince === null) {
      state.silenceSince = now;
      return state;
    }
    if (now - state.silenceSince >= state.cfg.silenceMs) {
      state.phase = 'done';
      state.stopReason = 'silence';
    }
    return state;
  }

  // Between the two thresholds: neither counts as a fresh silence start nor
  // resets an existing one -- the hysteresis band is a dead zone, not a
  // decision point.
  return state;
}

/** RMS of one Float32Array frame from an AnalyserNode's getFloatTimeDomainData. */
export function rmsOf(samples) {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}
