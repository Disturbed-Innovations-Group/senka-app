/**
 * Voice mode's decisions, with no DOM, no microphone and no network -- the
 * same split as vad.js, so a test can drive them from a script.
 *
 * voice.js owns the side effects (recording, playback, the strip on screen);
 * this file owns the two questions whose wrong answers are silent:
 *
 *   - what happens after one listen ends (send it, listen again, or stop and
 *     say why), and
 *   - what text the browser's own voice is given when no server voice exists.
 */

/** @typedef {'idle'|'listening'|'thinking'|'speaking'|'error'} VoiceState */

/**
 * How many listens in a row may come back unusable (transcription failed or
 * heard words but transcribed to nothing) before voice mode stops retrying and
 * stays on screen saying so. Silence is NOT counted: someone who has not
 * spoken yet is not failing, they are thinking.
 */
export const MAX_FAILURES = 3;

export function briefAnswer(job) {
  const clean = value => speakableText(String(value).replace(/<!--[\s\S]*?-->/g, '')).replace(/https?:\/\/\S+/g, '').trim();
  const report = clean(job.report);
  const line = report.match(/(?:Šta sam promenila|Kako se rešava|What changed):\s*([^\n]+)/i)?.[1] ?? report.split('\n')[0];
  return clean(job.task).slice(0, 85) + '. ' + line.slice(0, 230);
}

// No serialization. A call owns a handle, never a lookup that a late packet could reopen.
// `changed(id, epoch, rows)` is told after every change, so the panel can keep the talk in its
// session on this computer (owner, 2026-12-23: after a restart she could not repeat the talk);
// rows null means the talk was removed.
export function privateTalks(changed = () => {}) {
  const sessions = new Map();
  const tell = (id, s) => {
    try { changed(id, s?.epoch, s ? s.rows.map(r => ({ ...r })) : null); } catch (e) { console.warn('voice: could not keep the talk', e); }
  };
  function forget(id, stored = true) {
    const s = sessions.get(id);
    if (s) {
      s.rows.length = 0;
      sessions.delete(id);
    }
    if (stored) tell(id, null);
  }
  /** Put back a talk kept from an earlier run, unless this run already holds one or the session was closed since. */
  function restore(id, epoch, saved) {
    if (sessions.has(id) || !saved || !Array.isArray(saved.rows) || (saved.epoch ?? null) !== (epoch ?? null)) return false;
    const rows = saved.rows.filter(r => r && (r.role === 'user' || r.role === 'assistant') && typeof r.text === 'string' && r.text.trim() !== '')
      .map(r => ({ role: r.role, turn: Number(r.turn) || 0, at: Number(r.at) || 0, text: r.text, interrupted: r.interrupted === true }));
    if (!rows.length) return false;
    sessions.set(id, { rows, epoch });
    return true;
  }
  function open(id, epoch) {
    const old = sessions.get(id);
    if (old && old.epoch !== epoch) forget(id);
    const s = sessions.get(id) ?? { rows: [], epoch };
    sessions.set(id, s);
    const key = {};
    s.active = key;
    let last = null;
    function finish(interrupted = false) {
      if (last && s.active === key) {
        last.interrupted = interrupted;
        tell(id, s);
      }
      last = null;
    }
    return {
      write(role, text, turn, complete = false) {
        if (s.active !== key || sessions.get(id) !== s || !text.trim()) return;
        if (last?.role !== role || last.turn !== turn) {
          finish(last?.role === 'assistant');
          last = { role, turn, at: Date.now(), text, interrupted: !complete };
          s.rows.push(last);
        } else {
          last.text = text;
          last.interrupted = !complete;
        }
        tell(id, s);
      },
      finish,
      close() {
        last = null;
        if (s.active === key) s.active = null;
      },
    };
  }
  function reconcile(rows) {
    const ended = [];
    for (const [id, s] of sessions) {
      const row = rows.find(r => r.id === id);
      if (!row || row.done || s.epoch !== row.lastClosed) {
        forget(id, row !== undefined); // a row missing from a short list is not a session that ended
        ended.push(id);
      }
    }
    return ended;
  }
  /** With a topic: the last exchange about it. Without one: the last three exchanges, oldest first. */
  function recent(id, query = '') {
    const rows = sessions.get(id)?.rows ?? [];
    const asked = r => r.role === 'user' && r.text.toLowerCase().includes(query.toLowerCase()) &&
      !/^(jesi li|da li si|o čemu|šta smo|šta sam|šta si|ponovi|what did|did you)\b/iu.test(r.text);
    const picked = [];
    for (let i = rows.length - 1; i >= 0 && picked.length < (query ? 1 : 3); i--) if (asked(rows[i])) picked.unshift(i);
    return picked.flatMap(i => rows.slice(i, i + (rows[i + 1]?.role === 'assistant' ? 2 : 1))).map(r => ({ ...r }));
  }
  return { open, restore, recent, reconcile, forget, has: id => sessions.has(id), clear: () => [...sessions.keys()].forEach(id => forget(id)) };
}


