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
import { runInNewContext } from 'node:vm';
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
  for (const t of ['dodaj senke', 'bez senki', 'pomeri senku', 'Senkovic je tu', 'Sanka', 'Sanko', 'Sinka', 'sensor', '']) {
    assert.equal(wake.isWakeWord(t), false, t);
  }
});

test('a phonetic check separates the fast greeting from similar spoken words', () => {
  const calls = ['s e n k a', 'f e ð i s e n k a', 'f i ɾ s ɛ n k ɐ', 'f uei5 s iɛ5 n k a', 'x ɪ l s ɛ n k a', 'h ɛ j s e ŋ k o'];
  for (const phones of calls) assert.equal(wake.isWakePronunciation(phones), true, phones);
  const otherSpeech = [
    's a n k a',
    'f yː s a n ɡ a',
    'x uei5 s i5 n k ɑ5',
    'd o d a s e n k ɐ',
    'd a n a s i s i n a n a z iː d o',
    'j a s ɛ n k a',
  ];
  for (const phones of otherSpeech) assert.equal(wake.isWakePronunciation(phones), false, phones);
});

test('the speech worker verifies a merged greeting without retesting long clips or exact matches', async () => {
  const source = await readFile(join(WEB, 'wake-worker.js'), 'utf8');
  const tokens = ['<pad>', 'f', 'i', 'ɾ', 's', 'ɛ', 'n', 'k', 'ɐ'];
  const frames = [0, 1, 1, 0, 2, 3, 4, 5, 6, 6, 0, 7, 8, 0];
  const scores = Float32Array.from(frames.flatMap(best => tokens.map((_, id) => Number(id === best))));
  const messages: { text?: string; phones?: string; armSeq?: number }[] = [];
  const worker = {
    onmessage: undefined as ((event: { data: object }) => Promise<void>) | undefined,
    postMessage: (message: typeof messages[number]) => { messages.push(message); },
  };
  let transcript = 'Husinka!';
  let phoneRuns = 0;
  let transcriptions = 0;
  const context = {
    self: worker, navigator: { gpu: {} }, console, performance, IN_RATE: 16_000,
    isWakeWord: wake.isWakeWord, isWakePronunciation: wake.isWakePronunciation,
    fetch: async () => ({ ok: true, json: async () => Object.fromEntries(tokens.map((token, id) => [token, id])) }),
    pipeline: async () => async () => {
      transcriptions++;
      return { text: transcript };
    },
    AutoFeatureExtractor: { from_pretrained: async () => (pcm: Float32Array) => pcm },
    AutoModelForCTC: { from_pretrained: async () => Object.assign(
      () => {
        phoneRuns++;
        return { logits: { dims: [1, frames.length, tokens.length], data: scores } };
      },
      { config: { pad_token_id: 0 } },
    ) },
  };
  const workerCode = source.replace(/^import .*;$/gm, '');
  runInNewContext(workerCode, context);
  assert.ok(worker.onmessage);
  await worker.onmessage({ data: { type: 'load' } });
  await worker.onmessage({ data: { type: 'audio', armSeq: 7, pcm: new Float32Array(20_000) } });
  const fast = messages.at(-1);
  assert.equal(fast?.armSeq, 7);
  assert.equal(fast?.text, 'Husinka!');
  assert.equal(fast?.phones, 'f i ɾ s ɛ n k ɐ');
  assert.equal(wake.isWakePronunciation(fast?.phones), true);

  await worker.onmessage({ data: { type: 'audio', armSeq: 7, pcm: new Float32Array(40_000) } });
  transcript = 'Senka!';
  await worker.onmessage({ data: { type: 'audio', armSeq: 7, pcm: new Float32Array(20_000) } });
  assert.equal(phoneRuns, 1);

  runInNewContext(workerCode, { ...context, navigator: {} });
  await worker.onmessage({ data: { type: 'load' } });
  await worker.onmessage({ data: { type: 'audio', armSeq: 8, pcm: new Float32Array(20_000) } });
  assert.equal(phoneRuns, 2);
  assert.equal(transcriptions, 3, 'the CPU path skips Whisper when phonemes confirm the call');
  assert.equal(wake.isWakePronunciation(messages.at(-1)?.phones), true);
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

test('the microphone segments by samples and keeps the latest call while busy', async t => {
  const audio: { armSeq: number; pcm: Float32Array }[] = [];
  let worklet: { onmessage?: (e: { data: Float32Array }) => void } = {};
  let reply: (message: object) => void = () => assert.fail('missing recognizer');
  const stats: { runs: number; wakes: number }[] = [];
  let wakes = 0;
  let stops = 0;
  let permissionRequests = 0;
  const track = { stop: () => { stops++; } };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  const globals = {
    navigator: { mediaDevices: { getUserMedia: async () => { permissionRequests++; return stream; } } },
    AudioContext: class {
      state = 'running';
      sampleRate = 16_000;
      audioWorklet = { addModule: async () => {} };
      async resume() {}
      async close() {}
      createMediaStreamSource() { return { connect() {} }; }
    },
    AudioWorkletNode: class {
      port = worklet = {};
      connect() {}
    },
    Worker: class {
      onmessage?: (ev: { data: object }) => void;
      constructor() { reply = data => this.onmessage?.({ data }); }
      postMessage(message: { type: string; armSeq: number; pcm: Float32Array }) {
        if (message.type === 'audio') audio.push(message);
      }
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : Reflect.deleteProperty(globalThis, key));
  }
  const listener = wake.createWake({ wake: () => { wakes++; }, status() {}, stats: (s: typeof stats[number]) => stats.push(s) });
  t.after(() => listener.disarm());
  await Promise.all([listener.arm(), listener.arm()]);
  reply({ type: 'ready', device: 'test' });
  const utterance = (level: number) => {
    // The main thread receives queued blocks in a burst, as after a busy frame.
    for (const [count, rms] of [[15, 0], [20, level], [30, 0]] as const) {
      for (let i = 0; i < count; i++) worklet.onmessage?.({ data: new Float32Array(320).fill(rms) });
    }
  };
  utterance(0.05);
  assert.equal(audio.length, 1, '400 ms of continuous audio reaches the recognizer even if callback timestamps coincide');
  assert.equal(permissionRequests, 1);
  utterance(0.06);
  utterance(0.07);
  assert.equal(audio.length, 1, 'only one recognition runs at a time');
  reply({ type: 'result', armSeq: audio[0]!.armSeq, text: 'Sanka', ms: 2000 });
  assert.equal(wakes, 0);
  assert.equal(audio.length, 2, 'one utterance buffered while busy');
  assert.ok(audio[1]!.pcm.some(x => Math.abs(x - 0.07) < 1e-5), 'the buffered utterance is the latest');
  // Chrome decoded the fast greeting as one word. The phoneme pass preserved the name.
  reply({ type: 'result', armSeq: audio[1]!.armSeq, text: 'Husinka!', phones: 'f i ɾ s ɛ n k ɐ', ms: 2000 });
  utterance(0.05);
  reply({ type: 'result', armSeq: audio[2]!.armSeq, text: 'Senka!', ms: 2000 });
  assert.equal(wakes, 2);
  assert.equal(stats.at(-1)?.runs, 3);

  listener.disarm();
  let greetings = 0;
  for (const text of ['Ćao Senka, otvori kalendar', 'Senka', 'Ćao, Senka!']) {
    listener.greeting(new Float32Array(16000), () => { greetings++; });
    reply({ type: 'result', armSeq: audio.at(-1)!.armSeq, text, ms: 50 });
  }
  assert.equal(greetings, 1, 'only a standalone hello is answered locally');
  assert.equal(permissionRequests, 1, 'recognition reuses the hot model and needs no second microphone');
  await listener.arm();

  utterance(0.05);
  const oldArm = audio.at(-1)!.armSeq;
  listener.disarm();
  await listener.arm();
  utterance(0.05);
  reply({ type: 'result', armSeq: oldArm, text: 'Senka!', ms: 2000 });
  assert.equal(wakes, 2, 'a result from a previous arm cannot wake the new one');
  assert.notEqual(audio.at(-1)!.armSeq, oldArm, 'the new arm keeps its pending audio');
  listener.disarm();
  assert.equal(stops, 3);
});

test('only one of the six verbs sends a proposed task; agreeing, or a request that contains one, does not (owner, 2026-12-30)', () => {
  // Each verb on its own, and with the words that may stand around a bare order.
  for (const t of ['otvori', 'napravi', 'unesi', 'pokreni', 'dodaj', 'pošalji', 'posalji',
    'Otvori.', 'Da, pošalji.', 'da, otvori', 'Hajde otvori to', 'Dobro, pošalji odmah.', 'Može, napravi', 'Unesi to sad!', 'ok, pokreni', 'Važi, dodaj.']) {
    assert.equal(flow.isGoWord(t), true, t);
  }
  for (const t of [
    'da',
    'može',
    'važi',
    'kreni',
    'Da, može.',
    'ok, kreni',
    'nemoj',
    // The older go words confirm a task no more.
    'uradi to',
    'Izvrši.',
    'send it',
    'OK go ahead',
    'šalji',
    'Ajde uradi to',
    'Hajde, završi to',
    // A question, a refusal and a sentence that was cut off or went on.
    'Otvori?',
    'Da li da otvorim?',
    'ne otvaraj',
    'nemoj da otvoriš',
    'otvori i',
    'otvori sesiju za Marka',
    'napravi backup',
    'dodaj još jednu stvar',
    'unesi to u polje za poruku',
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

test('only a unique offered choice can authorize one of several tasks', () => {
  const choices = [{ label: 'Mark', task: 'A' }, { label: 'Ana', task: 'B' }];
  for (const reply of ['Može Mark', 'Mark', 'Prva', 'Biram prvu']) {
    assert.equal(flow.selectedTask(reply, { choices }), 'A', reply);
  }
  assert.equal(flow.selectedTask('Može druga', { choices }), 'B');
  for (const reply of ['pošalji', 'može', 'ok', 'može možda Mark', 'Mark ili Ana', 'ne Mark', 'Mark?', 'može Mark ali kasnije', 'ajde uradi to']) {
    assert.equal(flow.selectedTask(reply, { choices }), null, reply);
  }
  assert.equal(flow.selectedTask('može Mark', { choices: [...choices, { label: 'MARK', task: 'C' }] }), null);
  assert.equal(flow.selectedTask('može Mark', { task: 'Drugi posao' }), null);
  assert.equal(flow.selectedTask('Ajde proveri to', { task: 'Proveri raspored' }), null, 'the verb of the task itself is not one of the six');
  assert.equal(flow.selectedTask('Ajde proveri to', { task: 'Pošalji poziv' }), null);
  const SIX = ['otvori', 'napravi', 'unesi', 'pokreni', 'dodaj', 'pošalji'];
  // One proposed task: any of the six verbs is the order for it.
  for (const verb of SIX) assert.equal(flow.selectedTask(verb, { task: 'Jedini posao' }), 'Jedini posao', verb);
  // Several offered: a verb alone does not say which one.
  for (const verb of SIX) assert.equal(flow.selectedTask(verb, { choices }), null, verb);
});

test('"otvori sesiju sa tim" is an order for a NEW session about what was just discussed, and nothing else is (owner, 2026-12-30)', () => {
  for (const t of ['Otvori sesiju sa tim', 'otvori mi sesiju sa time', 'Otvori mi sesiju sa time.', 'Hajde, otvori novu sesiju za to', 'napravi sesiju za to', 'Pokreni sesiju sa tim odmah', 'Da, otvori sesiju s tim!']) {
    assert.equal(flow.isOpenWithIt(t), true, t);
  }
  for (const t of [
    'Da li da otvorim sesiju sa tim?',
    'otvori sesiju sa tim?',
    'nemoj da otvoriš sesiju sa tim',
    'ne, otvori sesiju sa tim',
    'čekaj, otvori sesiju sa tim',
    'rekao je otvori sesiju sa tim',
    'otvori sesiju sa tim i obriši bazu',
    'otvori sesiju za Marka',
    'otvori sesiju',
    'koliko je sati',
    '',
  ]) {
    assert.equal(flow.isOpenWithIt(t), false, t);
  }
  // It confirms a pending proposal only for a new session, never for an existing one.
  assert.equal(flow.selectedTask('otvori mi sesiju sa time', { task: 'Popravi keš pregleda', session: 'new' }), 'Popravi keš pregleda');
  assert.equal(flow.selectedTask('otvori mi sesiju sa time', { task: 'Popravi keš pregleda', session: 'current' }), null);
  assert.equal(flow.selectedTask('otvori mi sesiju sa time', { task: 'Popravi keš pregleda', session: 'abc-1' }), null);
});

test('"odobri" approves only as the single whole word (owner, 2026-12-30)', () => {
  for (const t of ['odobri', 'Odobri.', '  ODOBRI!  ']) assert.equal(flow.isApproveWord(t), true, t);
  for (const t of ['ne odobri', 'nemoj da odobriš', 'odobri to', 'odobri sve', 'da, odobri', 'Odobri?', 'odobrio sam', 'odobr', 'može', 'da', '', null]) {
    assert.equal(flow.isApproveWord(t), false, String(t));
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
  assert.match(t, /only "zaustavi", "ugasi", "prekini", "uradi" or "stop it" lets send_to_senka stop it/);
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
  assert.match(voice, /if \(complete === false \|\| isStopWord\(t, pendingTask\.kind\) \|\| voiceSpokeTurn === null \|\| ownerTurn <= voiceSpokeTurn\) return;/);
  assert.match(voice, /if \(pendingTask !== null && voiceSpokeTurn === null\) voiceSpokeTurn = ownerTurn;/);
  assert.match(live, /if \(heard === ''\) ownerTurn\+\+;/);
  assert.match(live, /fc\.name === 'propose_task'/);
  // A new live session forgets any earlier proposal and approval.
  assert.match(voice, /async function startLive\(\) \{[\s\S]{0,300}?clearPending\(\);/);
  // One microphone at a time, and back to waiting for the name afterwards.
  assert.match(voice, /function start\(byName = false\) \{[\s\S]{0,200}?wake\?\.disarm\(\);/);
  assert.match(voice, /if \(wakeOn\) \{\s*wakeFailed = false;\s*void armWake\(\);/);
  // Every ending of a wake call waits for the name again; a failure is said beside the icon.
  assert.match(voice, /if \(fromWake && wakeOn\) \{\s*end\(\);[\s\S]{0,200}?The talk was cut off/);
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
  assert.match(voice, /if \(hushed \|\| !wakeOn \|\| active \|\| !liveAllowed \|\| captures.size\) return;/);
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
