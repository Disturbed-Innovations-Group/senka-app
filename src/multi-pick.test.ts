/**
 * Picking a Multi verb from the menu SELECTS it; the next Send carries it.
 *
 * The owner, 2026-10-11: "kad izaberem skjeter ... samo mi piše multi i to je
 * to". The menu click used to fire askAll at once, and with an empty composer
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
  asked: string[];
  asides: string[];
  state: { busy: boolean; sessionId: string };
}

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
  const asked: string[] = [];
  const asides: string[] = [];
  const state = { busy: false, sessionId: 's1' };
  const body = [
    'let multiNext = null;',
    'let multiFor = null;',
    'const MULTI_LABEL = { consensus: "Ask all", fanout: "Fan out", scatter: "Scatter" };',
    'const MULTI_HINT = { consensus: "h1", fanout: "h2", scatter: "h3" };',
    lift(src, 'setMultiNext'),
    lift(src, 'pickMulti'),
    // lift() starts at `function`, so the `async` before it is put back.
    `async ${lift(src, 'sendFromComposer')}`,
    'return { pickMulti, sendFromComposer, armed: () => multiNext };',
  ].join('\n');
  const made = new Function('multiFace', 'input', 'inputHint', 'send', 'askAll', 'askAside', 'state', body)(
    face,
    input,
    'Message',
    async () => { sent.push(input.value); return true; },
    async (mode: string) => { asked.push(mode); },
    async (q: string) => { asides.push(q); return true; },
    state,
  ) as Pick<Rig, 'pickMulti' | 'sendFromComposer' | 'armed'>;
  return { ...made, face, menu, input, sent, asked, asides, state };
}

test('picking Scatter with nothing typed selects it: the face says Scatter and the menu closes', async () => {
  const r = await rig();
  r.pickMulti('scatter');
  assert.equal(r.armed(), 'scatter');
  assert.equal(r.face.textContent, 'Scatter');
  assert.equal(r.face.armed, true);
  assert.equal(r.menu.open, false);
  assert.equal(r.input.focused, true, 'typing is the next thing, so the composer has focus');
  assert.deepEqual(r.asked, [], 'nothing fired on the click');
});

test('the next Send goes out as the picked verb; Fan out then clears, Scatter stays armed', async () => {
  const r = await rig();
  r.pickMulti('fanout');
  r.input.value = 'try it';
  await r.sendFromComposer();
  assert.deepEqual(r.asked, ['fanout']);
  assert.deepEqual(r.sent, [], 'not an ordinary turn');
  assert.equal(r.armed(), null, 'one-shot: the following message is ordinary');
  assert.equal(r.face.textContent, 'Multi');

  r.pickMulti('scatter');
  r.input.value = 'uradi to-do 20';
  await r.sendFromComposer();
  r.input.value = 'kreni';
  await r.sendFromComposer();
  assert.deepEqual(r.asked, ['fanout', 'scatter', 'scatter'], 'the confirmation goes out as Scatter too (owner, 2026-10-23)');
  assert.equal(r.face.textContent, 'Scatter');
});

test('a sticky Scatter is disarmed by opening another session', async () => {
  const src = await readFile(APP, 'utf8');
  // Not lift(): its `opts = {}` default closes the first brace pair at once.
  const at = src.indexOf('async function openSession(');
  const open = src.slice(at, at + 400);
  assert.ok(open.includes("(multiNext === 'scatter' || multiNext === 'subtasks' || multiNext === 'chat') && multiFor !== null && id !== multiFor) setMultiNext(null)"), 'openSession disarms a Scatter, Subtasks or Chat sent elsewhere');
});

test('Send with nothing typed keeps the selection', async () => {
  const r = await rig();
  r.pickMulti('fanout');
  await r.sendFromComposer();
  assert.equal(r.armed(), 'fanout');
  assert.deepEqual(r.asked, []);
});

test('picking the selected verb again clears it; picking another switches', async () => {
  const r = await rig();
  r.pickMulti('scatter');
  r.pickMulti('consensus');
  assert.equal(r.armed(), 'consensus');
  r.pickMulti('consensus');
  assert.equal(r.armed(), null);
  assert.equal(r.face.textContent, 'Multi');
});

test('the menu offers a visible way back to the ordinary Multi', async () => {
  const src = await readFile(APP, 'utf8');
  assert.match(src, /data-act="multi-off"[^>]*>Multi \(normal\)</, 'the menu has a Multi (normal) item');
  assert.match(src, /\[data-act="multi-off"\]'\)\.onclick = \(\) => \{ setMultiNext\(null\)/, 'it clears the armed verb');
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
  r.pickMulti('scatter');
  r.input.value = 'uradi to-do 20';
  assert.equal(await r.sendFromComposer(), false, 'every other verb still waits for the running turn');
  assert.deepEqual(r.asides, ['gde smo stali?']);
});

test('Chat stays armed after a send, like Scatter; Verify fires with nothing typed and then clears', async () => {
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
