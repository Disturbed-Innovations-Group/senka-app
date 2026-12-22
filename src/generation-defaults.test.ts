import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  builtIn, genDefaultsRoute, NO_DEFAULTS, parseCatalog, parseGenDefaults, readGenDefaults, resolveRender, sizesOf, writeGenDefaults,
  type GenDefaults, type RenderAsk,
} from './generation-defaults.ts';

const NB3 = 'google/gemini-nano-banana-3';
const GPT = 'gpt-image-2.6-sunburst';
// The shape the app's list_models answers with (read live 2026-12-22), cut to what the tests use.
const LIST = JSON.stringify({
  image: [{ model: NB3, credits_per_image: 6 }, { model: GPT, credits_per_image: 26 }],
  video: [
    { model: 'seedance-2.0-fast', mcp_enabled: true, qualities: ['480p', '720p'] },
    { model: 'seedance-2.6', mcp_enabled: true, qualities: ['720p', '1080p', '4K'] },
    { model: 'veo-3.1-generate', mcp_enabled: false },
  ],
});
const SIZES = sizesOf({ parameters: { properties: { resolution: { type: 'string', enum: ['1K', '2K', '4K'] } } } });
const CATALOG = parseCatalog(LIST, SIZES);
const BUILTIN = builtIn(NB3);
const SET: GenDefaults = {
  image: { model: NB3, quality: { [NB3]: '1K', [GPT]: '2K' } },
  video: { model: 'seedance-2.0-fast', quality: { 'seedance-2.0-fast': '720p', 'seedance-2.6': '1080p' } },
};

const ask = (a: Partial<RenderAsk> & Pick<RenderAsk, 'kind'>): RenderAsk => ({ namedModel: false, namedQuality: false, ...a });
/** Resolved, and printed: the proof shows what each request runs with. */
function run(label: string, a: RenderAsk, set: GenDefaults = SET): ReturnType<typeof resolveRender> {
  const r = resolveRender(a, set, BUILTIN, CATALOG);
  console.log(`${label} -> ${JSON.stringify(r)}`);
  return r;
}
function refused(label: string, a: RenderAsk, why: RegExp, set: GenDefaults = SET): void {
  assert.throws(() => resolveRender(a, set, BUILTIN, CATALOG), (e: Error) => {
    console.log(`${label} -> REFUSED: ${e.message}`);
    return why.test(e.message);
  });
}

test('the catalogue is the app own list: picture sizes from its tool, video qualities per model, no model it does not render', () => {
  assert.deepEqual(CATALOG.image.map((m) => m.id), [NB3, GPT]);
  assert.deepEqual(CATALOG.image[0]?.qualities, ['1K', '2K', '4K']);
  assert.deepEqual(CATALOG.video, [{ id: 'seedance-2.0-fast', qualities: ['480p', '720p'] }, { id: 'seedance-2.6', qualities: ['720p', '1080p', '4K'] }]);
  assert.deepEqual(parseCatalog('not the list', SIZES), { image: [], video: [] });
  assert.deepEqual(parseCatalog('null', SIZES), { image: [], video: [] });
});

test('(1) nothing named: the preset from Settings is used -- picture and video', () => {
  assert.deepEqual(run('image, nothing named', ask({ kind: 'image' })), { model: NB3, quality: '1K' });
  assert.deepEqual(run('video, nothing named', ask({ kind: 'video' })), { model: 'seedance-2.0-fast', quality: '720p' });
});

test('(2) a model and a quality named in the request win over Settings', () => {
  assert.deepEqual(run('image, "sa GPT-jem 4K"', ask({ kind: 'image', model: GPT, quality: '4K', namedModel: true, namedQuality: true })), { model: GPT, quality: '4K' });
  assert.deepEqual(run('video, "seedance 2.6 u 4K"', ask({ kind: 'video', model: 'seedance-2.6', quality: '4k', namedModel: true, namedQuality: true })), { model: 'seedance-2.6', quality: '4K' });
  // Only the quality named: the default model, at what he asked.
  assert.deepEqual(run('image, "u 4K"', ask({ kind: 'image', quality: '4K', namedQuality: true })), { model: NB3, quality: '4K' });
});

test('(3) a model named alone takes that model own default quality', () => {
  assert.deepEqual(run('image, "sa GPT-jem"', ask({ kind: 'image', model: GPT, namedModel: true })), { model: GPT, quality: '2K' });
  assert.deepEqual(run('video, "sa seedance 2.6"', ask({ kind: 'video', model: 'seedance-2.6', namedModel: true })), { model: 'seedance-2.6', quality: '1080p' });
  // A model with no quality of its own in Settings: the built-in one (pictures 1K; a video is left to the app).
  const bare: GenDefaults = { image: { model: NB3, quality: {} }, video: { model: '', quality: {} } };
  assert.deepEqual(run('image, "sa GPT-jem", no quality set for it', ask({ kind: 'image', model: GPT, namedModel: true }), bare), { model: GPT, quality: '1K' });
  assert.deepEqual(run('video, "sa seedance 2.6", no quality set for it', ask({ kind: 'video', model: 'seedance-2.6', namedModel: true }), bare), { model: 'seedance-2.6' });
});

