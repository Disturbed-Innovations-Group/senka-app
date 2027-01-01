/**
 * Senka's figure (figure.html): asleep with its eyes shut while idle, awake and
 * blinking with a green light under it in every other state, and moving its
 * mouth while Senka speaks.
 *
 * The main page (voice.js) plays the speech and measures it; it posts here on
 * the 'senka-figure' BroadcastChannel -- same origin, same Electron session,
 * so no preload and no IPC is needed:
 *   { speaking: true|false }   speech started / ended
 *   { mute: 'toggle' }           the one message that goes the other way: the mute button was pressed
 *   { mouth: 0|1|2 }           how open the mouth is right now, from the sound
 *   { state, text, who }       idle|listening|thinking|speaking|working|waiting|error,
 *                              the line beside the icon, and whose words it is:
 *                              'senka' (she says it), 'owner' (she hears it), '' (a note)
 *   { note, tone }             a passing line of the panel's own; tone 'ok' or 'bad' is
 *                              Senka's reading of the screen after a job
 * Speech that is not measured (the browser's own voice, live voice) sends no
 * mouth: while speaking with nothing measured, the mouth moves on its own.
 */

const fig = document.getElementById('fig');
const channel = new BroadcastChannel('senka-figure');

let speaking = false;
let lastMeasured = 0;
let chatter = null;

function setMouth(m) {
  const v = String(m);
  if (fig.dataset.mouth !== v) fig.dataset.mouth = v;
}

/** Unmeasured speech: an open-close rhythm, so the figure never stands mute while a voice is heard. */
function startChatter() {
  if (chatter !== null) return;
  let i = 0;
  chatter = setInterval(() => {
    if (Date.now() - lastMeasured < 400) return; // the sound is measured: it drives the mouth
    i += 1;
    setMouth([1, 2, 1, 0, 2, 1, 0][i % 7]);
  }, 110);
}

function stopChatter() {
  if (chatter !== null) clearInterval(chatter);
  chatter = null;
}

const corner = document.getElementById('corner');
// Her size is the window's height (app/main.js CORNER_SIZES): drawn at 180 px, zoomed to it.
const fit = () => {
  corner.style.zoom = window.innerHeight / 180;
};
addEventListener('resize', fit);
fit();
const bubble = document.getElementById('bubble');
const say = document.getElementById('say');
const LOOKS = ['senka', 'iskra', 'kap', 'oblacko'];
let noteTimer = null;
let last = { text: '', who: '' };

function line(text, who) {
  // A line that grows as it is spoken: the latest words are the ones to show.
  say.textContent = text.length > 120 ? `…${text.slice(-120)}` : text;
  bubble.dataset.who = ['senka', 'owner', 'ok', 'bad'].includes(who) ? who : '';
  bubble.hidden = text === '';
  say.scrollTop = say.scrollHeight; // more lines than fit: the last ones show
}

/** The window (app/main.js) calls these: the chosen character, and a passing line of its own. */
window.senkaLook = (look) => {
  if (!LOOKS.includes(look)) return;
  history.replaceState(null, '', `?look=${look}`); // a reload (below) keeps the picked character
  for (const img of fig.querySelectorAll('img')) img.src = `/figure-${look}-${img.dataset.part}.png`;
};
window.senkaNote = (text, tone = '') => {
  line(text, tone);
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    noteTimer = null;
    line(last.text, last.who);
  }, 6000);
};
// The window asks for the chosen character in the address, so no other one flashes first.
const asked = new URLSearchParams(location.search);
window.senkaLook(asked.get('look'));

/** The word under her, beside the light. */
const DOING = { idle: 'asleep', listening: 'listening', thinking: 'thinking', speaking: 'speaking', working: 'working', waiting: 'waiting', error: 'error' };
const nap = document.getElementById('nap');

const muteBtn = document.getElementById('mute');
// Its own press: the icon under it must not start, end or drag anything.
muteBtn.addEventListener('mousedown', (e) => e.stopPropagation());
muteBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  channel.postMessage({ mute: 'toggle' });
});

