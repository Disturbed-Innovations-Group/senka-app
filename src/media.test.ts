/**
 * The media adapter: every attachment ends shown, framed, described or noted --
 * never silently gone. The model-facing wording is held to its text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adaptMedia, durationOf, frameTimes, mediaNotes, viewMedia, type MediaDeps } from './media.ts';
import { KNOWN_PROVIDERS, mediaOf, toOpenAI, type Attachment, type Message } from './providers.ts';

const png: Attachment = { mime: 'image/png', base64: 'UE5H', name: 'shot.png' };
const mp4: Attachment = { mime: 'video/mp4', base64: 'TVA0', name: 'clip.mp4' };
const still: Attachment = { mime: 'image/jpeg', base64: 'SlBH' };

function deps(over: Partial<MediaDeps> = {}): MediaDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    describe: async (a) => {
      calls.push(`describe:${a.mime}`);
      return `a description of ${a.name}`;
    },
    frames: async (v) => {
      calls.push(`frames:${v.mime}`);
      return { frames: [still, still], times: [1, 3], duration: 4 };
    },
    ...over,
  };
}

const user = (images: Attachment[], content = 'what is this?'): Message => ({ role: 'user', content, images });

test('a model that sees everything gets the very same array back, untouched', async () => {
  const msgs = [user([png, mp4])];
  const d = deps();
  const out = await adaptMedia(msgs, { image: 'native', video: 'native' }, undefined, d);
  assert.equal(out, msgs);
  assert.deepEqual(d.calls, []);
});

test('no media at all: same array, no work', async () => {
  const msgs: Message[] = [{ role: 'user', content: 'hi' }];
  assert.equal(await adaptMedia(msgs, { image: 'describe', video: 'describe' }, undefined, deps()), msgs);
});

test('image-only model: the image stays, the video becomes labelled frames', async () => {
  const d = deps();
  const [m] = await adaptMedia([user([png, mp4])], { image: 'native', video: 'frames' }, undefined, d);
  assert.deepEqual(m!.images, [png, still, still]);
  assert.match(m!.content, /^what is this\?\n\n\[video "clip\.mp4" attached \(4 s\)\. You are shown 2 still frames from it, at t = 1, 3 s/);
  assert.match(m!.content, /Motion between them and any audio were NOT seen\./);
  assert.deepEqual(d.calls, ['frames:video/mp4']);
});

test('text-only model (DeepSeek): both become labelled descriptions and no bytes are sent', async () => {
  const d = deps();
  const [m] = await adaptMedia([user([png, mp4])], { image: 'describe', video: 'describe' }, undefined, d);
  assert.equal(m!.images, undefined);
  assert.match(m!.content, /\[image "shot\.png" attached\. You cannot see images; below is a DESCRIPTION of it written by another model \(Kimi k3\)/);
  assert.match(m!.content, /a description of shot\.png/);
  assert.match(m!.content, /\[video "clip\.mp4" attached\. You cannot watch video;/);
  assert.deepEqual(d.calls, ['describe:image/png', 'describe:video/mp4']);
});

test('frames that fail fall back to a description, said as one', async () => {
  const d = deps({ frames: async () => { throw new Error('ffmpeg not found'); } });
  const [m] = await adaptMedia([user([mp4])], { image: 'native', video: 'frames' }, undefined, d);
  assert.equal(m!.images, undefined);
  assert.match(m!.content, /You cannot watch video; below is a DESCRIPTION/);
});

test('a description that fails leaves an honest note naming why -- never silence', async () => {
  const d = deps({ describe: async () => { throw new Error('KIMI_CODING_API_KEY is not set'); } });
  const [m] = await adaptMedia([user([png])], { image: 'describe', video: 'describe' }, undefined, d);
  assert.equal(m!.images, undefined);
  assert.equal(
    m!.content,
    'what is this?\n\n[image "shot.png" attached, but you cannot see images and no description could be made (KIMI_CODING_API_KEY is not set). Say so if it matters; never guess what it shows.]',
  );
});

test('a picture with no words still reaches the model as its note alone', async () => {
  const [m] = await adaptMedia([user([png], '')], { image: 'describe', video: 'describe' }, undefined, deps());
  assert.match(m!.content, /^\[image "shot\.png" attached\./);
});

test('tool screenshots are adapted too, not only pasted images', async () => {
  const tool: Message = { role: 'tool', toolCallId: 't1', content: 'screenshot taken', images: [png] };
  const [m] = await adaptMedia([tool], { image: 'describe', video: 'describe' }, undefined, deps());
  assert.equal(m!.role, 'tool');
  assert.equal(m!.toolCallId, 't1');
  assert.match(m!.content, /^screenshot taken\n\n\[image "shot\.png" attached\. You cannot see images/);
});

test('an unnamed attachment is called by kind and position', () => {
  assert.match(mediaNotes.unavailable({ mime: 'image/png', base64: '' }, 1, 'x'), /\[image "image 2" attached/);
});

test('the measured capability table: DeepSeek describes, Kimi and Gemini watch, Claude and Codex get frames', () => {
  const by = (id: string) => mediaOf(KNOWN_PROVIDERS.find((p) => p.id === id)!);
  assert.deepEqual(by('deepseek'), { image: 'describe', video: 'describe' });
  assert.deepEqual(by('kimi'), { image: 'native', video: 'native' });
  assert.deepEqual(by('gemini'), { image: 'native', video: 'native' });
  assert.deepEqual(by('claude'), { image: 'native', video: 'frames' });
  assert.deepEqual(by('gpt'), { image: 'native', video: 'frames' });
  // An unmeasured, user-added provider keeps images and never gets raw video.
  assert.deepEqual(mediaOf({}), { image: 'native', video: 'frames' });
});

test('openai-compat sends a video as video_url and an image as image_url', () => {
  const body = toOpenAI([user([png, mp4])], 'sys') as { content: { type: string }[] }[];
  assert.deepEqual(body[1]!.content.map((p) => p.type), ['image_url', 'video_url', 'text']);
});

test('real ffmpeg: a clip becomes FRAME_COUNT jpeg stills at the planned times', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('ffmpeg is not installed here');
  const dir = mkdtempSync(join(tmpdir(), 'frames-test-'));
  const file = join(dir, 'c.mp4');
  const r = spawnSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:d=3:r=10', '-pix_fmt', 'yuv420p', file]);
  assert.equal(r.status, 0);
  const { defaultDeps, FRAME_COUNT } = await import('./media.ts');
  const f = await defaultDeps.frames({ mime: 'video/mp4', base64: readFileSync(file).toString('base64') });
  assert.equal(f.frames.length, FRAME_COUNT);
  assert.ok(f.frames.every((x) => x.mime === 'image/jpeg' && Buffer.from(x.base64, 'base64')[0] === 0xff));
  assert.ok(Math.abs(f.duration - 3) < 0.2, String(f.duration));
  assert.deepEqual(f.times, frameTimes(f.duration));
});

test('a refusal from the describer is not taken as a description', async () => {
  const { looksLikeRefusal } = await import('./media.ts');
  for (const no of ["I'm unable to view this video.", 'Sorry, I cannot see the image.', 'I can\'t access attachments', 'I could not open the file']) {
    assert.equal(looksLikeRefusal(no), true, no);
  }
  assert.equal(looksLikeRefusal('A terminal window shows: "I cannot see the image" in red.'), false);
  assert.equal(looksLikeRefusal('The screenshot shows a login form.'), false);
});

test('Kimi retired in Senka: nothing is sent to it, the model gets the honest note', async () => {
  const { setDescriber, defaultDeps } = await import('./media.ts');
  setDescriber(null);
  try {
    const [m] = await adaptMedia([user([{ ...png, base64: 'cmV0aXJlZA==' }])], { image: 'describe', video: 'describe' }, undefined, defaultDeps);
    assert.match(m!.content, /no description could be made \(Kimi, the model that describes media, is not enabled in Senka\)/);
  } finally {
    setDescriber(KNOWN_PROVIDERS.find((p) => p.id === 'kimi')!);
  }
});

test('an operator-added provider, or a built-in pointed elsewhere, gets descriptions until measured', async () => {
  const { mergeRegistry } = await import('./registry.ts');
  const r = mergeRegistry(KNOWN_PROVIDERS, [
    { id: 'mine', wire: 'openai-compat', baseUrl: 'https://x.example/v1', model: 'm1', keyEnv: ['X'] },
    { id: 'kimi', baseUrl: 'https://elsewhere.example/v1' },
    { id: 'claude', label: 'Claude (renamed)' },
  ] as never);
  const by = (id: string) => mediaOf(r.providers.find((p) => p.id === id)!);
  assert.deepEqual(by('mine'), { image: 'describe', video: 'describe' });
  assert.deepEqual(by('kimi'), { image: 'describe', video: 'describe' });
  assert.deepEqual(by('claude'), { image: 'native', video: 'frames' }, 'a label change keeps the measured capability');
});

test('the operator can state what a measured model sees, and a bad value is refused', async () => {
  const { mergeRegistry, validateOverlay } = await import('./registry.ts');
  const ok = validateOverlay({ id: 'mine', wire: 'openai-compat', baseUrl: 'https://x.example/v1', model: 'm1', keyEnv: ['X'], media: { image: 'native', video: 'frames' } }, 0);
  assert.ok(!('why' in ok), JSON.stringify(ok));
  const moved = validateOverlay({ id: 'kimi', baseUrl: 'https://elsewhere.example/v1', media: { image: 'native', video: 'native' } }, 1);
  const r = mergeRegistry(KNOWN_PROVIDERS, [ok, moved] as never);
  assert.deepEqual(mediaOf(r.providers.find((p) => p.id === 'mine')!), { image: 'native', video: 'frames' });
  assert.deepEqual(mediaOf(r.providers.find((p) => p.id === 'kimi')!), { image: 'native', video: 'native' });
  for (const bad of [{ image: 'yes', video: 'frames' }, { image: 'native' }, 'native']) {
    assert.ok('why' in validateOverlay({ id: 'x', media: bad }, 0), JSON.stringify(bad));
  }
});

test('ffmpeg duration and evenly spaced frame times', () => {
  assert.equal(durationOf('  Duration: 00:01:02.50, start: 0.000000, bitrate: 60 kb/s'), 62.5);
  assert.equal(durationOf('no such line'), null);
  assert.deepEqual(frameTimes(12, 3), [2, 6, 10]);
});

test('view_media: a clip from disk becomes labelled stills, a picture is itself, anything else is refused by name', async () => {
  const d = deps();
  const clip = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(8)]);
  const v = await viewMedia(clip, 'ref.mp4', d);
  assert.equal(v.ok, true);
  if (v.ok) {
    assert.equal(v.images.length, 2);
    assert.match(v.content, /video "ref\.mp4" attached \(4 s\)\. You are shown 2 still frames/);
  }
  assert.deepEqual(d.calls, ['frames:video/mp4']);
  const pic = await viewMedia(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), 'a.jpg', d);
  assert.equal(pic.ok && pic.images[0]?.mime, 'image/jpeg');
  const txt = await viewMedia(Buffer.from('hello'), 'notes.txt', d);
  assert.equal(txt.ok, false);
  const broken = await viewMedia(clip, 'bad.mp4', deps({ frames: async () => { throw new Error('no ffmpeg'); } }));
  assert.deepEqual(broken, { ok: false, error: 'could not take frames from bad.mp4: no ffmpeg' });
});

test('TODO -644: a picture over the size limit is shown smaller instead of refused; when that fails the reason is said', async () => {
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(4_000_000)]);
  const small = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]).toString('base64');
  const asked: string[] = [];
  const shown = await viewMedia(big, 'render-4k.png', deps({ shrink: async (a) => (asked.push(`${a.mime} ${a.name}`), { ...a, mime: 'image/jpeg', base64: small }) }));
  assert.deepEqual(asked, ['image/png render-4k.png']);
  assert.deepEqual(shown, {
    ok: true,
    content: `[image "render-4k.png" shown below, made smaller to be shown: the file itself is ${big.length} bytes]`,
    images: [{ mime: 'image/jpeg', base64: small, name: 'render-4k.png' }],
  });
  const failed = await viewMedia(big, 'render-4k.png', deps({ shrink: async () => { throw new Error('no ffmpeg'); } }));
  assert.deepEqual(failed, { ok: false, error: `render-4k.png is ${big.length} bytes; a picture may be at most 3500000, and it could not be made smaller: no ffmpeg` });
  const still = await viewMedia(big, 'render-4k.png', deps({ shrink: async (a) => a }));
  assert.equal(still.ok === false && /still larger after being made smaller/.test(still.error), true);
  // A picture within the limit is never touched.
  const untouched: string[] = [];
  const pic = await viewMedia(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), 'a.jpg', deps({ shrink: async (a) => (untouched.push('x'), a) }));
  assert.equal(pic.ok && pic.content, '[image "a.jpg" shown below]');
  assert.deepEqual(untouched, []);
});
