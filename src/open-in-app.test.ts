/** The selected rail row's "Open in <app>" button: that session's generator page on the site. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readBridgeConfig } from './copilot-bridge.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

async function shipped() {
  const read = await readBridgeConfig(join(root, 'config', 'copilot-bridge.json'), { STVORIO_MCP_KEY_PROD: 'k' });
  assert.ok('config' in read);
  return read.config;
}

async function links(status: unknown, sessionId: string | null) {
  const src = await readFile(join(root, 'web', 'app.js'), 'utf8');
  // From its head to the next function's comment: the body holds braces inside strings, balanced or not.
  const from = src.indexOf('function generatorLinks(');
  const body = src.slice(from, src.indexOf('/** On the selected rail row', from));
  // eslint-disable-next-line no-new-func -- run the shipped code
  return (new Function(`${body}\nreturn generatorLinks;`)() as (s: unknown, id: string | null) => { url: string }[])(status, sessionId);
}

const F = '11111111-2222-3333-4444-555555555555';
const G = '99999999-2222-3333-4444-555555555555';

test('every generator of the shipped config has a page on the production site', async () => {
  const pages = (await shipped()).pages ?? {};
  assert.deepEqual(Object.keys(pages).sort(), ['audio', 'image', 'model', 'storyboard', 'video']);
  for (const url of Object.values(pages)) assert.match(url, /^https:\/\/www\.stvorio\.com\/[a-z-]+\/\{folder\}$/);
});

test('one link per generator and folder of the open session, newest first', async () => {
  const copilotPages = (await shipped()).pages;
  const row = (sessionId: string, generator: string, id: string, updatedAt: string) => ({ sessionId, generator, folder: { id, title: 'Hero' }, updatedAt });
  const s = { copilotPages, copilotSessions: [row('a', 'image', F, '1'), row('a', 'video', F, '3'), row('a', 'video', F, '2'), row('b', 'model', G, '4')] };
  assert.deepEqual((await links(s, 'a')).map((l) => l.url), [
    `https://www.stvorio.com/video-generator/${F}`,
    `https://www.stvorio.com/image-generator/${F}`,
  ]);
  assert.deepEqual(await links(s, null), []);
});

test('without the app list the recorded place is used; a bad folder id or unknown generator gives no link', async () => {
  const copilotPages = (await shipped()).pages;
  const at = (generator: string, folderId?: string) => ({ copilotPages, sessions: [{ id: 'a', copilotPlace: { generator, folderId, folder: 'Hero' } }] });
  assert.deepEqual((await links(at('model', F), 'a')).map((l) => l.url), [`https://www.stvorio.com/model-generator/${F}`]);
  assert.deepEqual(await links(at('model', '../x'), 'a'), []);
  assert.deepEqual(await links(at('model'), 'a'), []);
  assert.deepEqual(await links(at('constructor', F), 'a'), []);
});

test('the button hangs on the selected row only, and the right panel has none', async () => {
  const src = await readFile(join(root, 'web', 'app.js'), 'utf8');
  const from = src.indexOf('function generatorLinks(');
  const body = src.slice(from, src.indexOf('* The Servers card', from)).replace(/\/\*\*\s*$/, '');
  type El = { className: string; href?: string; textContent?: string; children: El[]; append(...c: El[]): void; setAttribute(k: string, v: string): void };
  const el = (): El => ({ className: '', children: [], append(...c) { this.children.push(...c); }, setAttribute(k: string, v: string) { (this as unknown as Record<string, string>)[k] = v; } });
  const state = { sessionId: 'a', status: { copilotProduct: 'Stvorio', copilotPages: (await shipped()).pages, sessions: ['a', 'b'].map((id) => ({ id, copilotPlace: { generator: 'video', folderId: F, folder: 'Hero' } })) } };
  // eslint-disable-next-line no-new-func -- run the shipped code
  const add = new Function('state', 'document', 'host', `${body}
return appendOpenInApp;`)(state, { createElement: el }, {}) as (row: El, id: string) => void;
  const [selected, other] = [el(), el()];
  add(selected, 'a');
  add(other, 'b');
  assert.deepEqual(selected.children[0]?.children.map((a) => [a.textContent ?? '', a.href]), [['', `https://www.stvorio.com/video-generator/${F}`]]);
  assert.equal(selected.children[0]?.children[0]?.className, 'fo-btn fo-app-stvorio');
  assert.equal((selected.children[0]?.children[0] as unknown as Record<string, string>)['aria-label'], 'Open in Stvorio: this Video generator (Hero)');
  assert.equal(other.children.length, 0);
  assert.doesNotMatch(src, /data-link-open|renderOpenInApp/);
});
