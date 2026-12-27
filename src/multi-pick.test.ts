/**
 * Picking a Multi mode from the menu SELECTS it; the next Send carries it.
 *
 * The owner, 2026-10-11: "kad izaberem skjeter ... samo mi piše multi i to je
 * to". The menu click used to fire the mode at once, and with an empty composer
 * that returned without a word -- nothing selected, face still "Multi".
 *
 * Behaviour, so the functions are LIFTED out of web/app.js and run against
 * fakes (the shortcuts.test.ts way). A source assertion that the face text
 * changes would prove nothing about what the next Send does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

function lift(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} must exist in app.js`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name} never closes`);
}

interface Rig {
  pickMulti(mode: string): void;
  sendFromComposer(): Promise<unknown>;
  armed(): string | null;
  face: { textContent: string; armed: boolean };
  menu: { open: boolean };
  input: { value: string; focused: boolean; placeholder: string };
  sent: string[];
  /** `send(true)`: the messages that went out as Plan. */
  planned: string[];
  /** What the next send() answers: false is a message the daemon refused. */
  sendOk: { value: boolean };
  asked: string[];
  asides: string[];
  state: { busy: boolean; sessionId: string; chatSession?: boolean };
}

test('Chat sends free text for server routing and keeps explicit plan mode', async () => {
  const r = await rig();
  r.state.chatSession = true;
  for (const message of ['kreni', 'Prebaci na Multiplan i kreni', 'My answers to your questions: B', 'sprovedi plan']) {
    r.input.value = message;
    await r.sendFromComposer();
  }
  r.pickMulti('plan');
  r.input.value = 'kreni';
  await r.sendFromComposer();
  assert.deepEqual(r.asked, []);
  assert.deepEqual(r.planned, ['Prebaci na Multiplan i kreni', 'My answers to your questions: B', 'kreni']);
  assert.deepEqual(r.sent, ['kreni', 'sprovedi plan']);
  assert.equal(r.armed(), 'chat');
});

async function rig(): Promise<Rig> {
  const src = await readFile(APP, 'utf8');
  const menu = { open: true };
  const face = {
    textContent: 'Multi',
    armed: false,
    toggleAttribute(_n: string, on: boolean) { this.armed = on; },
    closest: () => menu,
  };
  const input = {
    value: '',
    focused: false,
    placeholder: 'Message',
    setAttribute(_n: string, v: string) { this.placeholder = v; },
    focus() { this.focused = true; },
  };
  const sent: string[] = [];
  const planned: string[] = [];
  const sendOk = { value: true };
  const asked: string[] = [];
  const asides: string[] = [];
  const state = { busy: false, sessionId: 's1' };
  const body = [
    'let multiNext = null;',
    'let multiFor = null;',
    // The real names, lifted with the rest: the face must say what the menu says.
    /const MULTI_LABEL = \{[^}]*\};/.exec(src)![0],
    lift(src, 'multiWhen'),
    lift(src, 'multiHint'),
    lift(src, 'setMultiNext'),
    lift(src, 'pickMulti'),
    // lift() starts at `function`, so the `async` before it is put back.
    `async ${lift(src, 'sendFromComposer')}`,
    'return { pickMulti, sendFromComposer, armed: () => multiNext };',
  ].join('\n');
  const made = new Function('multiFace', 'input', 'inputHint', 'send', 'sendMulti', 'askAside', 'state', 'tr', body)(
    face,
    input,
    'Message',
    async (plan = false) => { (plan ? planned : sent).push(input.value); return sendOk.value; },
    async (mode: string) => { asked.push(mode); },
    async (q: string) => { asides.push(q); return true; },
    state,
    (en: string) => en,
  ) as Pick<Rig, 'pickMulti' | 'sendFromComposer' | 'armed'>;
  return { ...made, face, menu, input, sent, planned, sendOk, asked, asides, state };
}

test('picking Split work with nothing typed selects it: the face says so, the box says when it is used, and the menu closes', async () => {
  const r = await rig();
  r.pickMulti('subtasks');
  assert.equal(r.armed(), 'subtasks');
  assert.equal(r.face.textContent, 'Split work');
  assert.match(r.input.placeholder, /^Split work: For a big job with independent parts/);
  assert.equal(r.face.armed, true);
  assert.equal(r.menu.open, false);
  assert.equal(r.input.focused, true, 'typing is the next thing, so the composer has focus');
  assert.deepEqual(r.asked, [], 'nothing fired on the click');
});

