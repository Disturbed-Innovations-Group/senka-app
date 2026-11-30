/**
 * Pasted images, from the clipboard to three different vendors.
 *
 * The interesting failures here are all silent ones. An image can be stored
 * and never sent; sent to one vendor and dropped by two; counted by position
 * so that a missing one shifts every later picture onto the wrong message; or
 * written into the transcript in full, where it quietly makes the log
 * unreadable. None of those raise anything.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { store, storeCached, loadCached, load, read, acceptable, acceptableMedia, removeFor, sizeOf, MAX_BYTES, MAX_VIDEO_BYTES } from './images.ts';
import { toMessages, Store } from './state.ts';
import type { Message } from './providers.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-img-'));

test('tool images enforce their type and size and report a failed write', async () => {
  const { storeTool, loadTool } = await import('./images.ts');
  const dir = await root();
  const image = { mime: 'image/png', base64: PNG.toString('base64') };
  const good = await storeTool(dir, 'session', image);
  assert.deepEqual((await loadTool(dir, 'session', [good.id])).images.get(good.id), image);
  const newer = await storeTool(dir, 'session', image);
  const bounded = await loadTool(dir, 'session', [newer.id, good.id], PNG.length);
  assert.deepEqual([...bounded.images.keys()], [newer.id]);
  assert.deepEqual([...bounded.skippedForBudget], [good.id]);
  assert.equal((await load(dir, 'session', [good.id])).size, 0, 'hidden from pasted-image readers');
  assert.equal((await loadTool(dir, 'other-session', [good.id])).images.size, 0, 'cannot be loaded as another session');
  await assert.rejects(storeTool(dir, 'session', { ...image, mime: 'image/jpeg' }), /type does not match/);
  await assert.rejects(storeTool(dir, 'session', { ...image, base64: image.base64 + '!' }), /invalid.*base64/);
  await assert.rejects(storeTool(dir, 'session', { ...image, base64: Buffer.alloc(MAX_BYTES + 1).toString('base64') }), /too large|limit/);
  await removeFor(dir, 'session');
  assert.equal((await loadTool(dir, 'session', [good.id])).images.size, 0);

  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(dir, 'images', 'session'), { recursive: true });
  await writeFile(join(dir, 'images', 'session', 'tool'), 'not a directory', 'utf8');
  await assert.rejects(storeTool(dir, 'session', image), /EEXIST|ENOTDIR/);
});

/** A tiny but real PNG, so nothing here depends on a fixture file. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('an image is stored as a file, and read back byte for byte', async () => {
  const dir = await root();
  const saved = await store(dir, 's1', { mime: 'image/png', bytes: PNG, name: 'shot.png' });

  assert.equal(saved.mime, 'image/png');
  assert.equal(saved.bytes, PNG.length);

  const back = await read(dir, 's1', saved.id);
  assert.notEqual(back, null);
  assert.ok(back?.bytes.equals(PNG), 'the same bytes came back');
});

test('a remote reference is cached once per session while ordinary pastes stay separate', async () => {
  const dir = await root();
  const first = await storeCached(dir, 's1', 'https://cdn.example/ref.png', { mime: 'image/png', bytes: PNG, name: '#image1' });
  const second = await storeCached(dir, 's1', 'https://cdn.example/ref.png', { mime: 'image/png', bytes: Buffer.from('new bytes'), name: '@Chair' });

  assert.equal(second.id, first.id, 'the same remote reference reuses one physical entry');
  assert.equal(second.name, '@Chair', 'the current turn keeps its own tag');
  assert.ok((await loadCached(dir, 's1', 'https://cdn.example/ref.png'))?.data.equals(PNG), 'the cached bytes are read back');
  assert.equal((await readdir(join(dir, 'images', 's1'))).length, 2, 'one data file and one type sidecar');

  const pasteA = await store(dir, 's1', { mime: 'image/png', bytes: PNG });
  const pasteB = await store(dir, 's1', { mime: 'image/png', bytes: PNG });
  assert.notEqual(pasteA.id, pasteB.id, 'two deliberate pastes remain two attachments');
  assert.equal(await loadCached(dir, 's2', 'https://cdn.example/ref.png'), null, 'another session has no access to this cache');

  const incomplete = await storeCached(dir, 's1', 'https://cdn.example/incomplete.png', { mime: 'image/png', bytes: PNG });
  await writeFile(join(dir, 'images', 's1', `${incomplete.id}.type`), '', 'utf8');
  assert.equal(await loadCached(dir, 's1', 'https://cdn.example/incomplete.png'), null, 'an incomplete cache entry is never reused');
});

test('the transcript holds ids, never the picture', async () => {
  // A screenshot is commonly a megabyte and base64 makes it a third larger.
  // This log is read whole on every session open and rewritten by compaction,
  // and it is meant to stay readable by eye.
  const dir = await root();
  const store_ = new Store(dir);
  const sid = await store_.create('t', process.cwd(), []);
  const saved = await store(dir, sid, { mime: 'image/png', bytes: PNG });

  await store_.append(sid, {
    t: 'user',
    at: new Date().toISOString(),
    text: 'what is wrong here?',
    images: [{ id: saved.id, mime: saved.mime, bytes: saved.bytes }],
  });

  const raw = await readFile(join(dir, 'sessions', `${sid}.jsonl`), 'utf8');
  assert.ok(raw.includes(saved.id), 'the id is in the log');
  assert.ok(!raw.includes(PNG.toString('base64')), 'the bytes are NOT');
});

test('loading is keyed by id, so a missing file cannot shift the others', async () => {
  // The bug this prevents: returning a shorter LIST and letting the caller zip
  // it against the ids by position, which hands every later message the wrong
  // picture. That reads as the model misunderstanding, not as a lookup error.
  const dir = await root();
  const a = await store(dir, 's1', { mime: 'image/png', bytes: PNG });
  const b = await store(dir, 's1', { mime: 'image/png', bytes: PNG });

  const found = await load(dir, 's1', [a.id, '11111111-2222-3333-4444-555555555555', b.id]);

  assert.equal(found.size, 2, 'the missing one is absent');
  assert.ok(found.has(a.id) && found.has(b.id), 'and the present ones are under their own ids');
});

test('an id that is not an id cannot read another file', async () => {
  // The id becomes a path component, and it comes out of a record. A value
  // from a record is not automatically safe.
  const dir = await root();
  await writeFile(join(dir, 'secret.txt'), 'private', 'utf8');

  assert.equal((await load(dir, 's1', ['../secret.txt'])).size, 0);
  assert.equal(await read(dir, 's1', '../../secret.txt'), null);
});

test('only types every vendor reads are accepted', async () => {
  // A type one of the three rejects fails at SEND time, in a message from the
  // vendor that the human never sees, long after the paste that caused it.
  for (const ok of ['image/png', 'image/jpeg', 'image/gif', 'image/webp']) {
    assert.equal(acceptable(ok), true, ok);
  }
  for (const no of ['image/svg+xml', 'image/bmp', 'application/pdf', 'text/html', '']) {
    assert.equal(acceptable(no), false, no);
  }

  const dir = await root();
  await assert.rejects(
    () => store(dir, 's1', { mime: 'image/svg+xml', bytes: PNG }),
    /not an image or video type/,
  );
});

test('videos are stored up to their own limit, and a picture still at the picture limit', async () => {
  const dir = await root();
  for (const ok of ['video/mp4', 'video/webm', 'video/quicktime']) assert.equal(acceptableMedia(ok), true, ok);
  assert.equal(acceptable('video/mp4'), false, 'an avatar or a picture check must not take a video');
  assert.equal(acceptableMedia('video/x-msvideo'), false);
  const clip = Buffer.alloc(MAX_BYTES + 1, 1);
  const saved = await store(dir, 's1', { mime: 'video/mp4', bytes: clip });
  const back = await load(dir, 's1', [saved.id]);
  assert.equal(back.get(saved.id)?.mime, 'video/mp4');
  await assert.rejects(() => store(dir, 's1', { mime: 'video/mp4', bytes: Buffer.alloc(MAX_VIDEO_BYTES + 1, 1) }), /that video is .* the limit is 25 MB/);
});

test('an oversized image is refused where the human can see it', async () => {
  // Anthropic rejects over 5 MB per image and base64 inflates by a third.
  // Refusing at paste time puts the message in front of the person who can
  // act on it, rather than in a vendor 400 during a fan-out.
  const dir = await root();
  const huge = Buffer.alloc(MAX_BYTES + 1, 1);
  await assert.rejects(() => store(dir, 's1', { mime: 'image/png', bytes: huge }), /limit is/);
});

test('deleting a session takes its pictures with it', async () => {
  // Left behind they sit in a folder nothing points at: undeletable through
  // the interface and invisible in every listing.
  const dir = await root();
  await store(dir, 's1', { mime: 'image/png', bytes: PNG });
  assert.ok((await sizeOf(dir, 's1')) > 0);

  await removeFor(dir, 's1');
  assert.equal(await sizeOf(dir, 's1'), 0);
});

test('nothing deletes an image on its own', async () => {
  // An image is data, and the rule this project runs on is that deleting data
  // stops for a human every time. Size is reported so they can decide; no
  // reaper and no cap removes anything.
  const src = await readFile(join(import.meta.dirname, 'images.ts'), 'utf8');
  const calls = [...src.matchAll(/\brm\(/g)].length;
  assert.equal(calls, 1, 'exactly one deletion path exists');
  assert.match(src, /export async function removeFor/, 'and it is the explicit one');
  assert.ok(!/setInterval|setTimeout/.test(src), 'nothing runs on a timer');
});

test('the ids reach the message list, and the bytes do not', async () => {
  // `toMessages` is synchronous and cannot open a file, so it passes ids
  // through for whoever is about to send to resolve. A provider seeing
  // `imageIds` means the pictures were never attached.
  const dir = await root();
  const store_ = new Store(dir);
  const sid = await store_.create('t', process.cwd(), []);

  await store_.append(sid, {
    t: 'user',
    at: new Date().toISOString(),
    text: 'look',
    images: [{ id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', mime: 'image/png', bytes: 10 }],
  });

  const snap = await store_.load(sid);
  const msgs = toMessages(snap!);
  const user = msgs.find((m) => m.role === 'user');

  assert.deepEqual(user?.imageIds, ['aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee']);
  assert.equal(user?.images, undefined, 'the bytes are attached later, not here');
});

test('the task message carries its own images, not only the history copy', async () => {
  // The whole chain was provably correct in pieces and still delivered
  // nothing: the loop appends the task as a NEW user message after the
  // history, so pictures attached only to the stored copy of that same turn
  // are never the last thing the model sees. Measured against a live model,
  // which replied that no image had reached it.
  const { runAgentLoop } = await import('./agent-loop.ts');

  // An array rather than a `let`: TypeScript narrows a variable assigned only
  // inside a callback to `null` everywhere outside it, and the type error
  // that follows says nothing about why.
  const calls: (readonly Message[])[] = [];

  await runAgentLoop({
    provider: {
      id: 'probe',
      capabilities: ['shell', 'write'],
      async send(messages) {
        calls.push(messages.map((m) => ({ ...m })));
        return { text: 'ok', toolCalls: [], stop: 'end' as const };
      },
    },
    ctx: { workDir: process.cwd(), scope: [] },
    system: 's',
    task: 'name the colour',
    images: [{ mime: 'image/png', base64: 'AAAA' }],
  });

  // The FIRST call is the one carrying the task; later ones include the
  // model's own replies, so checking the last would measure the wrong thing.
  const last = calls[0]?.at(-1);
  assert.equal(last?.role, 'user', 'the task is the last message');
  assert.equal(last?.images?.length, 1, 'and it carries the picture');
});

test("this turn's own images are loaded, not only earlier ones", async () => {
  // The snapshot is read BEFORE the user record is appended, so a picture
  // pasted with this message is not in it. Reading only the snapshot made
  // every FIRST attachment silently absent while a second one worked -- the
  // shape of bug that gets called "flaky".
  const src = await readFile(join(import.meta.dirname, 'daemon.ts'), 'utf8');
  const block = /const pastedIds = \[[\s\S]*?\];/.exec(src)?.[0] ?? '';

  assert.notEqual(block, '', 'the id gathering exists');
  assert.match(block, /snap\.records/, 'earlier turns are read');
  assert.match(block, /\(images \?\? \[\]\)\.map/, "and so are this turn's");
});

/**
 * The three converters, CALLED rather than read.
 *
 * Measured 2026-09-20: an earlier version of these tests matched the source
 * text of each function and all were green while not one image reached the
 * wire. A test that reads code proves the code exists. It cannot prove the
 * code runs, and this whole file exists against failures that look like
 * success.
 */
