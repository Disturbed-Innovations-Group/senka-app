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

// What is said in voice mode, one line per speaker and turn, handed on ONCE -- when the line is closed --
// to be written into the session open on screen (web/app.js senkaVoiceLine; owner, 2026-12-31). Nothing
// is kept here. The owner's line closes when it is heard whole, hers when her turn ends or she is cut
// off, and both when the next turn begins or the talk ends. Who speaks next does NOT close a line: a
// packet of the same line comes late, after the other has begun -- measured 2026-12-30 on two kept
// talks: the owner's sentence stood twice in turn 1, and her answer to it again under turn 2.
export function privateTalks(closed = () => {}) {
  /** One talk, from the microphone opening to its closing; `talk` names its lines. */
  return function open(talk) {
    /** The lines being said, by turn and speaker. */
    const lines = new Map();
    /** What each closed line had arrived as, and how many parts of it were handed on. */
    const given = new Map();
    /** Her last line as it arrived and as it was handed on: a late packet begins with one of them. */
    let herLast = [];
    let live = true;
    function shut(key, interrupted) {
      const line = lines.get(key);
      if (!line) return;
      lines.delete(key);
      const before = given.get(key);
      // More of a line already handed on (she spoke again before the owner did): only the rest is new.
      let text = before && line.raw.startsWith(before.raw) ? line.raw.slice(before.raw.length).trim() : line.raw;
      if (line.role === 'assistant') {
        // shortcut: her whole previous line said again word for word at the start of the next reads as a late packet and is left out.
        const again = herLast.find(p => text.startsWith(p));
        if (again) text = text.slice(again.length).trim();
      }
      const part = (before?.parts ?? 0) + (text === '' ? 0 : 1);
      given.set(key, { raw: line.raw, parts: part });
      if (text === '') return;
      if (line.role === 'assistant') herLast = [line.raw, text];
      try {
        closed({ talk, role: line.role, turn: line.turn, ...(part > 1 ? { part } : {}), text, ...(interrupted && line.role === 'assistant' ? { interrupted: true } : {}) });
      } catch (e) {
        console.warn('voice: could not hand the line on', e);
      }
    }
    /** Every line being said is over; `interrupted` says she was cut off in hers. */
    const finish = (interrupted = false) => { for (const key of [...lines.keys()]) shut(key, interrupted); };
    return {
      write(role, text, turn, complete = false) {
        const raw = String(text ?? '').trim();
        if (!live || raw === '') return;
        // A new turn: the lines of the one before are over, and hers was still being said.
        for (const [key, l] of [...lines]) if (l.turn !== turn) shut(key, true);
        const key = `${turn}:${role}`;
        // A late packet of a line already handed on.
        if (given.get(key)?.raw.startsWith(raw)) return;
        const line = lines.get(key);
        if (line) line.raw = raw;
        else lines.set(key, { role, turn, raw });
        if (role === 'user' && complete) shut(key, false);
      },
      finish,
      close() {
        finish(true);
        live = false;
      },
    };
  };
}

/**
 * From a session's spoken lines, oldest first (its `voice` records). With a topic: the last exchange
 * about it. Without one: the last three exchanges, oldest first.
 */
