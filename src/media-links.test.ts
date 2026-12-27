/**
 * The owner's four Media rules (2026-11-22), through the one module that finds and
 * sorts addresses (media-links.ts): a pasted picture shows once; an address already
 * shown here or in the session it was carried from is not shown again; Media holds
 * pictures, video, files, pages and links; addresses never stay in the answer's text.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Record_ } from './state.ts';
import { answerMedia, mediaKind, moveLinks, openedMedia, shownElsewhere, shownIn, urlKey } from './media-links.ts';

const PIC = 'https://s3.example/refined/room-8d426162.png';

test('a signed result without an extension stays a tile even without the Copilot bridge', () => {
  const url = 'https://cdn.example/render/7?X-Amz-Signature=' + 'ab'.repeat(140) + '&part=a%2Fb';
  const records = [
    { t: 'tool', at: '1', provider: 'gpt', name: 'mcp__stvorio__generate_image', input: { prompt: 'lisica' }, callId: 'g' },
    { t: 'result', at: '2', ok: true, detail: `URL: ${url}`, callId: 'g' },
  ] as Record_[];
  assert.deepEqual(answerMedia(records, { server: '', since: '1', reportLinks: [{ url }], seen: new Set() }), [{ url, kind: 'image', prompt: 'lisica' }]);
  assert.equal(mediaKind(url + '&response-content-type=video%2Fmp4'), 'video');
  assert.equal(mediaKind(url), 'link');
  const moved = moveLinks(`![Lisica](${url})`);
  assert.equal(moved.text, 'Lisica');
  assert.equal(answerMedia([], { server: '', since: '1', reportLinks: moved.links, seen: new Set() })[0]?.kind, 'image');
});

test('every kind is told apart by its address', () => {
  assert.equal(mediaKind(PIC), 'image');
  assert.equal(mediaKind('https://cdn.example/v/clip.MP4?x=1'), 'video');
  assert.equal(mediaKind('https://cdn.example/a/voice.mp3'), 'audio');
  assert.equal(mediaKind('https://cdn.example/d/plan.pdf'), 'file');
  assert.equal(mediaKind('https://cdn.example/m/house.glb'), 'model');
  assert.equal(mediaKind('http://127.0.0.1:7777/p/kuca-v4?t=abc'), 'page');
  assert.equal(mediaKind('https://docs.example.com/guide'), 'link');
  assert.equal(urlKey('https://S3.example/a.png?X-Amz-Signature=1#top'), urlKey('https://s3.example/a.png?X-Amz-Signature=2'), 'one file signed twice is one file');
  assert.notEqual(urlKey('https://x.example/view?id=1'), urlKey('https://x.example/view?id=2'), 'a query that names a different thing stays');
});

test('addresses leave the text and go to Media; labels, sentences and code stay', () => {
  const r = moveLinks([
    'Slika je gotova:',
    PIC,
    '',
    'Uputstvo je [ovde](https://docs.example.com/guide), a stranica: http://127.0.0.1:7777/p/kuca?t=1, gotovo.',
    '- https://cdn.example/d/plan.pdf',
    '```',
    'curl https://api.example.com/v1/x',
    '```',
    'Komanda `open https://inline.example/a` ostaje.',
  ].join('\n'));
  assert.equal(r.text, ['Slika je gotova:', '', 'Uputstvo je ovde, a stranica, gotovo.', '```', 'curl https://api.example.com/v1/x', '```', 'Komanda `open https://inline.example/a` ostaje.'].join('\n'));
  assert.deepEqual(r.links, [
    { url: PIC },
    { url: 'https://docs.example.com/guide', title: 'ovde' },
    { url: 'http://127.0.0.1:7777/p/kuca?t=1' },
    { url: 'https://cdn.example/d/plan.pdf' },
  ], 'moved, not lost; code is left as written');
  const plain = 'Nema adresa.\n\n| a  | b |';
  assert.equal(moveLinks(plain).text, plain, 'a text without addresses is not touched');
});

const turn = (at: string, text: string): Record_ => ({ t: 'user', at, text });

test('a pasted picture shows the first time only; the same address pasted twice is one tile', () => {
  const first: Record_[] = [turn('2026-11-22T10:00:00.000Z', `pogledaj ${PIC} i ${PIC}`)];
  const shown = answerMedia(first, { server: '', since: '2026-11-22T10:00:00.000Z', reportLinks: [{ url: PIC }], seen: shownIn(first, '2026-11-22T10:00:00.000Z') });
  assert.deepEqual(shown, [{ url: PIC, kind: 'image' }]);
  const later: Record_[] = [
    ...first,
    { t: 'outcome', at: '2026-11-22T10:01:00.000Z', provider: 'claude', status: 'done', report: 'ok', media: shown },
    turn('2026-11-22T10:05:00.000Z', `opet ${PIC}`),
  ] as Record_[];
  assert.deepEqual(answerMedia(later, { server: '', since: '2026-11-22T10:05:00.000Z', reportLinks: [], seen: shownIn(later, '2026-11-22T10:05:00.000Z') }), [], 'already shown in this session');
});

test('Media holds generated files with their prompt, pages, files and links, once each', () => {
  const rec: Record_[] = [
    turn('2026-11-22T11:00:00.000Z', 'napravi'),
    { t: 'tool', at: '2026-11-22T11:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__generate_image', input: { prompt: 'a fox' }, callId: 'g' },
    { t: 'result', at: '2026-11-22T11:00:02.000Z', ok: true, detail: `URL: ${PIC}`, callId: 'g' },
    { t: 'tool', at: '2026-11-22T11:00:03.000Z', provider: 'claude', name: 'mcp__senka__publish_page', input: { title: 'Kuća v4' }, callId: 'p' },
    { t: 'result', at: '2026-11-22T11:00:04.000Z', ok: true, detail: JSON.stringify({ id: 'kuca', link: 'http://127.0.0.1:7777/p/kuca?t=1' }), callId: 'p' },
  ] as Record_[];
  assert.deepEqual(
    answerMedia(rec, { server: 'stvorio', since: '2026-11-22T11:00:00.000Z', reportLinks: [{ url: PIC }, { url: 'https://cdn.example/a/voice.mp3' }, { url: 'https://cdn.example/m/house.glb' }, { url: 'https://docs.example.com/guide', title: 'vodič' }], seen: new Set() }),
    [
      { url: PIC, kind: 'image', prompt: 'a fox' },
      { url: 'http://127.0.0.1:7777/p/kuca?t=1', kind: 'page', title: 'Kuća v4' },
      { url: 'https://cdn.example/a/voice.mp3', kind: 'audio' },
      { url: 'https://cdn.example/m/house.glb', kind: 'model' },
      { url: 'https://docs.example.com/guide', kind: 'link', title: 'vodič' },
    ],
  );
});

test('a page is offered every time: republished or named again, it is under the answer again', () => {
  const PAGE = 'http://127.0.0.1:7777/p/kuca?t=1';
  const since = '2026-11-29T11:00:00.000Z';
  const rec = [
    { t: 'outcome', at: '2026-11-29T10:00:00.000Z', provider: 'claude', status: 'done', report: 'ok', media: [{ url: PAGE, kind: 'page' }, { url: PIC, kind: 'image' }] },
    turn(since, 'opet'),
    { t: 'tool', at: '2026-11-29T11:00:01.000Z', provider: 'claude', name: 'publish_page', input: { title: 'Kuća' }, callId: 'p' },
    { t: 'result', at: '2026-11-29T11:00:02.000Z', ok: true, detail: JSON.stringify({ link: PAGE }), callId: 'p' },
  ] as Record_[];
  const ask = (records: Record_[], reportLinks: { url: string }[]) => answerMedia(records, { server: '', since, reportLinks, seen: shownIn(records, since) });
  assert.deepEqual(ask(rec, [{ url: PIC }]), [{ url: PAGE, kind: 'page', title: 'Kuća' }], 'the picture already shown stays out');
  assert.deepEqual(ask(rec.slice(0, 2), [{ url: PAGE }]), [{ url: PAGE, kind: 'page' }], 'named in the report only');
});

test('a link carried over from another session that already showed it is not shown again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-media-'));
  try {
    const line = (r: object): string => JSON.stringify(r);
    await writeFile(join(dir, 'src.jsonl'), [line({ t: 'session', id: 'src' }), line({ t: 'outcome', at: 'x', media: [{ url: `${PIC}?X-Amz-Signature=old`, kind: 'image' }] })].join('\n'));
    await writeFile(join(dir, 'other.jsonl'), line({ t: 'user', text: `samo tekst ${'https://text.example/only.png'}` }));
    await writeFile(join(dir, 'self.jsonl'), line({ t: 'outcome', media: [{ url: 'https://self.example/s.png', kind: 'image' }] }));
    const seen = await shownElsewhere(dir, 'self', undefined, [PIC, 'https://text.example/only.png', 'https://self.example/s.png']);
    assert.deepEqual([...seen], [urlKey(PIC)], 'shown in Media there counts; a mention in text, or this session itself, does not');
    assert.deepEqual([...(await shownElsewhere(dir, 'self', 'src', []))], [], 'nothing asked, nothing read');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a picture the worker opened this turn is shown even when it was shown before; a failed open is not', () => {
  const at = '2026-12-02T10:00:00.000Z';
  const file = join(tmpdir(), 'soba.png');
  const call = (id: string, path: string, ok: boolean, when = at): Record_[] => [
    { t: 'tool', at: when, provider: 'p', name: 'mcp__senka__view_media', input: { path }, callId: id } as Record_,
    { t: 'result', at: when, ok, detail: '', callId: id } as Record_,
  ];
  assert.deepEqual(openedMedia([...call('0', join(tmpdir(), 'ranije.png'), true, '2026-12-01T10:00:00.000Z'), ...call('1', file, true), ...call('2', join(tmpdir(), 'b.png'), false)], at), [file]);
  const url = 'http://h:1/dl/soba.png?s=1&v=1';
  const o = { server: '', since: at, reportLinks: [], seen: new Set([urlKey(url)]) };
  assert.deepEqual(answerMedia([], { ...o, files: [{ url, kind: 'image' }] }), []);
  assert.deepEqual(answerMedia([], { ...o, opened: [{ url, kind: 'image' }] }).map((m) => m.url), [url]);
  assert.notEqual(urlKey(url), urlKey('http://h:1/dl/soba.png?s=1&v=2'), 'rendered again under the same name is a new picture');
});
