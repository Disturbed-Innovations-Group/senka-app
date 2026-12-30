/**
 * The owner's rules for pictures and videos (2026-12-18), each forced to fail once without a
 * credit spent: a wrong folder id, a late answer, three bad pictures, the 50-credit line, a
 * third video, a worse later attempt, a restart.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attemptsGallery, attemptsText, bestAttempt, judgeAttempt, noteCanvas, openTargets, reconcile, RenderBooks, renderNext, spentOn, withAttempts, type OpenAsk, type RenderBook, type RoomGuard } from './render-attempts.ts';
import { slipOf } from './copilot-scope.ts';
import type { McpRegistry } from './mcp.ts';

const FOLDER = '6a6f3f15-4a97-4a9a-9d32-0ed4a5253ee0';
const NB3 = 'google/gemini-nano-banana-3';
const PRICES = JSON.stringify({ image: [{ model: NB3, credits_per_image: 6 }, { model: 'google/gemini-3-pro-image-preview', credits_per_image: 22 }] });

/** The app: every render answers like the real one, at the price given. */
function app(price: (args: Record<string, unknown>) => number, answer?: (n: number) => string | Error) {
  const renders: { name: string; args: Record<string, unknown> }[] = [];
  const tool = (bareName: string) => ({ name: `mcp__app__${bareName}`, server: 'app', bareName, description: '', parameters: { type: 'object', properties: {} } });
  const reg = {
    tools: ['generate_image', 'generate_video', 'edit_image', 'upscale_image', 'list_models', 'list_canvas', 'check_job'].map(tool), connected: ['app'], failed: [],
    async call(name: string, args: Record<string, unknown>) {
      if (name.endsWith('list_models')) return { text: PRICES, images: [] };
      if (!/generate|edit|upscale/.test(name)) return { text: '{"items":[]}', images: [] };
      renders.push({ name, args });
      const said = answer?.(renders.length) ?? `Image generated.\nURL: https://s3.example/${renders.length}.png\ncredits: ${price(args)}`;
      if (said instanceof Error) throw said;
      return { text: said, images: [] };
    },
    retryFailed: () => Promise.resolve(), visibleTo() { return this; }, close: () => Promise.resolve(),
  } as unknown as McpRegistry;
  return { reg, renders };
}

const ask = (o: Partial<OpenAsk> = {}): OpenAsk => ({ names: ['stepenice'], kind: 'image', must: ['nema nameštaja'], change: 'prvi put', removes: false, ...o });
async function session() {
  const root = await mkdtemp(join(tmpdir(), 'senka-attempts-'));
  const books = new RenderBooks(root);
  const guard = (o: OpenAsk): RoomGuard => ({ kind: o.kind, names: o.names, change: o.change, imageModel: NB3, edit: (w) => books.edit('s', w) });
  /** One request through the door: opened, then rendered by the room. */
  const go = async (reg: McpRegistry, o: OpenAsk, tool = 'generate_image', args: Record<string, unknown> = { resolution: '2K', prompt: 'p' }) => {
    // In these tests the size in the call is the one the person asked for (generation-defaults.ts refuses any other).
    await books.edit('s', (b) => { for (const t of openTargets(b, o)) t.ownQuality = typeof args['resolution'] === 'string'; });
    return withAttempts(reg, 'app', guard(o)).call(`mcp__app__${tool}`, args);
  };
  const judge = (wrong: string[], extra: Record<string, unknown> = {}) => books.edit('s', (b) => judgeAttempt(b, { target: 'stepenice', wrong, ...extra }));
  return { root, books, go, judge };
}