/**
 * Decide what one finished listen leads to.
 *
 * `result` is what voice.js measured:
 *   heardSpeech  whether the VAD ever crossed the speech threshold
 *   transcript   text from /api/transcribe, or null if it was not called
 *   error        a message when /api/transcribe failed, else null
 *
 * Returns { action, failures, note }:
 *   action 'submit'   send `transcript` as the next message
 *          'relisten' open the microphone again
 *          'give-up'  stop listening; stay on screen in the error state
 */
export function afterListen(result, failures) {
  if (!result.heardSpeech) {
    // Nobody spoke for the whole window. Keep listening, as a phone call would;
    // the counter is untouched because nothing went wrong.
    return { action: 'relisten', failures, note: '' };
  }
  const text = typeof result.transcript === 'string' ? result.transcript.trim() : '';
  if (result.error == null && text !== '') {
    return { action: 'submit', failures: 0, note: '' };
  }
  const next = failures + 1;
  const why = result.error != null ? `Could not transcribe (${result.error})` : "Didn't catch that";
  if (next >= MAX_FAILURES) {
    return { action: 'give-up', failures: next, note: `${why}. Tap the circle to try again.` };
  }
  return { action: 'relisten', failures: next, note: `${why} — listening again` };
}

/**
 * The owner's order to send (owner, 2026-10-14: "mora da ima lanac komande").
 * Explicit verbs only. "Da" or "tako je" confirms that Senka understood; it
 * is not the order -- the owner's own example was "da, pošalji", where the
 * verb is the order.
 */
