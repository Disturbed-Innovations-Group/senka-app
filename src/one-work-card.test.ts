/**
 * One task, one work card -- and a header a person can read.
 *
 * Owner's rule, 2026-09-25: everything a model does until it reaches the
 * answer goes into ONE card, folded to four lines, not fifty cards of four
 * lines each. Measured on the build before this: the card continued only while
 * it was the last thing in the log, so every sentence the model said between
 * two tool calls ended it -- "work trace · 6 steps", "work trace · 4 steps",
 * "work trace · 4 steps", one under another.
 *
 * And the header: a step count meant nothing to him. Time and tokens, the way
 * the Claude Code terminal shows its work, do.
 *
 * turn(), taskCard() and paintCard() are lifted out of web/app.js and RUN
 * against a small fake DOM, the same way quiet-main.test.ts does it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  let depth = 0;
  let started = false;
  for (let i = head; i < src.length; i++) {
    const c = src[i];
    if (c === '{') {
      depth++;
      started = true;
    } else if (c === '}') {
      depth--;
      if (started && depth === 0) return src.slice(head, i + 1);
    }
  }
  throw new Error(`${name}() has unbalanced braces`);
}

/** Enough DOM for turn(): a tree with siblings, classes and moves. */
class El {
  className = '';
  innerHTML = '';
  textContent = '';
  title = '';
  tabIndex = 0;
  scrollHeight = 0;
  clientHeight = 0;
  #top = 0;
  /** Clamped like a browser's: never past the last screenful. */
  get scrollTop(): number {
    return this.#top;
  }
  set scrollTop(v: number) {
    this.#top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight));
  }
  dataset: Record<string, string> = {};
  children: El[] = [];
  parent: El | null = null;
  get parentElement(): El | null {
    return this.parent;
  }
  onclick: unknown = null;
  onkeydown: unknown = null;
  listeners = new Map<string, (() => void)[]>();
  addEventListener(type: string, fn: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  fire(type: string) {
    for (const fn of this.listeners.get(type) ?? []) fn();
  }
  /** `.a, .b` class selectors only, walking up from this element. */
  closest(sel: string): El | null {
    const classes = sel.split(',').map((s) => s.trim().slice(1));
    for (let n: El | null = this; n !== null; n = n.parent) {
      if (classes.some((c) => n!.classList.contains(c))) return n;
    }
    return null;
  }
  classList = {
    contains: (c: string) => this.className.split(' ').includes(c),
    add: (c: string) => void (this.className = `${this.className} ${c}`.trim()),
    remove: (c: string) => void (this.className = this.className.split(' ').filter((x) => x !== c).join(' ')),
    toggle: (c: string) => {
      const had = this.classList.contains(c);
      if (had) this.classList.remove(c);
      else this.classList.add(c);
      return !had;
    },
  };
  get lastElementChild(): El | null {
    return this.children.at(-1) ?? null;
  }
  get nextElementSibling(): El | null {
    const s = this.parent?.children ?? [];
    return s[s.indexOf(this) + 1] ?? null;
  }
  get previousElementSibling(): El | null {
    const s = this.parent?.children ?? [];
    const i = s.indexOf(this);
    return i > 0 ? s[i - 1]! : null;
  }
  get childElementCount(): number {
    return this.children.length;
  }
  append(...c: (El | string)[]) {
    for (const x of c) {
      if (typeof x === 'string') {
        this.textContent += x;
        continue;
      }
      x.remove();
      x.parent = this;
      this.children.push(x);
      // A card body grows one 20 px line per step, over a 100 px window.
      if (this.classList.contains('fo-work-body')) {
        this.clientHeight = 100;
        this.scrollHeight += 20;
      }
    }
  }
  insertBefore(x: El, ref: El) {
    x.remove();
    x.parent = this;
    this.children.splice(this.children.indexOf(ref), 0, x);
  }
  remove() {
    if (this.parent === null) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
    // As a browser does: a box taken out of the document loses its scroll
    // position, and so does every box inside it (measured in Edge, 2026-10-01).
    const drop = (n: El) => {
      n.#top = 0;
      n.children.forEach(drop);
    };
    drop(this);
  }
  style: Record<string, string> = {};
  getBoundingClientRect() {
    return { top: 0, bottom: 0, height: 0 };
  }
  /** `.class` only; the header's inner spans are parsed out of innerHTML. */
  querySelector(sel: string): El | null {
    if (!sel.startsWith('.')) return null;
    const cls = sel.slice(1);
    const hit = this.innerHTML.match(new RegExp(`<(\\w+) class="${cls}">`));
    if (hit) {
      const key = `__${cls}`;
      const self = this as unknown as Record<string, El>;
      self[key] ??= new El();
      return self[key]!;
    }
    for (const ch of this.children) {
      if (ch.classList.contains(cls)) return ch;
      const deep = ch.querySelector(sel);
      if (deep) return deep;
    }
    return null;
  }
  querySelectorAll(): El[] {
    return [];
  }
  hasAttribute() {
    return false;
  }
  setAttribute() {}
  matches() {
    return false;
  }
}

/** The reader's clock for followByReader; tests move it by hand. */
const clock = { t: 10_000 };
/** Listeners turn() code put on `document` (a pointerup that ends a drag). */
const docListeners: [string, () => void][] = [];

async function world(busy = false, systemTurn: string | null = null, extra: Record<string, unknown> = {}) {
  const src = await readFile(APP, 'utf8');
  const log = new El();
  /** How often turn() asked the panel to forget its plans. */
  const plansCleared = { n: 0 };
  const env: Record<string, unknown> = {
    state: { busy, sessionId: 's' },
    log,
    empty: null,
    atBottom: () => false,
    replaying: false,
    replayAt: null,
    pendingOut: new WeakMap(),
    pendingWorkers: [],
    workerLabels: new Map(),
    liveCards: new Set(),
    delegating: 0,
    systemTurn,
    document: {
      createElement: () => new El(),
      createTextNode: (t: string) => t,
      addEventListener: (type: string, fn: () => void) => void docListeners.push([type, fn]),
      removeEventListener: (type: string, fn: () => void) => {
        const i = docListeners.findIndex(([t, f]) => t === type && f === fn);
        if (i >= 0) docListeners.splice(i, 1);
      },
    },
    window: { addEventListener: () => {}, removeEventListener: () => {} },
    CLAMP_LINES: 3,
    CLAMP_CHARS: 300,
    renderTrace: (b: El, t: string) => void (b.textContent = t),
    renderText: (b: El, t: string) => void (b.textContent = t),
    renderPoints: () => false,
    COPYABLE: new Set(),
    copyButton: () => new El(),
    showShot: () => {},
    viewable: () => {},
    openViewer: () => {},
    host: {},
    Date: { now: () => 90_000, parse: Date.parse },
    performance: { now: () => clock.t },
    clearPlans: () => void (plansCleared.n += 1),
    // The log's scroll move, counted by the test that cares (through `extra`);
    // every other test keeps the reader up the log (atBottom false) and never
    // reaches it.
    pinLog: () => {},
    ...extra,
  };
  const fns = [
    'traceTime',
    'taskCard',
    'clampIfTall',
    'foldIntoCard',
    'moveCard',
    'revealCard',
    'shortCount',
    'shortSpan',
    'cardWorkers',
    'noteCardWorker',
    'noteCardEnd',
    'paintCard',
    'countTokens',
    'followByReader',
    'renderAnswerText',
    'turn',
  ].map((n) => lift(src, n));
  const body = `${fns.join('\n')}\nreturn { turn, countTokens, paintCard, noteCardWorker, noteCardEnd };`;
  // eslint-disable-next-line no-new-func -- the point is to RUN the shipped code
  const api = (new Function(...Object.keys(env), body) as (...a: unknown[]) => {
    turn: (...a: unknown[]) => El;
    countTokens: (t: El, n: number) => void;
    paintCard: (c: El) => void;
    noteCardWorker: (id: string, label?: string | null) => void;
    noteCardEnd: (status: string) => void;
  })(...Object.values(env));
  return { log, plansCleared, ...api };
}

const kinds = (log: El) => log.children.map((c) => (c.classList.contains('fo-work-card') ? 'card' : c.className.split(' ')[1]));

test('narration between two tool steps stays in the one card; the answer stays out', async () => {
  const { log, turn } = await world();
  turn('user', 'you', 'fix it');
  turn('trace', '', 'read a.ts', '', null, null, true);
  turn('trace', '', '120 lines', '', null, null, true);
  turn('assistant', 'claude', 'Now I will read b.ts');
  turn('trace', '', 'read b.ts', '', null, null, true);
  turn('assistant', 'claude', 'And edit it');
  turn('trace', '', 'edit b.ts', '', null, null, true);
  turn('assistant', 'claude', 'Done: b.ts is fixed.');

  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-assistant'], 'one card, then the answer');
  const body = log.children[1]!.querySelector('.fo-work-body')!;
  assert.deepEqual(
    body.children.map((c) => c.children.at(-1)!.textContent),
    ['read a.ts', '120 lines', 'Now I will read b.ts', 'read b.ts', 'And edit it', 'edit b.ts'],
    'every step and every sentence, in the order they happened',
  );
  assert.equal(log.children[2]!.children.at(-1)!.textContent, 'Done: b.ts is fixed.');
});

test('research headings and emphasis are rendered in an answer bubble', async () => {
  const { turn } = await world();
  const answer = turn('assistant', 'gpt', '## Zaključak\n**Nalaz**\n\n### Obrazloženje');
  const bubble = answer.children.at(-1)!;
  assert.deepEqual(bubble.children.map(({ className, textContent }) => [className, textContent]), [
    ['fo-point-h', 'Zaključak'],
    ['', 'Nalaz'],
    ['fo-point-h', 'Obrazloženje'],
  ]);
});

test('a note after the answer joins the SAME card and leaves the answer in view', async () => {
  // Owner, 2026-09-28: one work segment and one answer. Until then a note
  // after the answer opened a second card under it, and the stack read as
  // several answers.
  const { log, turn } = await world();
  turn('user', 'you', 'fix it');
  turn('trace', '', 'edit b.ts', '', null, null, true);
  turn('assistant', 'claude', 'Done.');
  turn('trace', '', 'supervisor review: PASS');
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-assistant']);
  const body = log.children[1]!.querySelector('.fo-work-body')!;
  assert.deepEqual(body.children.map((c) => c.children.at(-1)!.textContent), ['edit b.ts', 'supervisor review: PASS']);
});

test('an error mid-work and a second model do not open a second card', async () => {
  // Measured 2026-09-27: a fallback's error line closed the card, the failed
  // model's prose stayed as an answer, and the next model got its own card.
  const { log, turn } = await world();
  turn('user', 'you', 'fix it');
  turn('trace', '', 'read a.ts', '', null, null, true);
  turn('assistant', 'deepseek', 'I think the bug is in a.ts');
  turn('trace', '', 'deepseek: rate_limit', 'fo-err');
  turn('trace', '', 'read a.ts', '', null, null, true);
  turn('assistant', 'claude', 'Fixed in a.ts.');
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-assistant'], 'one card, one answer');
  assert.equal(log.children[2]!.children.at(-1)!.textContent, 'Fixed in a.ts.');
});

test('the opening sentence before the first tool step goes into the card', async () => {
  const { log, turn } = await world();
  turn('user', 'you', 'ajde radi');
  turn('assistant', 'deepseek', 'Krećem da implementiram.');
  turn('trace', '', 'read a.ts', '', null, null, true);
  turn('assistant', 'deepseek', 'Gotovo.');
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-assistant']);
  const body = log.children[1]!.querySelector('.fo-work-body')!;
  assert.deepEqual(body.children.map((c) => c.children.at(-1)!.textContent), ['Krećem da implementiram.', 'read a.ts']);
});

test('an auto-commit turn works after the answer without folding it away', async () => {
  // Measured 2026-09-28 on a replay: the commit turn's steps folded the
  // answer into the card and the question was left with no answer at all.
  const { log, turn } = await world(false, 'auto-commit');
  turn('user', 'you', 'fix it');
  turn('trace', '', 'edit b.ts', '', null, null, 'join');
  turn('outcome', 'claude · done', 'The answer.', 'done');
  turn('trace', '', 'git commit -m x', '', null, null, true);
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-outcome'], 'the answer stays last, the commit step is in the card');
});

test('an answer with no steps, then a commit: the card goes ABOVE the answer', async () => {
  const { log, turn } = await world(false, 'auto-commit');
  turn('user', 'you', 'q');
  turn('outcome', 'kimi · done', 'The answer.', 'done');
  turn('trace', '', 'git commit -m x', '', null, null, true);
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-outcome']);
});

test('a later round leaves the earlier answer in view until a newer answer succeeds', async () => {
  // silent-failure-hunter, 2026-09-28: folding the answer on the fix round's
  // first step buried a good answer under a round that then failed.
  const { log, turn } = await world();
  turn('user', 'you', 'fix it');
  turn('trace', '', 'edit b.ts', '', null, null, true);
  turn('outcome', 'gpt · done', 'First answer.', 'done');
  turn('trace', '', 'supervisor — fix round 1 of 2', '', null, null, 'join');
  turn('trace', '', 'edit b.ts again', '', null, null, true);
  turn('assistant', 'gpt', 'Second answer.');
  assert.deepEqual(kinds(log), ['fo-user', 'fo-outcome', 'card', 'fo-assistant'], 'the first answer is still on screen');
});

test('an error after the answer stays in view under it', async () => {
  const { log, turn } = await world();
  turn('user', 'you', 'fix it');
  turn('trace', '', 'edit b.ts', '', null, null, true);
  turn('outcome', 'gpt · done', 'The answer.', 'done');
  turn('trace', '', 'auto-commit skipped: git did not answer', 'fo-err');
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-outcome', 'fo-trace']);
});

test('the result of the finishing call joins the card and leaves the answer out', async () => {
  // Found by review: `done` always answers with a result (the proof's
  // verdict), and as an ordinary step it pulled the answer into the card.
  const { log, turn } = await world();
  turn('user', 'you', 'fix it');
  turn('trace', '', 'edit b.ts', '', null, null, true);
  turn('assistant', 'claude', 'The long answer.');
  turn('trace', '', 'proof passed', '', null, null, 'join');
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-assistant']);
  const body = log.children[1]!.querySelector('.fo-work-body')!;
  assert.deepEqual(body.children.map((c) => c.children.at(-1)!.textContent), ['edit b.ts', 'proof passed']);
});

test('a card is long enough to fold at four lines, not before', async () => {
  const { log, turn } = await world();
  turn('trace', '', 'one', '', null, null, true);
  turn('trace', '', 'two', '', null, null, true);
  assert.equal(log.children[0]!.dataset['long'], undefined, 'two short lines are shown whole');
  turn('trace', '', 'three', '', null, null, true);
  turn('trace', '', 'four', '', null, null, true);
  assert.equal(log.children[0]!.dataset['long'], 'yes');
});

test('the next question starts the next card', async () => {
  const { log, turn } = await world();
  turn('user', 'you', 'one');
  turn('trace', '', 'step', '', null, null, true);
  turn('user', 'you', 'two');
  turn('trace', '', 'step', '', null, null, true);
  assert.deepEqual(kinds(log), ['fo-user', 'card', 'fo-user', 'card']);
});

test('the header says time and tokens, not steps', async () => {
  const { log, turn, countTokens } = await world(true);
  turn('user', 'you', 'fix it');
  countTokens(log, 800); // the first step reports before there is a card
  turn('trace', '', 'read a.ts', '', null, null, true);
  countTokens(log, 3400);
  const card = log.children[1]!;
  assert.ok(card.classList.contains('fo-active'));
  assert.equal(card.querySelector('.fo-work-label')!.textContent, 'Working…');
  assert.equal(card.querySelector('.fo-work-steps')!.textContent, ' ↓ 4.2k tokens', 'the held 800 and the 3400 after');
  assert.doesNotMatch(card.innerHTML, /step/);
});

test('the header names who worked, in order, and how a run that did not finish ended', async () => {
  // Owner, 2026-10-01: "piše worked 38 minuta, 408.000 tokena. Ne piše uopšte
  // ko je radio." Claude hit its limit, GPT had none left, Gemini stalled --
  // and the card named nobody.
  const { log, turn, noteCardWorker, noteCardEnd } = await world();
  turn('user', 'you', 'fix it');
  noteCardWorker('claude', 'Claude'); // the route arrives before the first step
  turn('trace', '', 'edit a.ts', '', null, null, true);
  noteCardWorker('claude'); // its second step is not a second worker
  noteCardWorker('claude', 'Claude');
  noteCardWorker('gpt', 'GPT');
  noteCardWorker('gpt', 'GPT');
  noteCardWorker('gemini', 'Gemini');
  noteCardEnd('failed');
  const card = log.children[1]!;
  assert.match(card.querySelector('.fo-work-steps')!.textContent, /^ Claude → GPT → Gemini · failed/);
  noteCardEnd('done');
  assert.match(card.querySelector('.fo-work-steps')!.textContent, /^ Claude → GPT → Gemini$/, 'done adds no word');
  turn('user', 'you', 'next');
  turn('trace', '', 'x', '', null, null, true);
  assert.doesNotMatch(log.children[3]!.querySelector('.fo-work-steps')!.textContent, /Claude/, 'a new question starts a new chain');
});

test("a new question forgets the last task's plans -- sent from this tab too, not only on replay", async () => {
  // Owner, 2026-10-01: "nastavi" ran for twenty minutes beside the previous
  // task's list, "stopped (failed) · 0 of 4 done", because only the replay
  // cleared plans on a user record.
  const { turn, plansCleared } = await world(true);
  turn('trace', '', 'step of the old task', '', null, null, true);
  assert.equal(plansCleared.n, 0, 'work steps do not clear plans');
  turn('user', 'you', 'nastavi');
  assert.equal(plansCleared.n, 1, 'the new question does');
});

test('a trace written while nothing runs does not claim to be working', async () => {
  const { log, turn } = await world(false);
  turn('trace', '', 'x', '', null, null, true);
  const card = log.children[0]!;
  assert.ok(!card.classList.contains('fo-active'), 'no moving dots');
  assert.equal(card.querySelector('.fo-work-label')!.textContent, 'Worked');
});

test('a card left marked active while nothing runs shows when it ended, not the clock now', async () => {
  // Measured 2026-10-02: a 23-minute turn read "5h" in the live panel five
  // hours later -- the card kept fo-active after the turn, so its end was
  // Date.now(). The fake clock here says 90 s; the work ended at 83 s.
  const { log, turn, paintCard } = await world(false);
  turn('trace', '', 'x', '', null, null, true);
  const card = log.children[0]!;
  card.classList.add('fo-active');
  card.dataset['start'] = '0';
  card.dataset['end'] = '83000';
  paintCard(card);
  assert.equal(card.querySelector('.fo-work-steps')!.textContent, ' 1m 23s');
  assert.equal(card.querySelector('.fo-work-label')!.textContent, 'Worked');
  assert.ok(!card.classList.contains('fo-active'), 'and the stale mark is dropped');
});

test('while a NEW turn works, an old card still marked active keeps its own end', async () => {
  // Fable review 2026-10-02: busy alone is a global flag. A stale card put
  // back while another turn runs must not tick from its old start.
  const { log, turn, paintCard } = await world(true);
  const stale = new El();
  stale.className = 'fo-work-card fo-active';
  stale.dataset['start'] = '0';
  stale.dataset['end'] = '83000';
  const header = new El();
  const label = new El();
  label.className = 'fo-work-label';
  const steps = new El();
  steps.className = 'fo-work-steps';
  header.append(label);
  header.append(steps);
  stale.append(header);
  log.append(stale);
  turn('user', 'you', 'next task');
  turn('trace', '', 'step of the new turn', '', null, null, true);
  const current = log.children.at(-1)!;
  current.dataset['start'] = '60000';
  paintCard(stale);
  paintCard(current);
  assert.equal(stale.querySelector('.fo-work-steps')!.textContent, ' 1m 23s', 'the old card shows when it ended');
  assert.ok(!stale.classList.contains('fo-active'), 'and loses the stale mark');
  assert.equal(current.querySelector('.fo-work-label')!.textContent, 'Working…');
  assert.equal(current.querySelector('.fo-work-steps')!.textContent, ' 30s', 'the current card runs on the live clock');
});

test('a card active while the view works still runs on the live clock', async () => {
  const { log, turn, paintCard } = await world(true);
  turn('trace', '', 'x', '', null, null, true);
  const card = log.children[0]!;
  card.dataset['start'] = '0';
  paintCard(card);
  assert.equal(card.querySelector('.fo-work-label')!.textContent, 'Working…');
  assert.equal(card.querySelector('.fo-work-steps')!.textContent, ' 1m 30s');
});

test('a finished card says how long it worked; an unknown count is left out, not zero', async () => {
  const { log, turn, paintCard } = await world();
  turn('trace', '', 'x', '', null, null, true);
  const card = log.children[0]!;
  card.dataset['start'] = '0';
  card.dataset['end'] = '83000';
  paintCard(card);
  assert.equal(card.querySelector('.fo-work-label')!.textContent, 'Worked');
  assert.equal(card.querySelector('.fo-work-steps')!.textContent, ' 1m 23s');
});

test('an open card shows where the work is now, and stays where the reader scrolled', async () => {
  // Owner, 2026-10-01: opening a running card landed on how the task began,
  // and the view kept going back there. He wants the tail, followed until he
  // scrolls -- then left alone where he is.
  const { log, turn } = await world(true);
  turn('user', 'you', 'fix it');
  for (let i = 0; i < 10; i++) turn('trace', '', `step ${i}`, '', null, null, true);
  const card = log.children[1]!;
  const header = card.children[0]!;
  const body = card.querySelector('.fo-work-body')!;
  const tail = () => body.scrollHeight - body.clientHeight;
  const step = (t: string) => turn('trace', '', t, '', null, null, true);
  const readerScrolls = (to: number, via = 'wheel') => {
    clock.t += 5_000;
    body.fire(via);
    body.scrollTop = to;
    body.fire('scroll');
  };
  assert.equal(body.tabIndex, -1, 'focusable by a click, so the keyboard scrolls it as the reader');

  // Off screen the browser put it back on its first line; opening is the tail.
  body.scrollTop = 0;
  (header.onclick as () => void)();
  assert.ok(card.classList.contains('fo-open'));
  assert.equal(body.scrollTop, tail(), 'opened on the tail');

  step('new while open');
  assert.equal(body.scrollTop, tail(), 'follows while nobody scrolls');

  // A scroll nobody made -- content-visibility resetting it -- stops nothing.
  clock.t += 5_000;
  body.scrollTop = 0;
  body.fire('scroll');
  step('after a reset');
  assert.equal(body.scrollTop, tail(), 'a reset is not the reader scrolling up');

  readerScrolls(40);
  assert.equal(body.dataset['follow'], 'no');
  assert.equal(body.dataset['readTop'], '40');
  step('while reading');
  assert.equal(body.scrollTop, 40, 'left where the reader is');

  readerScrolls(20, 'keydown');
  assert.equal(body.scrollTop, 20);
  assert.equal(body.dataset['follow'], 'no', 'the keyboard counts as the reader');

  readerScrolls(tail());
  assert.equal(body.dataset['follow'], 'yes', 'back at the tail it follows again');
  step('followed again');
  assert.equal(body.scrollTop, tail());

  // Fold with the reader up, reopen: the tail again, not where he left it.
  readerScrolls(10);
  (header.onclick as () => void)();
  (header.onclick as () => void)();
  assert.equal(body.scrollTop, tail(), 'reopened on the tail');
  assert.equal(body.dataset['follow'], 'yes');
});

test('a new step never throws the reader of an open card back to the start of the task', async () => {
  // Owner, 2026-10-01: reading up inside an open card, every new line threw
  // the view to the first line of the task. Each step re-appended the card,
  // and a re-inserted box loses its scroll (the fake El drops it, as Edge
  // does). The card moves now only when something sits under it, and keeps
  // the reader's place when it does.
  const { log, turn } = await world(true);
  turn('user', 'you', 'fix it');
  for (let i = 0; i < 10; i++) turn('trace', '', `step ${i}`, '', null, null, true);
  const card = log.children[1]!;
  const body = card.querySelector('.fo-work-body')!;
  const tail = () => body.scrollHeight - body.clientHeight;
  (card.children[0]!.onclick as () => void)();
  assert.equal(body.scrollTop, tail(), 'opened on the tail');

  clock.t += 5_000;
  body.fire('wheel');
  body.scrollTop = 40;
  body.fire('scroll');
  assert.equal(body.dataset['follow'], 'no');

  turn('trace', '', 'next step', '', null, null, true);
  assert.equal(body.scrollTop, 40, 'a step with the card already last moves nothing');

  // Narration lands under the card; the next step folds it in and brings the
  // card back to the bottom -- a real move, with the reader's place kept.
  turn('assistant', 'claude', 'Now the tests');
  turn('trace', '', 'run tests', '', null, null, true);
  assert.equal(log.lastElementChild, card);
  assert.equal(body.scrollTop, 40, 'moved, and still where the reader was');

  // Back at the tail, a move keeps following.
  clock.t += 5_000;
  body.fire('wheel');
  body.scrollTop = tail();
  body.fire('scroll');
  turn('assistant', 'claude', 'And commit');
  turn('trace', '', 'git commit', '', null, null, true);
  assert.equal(body.scrollTop, tail(), 'following, the move lands on the new tail');
});

test('a long drag on the card scrollbar is the reader scrolling, for as long as the button is down', async () => {
  // Owner, 2026-10-01: dragging the bar of a long open card. A press is
  // trusted for one second like a wheel was, so a slower drag stopped counting
  // as his and the next step pulled the card back to its tail under him.
  const { log, turn } = await world(true);
  turn('user', 'you', 'fix it');
  for (let i = 0; i < 10; i++) turn('trace', '', `step ${i}`, '', null, null, true);
  const card = log.children[1]!;
  const body = card.querySelector('.fo-work-body')!;
  (card.children[0]!.onclick as () => void)();

  docListeners.length = 0;
  body.fire('pointerdown');
  clock.t += 5_000; // a slow drag: long past the one second a press is trusted
  body.scrollTop = 30;
  body.fire('scroll');
  assert.equal(body.dataset['follow'], 'no', 'still the reader while the button is down');
  turn('trace', '', 'next step', '', null, null, true);
  assert.equal(body.scrollTop, 30, 'left where the drag put it');

  // Button up: a scroll nobody made changes nothing again.
  for (const [type, fn] of [...docListeners]) if (type === 'pointerup') fn();
  assert.equal(docListeners.length, 0, 'every end-of-press listener is taken off again');
  clock.t += 5_000;
  body.scrollTop = body.scrollHeight;
  body.fire('scroll');
  assert.equal(body.dataset['follow'], 'no', 'after the release, an unmade scroll is not the reader');
});

test('long words between two steps are clamped in the card like the steps; short ones are not', async () => {
  // Measured 2026-10-01: once tool results were clamped, a 560 px block of the
  // model's own words was the tallest thing left in the owner's open card.
  const { log, turn } = await world();
  turn('user', 'you', 'fix it');
  turn('trace', '', 'read a.ts', '', null, null, true);
  turn('assistant', 'claude', 'Short note.');
  turn('trace', '', 'read b.ts', '', null, null, true);
  turn('assistant', 'claude', 'x'.repeat(400));
  turn('trace', '', 'edit b.ts', '', null, null, true);
  const body = log.children[1]!.querySelector('.fo-work-body')!;
  const words = body.children.filter((c) => c.classList.contains('fo-assistant'));
  assert.equal(words.length, 2, 'both sentences folded into the card');
  assert.equal(words[0]!.querySelector('.fo-bubble')!.classList.contains('fo-clamp'), false);
  assert.equal(words[1]!.querySelector('.fo-bubble')!.classList.contains('fo-clamp'), true);
});

test('a question arriving over the stream moves the view only for a reader at the tail', async () => {
  // Owner, 2026-10-14: "u nekom trenutku samo snepuje i poleti gore i preskoči
  // deo teksta". turn() pinned EVERY live user turn to the top of the log --
  // the daemon's own "Popravi ga" brief, a colleague's message -- whatever the
  // reader was doing. Now it follows the rule every turn follows: the view
  // moves only for a reader already at the tail. The reader's own message is
  // followed to the tail by the composer (send), because sending is their act.
  let moved = 0;
  const note = () => void (moved += 1);
  const reading = await world(false, null, { atBottom: () => false, pinLog: note });
  reading.turn('user', 'colleague', 'a question from elsewhere');
  assert.equal(moved, 0, 'a reader up the log is left where they are');

  const atTail = await world(false, null, { atBottom: () => true, pinLog: note });
  atTail.turn('user', 'colleague', 'a question from elsewhere');
  assert.equal(moved, 1, 'a reader at the tail follows the question to the tail, like any other turn');
});
