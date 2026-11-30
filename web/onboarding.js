/**
 * The guided first entry: three steps, shown once (redesign phase 9, owner
 * 2026-11-16 -- "vođeni prvi ulazak u tri koraka"). One thing per step, the
 * progress always in view, and a way out always in view:
 *
 *   1. This is Senka            -- the mark and one sentence
 *   2. Choose a folder          -- the composer's OWN folder picker, lit up
 *   3. Write your first message -- the composer lit up; one example fills it
 *
 * Loaded by index.html beside the app, like pages-ui.js, and never by the
 * editor panel. It carries its own styles, so the tour is one file and
 * deleting the file deletes the feature; every value reads the shell's tokens
 * (the tour is mounted inside .fo-shell, where they are declared) and falls
 * back to the same number.
 *
 * It never blocks the app. The dim is a shadow around a hole, not a layer over
 * the page, so the control a step points at is the real one and takes the
 * click -- no second folder picker to keep in step with the first.
 */

/** Set once the tour was finished or skipped; Settings can still reopen it. */
export const SEEN_KEY = 'fo-onboarded';

const COPY = {
  en: {
    of: (n, all) => `Step ${n} of ${all}`,
    skip: 'Skip',
    back: 'Back',
    next: 'Next',
    done: 'Done',
    steps: [
      {
        id: 'welcome',
        title: 'This is Senka',
        body: 'You describe the work. Senka gives it to whichever model is available, keeps to your rules, and shows you every step.',
      },
      {
        id: 'folder',
        title: 'Choose a folder',
        body: 'Senka works inside one folder: your project. The next session will work in:',
        act: 'Change folder',
      },
      {
        id: 'message',
        title: 'Write your first message',
        body: 'Say what you need, in your own words. Enter sends it.',
        example: 'Look through this folder and tell me what is in it.',
      },
    ],
  },
  sr: {
    of: (n, all) => `Korak ${n} od ${all}`,
    skip: 'Preskoči',
    back: 'Nazad',
    next: 'Dalje',
    done: 'Gotovo',
    steps: [
      {
        id: 'welcome',
        title: 'Ovo je Senka',
        body: 'Ti opišeš posao. Senka ga daje modelu koji je dostupan, drži se tvojih pravila i pokazuje ti svaki korak.',
      },
      {
        id: 'folder',
        title: 'Izaberi folder',
        body: 'Senka radi u jednom folderu: tvom projektu. Sledeća sesija radi u:',
        act: 'Promeni folder',
      },
      {
        id: 'message',
        title: 'Napiši prvu poruku',
        body: 'Reci šta ti treba, svojim rečima. Enter šalje poruku.',
        example: 'Pregledaj ovaj folder i reci mi šta se u njemu nalazi.',
      },
    ],
  },
};

/** The tour's words in the panel's language (English for every language but Serbian, like the panel). */
export function copyFor(lang) {
  return COPY[lang === 'sr' ? 'sr' : 'en'];
}

/** Where a button or a key takes the tour from `step`; null means the tour is over. */
export function advance(step, action, count = 3) {
  if (action === 'skip') return null;
  if (action === 'next') return step + 1 >= count ? null : step + 1;
  if (action === 'back') return Math.max(0, step - 1);
  return step;
}

/**
 * What a key means to the tour. Enter moves on and Escape leaves -- but Enter
 * in a field belongs to the field: in step 3 it sends the first message, which
 * is the point of the step.
 */
export function keyAction(key, typing) {
  if (key === 'Escape') return 'skip';
  if (key === 'Enter' && !typing) return 'next';
  return null;
}