function show(state, text, who = '', muted = false, mic = '', jobs = 0) {
  corner.dataset.state = state;
  corner.dataset.muted = String(muted);
  muteBtn.setAttribute('aria-pressed', String(muted));
  muteBtn.title = muted ? 'Turn the microphone on' : 'Turn the microphone off: Senka stays and still speaks';
  muteBtn.setAttribute('aria-label', muteBtn.title);
  const doing = DOING[state] ?? state;
  nap.textContent = (muted ? mic || 'microphone off' : state === 'idle' && mic ? mic : doing) + ' · jobs ' + jobs;
  last = { text, who };
  if (noteTimer === null) line(text, who);
  // Asleep keeps its eyes shut; waking opens them at once, not at the next blink.
  fig.dataset.eyes = state === 'idle' ? 'closed' : 'open';
}
if (asked.has('state')) show(asked.get('state'), asked.get('text') ?? '', asked.get('who') ?? '', asked.has('muted'));

// Clicks and dragging belong to the window: the page only says where the mouse is.
const shell = window.senkaCorner;
if (shell) {
  // Said on every move, not only on a change: a window hidden under the mouse and
  // shown again starts by letting clicks through, and a page that remembered
  // "over" never took them back -- the icon could not be pressed or moved.
  addEventListener('mousemove', (e) => shell.hover(corner.contains(e.target)));
  corner.addEventListener('mousedown', (e) => {
    if (e.button === 0) shell.press();
  });
  addEventListener('mouseup', (e) => {
    if (e.button === 0) shell.release();
  });
  corner.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    shell.menu();
  });
}

channel.postMessage({ ready: true });
channel.onmessage = (e) => {
  const msg = e.data ?? {};
  if (typeof msg.note === 'string') window.senkaNote(msg.note, msg.tone);
  if (typeof msg.state === 'string') show(msg.state, typeof msg.text === 'string' ? msg.text : '', msg.who, msg.muted === true, msg.mic, msg.jobs);
  if (typeof msg.speaking === 'boolean' && msg.speaking !== speaking) {
    speaking = msg.speaking;
    if (speaking) startChatter();
    else {
      stopChatter();
      setMouth(0);
    }
  }
  if (msg.mouth === 0 || msg.mouth === 1 || msg.mouth === 2) {
    lastMeasured = Date.now();
    setMouth(speaking ? msg.mouth : 0);
  }
};

// Awake: a blink every 3-6 s. Asleep the eyes stay shut (show). A timer that sleeps between blinks, not a loop.
const awake = () => corner.dataset.state !== 'idle';
function blink() {
  if (awake()) fig.dataset.eyes = 'closed';
  setTimeout(() => {
    if (awake()) fig.dataset.eyes = 'open';
    setTimeout(blink, 3000 + Math.random() * 3000);
  }, 130);
}
setTimeout(blink, 2000);

// Always: breathing, a 5 s rise and fall of under 2 %. Stepped 8 times a second,
// not animated at 60: a step moves it by under 0.1 %, too little to see, and
// a 60 fps animation kept this always-visible window at ~1.8 % of a core
// (measured 2026-12-17) for a motion nobody can tell apart.
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  setInterval(() => {
    const p = (1 - Math.cos((2 * Math.PI * performance.now()) / 5000)) / 2;
    fig.style.transform = `scale(${(1 + 0.008 * p).toFixed(4)}, ${(1 + 0.016 * p).toFixed(4)})`;
  }, 125);
}

// This window stays open for days and nothing else reloads it: after an update it kept
// showing the old Senka (measured 2026-12-29). A changed page or script reloads it.
const source = () => Promise.all(['/figure.html', '/figure.js'].map(async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
})).then((parts) => parts.join(''));
let loaded = null;
async function reloadWhenChanged() {
  try {
    const now = await source();
    if (loaded !== null && now !== loaded) return location.reload();
    loaded = now;
  } catch {
    // The daemon is restarting: the next round asks again.
  }
  setTimeout(reloadWhenChanged, 60_000);
}
reloadWhenChanged();