//
// The WHOLE utterance must be the order -- a short phrase that is nothing but
// it ("pošalji", "da, pošalji", "ok kreni", "uradi to sad", "send it").
// A request that merely contains a go verb ("uradi backup baze", "pošalji mi
// link", "I don't know how to do it") is a request, not an order: matching
// verbs anywhere let the very words that caused a proposal approve it
// (silent-failure-hunter 2026-10-14).
const LEAD = String.raw`(?:(?:da|ok|okej|okay|yes|može|moze|hajde|ajde|dobro|super|tako\s+je|važi|vazi)[\s,.!]*)*`;
const VERB = String.raw`(?:pošalji|posalji|šalji|salji|kreni|uradi|izvrši|izvrsi|send(?:\s+it)?|go(?:\s+ahead)?|do\s+it)`;
const TAIL = String.raw`(?:[\s,]+(?:to|ga|je|sad|sada|odmah|now|please|molim))*`;
const GO_RE = new RegExp(`^\\s*${LEAD}${VERB}${TAIL}[\\s.!]*$`, 'iu');
// A STOP proposal is also confirmed by the verbs that mean stopping ("da,
// zaustavi je") -- and only a stop proposal: "zaustavi" said over a pending
// TASK is not an order to send it. "stop" itself stays a stop word below.
const STOP_VERB = String.raw`(?:zaustavi|ugasi|prekini)`;
const GO_STOP_RE = new RegExp(`^\\s*${LEAD}(?:${VERB}|${STOP_VERB})${TAIL}[\\s.!]*$`, 'iu');
/** Words that take an order back: said after "pošalji", the approval is gone. */
const STOP_RE = /(^|[^\p{L}])(stani|stoj|čekaj|cekaj|nemoj|nemojte|ne|otkaži|otkazi|stop|wait|cancel|don'?t)(?![\p{L}])/iu;

/** `kind` is the pending proposal's: 'task' (the default) or 'stop'. */
export function isGoWord(text, kind = 'task') {
  return (kind === 'stop' ? GO_STOP_RE : GO_RE).test(String(text ?? ''));
}

export function isStopWord(text) {
  return STOP_RE.test(String(text ?? ''));
}

/**
 * Whether send_to_senka may act. The voice model only asks; this answers,
 * from what the owner actually said (or tapped) after the latest proposal.
 * `pending` is the proposal ({ kind: 'task', task, session } or
 * { kind: 'stop', session }) or null.
 */
export function gateSend({ pending, approved }) {
  if (pending === null || (pending.kind !== 'stop' && String(pending.task ?? '').trim() === '')) {
    return { ok: false, why: 'failed: nothing is proposed. Discuss the problem, say the task back, call propose_task, and wait for the owner to say to send it.' };
  }
  if (!approved) {
    return pending.kind === 'stop'
      ? { ok: false, why: 'refused: the owner has not said to stop it since you proposed it. Ask whether to stop it ("Da je zaustavim?") and wait for "zaustavi", "ugasi", "prekini" or "uradi".' }
      : { ok: false, why: 'refused: the owner has not said to send it since you proposed it. Ask whether to send it ("Da pošaljem?") and wait for "pošalji", "kreni" or "uradi".' };
  }
  return { ok: true, why: '' };
}

/**
 * Whether a task the voice calls the owner's plain order (propose_task with
 * `direct`) is made of the owner's own words: at least half of its longer words
 * were said in `said`, the owner's last utterances as the panel heard them.
 * A task that came from somewhere else -- a page, a note, a report the voice
 * read -- does not pass, and waits for the owner's word like any proposal.
 */
export function isOwnersOrder(task, said) {
  const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const heard = fold(said);
  if (isStopWord(heard) || /^(?:jesi li|da li|sta je|gde je|did you|have you)\b/.test(heard.trim()) || /\?\s*$/.test(heard) || /\b(mozda|eventualno|ako|maybe|perhaps)\b/.test(heard)) return false;
  // shortcut: a word counts by its first five letters ("istrazi" / "istrazivanje"); upgrade if real orders are refused.
  const words = fold(task).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 3);
  return words.length > 0 && words.filter((w) => heard.includes(w.slice(0, 5))).length * 2 >= words.length;
}

/**
 * Where an approved proposal goes. The open conversation is driven through
 * the composer, so the panel shows the message as if typed; every other
 * target is ONE call to Senka's own MCP server (src/mcp-server.ts) -- the
 * same tools any client gets, so the voice carries no orchestration of its
 * own and there is one source of truth about what a send or a stop does.
 */
export function planAction(pending, currentId = null) {
  if (pending.kind === 'stop') return { via: 'mcp', name: 'senka_stop', args: { session: pending.session } };
  const target = pending.session ?? 'current';
  if (target === 'current' || target === currentId) return { via: 'composer', task: pending.task };
  if (target === 'new') {
    return { via: 'mcp', name: 'senka_start', args: { prompt: pending.task, ...(pending.repo ? { repo: pending.repo } : {}) } };
  }
  return { via: 'mcp', name: 'senka_send', args: { session: target, text: pending.task } };
}