test('(4) a quality the model does not offer: refused when he asked for it, the lowest offered when it was only a default', () => {
  refused('video, "seedance fast u 4K"', ask({ kind: 'video', model: 'seedance-2.0-fast', quality: '4K', namedModel: true, namedQuality: true }), /seedance-2\.0-fast has no 4K; it offers 480p, 720p\. Nothing was started/);
  refused('image, "u 8K"', ask({ kind: 'image', quality: '8K', namedQuality: true }), /has no 8K; it offers 1K, 2K, 4K/);
  const stale: GenDefaults = { image: SET.image, video: { model: 'seedance-2.6', quality: { 'seedance-2.6': '480p' } } };
  assert.deepEqual(run('video, default 480p on a model without it', ask({ kind: 'video' }), stale), {
    model: 'seedance-2.6', quality: '720p', note: 'seedance-2.6 has no 480p (the default); 720p was used instead.',
  });
});

test('a model or quality nobody asked for never replaces the default, and one he asked for is never dropped', () => {
  refused('image, the worker picks GPT', ask({ kind: 'image', model: GPT }), /made with google\/gemini-nano-banana-3, not gpt-image-2\.6-sunburst, unless he names another model/);
  refused('image, the worker picks 4K', ask({ kind: 'image', quality: '4K' }), /made at 1K, not 4K, unless he names another quality/);
  refused('video, the worker picks seedance 2.6', ask({ kind: 'video', model: 'seedance-2.6' }), /videos are made with seedance-2\.0-fast, not seedance-2\.6/);
  refused('video, the worker picks 480p', ask({ kind: 'video', quality: '480p' }), /made at 720p, not 480p/);
  refused('image, he named a model, the call has none', ask({ kind: 'image', namedModel: true }), /named a model in his request: pass it/);
  refused('video, he named a quality, the call has none', ask({ kind: 'video', namedQuality: true }), /named a quality in his request: pass it/);
});

test('settings without the section: the built-in fallback, and nothing breaks', () => {
  assert.deepEqual(run('image, no settings', ask({ kind: 'image' }), NO_DEFAULTS), { model: NB3, quality: '1K' });
  assert.deepEqual(run('video, no settings', ask({ kind: 'video' }), NO_DEFAULTS), {});
  // With no video default, the worker's own choice of model and quality stands, as before.
  assert.deepEqual(run('video, no settings, the worker picks', ask({ kind: 'video', model: 'seedance-2.6', quality: '1080p' }), NO_DEFAULTS), { model: 'seedance-2.6', quality: '1080p' });
  assert.deepEqual(parseGenDefaults({ everyTask: true, image: 'x', video: { model: 7, quality: { a: 1, b: ' 720p ' } } }), { image: { model: '', quality: {} }, video: { model: '', quality: { b: '720p' } } });
});

test('what is saved is read back by a fresh read; a missing or broken file reads as nothing chosen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gendef-'));
  assert.deepEqual(readGenDefaults(dir), NO_DEFAULTS);
  writeGenDefaults(dir, SET);
  assert.deepEqual(readGenDefaults(dir), SET);
  writeFileSync(join(dir, 'generation-defaults.json'), '{ not json', 'utf8');
  assert.deepEqual(readGenDefaults(dir), NO_DEFAULTS);
  // An older state folder: other settings files, none of ours.
  const old = mkdtempSync(join(tmpdir(), 'gendef-old-'));
  writeFileSync(join(old, 'supervisor.json'), '{"everyTask":true,"provider":"","model":""}', 'utf8');
  assert.deepEqual(readGenDefaults(old), NO_DEFAULTS);
});

test('only the owner saves, and only a model and quality the app offers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gendef-route-'));
  const call = async (actor: string, method: string, body: Record<string, unknown> = {}, catalog = CATALOG): Promise<{ status: number; value: Record<string, unknown> }> => {
    let out = { status: 0, value: {} as Record<string, unknown> };
    const handled = await genDefaultsRoute('/api/generation-defaults', { method } as IncomingMessage, {} as ServerResponse, actor, {
      stateRoot: dir,
      people: [{ name: 'ana', token: 't' } as never],
      builtin: BUILTIN,
      catalog: () => Promise.resolve(catalog),
      body: () => Promise.resolve(body),
      json: (_r, status, value) => { out = { status, value: value as Record<string, unknown> }; return undefined; },
    });
    assert.equal(handled, true);
    return out;
  };
  const first = await call('owner', 'GET');
  assert.deepEqual(first.value['settings'], NO_DEFAULTS);
  assert.deepEqual(first.value['builtin'], BUILTIN);
  assert.equal((await call('ana', 'POST', SET as never)).status, 403);
  assert.match(String((await call('owner', 'POST', { image: { model: 'made-up', quality: {} } })).value['error']), /made-up is not a image model the app offers/);
  assert.match(String((await call('owner', 'POST', { video: { model: '', quality: { 'seedance-2.0-fast': '4K' } } })).value['error']), /seedance-2\.0-fast has no 4K; it offers 480p, 720p/);
  assert.match(String((await call('owner', 'POST', SET as never, parseCatalog('', []))).value['error']), /could not be read, so nothing was saved/);
  assert.deepEqual(readGenDefaults(dir), NO_DEFAULTS, 'a refused save changes nothing');
  const saved = await call('owner', 'POST', SET as never);
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.value['settings'], SET);
  assert.deepEqual((await call('ana', 'GET')).value['settings'], SET, 'read by anyone, after a fresh read from disk');
});