test('the next Send goes out as the picked mode; Same task to all then clears, Split work stays armed', async () => {
  const r = await rig();
  r.pickMulti('fanout');
  r.input.value = 'try it';
  await r.sendFromComposer();
  assert.deepEqual(r.asked, ['fanout']);
  assert.deepEqual(r.sent, [], 'not an ordinary turn');
  assert.equal(r.armed(), null, 'one-shot: the following message is ordinary');
  assert.equal(r.face.textContent, 'Multi');

  r.pickMulti('subtasks');
  r.input.value = 'uradi to-do 20';
  await r.sendFromComposer();
  r.input.value = 'kreni';
  await r.sendFromComposer();
  assert.deepEqual(r.asked, ['fanout', 'subtasks', 'subtasks'], 'the confirmation goes out as Split work too (owner, 2026-10-23)');
  assert.equal(r.face.textContent, 'Split work');
});

test('Plan is for ONE message: it goes out as an ordinary send marked as a plan, and switches itself off', async () => {
  const r = await rig();
  r.pickMulti('plan');
  assert.equal(r.face.textContent, 'Plan');
  r.input.value = 'kako bismo ovo uradili?';
  assert.equal(await r.sendFromComposer(), true);
  assert.deepEqual(r.planned, ['kako bismo ovo uradili?']);
  assert.deepEqual(r.asked, [], 'not through the several-model route');
  assert.equal(r.armed(), null, 'the next message is ordinary');
  assert.equal(r.face.textContent, 'Multi');
  r.input.value = 'Pokreni plan.';
  await r.sendFromComposer();
  assert.deepEqual(r.sent, ['Pokreni plan.'], 'and it goes out as work');
});

test('a Plan message the daemon refused is still a Plan question: the mode comes back with the words', async () => {
  const r = await rig();
  r.pickMulti('plan');
  r.input.value = 'isplaniraj';
  r.sendOk.value = false;
  assert.equal(await r.sendFromComposer(), false);
  assert.equal(r.armed(), 'plan', 'sent again unarmed it would be carried out, not planned');
  // And while a turn runs nothing is sent at all: Plan never joins a running turn.
  r.sendOk.value = true;
  r.state.busy = true;
  assert.equal(await r.sendFromComposer(), false);
  assert.deepEqual(r.planned, ['isplaniraj'], 'only the first, refused try reached send');
  assert.equal(r.armed(), 'plan');
});

test('a sticky mode is disarmed by opening another session', async () => {
  const src = await readFile(APP, 'utf8');
  // Not lift(): its `opts = {}` default closes the first brace pair at once.
  const at = src.indexOf('async function openSession(');
  const open = src.slice(at, at + 400);
  assert.ok(open.includes("(multiNext === 'subtasks' || multiNext === 'chat') && multiFor !== null && id !== multiFor) setMultiNext(null)"), 'openSession disarms a Split work or Chat sent elsewhere');
});

test('Send with nothing typed keeps the selection', async () => {
  const r = await rig();
  r.pickMulti('fanout');
  await r.sendFromComposer();
  assert.equal(r.armed(), 'fanout');
  assert.deepEqual(r.asked, []);
});

test('picking the selected mode again clears it; picking another switches', async () => {
  const r = await rig();
  r.pickMulti('subtasks');
  r.pickMulti('consensus');
  assert.equal(r.armed(), 'consensus');
  r.pickMulti('consensus');
  assert.equal(r.armed(), null);
  assert.equal(r.face.textContent, 'Multi');
});