test('a picture has three attempts, each made another way and compared first; the best one stays the best; the fourth never starts', async () => {
  const { root, go, judge, books } = await session();
  const { reg, renders } = app(() => 9);
  await go(reg, ask());
  assert.equal(renders[0]?.args['model'], NB3, 'the house model is filled in');
  assert.match(renderNext(await books.read('s'), '') ?? '', /judge_result/);
  await assert.rejects(go(reg, ask({ change: 'deo po deo' })), /attempt 1 was not compared/);
  await judge(['utičnica', 'predmeti u luku']);
  assert.match(renderNext(await books.read('s'), '') ?? '', /Change the method/);
  await assert.rejects(go(reg, ask({ change: 'Prvi  put!' })), /already made this way/);
  await go(reg, ask({ change: 'od najbolje slike' }));
  await judge(['predmeti u luku']);
  await go(reg, ask({ change: 'deo po deo' }));
  assert.match(await judge(['utičnica', 'kadar', 'luk']), /Best so far: attempt 2\. No attempt is left/);
  // A restart, a fix round or another model reads the same book.
  const later = new RenderBooks(root);
  await assert.rejects(later.edit('s', (b) => openTargets(b, ask({ change: 'četvrti način' }))), /3 of 3 attempts are used\. Nothing was started or spent/);
  assert.equal(renders.length, 3);
  const book = await books.read('s');
  const t = book.targets[0]!;
  assert.equal(renderNext(book, ''), undefined);
  assert.equal(spentOn(t), 27);
  assert.equal(bestAttempt(t)?.n, 2);

  const said = attemptsText([t], true, { title: 'Svi pokušaji', link: 'https://x/p' });
  assert.match(said, /pokušaja 3 od 3, potrošeno 27 od 50 kredita; najbolji je pokušaj 2, a još ne valja: predmeti u luku/);
  assert.equal(said.match(/senka:action/g)?.length, 3);
  assert.equal(attemptsGallery([t], true).length, 3);

  // "Ne razumem" opens nothing; the person's own "generate it" opens a new count.
  const at = new Date(Date.now() + 1000).toISOString();
  await assert.rejects(books.edit('s', (b) => openTargets(b, ask({ change: 'nov', owner: { at, text: 'Ne razumem šta to znači.' } }))), /3 of 3/);
  await books.edit('s', (b) => openTargets(b, ask({ change: 'nov', owner: { at, text: 'Ne razumem. Molim te generiši.' } })));
  assert.equal(spentOn((await books.read('s')).targets[0]!), 0);
});

test('an attempt that would pass 50 credits does not start, though attempts are left', async () => {
  const { go, judge } = await session();
  const { reg, renders } = app(() => 30);
  await go(reg, ask({ owner: { at: '2026-01-01', text: 'napravi sa gemini pro' } }), 'generate_image', { model: 'google/gemini-3-pro-image-preview', resolution: '2K' });
  await judge(['tamno']);
  await assert.rejects(go(reg, ask({ change: 'drugačije' }), 'generate_image', { model: 'google/gemini-3-pro-image-preview', resolution: '2K' }), /30 of 50 credits are spent and this attempt would take about 33/);
  assert.equal(renders.length, 1);
});

test('two videos, then the person decides; a video has no credit line', async () => {
  const { go, judge } = await session();
  const { reg, renders } = app(() => 351);
  const v = (change: string) => go(reg, ask({ kind: 'video', change }), 'generate_video');
  await v('jedan');
  await judge(['trza'], { kind: 'video' });
  await v('dva');
  await judge(['trza'], { kind: 'video' });
  await assert.rejects(v('tri'), /2 of 2 attempts are used.*ask how to go on/);
  assert.equal(renders.length, 2);
});

test('another model, a second render in one request and a refused call: nothing is paid or counted', async () => {
  const { go, books } = await session();
  const { reg, renders } = app(() => 9);
  await assert.rejects(go(reg, ask(), 'generate_image', { model: 'gpt-image-2' }), /made with google\/gemini-nano-banana-3, not gpt-image-2/);
  const guard: RoomGuard = { kind: 'image', names: ['stepenice'], change: 'x', edit: (w) => books.edit('s', w) };
  const refusing = withAttempts(app(() => 9, () => new Error('daily_limit: nothing was run')).reg, 'app', guard);
  await assert.rejects(refusing.call('mcp__app__generate_image', { prompt: 'p' }), /daily_limit/);
  assert.equal(spentOn((await books.read('s')).targets[0]!), 0);
  const room = withAttempts(reg, 'app', guard);
  await room.call('mcp__app__generate_image', { model: NB3 });
  await assert.rejects(room.call('mcp__app__generate_image', { model: NB3 }), /already rendered in this request/);
  assert.equal(renders.length, 1);
});