const withImage = [
  {
    role: 'user' as const,
    content: 'name the colour',
    images: [{ mime: 'image/png', base64: 'QUJD' }],
  },
];

test('the anthropic body carries the image bytes', async () => {
  const { toAnthropic } = await import('./providers.ts');
  const body = JSON.stringify(toAnthropic(withImage));

  assert.ok(body.includes('QUJD'), 'the base64 is in the request');
  assert.match(body, /"type":"image"/);
  assert.match(body, /"media_type":"image\/png"/);
});

test('the openai body carries the image as a data URL', async () => {
  const { toOpenAI } = await import('./providers.ts');
  const body = JSON.stringify(toOpenAI(withImage, 'sys'));

  assert.ok(body.includes('QUJD'), 'the base64 is in the request');
  assert.match(body, /data:image\/png;base64,QUJD/, 'and in that dialect the mime rides in the URL');
});

test('the gemini body carries the image as inlineData', async () => {
  const { toGemini } = await import('./providers.ts');
  const body = JSON.stringify(toGemini(withImage));

  assert.ok(body.includes('QUJD'), 'the base64 is in the request');
  assert.match(body, /"inlineData":\{"mimeType":"image\/png"/);
});

test('images come before the text, in every format', async () => {
  // Each vendor's own guidance puts them first, and a question that says
  // "this" reads correctly only once the thing it names has been given.
  // Measured on the OUTPUT, so a reordering shows up here rather than in a
  // model's answer weeks later.
  const { toAnthropic, toOpenAI, toGemini } = await import('./providers.ts');

  for (const [name, body] of [
    ['anthropic', JSON.stringify(toAnthropic(withImage))],
    ['openai', JSON.stringify(toOpenAI(withImage, 'sys'))],
    ['gemini', JSON.stringify(toGemini(withImage))],
  ] as const) {
    const image = body.indexOf('QUJD');
    const text = body.indexOf('name the colour');
    assert.ok(image >= 0, `${name}: the image is present`);
    assert.ok(text > image, `${name}: the text comes after it`);
  }
});

test('a message with no images is unchanged in every format', async () => {
  // The other half: adding an image path must not alter ordinary messages,
  // which are almost all of them.
  const { toAnthropic, toOpenAI, toGemini } = await import('./providers.ts');
  const plain = [{ role: 'user' as const, content: 'hello' }];

  assert.deepEqual(toAnthropic(plain), [{ role: 'user', content: 'hello' }]);
  assert.deepEqual(toGemini(plain), [{ role: 'user', parts: [{ text: 'hello' }] }]);
  assert.deepEqual(toOpenAI(plain, 'sys'), [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hello' },
  ]);
});
