/**
 * Senka's figure (figure.html): breathes and blinks while idle, moves its
 * mouth while Senka speaks.
 *
 * The main page (voice.js) plays the speech and measures it; it posts here on
 * the 'senka-figure' BroadcastChannel -- same origin, same Electron session,
 * so no preload and no IPC is needed:
 *   { speaking: true|false }   speech started / ended
 *   { mouth: 0|1|2 }           how open the mouth is right now, from the sound
 *   { state, text }            idle|listening|thinking|speaking|working|waiting|error,
 *                              and the line beside the icon (what she heard or does)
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
const bubble = document.getElementById('bubble');
const LOOKS = ['senka', 'iskra', 'kap', 'oblacko'];
let noteTimer = null;
let lastText = '';

/** The window (app/main.js) calls these: the chosen character, and a passing line of its own. */
window.senkaLook = (look) => {
  if (!LOOKS.includes(look)) return;
  for (const img of fig.querySelectorAll('img')) img.src = `/figure-${look}-${img.dataset.part}.png`;
};
window.senkaNote = (text) => {
  bubble.textContent = text;
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    noteTimer = null;
    bubble.textContent = lastText;
  }, 6000);
};
// The window asks for the chosen character in the address, so no other one flashes first.
const asked = new URLSearchParams(location.search);
window.senkaLook(asked.get('look'));

function show(state, text) {
  corner.dataset.state = state;
  lastText = text;
  if (noteTimer === null) bubble.textContent = text;
}
if (asked.has('state')) show(asked.get('state'), asked.get('text') ?? '');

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

channel.onmessage = (e) => {
  const msg = e.data ?? {};
  if (typeof msg.note === 'string') window.senkaNote(msg.note);
  if (typeof msg.state === 'string') show(msg.state, typeof msg.text === 'string' ? msg.text : '');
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

// Idle: a blink every 3-6 s. A timer that sleeps between blinks, not a loop.
function blink() {
  fig.dataset.eyes = 'closed';
  setTimeout(() => {
    fig.dataset.eyes = 'open';
    setTimeout(blink, 3000 + Math.random() * 3000);
  }, 130);
}
setTimeout(blink, 2000);

// Idle: breathing, a 5 s rise and fall of under 2 %. Stepped 8 times a second,
// not animated at 60: a step moves it by under 0.1 %, too little to see, and
// a 60 fps animation kept this always-visible window at ~1.8 % of a core
// (measured 2026-12-17) for a motion nobody can tell apart.
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  setInterval(() => {
    const p = (1 - Math.cos((2 * Math.PI * performance.now()) / 5000)) / 2;
    fig.style.transform = `scale(${(1 + 0.008 * p).toFixed(4)}, ${(1 + 0.016 * p).toFixed(4)})`;
  }, 125);
}