const CSS = `
.fo-onb { position: fixed; inset: 0; z-index: 95; pointer-events: none; }
.fo-onb-hole {
  position: fixed; border-radius: var(--fo-r-xl, 20px); opacity: 1;
  box-shadow: 0 0 0 200vmax color-mix(in srgb, var(--fo-bg, #0b0a09) 78%, transparent);
  transition: left var(--fo-motion-panel, 320ms) var(--fo-ease-out, cubic-bezier(.22, 1, .36, 1)),
    top var(--fo-motion-panel, 320ms) var(--fo-ease-out, cubic-bezier(.22, 1, .36, 1)),
    width var(--fo-motion-panel, 320ms) var(--fo-ease-out, cubic-bezier(.22, 1, .36, 1)),
    height var(--fo-motion-panel, 320ms) var(--fo-ease-out, cubic-bezier(.22, 1, .36, 1)),
    opacity var(--fo-motion-enter, 480ms) ease;
}
.fo-onb-hole[data-lit="yes"] { outline: 2px solid color-mix(in srgb, var(--fo-accent, #ece8dc) 55%, transparent); outline-offset: 0; }
.fo-onb-card {
  position: fixed; left: 50%; top: 50%; transform: translate(-50%, -50%);
  width: min(440px, calc(100vw - 32px)); padding: 32px 32px 24px;
  display: grid; gap: 16px; justify-items: start; pointer-events: auto;
  border-radius: var(--fo-r-xl, 20px); background: var(--fo-raised, #181614); color: var(--fo-ink, #f2efe9);
  box-shadow: 0 0 0 1px rgb(255 255 255 / .05), 0 24px 48px -16px rgb(0 0 0 / .65);
  font: 15px/24px var(--fo-sans, "Segoe UI", system-ui, sans-serif);
  opacity: 1;
  transition: opacity var(--fo-motion-base, 200ms) ease, transform var(--fo-motion-panel, 320ms) var(--fo-ease-out, cubic-bezier(.22, 1, .36, 1));
}
.fo-onb-card[data-at="upper"] { top: 18vh; transform: translate(-50%, 0); }
.fo-onb-card[data-at="above"] { top: auto; transform: translate(-50%, 0); }
.fo-onb-card[data-swap="yes"] { opacity: 0; }
.fo-onb-card[data-enter="yes"] { opacity: 0; transform: translate(-50%, calc(-50% + 12px)); }
.fo-onb[data-enter="yes"] .fo-onb-hole { opacity: 0; }
.fo-onb[data-first="yes"] .fo-onb-card { transition-duration: var(--fo-motion-enter, 480ms); }
.fo-onb-mark {
  width: 56px; height: 56px; background: var(--fo-accent, #ece8dc);
  -webkit-mask: url('/senka.png') no-repeat center / contain; mask: url('/senka.png') no-repeat center / contain;
}
.fo-onb-mark[hidden] { display: none; }
.fo-onb-dots { display: flex; gap: 6px; align-items: center; }
.fo-onb-dots i {
  width: 8px; height: 8px; border-radius: 999px;
  background: color-mix(in srgb, var(--fo-accent, #ece8dc) 22%, transparent);
  transition: width var(--fo-motion-base, 200ms) var(--fo-ease-out, cubic-bezier(.22, 1, .36, 1)), background var(--fo-motion-fast, 120ms) ease;
}
.fo-onb-dots i[data-on="done"] { background: color-mix(in srgb, var(--fo-accent, #ece8dc) 55%, transparent); }
.fo-onb-dots i[data-on="now"] { width: 24px; background: var(--fo-accent, #ece8dc); }
.fo-onb-title { margin: 0; font: 600 32px/38px var(--fo-display, "Bricolage Grotesque", "Segoe UI", system-ui, sans-serif); letter-spacing: -0.02em; }
.fo-onb-body { margin: 0; color: var(--fo-dim, #b4ada2); }
.fo-onb-extra { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; width: 100%; }
.fo-onb-extra:empty { display: none; }
.fo-onb-folder {
  min-width: 0; max-width: 100%; padding: 6px 12px; border-radius: 999px;
  background: color-mix(in srgb, var(--fo-accent, #ece8dc) 10%, transparent); color: var(--fo-ink, #f2efe9);
  font: 600 13px/20px var(--fo-sans, "Segoe UI", system-ui, sans-serif);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.fo-onb-card button {
  border: 0; border-radius: var(--fo-r-control, 10px); cursor: pointer;
  font: 600 13px/20px var(--fo-sans, "Segoe UI", system-ui, sans-serif);
  transition: background var(--fo-motion-fast, 120ms) ease, color var(--fo-motion-fast, 120ms) ease, transform 160ms var(--fo-ease-out, cubic-bezier(.22, 1, .36, 1));
}
.fo-onb-card button:active { transform: scale(.97); transition-duration: 90ms; }
.fo-onb-card button:focus-visible { outline: 2px solid color-mix(in srgb, var(--fo-accent, #ece8dc) 55%, transparent); outline-offset: 2px; }
.fo-onb-soft { min-height: 32px; padding: 6px 12px; background: var(--fo-hover, #211f1b); color: var(--fo-ink, #f2efe9); }
.fo-onb-soft:hover { background: var(--fo-s4, #2a2723); }
.fo-onb-card .fo-onb-example {
  width: 100%; min-height: 44px; padding: 10px 14px; text-align: left;
  background: color-mix(in srgb, var(--fo-accent, #ece8dc) 10%, transparent); color: var(--fo-ink, #f2efe9);
  font: 400 15px/24px var(--fo-sans, "Segoe UI", system-ui, sans-serif);
}
.fo-onb-card .fo-onb-example:hover { background: color-mix(in srgb, var(--fo-accent, #ece8dc) 16%, transparent); }
.fo-onb-bar { display: flex; align-items: center; gap: 8px; width: 100%; margin-top: 8px; }
.fo-onb-quiet { min-height: 44px; padding: 0 12px; background: transparent; color: var(--fo-dim, #b4ada2); }
.fo-onb-quiet:hover { background: var(--fo-hover, #211f1b); color: var(--fo-ink, #f2efe9); }
.fo-onb-quiet[hidden] { display: none; }
.fo-onb-go { min-height: 44px; min-width: 112px; margin-left: auto; padding: 0 20px; background: var(--fo-accent, #ece8dc); color: var(--fo-on-accent, #14120f); }
.fo-onb-go:hover { background: color-mix(in srgb, var(--fo-accent, #ece8dc) 92%, white); }
.fo-onb-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (max-width: 480px) {
  .fo-onb-card { padding: 24px 20px 16px; }
  .fo-onb-title { font-size: 24px; line-height: 30px; }
}
@media (prefers-reduced-motion: reduce) {
  .fo-onb-hole, .fo-onb-dots i, .fo-onb-card button { transition: none; }
  .fo-onb-card, .fo-onb[data-first="yes"] .fo-onb-card { transition: opacity 120ms ease; }
  .fo-onb-card[data-enter="yes"] { transform: translate(-50%, -50%); }
  .fo-onb-card button:active { transform: none; }
}
`;