test('a render whose answer never came is found on the canvas before anything new is paid', async () => {
  const { go, books } = await session();
  await assert.rejects(go(app(() => 9, () => new Error('timed out after 300000ms')).reg, ask()), /timed out/);
  await assert.rejects(books.edit('s', (b) => openTargets(b, ask({ change: 'ponovo' }))), /no confirmed outcome yet.*list_canvas/);
  const looked: string[] = [];
  await reconcile(books, 's', FOLDER, async (bare) => {
    looked.push(bare);
    return { text: JSON.stringify({ items: [{ prompt: 'p', url: 'https://s3.example/late.png', status: 'completed', created_at: new Date().toISOString() }] }), images: [] };
  });
  assert.deepEqual(looked, ['list_canvas']);
  assert.equal((await books.read('s')).targets[0]?.attempts[0]?.url, 'https://s3.example/late.png');
  await assert.rejects(books.edit('s', (b) => openTargets(b, ask({ change: 'ponovo' }))), /not compared/);
  const other: RenderBook = { targets: [] };
  noteCanvas(other, 'not json');
});

test('the same prompt in another folder cannot settle a pending render', async () => {
  const { books } = await session();
  const later = 'https://s3.example/right-folder.png';
  const wrong = 'https://s3.example/other-folder.png';
  const folder = 'original-folder';
  const guard: RoomGuard = { kind: 'image', names: ['stepenice'], change: 'frame', projectId: folder, edit: (work) => books.edit('s', work) };
  await assert.rejects(withAttempts(app(() => 9, () => new Error('timed out')).reg, 'app', guard).call('mcp__app__generate_image', { prompt: 'p' }), /timed out/);
  const result = (id: string, url: string) => JSON.stringify({ folder: { id }, items: [{ prompt: 'p', url, status: 'completed', created_at: new Date().toISOString() }] });
  await books.edit('s', (b) => noteCanvas(b, result(FOLDER, wrong), FOLDER));
  assert.equal((await books.read('s')).targets[0]?.attempts[0]?.url, undefined);
  await reconcile(books, 's', FOLDER, async (bare, args) => {
    assert.equal(bare, 'list_canvas');
    assert.equal(args['project_id'], folder);
    return { text: result(folder, later), images: [] };
  });
  const attempt = (await books.read('s')).targets[0]?.attempts[0];
  assert.equal(attempt?.projectId, folder);
  assert.equal(attempt?.url, later);
});

test('an expired job id can still be reconciled on the canvas', async () => {
  const { go, books } = await session();
  await go(app(() => 9, () => 'job_id: expired').reg, ask());
  const looked: string[] = [];
  await reconcile(books, 's', FOLDER, async (bare) => {
    looked.push(bare);
    if (bare === 'check_job') throw new Error('job_not_found');
    return { text: JSON.stringify({ items: [{ prompt: 'p', url: 'https://s3.example/late.png', status: 'completed', created_at: new Date().toISOString() }] }), images: [] };
  });
  assert.deepEqual(looked, ['check_job', 'list_canvas']);
  const book = await books.read('s');
  assert.equal(book.targets[0]?.attempts[0]?.status, 'made');
  assert.match(attemptsText(book.targets, true), /oko 9 od 50/);
});

test('a render the app says failed is settled, and the next request for the same target renders again', async () => {
  const { go, books } = await session();
  await go(app(() => 9, () => 'job_id: 2ac68932').reg, ask());
  const status = async () => (await books.read('s')).targets[0]?.attempts[0]?.status;
  assert.equal(await status(), 'running');
  await assert.rejects(reconcile(books, 's', FOLDER, async () => { throw new Error('fetch failed'); }), /fetch failed/, 'any other error still stops before something new is paid');
  assert.equal(await status(), 'running');
  await reconcile(books, 's', FOLDER, async (bare) => {
    if (bare === 'check_job') throw new Error('Job 2ac68932 failed. Error (provider_failed): Image generation failed. Try again.');
    return { text: JSON.stringify({ items: [] }), images: [] };
  });
  assert.equal(await status(), 'failed');
  const { reg, renders } = app(() => 9);
  await go(reg, ask({ change: 'ponovo' }));
  assert.equal(renders.length, 1);
});

