import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { promptPageId, promptSend, promptVersions, refsFromTurn, versionsFromTurn } from './prompt-page.ts';

const FOLDER = '2cc2a5be-e82e-4596-b389-4234c6abecad';
const AT = '2026-11-07T15:00:00.000Z';
const html = readFileSync(fileURLToPath(new URL('../.claude/skills/prompt-editor/page.html', import.meta.url)), 'utf8');

describe('promptPageId', () => {
  it('is prompt-<folder id>, lowercase; anything but a folder id is null', () => {
    assert.equal(promptPageId(FOLDER.toUpperCase()), `prompt-${FOLDER}`);
    assert.equal(promptPageId('../x'), null);
    assert.equal(promptPageId(42), null);
    assert.equal(promptPageId(undefined), null);
    assert.equal(promptPageId('a'.repeat(58)), null);
  });
});

describe('versionsFromTurn', () => {
  const page = { versions: [{ n: 1, text: 'a cat on a roof', at: AT, from: 'senka' }], current: 1 };

  it('records the prompt the generator held, then the one the answer set', () => {
    const result = versionsFromTurn(page, { prompt: 'a cat on a roof, typed' }, [{ type: 'set_prompt', text: 'a moodier cat' }], AT);
    assert.deepEqual(result?.versions.map((version) => [version.n, version.from, version.text]), [
      [1, 'senka', 'a cat on a roof'],
      [2, 'generator', 'a cat on a roof, typed'],
      [3, 'copilot', 'a moodier cat'],
    ]);
    assert.equal(result?.current, 3);
  });

  it('adds nothing when the prompt did not move, whitespace aside', () => {
    assert.equal(versionsFromTurn(page, { prompt: ' a cat on a roof\n' }, [{ type: 'set_model', id: 'm' }], AT), null);
    assert.equal(versionsFromTurn(page, { prompt: '' }, [], AT), null);
  });

  it('takes the last non-empty prompt action, including set_prompt_verbatim', () => {
    const actions = [{ type: 'set_prompt', text: 'first' }, { type: 'set_prompt_verbatim', text: 'last' }, { type: 'set_prompt', text: '  ' }];
    assert.deepEqual(versionsFromTurn(page, { prompt: 'a cat on a roof' }, actions, AT)?.versions.map((version) => version.text), ['a cat on a roof', 'last']);
  });

  it('starts an empty record and keeps the answer summary on one line', () => {
    const result = versionsFromTurn({ versions: [null, { n: 'x' }] }, undefined, [{ type: 'set_prompt', text: 'fresh' }], AT, '  Made it moodier.\n\nKept the cat.  ');
    assert.deepEqual(result?.versions, [{ n: 1, text: 'fresh', at: AT, from: 'copilot', note: 'Made it moodier. Kept the cat.' }]);
    assert.deepEqual(promptVersions('nope'), []);
  });
});

describe('prompt preview page', () => {
  it('shows the selected media before the prompt and has one action only: Pošalji', () => {
    assert.ok(html.indexOf('id="refs"') < html.indexOf('id="prompt"'));
    assert.equal((html.match(/<button\b/g) ?? []).length, 1);
    assert.match(html, /<button[^>]+id="send"[^>]*>Pošalji<\/button>/);
    assert.doesNotMatch(html, />\s*(Promeni|Sačuvaj|Dodaj|Pošalji AI-ju)/);
    assert.match(html, /Šalje ovaj tekst i upravo prikazane reference/);
  });

  it('renders image/video type pills, source and alt/role from the same refs record', () => {
    assert.match(html, /type-pill/);
    assert.match(html, /kind==='video'\?'Video':'Slika'/);
    assert.match(html, /ref\.role\|\|ref\.alt\|\|ref\.tag/);
    assert.match(html, /media\.src=kind==='image'\?\(ref\.thumb\|\|ref\.url\):ref\.url/);
    assert.match(html, /sourceOf\(ref\)/);
  });
});