function seen() {
  try {
    return localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function remember() {
  try {
    localStorage.setItem(SEEN_KEY, '1');
  } catch {
    // A private window keeps nothing: the tour shows again next time, which is the honest result there.
  }
}

function h(tag, className, text) {
  const n = document.createElement(tag);
  n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function button(className, text) {
  const b = h('button', className, text);
  b.type = 'button';
  return b;
}

/** Is the key being typed into something? Then Enter is the field's, not the tour's. */
function typingIn(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null;
}

/** The open tour's own close, so opening it again replaces it rather than stacking a second one. */
let closeOpen = null;
/** Counts the openings, so of two asked for at once only the newer one is mounted. */
let opening = 0;

async function openTour(token) {
  const mine = ++opening;
  closeOpen?.();
  const shell = document.querySelector('.fo-shell');
  if (shell === null) return;

  // The panel's own rule: English until the language is read, and Serbian only when the profile says so.
  let lang = 'en';
  try {
    const res = await fetch('/api/status', token === '' ? {} : { headers: { authorization: `Bearer ${token}` } });
    if (res.ok) lang = (await res.json()).lang === 'sr' ? 'sr' : 'en';
  } catch {
    // The daemon is unreachable; the app says so itself, and the tour stays in English.
  }
  // The language was awaited: a newer opening may have started meanwhile, and it wins.
  if (mine !== opening) return;
  const t = copyFor(lang);
  const count = t.steps.length;

  if (document.getElementById('fo-onb-style') === null) {
    const style = document.createElement('style');
    style.id = 'fo-onb-style';
    style.textContent = CSS;
    document.head.append(style);
  }

  const root = h('div', 'fo-onb');
  const hole = h('div', 'fo-onb-hole');
  const card = h('section', 'fo-onb-card');
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'false');
  card.setAttribute('aria-labelledby', 'fo-onb-title');
  card.setAttribute('aria-live', 'polite');
  const mark = h('div', 'fo-onb-mark');
  mark.setAttribute('aria-hidden', 'true');
  const dots = h('div', 'fo-onb-dots');
  dots.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < count; i++) dots.append(h('i', ''));
  const where = h('span', 'fo-onb-sr');
  const title = h('h2', 'fo-onb-title');
  title.id = 'fo-onb-title';
  const body = h('p', 'fo-onb-body');
  const extra = h('div', 'fo-onb-extra');
  const bar = h('div', 'fo-onb-bar');
  const skip = button('fo-onb-quiet', t.skip);
  const back = button('fo-onb-quiet', t.back);
  const next = button('fo-onb-go', t.next);
  bar.append(skip, back, next);
  card.append(mark, dots, where, title, body, extra, bar);
  root.append(hole, card);

  let step = 0;
  let sent = null;
  let swap = 0;

  const picker = () => document.querySelector('.fo-repo');
  const composer = () => document.querySelector('.fo-composer');
  const input = () => document.querySelector('[data-input]');

  /** The box a step lights up: the folder button (and its open menu), or the composer. */
  const litBox = () => {
    if (step === 1) {
      const p = picker();
      const face = p?.querySelector('summary');
      if (!face) return null;
      const a = face.getBoundingClientRect();
      const panel = p.open ? p.querySelector('.fo-menu-panel')?.getBoundingClientRect() : null;
      if (!panel || panel.width === 0) return a;
      const left = Math.min(a.left, panel.left);
      const top = Math.min(a.top, panel.top);
      return { left, top, width: Math.max(a.right, panel.right) - left, height: Math.max(a.bottom, panel.bottom) - top };
    }
    if (step === 2) return composer()?.getBoundingClientRect() ?? null;
    return null;
  };

  const place = () => {
    const box = litBox();
    const lit = box !== null && box.width > 0;
    hole.dataset.lit = lit ? 'yes' : 'no';
    const pad = lit ? 6 : 0;
    hole.style.left = `${lit ? box.left - pad : window.innerWidth / 2}px`;
    hole.style.top = `${lit ? box.top - pad : window.innerHeight / 2}px`;
    hole.style.width = `${lit ? box.width + pad * 2 : 0}px`;
    hole.style.height = `${lit ? box.height + pad * 2 : 0}px`;
    // Step 2 sits high, clear of the folder menu that opens upward from the
    // composer; step 3 sits right above the composer it is about.
    card.dataset.at = step === 0 || !lit ? 'center' : step === 1 ? 'upper' : 'above';
    // Above the pills row that rides on the composer, not over it.
    const pills = document.querySelector('.fo-branch')?.getBoundingClientRect();
    const top = lit && pills && pills.height > 0 ? Math.min(box.top, pills.top) : lit ? box.top : 0;
    card.style.bottom = card.dataset.at === 'above' ? `${Math.max(16, window.innerHeight - top + 12)}px` : '';
  };

  const draw = () => {
    const s = t.steps[step];
    mark.hidden = step !== 0;
    [...dots.children].forEach((d, i) => { d.dataset.on = i === step ? 'now' : i < step ? 'done' : 'no'; });
    where.textContent = t.of(step + 1, count);
    title.textContent = s.title;
    body.textContent = s.body;
    extra.replaceChildren();
    if (s.id === 'folder') {
      const name = document.querySelector('[data-repo-name]')?.textContent?.trim() ?? '';
      if (name !== '' && name !== '…') extra.append(h('span', 'fo-onb-folder', name));
      const change = button('fo-onb-soft', s.act);
      // The app's own picker (app.js opens it the same way), lit by the hole.
      change.onclick = () => {
        const p = picker();
        if (!p) return;
        p.open = true;
        p.querySelector('summary')?.focus();
        place();
      };
      extra.append(change);
    }
    if (s.id === 'message') {
      const example = button('fo-onb-example', s.example);
      // The way the app's own buttons fill the composer: the value, an input
      // event so the box grows and Send wakes, then the caret at the end.
      example.onclick = () => {
        const ta = input();
        if (!ta) return;
        ta.value = s.example;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
      };
      extra.append(example);
    }
    back.hidden = step === 0;
    next.textContent = step === count - 1 ? t.done : t.next;
    place();
    // Step 3 is about typing, so the caret goes to the composer; otherwise the
    // way forward has the focus and Enter presses it.
    if (s.id === 'message' && input()) input().focus();
    else next.focus();
  };

  const close = () => {
    remember();
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('resize', place);
    clearInterval(tick);
    // A step change still fading must not draw (and take the focus) after the tour is gone.
    clearTimeout(swap);
    sent?.disconnect();
    root.remove();
    if (closeOpen === close) closeOpen = null;
  };

  const go = (action) => {
    const to = advance(step, action, count);
    if (to === null) return close();
    if (to === step) return;
    // Leaving the folder step closes the menu it may have opened.
    if (step === 1 && picker()) picker().open = false;
    step = to;
    card.dataset.swap = 'yes';
    clearTimeout(swap);
    swap = setTimeout(() => {
      draw();
      delete card.dataset.swap;
    }, 140);
    if (step === count - 1 && sent === null) watchForFirstMessage();
  };

  /** The first message of the tour ends it: once it is sent there is nothing left to teach. */
  const watchForFirstMessage = () => {
    const log = document.querySelector('[data-log]');
    if (!log || typeof MutationObserver !== 'function') return;
    sent = new MutationObserver((changes) => {
      for (const c of changes) {
        for (const n of c.addedNodes) {
          if (n.nodeType === 1 && n.classList.contains('fo-user')) return close();
        }
      }
    });
    sent.observe(log, { childList: true });
  };

  function onKey(e) {
    // A press on one of the tour's own buttons is that button's click already.
    if (e.key === 'Enter' && card.contains(e.target) && e.target.tagName === 'BUTTON') return;
    const action = keyAction(e.key, typingIn(e.target));
    if (action === null) return;
    e.preventDefault();
    e.stopPropagation();
    go(action);
  }

  skip.onclick = () => go('skip');
  back.onclick = () => go('back');
  next.onclick = () => go('next');
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('resize', place);
  // The rail, the plan panel and the composer all move without a resize event.
  const tick = setInterval(place, 400);
  closeOpen = close;

  root.dataset.enter = 'yes';
  root.dataset.first = 'yes';
  card.dataset.enter = 'yes';
  shell.append(root);
  draw();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    delete root.dataset.enter;
    delete card.dataset.enter;
    setTimeout(() => delete root.dataset.first, 520);
  }));
}

/**
 * Called by index.html once the app is mounted. Shows the tour the first time
 * this browser opens Senka, and leaves `window.senkaOnboarding.open()` for
 * Settings to show it again.
 */
export function setupOnboarding(token) {
  window.senkaOnboarding = { open: () => openTour(token) };
  if (!seen()) void openTour(token);
}
