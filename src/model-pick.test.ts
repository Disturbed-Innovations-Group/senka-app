/**
 * The model choice under late answers. The daemon tells every tab about a new
 * choice, the one that made it too, and a vendor's versions arrive when they
 * arrive; neither may undo what the person clicked meanwhile.
 *
 * The code is lifted out of web/app.js and RUN on small fake selects, the way
 * quiet-main.test.ts does it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'web', 'app.js');

function select(...values: string[]) {
  let at = '';
  const options = values.map((value) => ({ value }));
  return {
    options, disabled: false,
    get value() { return at; },
    // As in a browser: a value that is not in the list selects nothing.
    set value(v: string) { at = options.some((o) => o.value === v) ? v : ''; },
    replaceChildren() { options.length = 0; at = ''; },
    append(o: { value: string }) { options.push(o); },
  };
}

async function picker() {
  const src = await readFile(APP, 'utf8');
  const cut = (from: string, to: string): string => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    assert.ok(a !== -1 && b !== -1, `${from} ... ${to} is no longer in web/app.js`);
    return src.slice(a, b);
  };
  const code = cut('let modelIdsAsked = 0;', '/**\n   * The model menu, drawn')
    + cut('const syncPick = () => {', 'renderPick();\n  // The picker shows')
    + cut('let pickTurn = 0;', 'const micBtn');
  const lists: { provider: string; answer: (models: string[]) => void }[] = [];
  const posts: { url: string; pick: unknown }[] = [];
  const env = {
    modelSel: select('', 'claude', 'gpt'), modelIdSel: select(''), effortSel: select('', 'low', 'high'),
    state: { sessionId: 'a', pinned: null, status: { all: [] } },
    document: { createElement: () => ({ value: '', textContent: '' }) },
    host: {
      api: (url: string, init?: { body: string }) => {
        if (init) { posts.push({ url, pick: JSON.parse(init.body).pick }); return Promise.resolve({}); }
        return new Promise((r) => lists.push({ provider: url.split('/')[3]!, answer: (models) => r({ models }) }));
      },
    },
    renderPick: () => {}, turn: () => {}, providerRecovery: () => null, beginRecovery: () => {},
  };
  const made = new Function(...Object.keys(env), `${code}; return { applyPick, pickModel };`)(...Object.values(env)) as { applyPick: (p: unknown) => Promise<void>; pickModel: () => void };
  const settle = () => new Promise((r) => setImmediate(r));
  const shown = () => [env.modelSel.value, env.modelIdSel.value, env.effortSel.value];
  return { ...env, ...made, lists, posts, settle, shown };
}

test('the echo of a vendor choice does not empty the versions under the next click', async () => {
  const p = await picker();
  p.modelSel.value = 'claude';
  p.pickModel();
  p.lists[0]!.answer(['opus', 'fable']);
  await p.settle();
  const echo = p.applyPick({ provider: 'claude' });
  assert.equal(p.modelIdSel.options.length, 3, 'the list is still there while the echo is handled');
  await echo;
  assert.equal(p.lists.length, 1, 'and was not asked for again');
});

test('a choice made while an older one is being applied stays', async () => {
  const p = await picker();
  const old = p.applyPick({ provider: 'claude', model: 'opus', effort: 'high' });
  // "Any model", then the same vendor again on its automatic version: "opus" is in the list, and must not come back.
  for (const vendor of ['', 'claude']) {
    p.modelSel.value = vendor;
    p.pickModel();
  }
  p.lists[1]!.answer(['opus']);
  await p.settle();
  p.lists[0]!.answer(['opus']);
  await old;
  assert.deepEqual(p.shown(), ['claude', '', '']);
  assert.deepEqual(p.modelIdSel.options.map((o) => o.value), ['', 'opus'], 'and the slower list is not added to it');
});

test('a vendor is saved to the session it was picked in, not to the one opened meanwhile', async () => {
  const p = await picker();
  p.modelSel.value = 'claude';
  p.pickModel();
  p.state.sessionId = 'b';
  const opened = p.applyPick({ provider: 'gpt', model: 'sol', effort: 'low' });
  p.lists[0]!.answer(['opus']);
  p.lists[1]!.answer(['sol']);
  await opened;
  await p.settle();
  assert.deepEqual(p.posts, [{ url: '/api/session/a/mode', pick: { provider: 'claude' } }]);
  assert.deepEqual(p.shown(), ['gpt', 'sol', 'low']);
});

test('a model reads as a name, not as an id', async () => {
  const src = await readFile(APP, 'utf8');
  const body = /const modelLabel = ([\s\S]*?\n {2}\});/.exec(src)?.[1];
  assert.ok(body, 'modelLabel is no longer in web/app.js');
  const label = new Function(`return ${body}`)() as (id: string) => string;
  const said = { 'claude-opus-5-6': 'Opus 5.6', 'gpt-6.2-sol': '6.2 Sol', 'claude-haiku-4-5-20251001': 'Haiku 4.5 20251001', 'k3.1-pro': 'K3.1 Pro', 'kimi-for-coding': 'Kimi For Coding', '': '' };
  for (const [id, name] of Object.entries(said)) assert.equal(label(id), name);
});