function oneLine(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

/** The sessions for the voice: one line each, title first, the id last (it passes ids to tools and never says them). */
export function listText(rows, currentId = null) {
  if (rows.length === 0) return 'There are no sessions.';
  const line = (r) => {
    const folder = String(r.workDir ?? '').split(/[\\/]/).filter((s) => s !== '').pop() ?? '';
    const open = r.id === currentId ? ' (open on screen)' : '';
    return `- "${oneLine(r.title) || r.id}"${open}: ${r.state ?? 'unknown'}${folder ? `, folder ${folder}` : ''}, id ${r.id}`;
  };
  return `${rows.length} sessions, newest first:\n${rows.map(line).join('\n')}`;
}

/**
 * One session for the voice, from senka_status's answer: the title to say,
 * the state, and whichever of report / question / approval / failure the
 * daemon put there -- stripped of markdown and capped, since the voice can
 * only read it aloud.
 */
export function statusText(out, isCurrent = false) {
  const title = oneLine(out.title) || String(out.session ?? 'the session');
  const lines = [`The session "${title}"${isCurrent ? ' (open on screen)' : ''} is ${out.state ?? 'unknown'}.`];
  if (out.state === 'running' && Array.isArray(out.log) && out.log.length > 0) lines.push(`Its last steps: ${out.log.slice(-3).map(oneLine).join(' | ')}`);
  if (oneLine(out.question) !== '') lines.push(`It asks the owner: ${speakableText(out.question, 1200)}`);
  if (out.pendingApproval && oneLine(out.pendingApproval.summary) !== '') {
    lines.push(`It waits for the owner's approval in the panel: ${speakableText(out.pendingApproval.summary, 600)}`);
  }
  if (oneLine(out.failure) !== '') lines.push(`It failed: ${speakableText(out.failure, 1200)}`);
  if (oneLine(out.finalAnswer) !== '') lines.push(`Its last report: ${speakableText(out.finalAnswer, 1500)}`);
  return lines.join(' ');
}

/**
 * How open the figure's mouth is (figure.js: 0 closed, 1 half, 2 open) for
 * the loudness of the last ~50 ms of speech, as RMS of samples in -1..1.
 */
export function mouthFor(rms) {
  if (!(rms >= 0.03)) return 0; // NaN and silence alike
  return rms < 0.09 ? 1 : 2;
}

/** The words on the strip for each state; `detail` is appended where it says something. */
export function stateLabel(state) {
  switch (state) {
    case 'listening': return 'Listening…';
    case 'thinking': return 'Thinking…';
    case 'speaking': return 'Speaking — tap to interrupt';
    case 'error': return 'Voice mode paused';
    default: return 'Voice mode';
  }
}

/**
 * The browser-voice copy of src/tts.ts stripForSpeech + capForSpeech.
 *
 * The server path already strips and caps before synthesis; the browser
 * fallback spoke the raw report, so a key-less setup read out `**`, `#` and
 * whole diffs. Kept in step by src/voice-flow.test.ts, which runs both on the
 * same input -- two copies that drift would make the two voices say different
 * things about the same answer.
 */
export function speakableText(text, max = 1500) {
  let out = String(text);
  out = out.replace(/```[\s\S]*?```/g, () => ' code block omitted. ');
  out = out.replace(/```[\s\S]*$/g, () => ' code block omitted. ');
  out = out.replace(/`([^`]+)`/g, '$1');
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => (alt ? String(alt) : 'image'));
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  out = out.replace(/^#{1,6}\s+/gm, '');
  out = out.replace(/^\s{0,3}>\s?/gm, '');
  out = out.replace(/^\s*[-*+]\s+/gm, '');
  out = out.replace(/^\s*\d+[.)]\s+/gm, '');
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1');
  out = out.replace(/\*([^*]+)\*/g, '$1');
  out = out.replace(/__([^_]+)__/g, '$1');
  out = out.replace(/_([^_]+)_/g, '$1');
  out = out.replace(/~~([^~]+)~~/g, '$1');
  out = out.replace(/^\s*[-*_]{3,}\s*$/gm, '');
  out = out.replace(/\|/g, ' ');
  out = out.replace(/\n{3,}/g, '\n\n');
  out = out.trim();

  if (out.length <= max) return out;
  const slice = out.slice(0, max);
  const lastBreak = Math.max(slice.lastIndexOf('. '), slice.lastIndexOf('\n'), slice.lastIndexOf(' '));
  const cut = lastBreak > max * 0.5 ? slice.slice(0, lastBreak + 1) : slice;
  return `${cut.trim()} ... the rest is on screen.`;
}
