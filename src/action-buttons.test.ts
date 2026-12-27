/** Action buttons (owner, 2026-10-30): actionButtons() is lifted out of web/app.js and RUN. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { answerShapeInstruction } from './agent-loop.ts';
import { deriveTurnSummary } from './turn-summary.ts';
import { sessionDocParts } from './plan-doc.ts';

type Fn = (t: unknown) => { text: string; buttons: { label: string; send: string }[] };

const app = (): Promise<string> => readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');

/** The source of one function of web/app.js, by its name. */
function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is no longer in web/app.js`);
  let depth = 0;
  for (let i = src.indexOf('{', head); i < src.length; i++) {
    if (src[i] === '{') depth++;
    if (src[i] === '}' && --depth === 0) return src.slice(head, i + 1);
  }
  throw new Error(`${name}() has unbalanced braces`);
}

async function load(): Promise<Fn> {
  return new Function(`${lift(await app(), 'actionButtons')}\nreturn actionButtons;`)() as Fn;
}

const mark = (l: string, s: string) => `<!-- senka:action ${JSON.stringify({ label: l, send: s })} -->`;

test('good markers become buttons and leave no trace in the text', async () => {
  const f = await load();
  const r = f(`Option B is faster. ${mark('Primeni B', 'Primeni varijantu B')}\nOption A. ${mark('A', 'Primeni A')}`);
  assert.deepEqual(r.buttons, [{ label: 'Primeni B', send: 'Primeni varijantu B' }, { label: 'A', send: 'Primeni A' }]);
  assert.equal(r.text, 'Option B is faster.\nOption A.');
});

test('a broken marker gives no button and keeps the words; more than three are cut', async () => {
  const f = await load();
  assert.equal(f('Hi <!-- senka:action {nope} --> there').buttons.length, 0);
  assert.equal(f(Array.from({ length: 5 }, (_, i) => mark(`b${i}`, 'x')).join('\n')).buttons.length, 3);
  assert.deepEqual(f(undefined), { text: '', buttons: [] });
});

test('the turn summary never shows a marker, and workers are told how to write one', () => {
  const report = `1. **Šta se desilo:** Test.\n\n2. **Koji je problem:** Nema. ${mark('X', 'y')}\n\n3. **Zašto se desio:** a\n\n4. **Kako se rešava:** b\n\n5. **Šta predlažem dalje:** Uradi B. ${mark('B', 'Uradi B')}`;
  assert.ok(!JSON.stringify(deriveTurnSummary(report)).includes('senka:action'));
  assert.match(answerShapeInstruction('sr'), /senka:action/);
});

test('the Report and Plan pages never carry a marker', () => {
  const m = mark('B', 'Uradi B');
  const parts = sessionDocParts([
    { t: 'user', by: 'person', text: 'x' },
    { t: 'outcome', status: 'done', report: `Uradi B. ${m}`, plan: `1. Korak ${m}` },
  ] as never);
  assert.ok(parts.report !== null && parts.report.includes('Uradi B.'));
  assert.ok(!JSON.stringify(parts).includes('senka:action'));
});

// ------------------------------------------------- "Pokreni plan" under every plan

/** Enough DOM for appendSessionPages(): a tree, datasets, and the one selector it asks. */
class El {
  className = '';
  type = '';
  textContent = '';
  disabled = false;
  dataset: Record<string, string> = {};
  children: El[] = [];
  onclick: (() => void) | null = null;
  append(...c: El[]) {
    this.children.push(...c);
  }
  /** Every `[data-action-btn]` under this element, in order. */
  offers(): El[] {
    return this.children.flatMap((c) => [...('actionBtn' in c.dataset ? [c] : []), ...c.offers()]);
  }
  querySelector(sel: string): El | null {
    if (sel === '.fo-evidence-ref') return null;
    assert.equal(sel, '[data-action-btn]');
    return this.offers()[0] ?? null;
  }
  /** Every text under this element, in order. */
  texts(): string[] {
    return [...(this.textContent === '' ? [] : [this.textContent]), ...this.children.flatMap((c) => c.texts())];
  }
  /** As a browser: a disabled button takes no click. */
  click() {
    if (!this.disabled) this.onclick?.();
  }
}

/** appendSessionPages() out of web/app.js, with the page's composer stood in for. */
async function sessionPages() {
  const src = await app();
  const sent: string[] = [];
  const input = { value: '' };
  const draw = new Function(
    'document', 'tr', 'input', 'send', 'openPlanDoc', 'openPlanPage', 'mediaList', 'mediaCard', 'state',
    `${lift(src, 'appendSessionPages')}\nreturn appendSessionPages;`,
  )({ createElement: () => new El() }, (_en: string, sr: string) => sr, input, () => void sent.push(input.value), () => {}, () => {}, (m?: unknown[]) => m ?? [], (m: { title: string }) => Object.assign(new El(), { textContent: m.title }), { sessionId: 'work' }) as (
    box: El,
    outcome: { report?: string; plan?: string; media?: { url: string; kind: string; title: string; gallery?: true }[] },
  ) => void;
  return { src, sent, draw };
}

test('a plan the model wrote no button for still ends with "Pokreni plan", and one tap sends it once (owner, 2026-12-05)', async () => {
  const { src, sent, draw } = await sessionPages();
  // The case that showed no button: the plan is in done's `plan`, the report carries no senka:action marker.
  const box = new El();
  draw(box, { report: 'Plan je ispod i na stranici Plan.', plan: '1. **Faza 1** — raspored.' });
  const offers = box.offers();
  assert.deepEqual(offers.map((b) => b.textContent), ['Pokreni plan']);
  offers[0]!.click();
  offers[0]!.click();
  assert.deepEqual(sent, ['Pokreni plan. Izvedi ga ceo, fazu po fazu, do kraja.'], 'a second tap sends nothing');
  assert.equal(offers[0]!.disabled, true);
  // Drawn by the one function both the live answer and a reopened session call.
  assert.match(src, /appendSessionPages\(el, e\);/, 'the live answer');
  assert.match(src, /appendSessionPages\(box, r\);/, 'a reopened session');
  // And it goes stale like every offer once the owner speaks.
  assert.ok(src.includes("if (kind === 'user') for (const o of log.querySelectorAll('[data-action-btn]')) o.disabled = true;"));
  assert.match(answerShapeInstruction('sr'), /Senka itself draws a "Run plan" button under every plan, so never write one yourself/);
});

test('a plan whose answer already has the model\'s own button keeps that one alone', async () => {
  const { draw } = await sessionPages();
  const box = new El();
  const own = new El();
  own.dataset['actionBtn'] = '';
  own.textContent = 'Uradi plan';
  box.append(own);
  draw(box, { report: 'Plan je ispod.', plan: '1. Faza 1' });
  assert.deepEqual(box.offers().map((b) => b.textContent), ['Uradi plan']);
});

test('an answer that is not a plan gets no "Pokreni plan"', async () => {
  const { draw } = await sessionPages();
  for (const outcome of [{ report: 'Gotovo.' }, { report: 'Gotovo.', plan: '  ' }]) {
    const box = new El();
    draw(box, outcome);
    assert.equal(box.children.length, 0, 'nothing is drawn under it');
  }
  // Its session-page button is as before, and no plan button beside it.
  const box = new El();
  draw(box, { report: '5. **Šta sledi:** Ništa.\n\nDokazi su na stranici sesije.' });
  assert.deepEqual(box.texts(), ['Stranica', 'Izveštaj, slike i dokazi', 'Otvori stranicu']);
  assert.equal(box.offers().length, 0);
});

test('a gallery the session published is in the session page, so the answer offers one page, not two (owner, 2026-12-26)', async () => {
  const { draw } = await sessionPages();
  const gallery = { url: 'https://h/p/pre-posle?t=x', kind: 'page', title: 'Pre i posle', gallery: true as const };
  const other = { url: 'https://h/p/varijante?t=y', kind: 'page', title: 'Varijante' };
  const report = 'Gotovo.\n\nDokazi su na stranici sesije.';
  const one = new El();
  draw(one, { report, media: [gallery] });
  assert.deepEqual(one.texts(), ['Stranica', 'Izveštaj, slike i dokazi', 'Otvori stranicu']);
  const two = new El();
  draw(two, { report, media: [gallery, other] });
  assert.deepEqual(two.texts(), ['Stranice', 'Izveštaj, slike i dokazi', 'Otvori stranicu', 'Varijante'], 'a different page keeps its card');
  // No session page to hold it: the gallery is then the one page.
  const alone = new El();
  draw(alone, { report: 'Gotovo.', media: [gallery] });
  assert.deepEqual(alone.texts(), ['Stranica', 'Pre i posle']);
});

test('TODO -791: the closing line after the points opens the session page in any language; other closing text stays text', async () => {
  /** Enough DOM for renderPoints(): elements that keep their class, text and children. */
  class Dom {
    className = '';
    dir = '';
    href = '';
    textContent = '';
    onclick: unknown = null;
    classList = { add: (): void => {} };
    kids: Dom[] = [];
    append(...c: Dom[]): void {
      this.kids.push(...c);
    }
    refs(): string[] {
      return [...(this.className.includes('fo-evidence-ref') ? [this.textContent] : []), ...this.kids.flatMap((k) => k.refs())];
    }
  }
  const renderPoints = new Function(
    'document', 'renderAnswerText', 'linkPlanPhrase', 'openPlanDoc',
    `${lift(await app(), 'renderPoints')}\nreturn renderPoints;`,
  )({ createElement: () => new Dom() }, (n: Dom, t: string) => void (n.textContent = t), () => {}, () => {}) as (node: Dom, text: string) => boolean;
  const drawn = (text: string): string[] => {
    const box = new Dom();
    assert.equal(renderPoints(box, text), true);
    return box.refs();
  };
  const points = (n: number): string => Array.from({ length: n }, (_x, i) => `${i + 1}. **Punkt ${i + 1}:** Ein Satz dazu.`).join('\n\n');

  assert.deepEqual(drawn(`${points(6)}\n\nDie Nachweise stehen auf der Sitzungsseite.`), ['Die Nachweise stehen auf der Sitzungsseite.']);
  assert.deepEqual(drawn(`${points(6)}\n\nDokazi su na stranici sesije.`), ['Dokazi su na stranici sesije.']);
  // The answer ends on its last point, or on something that is not that one sentence.
  assert.deepEqual(drawn(points(6)), []);
  assert.deepEqual(drawn(`${points(6)}\n\n${'Ein langer Absatz, der noch etwas erklärt. '.repeat(4)}`), []);
  assert.deepEqual(drawn(`${points(6)}\n\n- eine Liste\n- mit zwei Zeilen`), []);
  assert.deepEqual(drawn(`${points(6)}\n\nNoch offen: der zweite Teil.`), []);
  // A short list with a bold start is not the six points.
  assert.deepEqual(drawn(`${points(2)}\n\nSag Bescheid.`), []);
});

test('TODO -811: a list under the points is drawn as its items, and `code` as code without its backticks', async () => {
  /** Enough DOM for renderPoints() and renderAnswerText(): elements that keep their tag and children. */
  class El {
    tag: string;
    className = '';
    dir = '';
    textContent = '';
    classList = { add: (): void => {} };
    kids: (El | string)[] = [];
    constructor(tag: string) {
      this.tag = tag;
    }
    append(...c: (El | string)[]): void {
      this.kids.push(...c);
    }
    get text(): string {
      return this.kids.map((k) => (typeof k === 'string' ? k : k.text)).join('');
    }
    all(tag: string): El[] {
      return this.kids.flatMap((k) => (typeof k === 'string' ? [] : [...(k.tag === tag ? [k] : []), ...k.all(tag)]));
    }
  }
  const src = await app();
  const renderPoints = new Function(
    'document', 'renderText', 'linkPlanPhrase', 'openPlanDoc',
    `${lift(src, 'renderAnswerText')}\n${lift(src, 'renderPoints')}\nreturn renderPoints;`,
  )({ createElement: (tag: string) => new El(tag) }, (n: El, t: string) => n.append(t), () => {}, () => {}) as (node: El, text: string) => boolean;
  const box = new El('div');
  const answer = '1. **Ponuda:** Knjiga ima `96` strana.\n\n2. **Rok:** Deset radnih dana.\n\n- papir 130 g, mat\n- tvrdi povez\n- rok od `deset` radnih dana';
  assert.equal(renderPoints(box, answer), true);
  assert.deepEqual(box.all('li').map((li) => li.text), ['papir 130 g, mat', 'tvrdi povez', 'rok od deset radnih dana']);
  assert.deepEqual(box.all('code').map((c) => c.text), ['96', 'deset']);
  assert.equal(box.text, 'Knjiga ima 96 strana.Deset radnih dana.papir 130 g, mattvrdi povezrok od deset radnih dana', 'no dash and no backtick is left in what is read');
  // One dash line at the very end is a list too, not the closing sentence that opens the session page.
  const six = new El('div');
  assert.equal(renderPoints(six, `${Array.from({ length: 6 }, (_x, i) => `${i + 1}. **Tačka ${i + 1}:** Rečenica.`).join('\n\n')}\n\n- jedna stavka`), true);
  assert.deepEqual(six.all('li').map((li) => li.text), ['jedna stavka']);
  assert.deepEqual(six.all('a'), []);
});
