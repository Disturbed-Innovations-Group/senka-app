/**
 * Meeting recording -- the panel half of src/meeting.ts.
 *
 * Loaded by index.html beside voice.js (app.js stays at zero imports). One
 * mixed stream -- the microphone, plus the computer's own sound when the
 * system gives it (getDisplayMedia; Electron: app/main.js loopback) -- feeds
 * two recorders:
 *   whole     one MediaRecorder in 10 s slices, appended by the daemon into a
 *             single playable .webm (at most 10 s of sound lives only here);
 *   segments  a recorder restarted every 2 min, each piece self-contained, sent
 *             for transcription (dictation's key rule, never a worker's).
 * "Finish" (or the 2 h limit) hands the transcript to the session's worker
 * through the SAME composer a human types into -- no review step (owner,
 * 2026-12-03) -- so the summary runs on the subscription, not on a key.
 */

import { submitThroughComposer } from '/voice.js';

const SLICE_MS = 10_000;
const SEGMENT_MS = 120_000;
const MAX_ACTIVE_MS = 2 * 60 * 60 * 1000;

const two = (n) => String(n).padStart(2, '0');
export function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${two(Math.floor(s / 3600))}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`;
}

export function mount(root, host) {
  const form = root.querySelector('[data-composer]');
  const input = root.querySelector('[data-input]');
  if (!form || !input || !root.querySelector('[data-meet="start"]')) {
    console.warn('meeting: the composer markup is missing; meeting recording is not wired up');
    return;
  }
  if (typeof MediaRecorder === 'undefined' || navigator.mediaDevices?.getUserMedia === undefined) {
    // No microphone on this origin (plain http from another device): no button that always fails.
    return;
  }

  const auth = host.token ? { authorization: `Bearer ${host.token}` } : {};
  const wrap = document.createElement('div');
  wrap.className = 'fo-meet';
  wrap.innerHTML = `
    <div class="fo-meet-bar" data-meet="bar" hidden role="status" aria-live="polite">
      <span class="fo-meet-dot"></span>
      <span class="fo-meet-time" data-meet="time">00:00:00</span>
      <span class="fo-meet-src" data-meet="src"></span>
      <span class="fo-meet-line" data-meet="line"></span>
      <button type="button" class="fo-btn" data-meet="pause">Pause</button>
      <button type="button" class="fo-btn" data-meet="finish">Finish</button>
      <button type="button" class="fo-btn" data-meet="discard" title="Delete the whole recording">Delete</button>
    </div>`;
  form.parentNode.insertBefore(wrap, form);
  const el = (k) => wrap.querySelector(`[data-meet="${k}"]`);
  // In the branch bar, beside preview (app.js draws and labels it).
  const startBtn = root.querySelector('[data-meet="start"]');
  const bar = el('bar');
  const timeEl = el('time');
  const srcEl = el('src');
  const lineEl = el('line');
  const pauseBtn = el('pause');

  /** The one open recording, or null. */
  let rec = null;
  let starting = false;
  /** A finished recording's task waiting for its own session to be open again. */
  let waiting = null;

  const say = (text, bad = false) => {
    lineEl.textContent = text;
    lineEl.classList.toggle('fo-err', bad);
  };

  async function post(path, body, headers = {}, signal) {
    signal?.throwIfAborted();
    const res = await fetch(path, { signal, method: 'POST', headers: { ...headers, ...auth }, body });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    return json;
  }
  const postJson = (path, value) => post(path, JSON.stringify(value), { 'content-type': 'application/json' });

  async function withRetry(job, tries = 3) {
    for (let i = 1; ; i++) {
      try {
        return await job();
      } catch (e) {
        if (e?.name === 'AbortError' || i >= tries) throw e;
        await new Promise((r) => setTimeout(r, 1000 * i));
      }
    }
  }

  const activeMs = () => (rec === null ? 0 : rec.activeMs + (rec.paused ? 0 : Date.now() - rec.resumedAt));

  async function sources(signal) {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    const stopMic = () => {
      mic.getTracks().forEach(t => t.stop());
      root.senkaCapture?.(mic, false);
    };
    if (signal.aborted) { stopMic(); signal.throwIfAborted(); }
    signal.addEventListener('abort', stopMic, { once: true });
    root.senkaCapture?.(mic, true);
    let display = null;
    let why = '';
    try {
      display = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
      // The video is only what the API demands to hand over the sound.
      for (const t of display.getVideoTracks()) t.stop();
      if (display.getAudioTracks().length === 0) {
        display = null;
        why = 'the computer\'s sound was not shared';
      }
    } catch (e) {
      display = null;
      why = `the computer's sound is not available (${e?.name || e})`;
    }
    let ctx;
    let closed = false;
    const stop = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', stopMic);
      stopMic();
      if (display !== null) for (const t of display.getTracks()) t.stop();
      void ctx?.close().catch((e) => console.warn('meeting: could not close audio', e));
    };
    try {
      signal.throwIfAborted();
      ctx = new AudioContext();
      const dest = ctx.createMediaStreamDestination();
      ctx.createMediaStreamSource(mic).connect(dest);
      if (display !== null) ctx.createMediaStreamSource(new MediaStream(display.getAudioTracks())).connect(dest);
      return { stream: dest.stream, stop, system: display !== null, why };
    } catch (e) {
      stop();
      throw e;
    }
  }

  function recorderOptions() {
    const type = 'audio/webm;codecs=opus';
    return MediaRecorder.isTypeSupported?.(type) ? { mimeType: type } : {};
  }

  const stopped = (r) =>
    new Promise((resolve) => {
      if (r.state === 'inactive') resolve();
      else {
        r.addEventListener('stop', () => resolve(), { once: true });
        r.stop();
      }
    });

  function startSegment() {
    const r = new MediaRecorder(rec.stream, recorderOptions());
    const chunks = [];
    const seq = rec.seq++;
    const at = Math.floor(activeMs() / 1000);
    const mine = rec;
    r.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
    r.onstop = () => {
      if (mine.signal.aborted || mine.dropped || chunks.length === 0) return;
      const blob = new Blob(chunks, { type: r.mimeType || 'audio/webm' });
      const q = new URLSearchParams({ session: mine.sid, id: mine.id, seq: String(seq), at: String(at) });
      const sent = withRetry(() => post(`/api/meeting/segment?${q}`, blob, { 'content-type': blob.type }, mine.signal))
        .then((j) => {
          if (mine.signal.aborted) return;
          if (rec === mine && typeof j.text === 'string' && j.text !== '') say(j.text.slice(-140));
          else if (rec === mine && j.text === null) say('a part was not transcribed; its audio is kept and it is tried again at the end', true);
        })
        .catch((e) => { if (!mine.signal.aborted && rec === mine) say(`a part of the recording was not sent: ${e.message}`, true); });
      mine.sends.push(sent);
    };
    rec.seg = r;
    r.start();
    rec.segTimer = setTimeout(() => {
      if (rec !== mine || rec.seg !== r) return;
      r.stop();
      if (!rec.paused && !rec.stopping) startSegment();
    }, SEGMENT_MS);
  }

  async function start() {
    if (starting || rec !== null || waiting !== null) return;
    starting = true;
    startBtn.disabled = true;
    try {
      await openRecording();
    } finally {
      starting = false;
      startBtn.disabled = false;
    }
  }

  async function openRecording() {
    const signal = root.senkaMicrophone?.();
    if (!signal || signal.aborted) return alert('The microphone is off.');
    const sid = root.senkaSessionId ?? null;
    if (sid === null) {
      say('');
      alert('Open the session the meeting should be written in, then start recording.');
      return;
    }
    if (!confirm('Recording a meeting: make sure everyone in it knows and agrees. Start?')) return;
    let src;
    try {
      src = await sources(signal);
      if (signal.aborted) return src.stop();
      signal.addEventListener('abort', src.stop, { once: true });
    } catch (e) {
      if (!signal.aborted) alert(`The microphone is not available: ${e?.message || e}`);
      return;
    }
    let meeting;
    try {
      meeting = await postJson('/api/meeting/start', { sessionId: sid, source: src.system ? 'mic+system' : 'mic' });
    } catch (e) {
      signal.removeEventListener('abort', src.stop);
      src.stop();
      alert(`Recording did not start: ${e.message}`);
      return;
    }
    if (signal.aborted) {
      try {
        await postJson('/api/meeting/finish', { sessionId: sid, id: meeting.id, muted: true });
      } catch (e) {
        alert(`The transcript was not closed: ${e.message}`);
      }
      return;
    }
    rec = {
      signal, id: meeting.id, sid, stream: src.stream, stopSources: src.stop,
      activeMs: 0, resumedAt: Date.now(), paused: false, stopping: false, dropped: false,
      seq: 0, seg: null, segTimer: null, sends: [], audio: Promise.resolve(), audioFailed: false,
    };
    const mine = rec;
    mine.mute = () => {
      if (mine !== rec) return;
      // A finish already in flight can be retrying gaps. Keep its summary, cancel only transcription.
      if (mine.stopping) {
        void postJson('/api/meeting/mute', { sessionId: mine.sid, id: mine.id })
          .catch(e => { if (mine === rec) say('Stopping the transcription was not confirmed: ' + e.message, true); });
      }
      if (!mine.paused) mine.activeMs += Date.now() - mine.resumedAt;
      mine.paused = true;
      clearInterval(mine.tick);
      clearTimeout(mine.segTimer);
      pauseBtn.disabled = true;
      mine.finalAudio = Promise.all([mine.seg, mine.whole].filter(Boolean).map(stopped));
      say('Recording stopped. Press “Finish” to keep what was recorded.');
    };
    signal.addEventListener('abort', mine.mute, { once: true });
    try {
      const whole = new MediaRecorder(src.stream, recorderOptions());
      mine.whole = whole;
      whole.ondataavailable = (ev) => {
        if (ev.data.size === 0 || mine.dropped) return;
        const piece = ev.data;
        mine.audio = mine.audio.then(() =>
          withRetry(() => post(`/api/meeting/audio?${new URLSearchParams({ session: mine.sid, id: mine.id })}`, piece, { 'content-type': 'application/octet-stream' }))
            .catch((e) => {
              mine.audioFailed = true;
              if (rec === mine) say(`a part of the sound was not saved: ${e.message}`, true);
            }),
        );
      };
      whole.start(SLICE_MS);
      startSegment();
    } catch (e) {
      mine.dropped = true;
      for (const recorder of [mine.whole, mine.seg]) {
        if (recorder && recorder.state !== 'inactive') recorder.stop();
      }
      close(mine);
      let problem = `Recording did not start: ${e?.message ?? e}`;
      try {
        await postJson('/api/meeting/finish', { sessionId: mine.sid, id: mine.id });
      } catch (err) {
        problem += `\nThe transcript was not closed: ${err?.message ?? err}`;
      }
      alert(problem);
      return;
    }

    // Said for as long as it lasts: a meeting recorded without the other side is not a silent surprise.
    srcEl.textContent = src.system ? 'Microphone + computer' : `Microphone only — ${src.why || 'the computer\'s sound is not available'}`;
    srcEl.classList.toggle('fo-err', !src.system);
    say('recording…');
    pauseBtn.disabled = false;
    pauseBtn.textContent = 'Pause';
    startBtn.hidden = true;
    bar.hidden = false;
    rec.tick = setInterval(() => {
      const ms = activeMs();
      timeEl.textContent = clock(ms);
      if (ms >= MAX_ACTIVE_MS && rec !== null && !rec.stopping) void finish('the 2 hour limit is reached');
    }, 1000);
  }

  function togglePause() {
    if (rec === null || rec.signal.aborted || rec.stopping) return;
    if (!rec.paused) {
      rec.activeMs += Date.now() - rec.resumedAt;
      rec.paused = true;
      clearTimeout(rec.segTimer);
      rec.seg?.stop();
      rec.whole.pause();
      pauseBtn.textContent = 'Resume';
      say('paused');
    } else {
      rec.paused = false;
      rec.resumedAt = Date.now();
      rec.whole.resume();
      startSegment();
      pauseBtn.textContent = 'Pause';
      say('recording…');
    }
  }

  function close(mine) {
    clearInterval(mine.tick);
    clearTimeout(mine.segTimer);
    mine.signal.removeEventListener('abort', mine.mute);
    mine.signal.removeEventListener('abort', mine.stopSources);
    mine.stopSources();
    if (rec === mine) rec = null;
    bar.hidden = true;
    startBtn.hidden = false;
    timeEl.textContent = '00:00:00';
  }

  async function finish(why = '') {
    if (rec === null || rec.stopping) return;
    const mine = rec;
    if (!mine.paused) mine.activeMs += Date.now() - mine.resumedAt;
    mine.paused = true;
    mine.stopping = true;
    say(why ? `${why} — finishing…` : 'finishing, waiting for the last parts…');
    clearTimeout(mine.segTimer);
    if (mine.seg !== null) await stopped(mine.seg);
    await stopped(mine.whole);
    await mine.finalAudio;
    await mine.audio;
    await Promise.allSettled(mine.sends);
    let done;
    try {
      done = await withRetry(() => postJson('/api/meeting/finish', { sessionId: mine.sid, id: mine.id, muted: mine.signal.aborted }));
    } catch (e) {
      // The audio and what was transcribed stay on the disk either way.
      say(`the transcript is on the disk, but the summary was not started: ${e.message}`, true);
      mine.stopping = false;
      return;
    }
    close(mine);
    if (mine.signal.aborted) done.task += ' The microphone was turned off. The last part of the sound may not be transcribed. Use only what is in the transcript.';
    if (mine.audioFailed) done.task += ' Note: some parts of the sound did not reach the disk, so the audio file may have gaps.';
    handOver(mine.sid, done.task);
  }

  /** Into the composer of the session the recording belongs to -- never another one that happens to be open. */
  function handOver(sid, task) {
    if ((root.senkaSessionId ?? null) === sid) {
      waiting = null;
      submitThroughComposer(form, input, task);
      return;
    }
    waiting = { sid, task };
    startBtn.hidden = true;
    bar.hidden = false;
    timeEl.textContent = '';
    srcEl.textContent = '';
    say('The recording is done. The summary starts when you go back to the session it was recorded in.');
  }
  setInterval(() => {
    if (waiting !== null && (root.senkaSessionId ?? null) === waiting.sid) {
      const w = waiting;
      bar.hidden = true;
      startBtn.hidden = false;
      handOver(w.sid, w.task);
    }
  }, 1000);

  async function discard() {
    if (rec === null) return;
    if (!confirm('Delete this whole recording, audio and transcript? This cannot be undone.')) return;
    const mine = rec;
    mine.dropped = true;
    mine.stopping = true;
    clearTimeout(mine.segTimer);
    if (mine.seg !== null) await stopped(mine.seg);
    await stopped(mine.whole);
    await mine.finalAudio;
    await mine.audio;
    await Promise.allSettled(mine.sends);
    close(mine);
    try {
      await postJson('/api/meeting/discard', { sessionId: mine.sid, id: mine.id });
    } catch (e) {
      alert(`The recording was not deleted: ${e.message}`);
    }
  }

  startBtn.addEventListener('click', () => void start());
  startBtn.hidden = false;
  pauseBtn.addEventListener('click', togglePause);
  el('finish').addEventListener('click', () => void finish());
  el('discard').addEventListener('click', () => void discard());
  window.addEventListener('beforeunload', (ev) => {
    if (rec !== null) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });
}
