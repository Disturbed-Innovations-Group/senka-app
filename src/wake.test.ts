/**
 * Wake word and chain of command (owner, 2026-10-14).
 *
 * Wake word: "Senka" said aloud starts voice mode; nothing leaves the page
 * until then (web/wake.js, web/wake-worker.js). The name check is pinned
 * against the transcripts the local Whisper actually produced when measured
 * in Chrome on 2026-10-14 (7 spoken clips, 7/7) -- the regression the
 * supervisor asked for -- plus the level gate that decides which utterances
 * are checked at all.
 *
 * Chain of command: talking about a problem is not an order. The voice may
 * only PROPOSE a task; sending needs the owner's explicit word after the
 * proposal ("pošalji", "kreni", "uradi", "send it") or a tap on Send, and
 * that rule lives in code (voice-flow.js gateSend, voice.js sendApproved),
 * not only in the model's instructions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LIVE_TOOLS, systemText } from './live-voice.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = join(HERE, '..', 'web');
// Dynamic, for the reason vad.test.ts gives: web/*.js is outside tsc's graph.
const wake = await import(pathToFileURL(join(WEB, 'wake.js')).href);
const flow = await import(pathToFileURL(join(WEB, 'voice-flow.js')).href);

test('the name is found in what Whisper wrote for the clips that had it, and only those', () => {
  // Measured 2026-10-14, Chrome, Whisper-tiny fp32, Serbian, 6 tokens.
  const heard: Array<[string, boolean]> = [
    ['Senka!', true], // "Senka."
    ['Senka, taradi.', true], // "Senka, šta radiš?"
    ['Hej senka! Pokren', true], // "Hej Senka, pokreni testove."
    ['Sankaje o tilak', false], // "Sanka je otišla kući."
    ['Danas je leb dan', false], // "Danas je lep dan za šetnju."
    ['Minka je nastolo.', false], // "Šminka je na stolu."
    ['Pokreni bilet i', false], // "Pokreni build i javi mi."
  ];
  for (const [text, expected] of heard) assert.equal(wake.isWakeWord(text), expected, text);
  // Other spellings Whisper produces for the same name, and the vocative.
  for (const t of ['Šenka?', 'СЕНКА', 'Senko, reci']) assert.equal(wake.isWakeWord(t), true, t);
  // "senka" is also "shadow": its other forms are ordinary 3D talk, not a call.
  for (const t of ['dodaj senke', 'bez senki', 'pomeri senku', 'Senkovic je tu', 'Sanka', 'sensor', '']) {
    assert.equal(wake.isWakeWord(t), false, t);
  }
});

test('the level gate checks short utterances and drops clicks and long talk', () => {
  const S = wake.SEGMENT;
  const run = (speechMs: number) => {
    const seg = wake.createSegmenter();
    const out: string[] = [];
    let t = 0;
    const step = 20;
    for (; t < 200; t += step) out.push(seg.feed(0.001, t) ?? '');
    for (let s = 0; s < speechMs; s += step, t += step) out.push(seg.feed(0.05, t) ?? '');
    for (let s = 0; s < S.endSilenceMs + 100; s += step, t += step) out.push(seg.feed(0.001, t) ?? '');
    return out.filter((v) => v !== '');
  };
  assert.deepEqual(run(700), ['start', 'end'], 'a spoken name is checked');
  assert.deepEqual(run(100), ['start', 'drop'], 'a click is not');
  assert.deepEqual(run(S.maxMs + 1000), ['start', 'head', 'drop'], 'a long sentence is checked once, at its head');
  assert.equal(run(S.stuckMs + 500).filter((v) => v === 'drop').length >= 1, true, 'steady noise does not hold the gate shut');
});

test('the level gate does not end an utterance on a dip inside the hysteresis band', () => {
  const seg = wake.createSegmenter();
  let t = 0;
  assert.equal(seg.feed(0.05, (t += 20)), 'start');
  // Between silence (0.012) and speech (0.02) for a long time: neither ends nor restarts.
  for (let i = 0; i < 100; i++) assert.ok(!['start', 'end', 'drop'].includes(seg.feed(0.015, (t += 20)) ?? ''));
  assert.equal(seg.speaking, true);
});

test('only a bare order sends; agreeing, or a request that contains a go verb, does not', () => {
  for (const t of ['Da, pošalji.', 'Pošalji', 'ok, kreni', 'uradi to', 'Uradi to sad!', 'Izvrši.', 'send it', 'OK go ahead', 'šalji', 'Dobro, pošalji odmah.']) {
    assert.equal(flow.isGoWord(t), true, t);
  }
  for (const t of [
    'da',
    'Tako je.',
    'Da, dobro si razumela',
    'ne šalji',
    'nemoj da pošalji',
    "don't send it",
    'Da li da pošaljem?',
    'imam čašu na stolu',
    // Requests that contain a go verb are requests, not the order
    // (silent-failure-hunter 2026-10-14: these approved the task they asked for).
    'Uradi backup baze',
    'pošalji mi link',
    'kreni od početka da objasnim',
    "I don't know how to do it",
    'Ne to, nego napravi backup i pošalji',
    'pošalji... čekaj, nemoj',
  ]) {
    assert.equal(flow.isGoWord(t), false, t);
  }
});

test('stop words take an order back', () => {
  for (const t of ['čekaj', 'Stani!', 'nemoj', 'ne to', 'wait', 'cancel that', 'pošalji... čekaj, nemoj']) {
    assert.equal(flow.isStopWord(t), true, t);
  }
  for (const t of ['pošalji', 'da, kreni', 'imam čašu']) assert.equal(flow.isStopWord(t), false, t);
});

test('the gate refuses with nothing proposed and before the order, and says what to do', () => {
  const none = flow.gateSend({ pending: null, approved: true });
  assert.equal(none.ok, false);
  assert.match(none.why, /propose_task/);
  const task = { kind: 'task', task: 'pomeri sto 20 cm desno', session: 'current' };
  const early = flow.gateSend({ pending: task, approved: false });
  assert.equal(early.ok, false);
  assert.match(early.why, /has not said to send it/);
  assert.deepEqual(flow.gateSend({ pending: task, approved: true }), { ok: true, why: '' });
  assert.equal(flow.gateSend({ pending: { kind: 'task', task: '  ', session: 'current' }, approved: true }).ok, false, 'an empty task is nothing proposed');
});

test('the voice is told to discuss first and given a propose tool and an argument-less send', () => {
  const t = systemText('');
  assert.match(t, /Talking about a problem is NOT an order/);
  assert.match(t, /say the task back/);
  assert.match(t, /A plain "da" or "tako je" confirms your understanding; it is not the order to send/);
  assert.doesNotMatch(t, /Do not ask for confirmation first/, 'the old send-at-once rule is gone');
  assert.match(t, /\[WAKE\]/);
  const decl = LIVE_TOOLS[0].functionDeclarations;
  const send = decl.find((d) => d.name === 'send_to_senka');
  assert.ok(send);
  assert.deepEqual(Object.keys(send.parameters.properties), [], 'send carries no task: it can only send what was proposed');
  assert.ok(decl.find((d) => d.name === 'propose_task'));
  assert.ok(decl.find((d) => d.name === 'propose_stop'), 'a stop is proposed, never done directly');
  assert.match(t, /only "zaustavi", "ugasi", "prekini" or "uradi" lets send_to_senka stop it/);
});

test('the panel wires the gate and the wake word as described', async () => {
  const voice = await readFile(join(WEB, 'voice.js'), 'utf8');
  const live = await readFile(join(WEB, 'voice-live.js'), 'utf8');
  const daemon = await readFile(join(HERE, 'daemon.ts'), 'utf8');
  // The voice's send goes through the gate, never straight to the composer.
  assert.match(voice, /send: \(\) =>\s*\n?\s*seq === liveSeq && active \? sendApproved\(\)/);
  assert.match(voice, /const gate = gateSend\(\{ pending: pendingTask, approved \}\);\s*\n\s*if \(!gate\.ok\) return gate\.why;/);
  // An order counts only in an utterance that began after Senka spoke about
  // the proposal, it must BE the order, and a stop word takes it back.
  assert.match(voice, /if \(isStopWord\(t\)\) approved = false;\s*[\s\S]{0,200}?else if \(voiceSpokeTurn !== null && ownerTurn > voiceSpokeTurn\) approved = isGoWord\(t, pendingTask\.kind\);/);
  assert.match(voice, /if \(pendingTask !== null && voiceSpokeTurn === null\) voiceSpokeTurn = ownerTurn;/);
  assert.match(live, /if \(heard === ''\) ownerTurn\+\+;/);
  assert.match(live, /fc\.name === 'propose_task'/);
  // A new live session forgets any earlier proposal and approval.
  assert.match(voice, /async function startLive\(\) \{[\s\S]{0,300}?clearPending\(\);/);
  // One microphone at a time, and back to waiting for the name afterwards.
  assert.match(voice, /function start\(byName = false\) \{[\s\S]{0,200}?wake\?\.disarm\(\);/);
  assert.match(voice, /if \(wakeOn\) \{\s*wakeFailed = false;\s*void armWake\(\);/);
  // Every ending of a wake call waits for the name again; a failure is said beside the icon.
  assert.match(voice, /if \(fromWake && wakeOn\) \{\s*end\(\);[\s\S]{0,200}?Razgovor je prekinut/);
  // Both new files are served.
  assert.match(daemon, /'\/wake\.js':/);
  assert.match(daemon, /'\/wake-worker\.js':/);
  // Off by default, owner only (supervisor, CP1 open): a stored '1' is the
  // only way on, and the toggle shows only where the daemon says live voice
  // is open to this caller.
  assert.match(voice, /return localStorage\.getItem\(key\) === '1';/);
  assert.match(voice, /let wakeOn = getStored\(WAKE_KEY\);/);
  assert.match(voice, /wakeBtn\.hidden = voiceBtn\.hidden \|\| !liveAllowed;/);
  assert.match(voice, /liveAllowed = status\?\.liveVoice\?\.available === true;/);
  assert.match(voice, /if \(hushed \|\| !wakeOn \|\| active \|\| !liveAllowed\) return;/);
  // The owner, with what the chosen voice runs on: Codex for the ChatGPT one, a Gemini key for Google's.
  assert.match(daemon, /liveVoice: \(\(engine\) => \(\{ engine, available: isOwner\(actor, this\.people\) && \(engine === 'chatgpt' \? codexCommand\(\) !== null : liveKey\(\) !== null\) \}\)\)\(liveVoiceProvider\(\)\),/);
  // Nothing in the listener itself can send audio anywhere.
  const wakeSrc = await readFile(join(WEB, 'wake.js'), 'utf8');
  assert.doesNotMatch(wakeSrc, /\bfetch\(|WebSocket|XMLHttpRequest|sendBeacon|EventSource/);
  // Full-precision model only: the quantized ones misheard the name when measured.
  const worker = await readFile(join(WEB, 'wake-worker.js'), 'utf8');
  assert.match(worker, /dtype: 'fp32'/);
  assert.match(worker, /@huggingface\/transformers@4\.3\.0/);
});