export function recentLines(rows, query = '') {
  const asked = r => r.role === 'user' && r.text.toLowerCase().includes(query.toLowerCase()) &&
    !/^(jesi li|da li si|o čemu|šta smo|šta sam|šta si|ponovi|what did|did you)\b/iu.test(r.text);
  const picked = [];
  for (let i = rows.length - 1; i >= 0 && picked.length < (query ? 1 : 3); i--) if (asked(rows[i])) picked.unshift(i);
  return picked.flatMap(i => rows.slice(i, i + (rows[i + 1]?.role === 'assistant' ? 2 : 1))).map(r => ({ ...r }));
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

// Match the whole reply: a new request like "pošalji mi link" cannot approve an older task.
const LEAD = String.raw`(?:(?:da|ok|okej|okay|yes|može|moze|hajde|ajde|dobro|super|tako\s+je|važi|vazi)[\s,.!]*)*`;
// A proposed TASK is confirmed by these six verbs and no other word (owner, 2026-12-30): "da", "može",
// "važi" and "kreni" agree with what was said, they do not order it.
const VERB = String.raw`(?:otvori|napravi|unesi|pokreni|dodaj|pošalji|posalji)`;
const TAIL = String.raw`(?:[\s,]+(?:to|ga|je|sad|sada|odmah|now|please|molim))*`;
const GO_RE = new RegExp(`^\\s*${LEAD}${VERB}${TAIL}[\\s.!]*$`, 'iu');
// A STOP proposal keeps its own words: the verbs that mean stopping ("da,
// zaustavi je") and the older go words -- and only a stop proposal: "zaustavi"
// said over a pending TASK is not an order to send it. "stop" alone stays a stop word below; "stop it" confirms a stop.
const STOP_VERB = String.raw`(?:zaustavi|ugasi|prekini|(?:stop|end)\s+it|pošalji|posalji|šalji|salji|kreni|uradi|izvrši|izvrsi|send(?:\s+it)?|go(?:\s+ahead)?|do\s+it)`;
const GO_STOP_RE = new RegExp(`^\\s*${LEAD}${STOP_VERB}${TAIL}[\\s.!]*$`, 'iu');
/** Words that take an order back: said after "pošalji", the approval is gone. */
const STOP_RE = /(^|[^\p{L}])(stani|stoj|čekaj|cekaj|nemoj|nemojte|ne|otkaži|otkazi|stop|wait|cancel|don'?t)(?![\p{L}])/iu;

/** `kind` is the pending proposal's: 'task' (the default) or 'stop'. */
export function isGoWord(text, kind = 'task') {
  return (kind === 'stop' ? GO_STOP_RE : GO_RE).test(text);
}

function fold(value) {
  return String(value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

/**
 * "Otvori sesiju sa tim": the owner orders a new session about what was just discussed, so the task is
 * the voice's own summary and cannot be made of the owner's words (owner, 2026-12-30: it opens at once).
 * The whole utterance must be that order: a question, a refusal, a quote or another topic is not one.
 */
const OPEN_IT_RE = new RegExp(`^${LEAD}(?:otvori|napravi|pokreni) (?:mi )?(?:novu )?sesiju (?:sa|s|za|o|od) (?:tim|time|to|tome|toga|ovim|ovime|ovo|ovome|ovoga)(?: sad| sada| odmah| molim te)?$`, 'u');
export function isOpenWithIt(text) {
  const said = fold(text).replace(/[.!]+$/, '');
  return !isStopWord(said) && OPEN_IT_RE.test(said);
}

/** The one word that approves the single request waiting in the panel -- alone, whole, nothing around it (owner, 2026-12-30). */
export function isApproveWord(text) {
  return /^\s*odobri[\s.!]*$/iu.test(String(text ?? ''));
}

// A choice authorizes only the task already paired with that label.
export function selectedTask(text, proposal) {
  const reply = fold(text).replace(/[.!]+$/, '').trim();
  if (!reply || isStopWord(reply) || reply.includes('?')) return null;
  if (!proposal.choices) return isGoWord(text) || (proposal.session === 'new' && isOpenWithIt(text)) ? proposal.task : null;
  if (proposal.choices.length === 1 && isGoWord(text)) return proposal.choices[0].task;
  const choice = reply.replace(/^(?:moze|biram|uzmi|salji|posalji|h?ajde)[ ,]+/, '');
  if (/^(?:ok|okej|da|moze|vazi|mozda|ili)$/.test(choice)) return null;
  const ordinal = ['prv', 'drug', 'trec', 'cetvrt', 'pet'].findIndex(stem =>
    new RegExp('^' + stem + '[aiou](?: varijantu| varijanta| opciju| opcija)?$').test(choice));
  const matches = proposal.choices.filter(({ label }, i) => fold(label) === choice || i === ordinal);
  return matches.length === 1 ? matches[0].task : null;
}

/** `kind` as in isGoWord: "stop it" said over a stop proposal carries it out, it does not take it back. */
export function isStopWord(text, kind = 'task') {
  return STOP_RE.test(String(text ?? '')) && !(kind === 'stop' && isGoWord(text, 'stop'));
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
  if (pending.choices && !pending.selected) return { ok: false, why: 'Ask only which option the owner wants. A clear choice is authorization.' };
  if (!approved) {
    return pending.kind === 'stop'
      ? { ok: false, why: 'refused: the owner has not said to stop it since you proposed it. Ask whether to stop it ("Da je zaustavim?") and wait for "zaustavi", "ugasi", "prekini", "uradi" or "stop it".' }
      : { ok: false, why: 'refused: the owner has not said to send it since you proposed it. Only "otvori", "napravi", "unesi", "pokreni", "dodaj" or "pošalji", said as the owner\'s first reply to the proposal, sends it. Say that nothing was sent yet and ask once ("Da otvorim?"); if the task changed, propose it again.' };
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