test('things taken out of a photograph are accepted only as a copy of the original', async () => {
  const { go, judge, books } = await session();
  await go(app(() => 9).reg, ask({ removes: true }));
  await assert.rejects(judge([]), /keep_original/);
  await books.edit('s', (b) => { b.targets[0]!.attempts[0]!.merged = 'C:/x.png'; });
  assert.match(await judge([]), /is finished/);
  await assert.rejects(books.edit('s', (b) => openTargets(b, ask({ change: 'još' }))), /already meets its list/);
});

test('an unreadable count stops the render instead of reading as zero', async () => {
  const { root, go, books } = await session();
  await go(app(() => 9).reg, ask());
  await writeFile(join(root, 'render-attempts', 's.json'), '{broken');
  await assert.rejects(books.read('s'), /unreadable/);
  assert.equal(await readFile(join(root, 'render-attempts', 's.json'), 'utf8'), '{broken');
});

test('the measured slip is this folder; another real folder is not', () => {
  assert.equal(slipOf('6a6f3f15-4a9a-9d32-0ed4a5253ee0', FOLDER), true);
  assert.equal(slipOf('7d0c3b1e-2a4f-4c6b-9e8d-1f2a3b4c5d6e', FOLDER), false);
  assert.equal(slipOf(FOLDER, FOLDER), false);
});

test('a render runs with the default from Settings unless the person names a model or a quality in his request', async () => {
  const { books } = await session();
  const { reg, renders } = app(() => 6);
  const PRO = 'google/gemini-3-pro-image-preview';
  const defaults = { image: { model: PRO, quality: { [PRO]: '2K' } }, video: { model: '', quality: {} } };
  const door = async (o: OpenAsk, args: Record<string, unknown>) => {
    await books.edit('s', (b) => openTargets(b, o));
    return withAttempts(reg, 'app', { kind: o.kind, names: o.names, change: o.change, imageModel: NB3, defaults, edit: (w) => books.edit('s', w) }).call('mcp__app__generate_image', args);
  };
  await door(ask({ names: ['prva'] }), { prompt: 'p' });
  assert.deepEqual(renders[0]?.args, { prompt: 'p', model: PRO, resolution: '2K' }, 'nothing named: the preset');
  await assert.rejects(door(ask({ names: ['druga'] }), { prompt: 'p', resolution: '4K' }), /made at 2K, not 4K, unless he names another quality/);
  assert.equal(renders.length, 1, 'a quality nobody asked for starts nothing');
  await door(ask({ names: ['treca'], owner: { at: '2026-12-22', text: 'generiši mi sliku sa nano bananom u 4K' } }), { prompt: 'p', model: NB3, resolution: '4K' });
  assert.deepEqual(renders[1]?.args, { prompt: 'p', model: NB3, resolution: '4K' }, 'what he named wins over Settings');
  await door(ask({ names: ['cetvrta'], owner: { at: '2026-12-22', text: 'napravi sa nano bananom' } }), { prompt: 'p', model: NB3 });
  assert.deepEqual(renders[2]?.args, { prompt: 'p', model: NB3, resolution: '1K' }, 'a model named alone: its own default quality (none set, so the built-in 1K)');
});

test('a picture made as the first frame of a video takes the picture defaults, not what was named for the video', async () => {
  const { books } = await session();
  const { reg, renders } = app(() => 6);
  const o = ask({ kind: 'video', names: ['klip'], owner: { at: '2026-12-22', text: 'napravi video sa kling u 1080p' } });
  await books.edit('s', (b) => openTargets(b, o));
  const room = withAttempts(reg, 'app', { kind: 'video', names: o.names, change: o.change, imageModel: NB3, edit: (w) => books.edit('s', w) });
  await room.call('mcp__app__generate_image', { prompt: 'p' });
  assert.deepEqual(renders[0]?.args, { prompt: 'p', model: NB3, resolution: '1K' });
  await assert.rejects(room.call('mcp__app__generate_video', { prompt: 'p' }), /named a model in his request: pass it as `model`/);
  await room.call('mcp__app__generate_video', { prompt: 'p', model: 'kling-4.0', resolution: '1080p' });
  assert.deepEqual(renders[1]?.args, { prompt: 'p', model: 'kling-4.0', resolution: '1080p' });
});