describe('refsFromTurn', () => {
  it('synchronizes generator media, removes stale generator refs and keeps pending external refs', () => {
    const page = {
      refs: [
        { tag: '#old', url: 'https://a/old.png', thumb: 'https://a/old.png', role: '', type: 'image', from: 'generator' },
        { tag: '#image1', url: 'https://a/one.png', thumb: 'https://a/one.png', role: 'lice', type: 'image', from: 'upload' },
        { tag: '#later', url: 'https://a/later.png', thumb: 'https://a/later.png', role: 'pozadina', type: 'image', from: 'stvorio' },
      ],
    };
    const media = [
      { tag: '#image1', url: 'https://a/one.png', kind: 'image' as const },
      { tag: '#video1', url: 'https://a/clip.mp4', kind: 'video' as const },
    ];
    const out = refsFromTurn(page, media)!;
    assert.deepEqual(out.map((ref) => [ref.tag, ref.url, ref.role, ref.type, ref.from]), [
      ['#later', 'https://a/later.png', 'pozadina', 'image', 'stvorio'],
      ['#image1', 'https://a/one.png', 'lice', 'image', 'generator'],
      ['#video1', 'https://a/clip.mp4', '', 'video', 'generator'],
    ]);
    assert.equal(refsFromTurn({ refs: out }, media), null);
  });

  it('uses an ImageKit thumbnail and empties stale generator media when the generator is empty', () => {
    const out = refsFromTurn({}, [{ tag: '#image1', url: 'https://ik.imagekit.io/x/new.png', kind: 'image' }])!;
    assert.equal(out[0]?.thumb, 'https://ik.imagekit.io/x/new.png?tr=w-240');
    assert.deepEqual(refsFromTurn({ refs: out }, []), []);
    assert.equal(refsFromTurn(null, []), null);
  });
});

describe('promptSend', () => {
  const base = {
    draft: { folderId: FOLDER, generator: 'both', limit: 40 },
    versions: [{ n: 1, text: 'old', at: AT, from: 'senka' }, { n: 2, text: 'A cat #ref1.\n\nThen #ref2.', at: AT, from: 'person' }],
    refs: [
      { tag: '#ref1', url: 'https://a/1.png', from: 'upload' },
      { tag: '#ref2', url: 'https://a/2.png', from: 'generator' },
      { tag: '#ref4', url: 'https://a/4.png', from: 'stvorio' },
      { tag: '#ref3', url: 'http://a/3.png', from: 'url' },
    ],
  };
  const request = (patch: Record<string, unknown> = {}) => ({
    ...base,
    sendRequest: { id: 's-1', version: 2, generator: 'video', at: AT, state: 'queued', ...patch },
  });

  it('sends the shown text and the displayed refs not already held by the generator, in order', () => {
    const result = promptSend(request()) as { prompt: string; folderId: string; references: readonly string[] };
    assert.equal(result.prompt, base.versions[1]!.text);
    assert.equal(result.folderId, FOLDER);
    assert.deepEqual(result.references, ['https://a/1.png', 'https://a/4.png']);
  });

  it('renames video tags for an image target of a both draft', () => {
    assert.equal((promptSend(request({ generator: 'image' })) as { prompt: string }).prompt, 'A cat #image1.\n\nThen #image2.');
  });

  it('rejects a preview that asks for media not selected before review', () => {
    const incomplete = {
      ...request(),
      versions: [{ n: 2, text: 'Use #ref1 and #video1.', at: AT, from: 'senka' }],
      refs: [{ tag: '#ref1', url: 'https://a/1.png', from: 'upload' }],
    };
    assert.match((promptSend(incomplete) as { error: string }).error, /#video1.*mediji nisu izabrani za pregled/);
  });

  it('rejects a missing, completed or invalid request', () => {
    assert.equal(promptSend(base), null);
    assert.equal(promptSend(request({ state: 'done' })), null);
    assert.match((promptSend(request({ version: 9 })) as { error: string }).error, /v9 ne postoji/);
    assert.match((promptSend(request({ generator: 'audio' })) as { error: string }).error, /generator/);
    assert.match((promptSend({ ...request(), draft: { ...base.draft, limit: 5 } }) as { error: string }).error, /najviše 5/);
    assert.match((promptSend({ ...request(), draft: {} }) as { error: string }).error, /folder/);
  });
});

describe('display-only prompt breaks', () => {
  const code = html.slice(html.indexOf('/* breaks:start */'), html.indexOf('/* breaks:end */'));
  const breaksIn = vm.runInNewContext(`${code}; breaksIn`, {}) as (text: string, tags: { start: number; end: number }[]) => Record<string, number>;
  const plain = (text: string, tags: { start: number; end: number }[] = []) => ({ ...breaksIn(text, tags) });
  const pad = ' x'.repeat(80);

  it('gives line breaks air and splits only long lines at sentences', () => {
    assert.deepEqual(plain('a\n\nb. C'), { 1: 2, 2: 3 });
    const text = `Wide shot. Slow dolly in 2.5 s! #ref1 glows${pad}\nShort. Line.`;
    assert.deepEqual(plain(text), { 10: 11, 31: 32, [text.indexOf('\n')]: text.indexOf('\n') + 1 });
  });
});