test('the menu offers a visible way back to the ordinary Multi', async () => {
  const src = await readFile(APP, 'utf8');
  assert.match(src, /data-act="multi-off"[^>]*>Multi \(normal\)</, 'the menu has a Multi (normal) item');
  assert.match(src, /\[data-act="multi-off"\]'\)\.onclick = \(\) => \{ setMultiNext\(null\)/, 'it clears the armed mode');
});

test('the menu is three groups of eight modes, each with one sentence on when to use it, in both languages', async () => {
  const src = await readFile(APP, 'utf8');
  const menu = /<details[^>]*data-menu="multi"[\s\S]*?<\/details>/.exec(src)![0];
  // The order on screen: think, work, check.
  const order = [...menu.matchAll(/data-(?:multi-group|act)="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ['multi-off', 'think', 'light-chat', 'plan-once', 'light-research', 'consensus', 'work', 'subtasks', 'fan-out', 'check', 'light-review', 'light-verify']);
  for (const gone of ['ask-all', 'scatter', 'light-debate']) assert.ok(!menu.includes(`data-act="${gone}"`), `${gone} left the menu`);

  const label = new Function(`${/const MULTI_LABEL = \{[^}]*\};/.exec(src)![0]} return MULTI_LABEL;`)() as Record<string, string>;
  assert.deepEqual(label, { chat: 'Chat', plan: 'Plan', research: 'Research', consensus: 'Consensus', subtasks: 'Split work', fanout: 'Same task to all', review: 'Review', verify: 'Verify' });
  const act = new Function(`${/const MULTI_ACT = \{[^}]*\};/.exec(src)![0]} return MULTI_ACT;`)() as Record<string, string>;
  assert.deepEqual(Object.keys(act), Object.keys(label), 'every mode has its button');
  for (const a of Object.values(act)) assert.ok(menu.includes(`data-act="${a}"`), `${a} is in the menu`);

  for (const [lang, pick] of [['en', (en: string) => en], ['sr', (_en: string, sr: string) => sr]] as const) {
    const when = new Function('tr', `${lift(src, 'multiWhen')} return multiWhen;`)(pick) as (mode: string) => string;
    for (const mode of Object.keys(label)) {
      const line = when(mode);
      assert.ok(line.length > 30, `${mode} says when it is used (${lang})`);
      assert.equal((line.match(/[.!?](?:\s|$)/g) ?? []).length, 1, `${mode} is ONE sentence (${lang}): ${line}`);
    }
  }
  // Drawn at mount, and again when the status brings the person's language.
  assert.equal((src.match(/^\s*labelMulti\(\);$/gm) ?? []).length, 2);
});

test('Chat sent while a turn runs is a side question answered at once, not text held in the box', async () => {
  const r = await rig();
  r.pickMulti('chat');
  r.state.busy = true;
  r.input.value = 'gde smo stali?';
  assert.equal(await r.sendFromComposer(), true);
  assert.deepEqual(r.asides, ['gde smo stali?'], 'the question went out beside the running turn');
  assert.deepEqual(r.asked, [], 'no second turn is asked of a busy session');
  assert.equal(r.armed(), 'chat');
  r.pickMulti('subtasks');
  r.input.value = 'uradi to-do 20';
  assert.equal(await r.sendFromComposer(), false, 'every other mode still waits for the running turn');
  assert.deepEqual(r.asides, ['gde smo stali?']);
});

test('Chat stays armed after a send, like Split work; Verify fires with nothing typed and then clears', async () => {
  const r = await rig();
  r.pickMulti('chat');
  r.input.value = 'kako radi merge red?';
  await r.sendFromComposer();
  assert.deepEqual(r.asked, ['chat']);
  assert.equal(r.armed(), 'chat', 'Chat is a mode for the session, not one message');
  r.pickMulti('verify');
  r.input.value = '';
  await r.sendFromComposer();
  assert.deepEqual(r.asked, ['chat', 'verify'], 'an empty Verify still runs the check');
  assert.equal(r.armed(), null);
});

test('a chat is the box alone: no bar above it, and Multi keeps only the modes that change nothing', async () => {
  const src = await readFile(APP, 'utf8');
  const css = await readFile(join(dirname(APP), 'app.css'), 'utf8');
  const hidden = /((?:\[data-chat\] [^,{]+,?\s*)+)\{ display: none; \}/.exec(css)?.[1] ?? '';
  for (const gone of ['.fo-branch', 'multi-off', '"work"', 'subtasks', 'fan-out', '"check"', 'light-review', 'light-verify']) assert.ok(hidden.includes(gone), `${gone} is hidden in a chat`);
  for (const kept of ['light-chat', 'plan-once', 'light-research', 'consensus', 'think']) assert.ok(!hidden.includes(kept), `${kept} stays`);

  // The mark the rule hangs on follows the conversation, both ways.
  const marks: boolean[] = [];
  const state = { sessionId: 's1' };
  new Function('state', 'root', 'setMultiNext', `let multiFor = null, multiNext = null; ${lift(src, 'setConversation')} setConversation(true); setConversation(false);`)(
    state, { toggleAttribute: (_n: string, on: boolean) => marks.push(on) }, () => {});
  assert.deepEqual(marks, [true, false]);

  // Shift+Tab in a chat never arms a mode the menu no longer shows.
  const seen: (string | null)[] = [];
  const cycle = new Function('state', 'seen', `${/const MULTI_CYCLE = [^;]*;/.exec(src)![0]} let multiNext = 'chat'; function setMultiNext(m) { multiNext = m; seen.push(m); } ${lift(src, 'cycleMulti')} return cycleMulti;`)({ chatSession: true }, seen) as () => void;
  for (let i = 0; i < 4; i++) cycle();
  assert.deepEqual(seen, ['plan', 'research', 'consensus', 'chat']);
});
