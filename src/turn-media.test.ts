/**
 * The report's gallery (owner 2026-11-12): the files Stvorio finished in a turn, read from
 * the turn's own tool answers (app-mirror.ts turnMedia), and the client that draws them.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { Record_ } from './state.ts';
import { TURN_MEDIA_MAX, turnMedia } from './app-mirror.ts';

import { slimRecords, SLIM_DETAIL } from './session-slim.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

async function pictureRenderer() {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const fn = src.slice(src.indexOf('  function answerPictures('), src.indexOf('  function settleAside('));
  return vm.runInNewContext(`${fn}\nanswerPictures`, { URL });
}

test('chat and replay find signed visuals without treating ordinary links or code as media', async () => {
  const render = await pictureRenderer();
  const original = 'https://cdn.example/file/42?X-Amz-Signature=' + 'ab'.repeat(140) + '&response-content-type=image%2Fpng&part=a%2Fb';
  const video = 'https://cdn.example/file/43?token=a%2Bbc';
  const keep = '[Izvor](https://example.org) \`https://cdn.example/a.png\`\n\n\`\`\`js\nhttps://cdn.example/b.mp4\n\`\`\`';
  const result = render(`${keep}\nPogledaj [sliku](${original}).\n${original}\n${video}`, [{ url: video, kind: 'video' }]);
  assert.equal(result.report, keep + '\nPogledaj sliku.');
  assert.equal(result.media.length, 2);
  assert.equal(result.media[0].kind, 'video');
  assert.equal(result.media[1].url, original);
  assert.equal(result.media[1].kind, 'image');
  assert.equal(render('', [{ url: original, kind: 'link' }]).media[0].kind, 'image');
  for (const link of ['https://example.org', 'javascript:demo.jpg', 'https://a:b@example.org/b.png', 'http://127.0.0.1/x.png']) {
    assert.equal(render(link).report, link);
    assert.equal(render(link).media.length, 0);
  }
});
test('reopening a session recovers only signed addresses backed by a generator in that turn', async () => {
  const render = await pictureRenderer();
  const url = 'https://cdn.example/file/42?token=a%2Bb';
  const other = 'https://cdn.example/file/42?token=other';
  const report = url + '\n' + other;
  const records = [
    { t: 'tool', at: '1', name: 'generate_image', input: { prompt: 'private' }, callId: 'g' },
    { t: 'result', at: '2', ok: true, detail: 'x'.repeat(SLIM_DETAIL) + '\nURL: ' + url, callId: 'g' },
    { t: 'outcome', at: '3', status: 'done', report },
    { t: 'outcome', at: '4', status: 'done', report: url },
  ];
  const replay = slimRecords(records);
  const result = render(report, replay[2]?.['media']);
  assert.equal(result.report, other);
  assert.equal(result.media[0].url, url);
  assert.equal(result.media[0].kind, 'image');
  assert.equal(result.media.length, 1);
  assert.equal(replay[3]?.['media'], undefined);
  assert.equal(replay[0]?.['input'], undefined);
  assert.equal('media' in records[2]!, false);
  const card = { url, kind: 'link', title: 'Snimak' };
  const video = slimRecords([
    { ...records[0], name: 'generate_video' }, records[1]!,
    { t: 'outcome', report: '', media: [card] },
  ]);
  assert.deepEqual(video[2]?.['media'], [{ ...card, kind: 'video' }]);
});

const IMG = 'https://s3.example/i/a.png';
const VID = 'https://s3.example/v/harbour.mp4';
const done = (url: string): string => JSON.stringify({ job_id: 'j9', status: 'completed', progress: 100, result: { wasabiUrl: url, videoUrl: url } }, null, 2);

const turn = (): Record_[] => [
  { t: 'user', at: '2026-11-12T10:00:00.000Z', text: 'napravi sliku i video' },
  { t: 'tool', at: '2026-11-12T10:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__generate_image', input: { prompt: 'a red fox', model: 'flux' }, callId: 'i1' },
  { t: 'result', at: '2026-11-12T10:00:02.000Z', ok: true, detail: `Image generated.\nURL: ${IMG}\ndestination: MCP Stvorio / Shots`, callId: 'i1' },
  { t: 'tool', at: '2026-11-12T10:00:03.000Z', provider: 'claude', name: 'mcp__stvorio__generate_video', input: { prompt: 'dawn harbour', model: 'seedance' }, callId: 'g1' },
  { t: 'result', at: '2026-11-12T10:00:04.000Z', ok: true, detail: 'Submitted.\njob_id: j9\ndestination: MCP Stvorio / Shots', callId: 'g1' },
  { t: 'tool', at: '2026-11-12T10:00:05.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'j9' }, callId: 'k1' },
  { t: 'result', at: '2026-11-12T10:00:06.000Z', ok: true, detail: '{"job_id": "j9", "status": "running"}', callId: 'k1' },
  { t: 'tool', at: '2026-11-12T10:00:07.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'j9' }, callId: 'k2' },
  { t: 'result', at: '2026-11-12T10:00:08.000Z', ok: true, detail: done(VID), callId: 'k2' },
  { t: 'tool', at: '2026-11-12T10:00:09.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'j9' }, callId: 'k3' },
  { t: 'result', at: '2026-11-12T10:00:10.000Z', ok: true, detail: done(VID), callId: 'k3' },
];

test('without a bridge only the generator and its own job results become tiles', () => {
  const records = turn();
  assert.deepEqual(turnMedia(records, '', ''), turnMedia(records, 'stvorio', ''));
  const unrelated = records.map(r => r.t === 'tool' && r.name.endsWith('__check_job') ? { ...r, name: 'mcp__other__check_job' } : r);
  assert.deepEqual(turnMedia(unrelated, '', '').map(m => m.url), [IMG]);
});

test('a finished picture and a finished video job come back once each, with the prompt and model that made them', () => {
  assert.deepEqual(turnMedia(turn(), 'stvorio', '2026-11-12T10:00:00.000Z'), [
    { url: IMG, kind: 'image', prompt: 'a red fox', model: 'flux' },
    { url: VID, kind: 'video', prompt: 'dawn harbour', model: 'seedance' },
  ]);
});

test('only this turn, only answers that went, only https, only the app\'s own tools', () => {
  assert.deepEqual(turnMedia(turn(), 'stvorio', '2026-11-12T10:00:05.000Z').map((m) => m.url), [VID], 'an older picture is the earlier report\'s');
  const odd: Record_[] = [
    { t: 'tool', at: '2026-11-12T11:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__generate_image', input: { prompt: 'p' }, callId: 'a' },
    { t: 'result', at: '2026-11-12T11:00:02.000Z', ok: false, detail: `ERROR: failed\nURL: ${IMG}`, callId: 'a' },
    { t: 'tool', at: '2026-11-12T11:00:03.000Z', provider: 'claude', name: 'mcp__stvorio__generate_image', input: { prompt: 'p' }, callId: 'b' },
    { t: 'result', at: '2026-11-12T11:00:04.000Z', ok: true, detail: 'Image generated.\nURL: http://plain/x.png', callId: 'b' },
    { t: 'tool', at: '2026-11-12T11:00:05.000Z', provider: 'claude', name: 'mcp__other__generate_image', input: {}, callId: 'c' },
    { t: 'result', at: '2026-11-12T11:00:06.000Z', ok: true, detail: `URL: ${IMG}`, callId: 'c' },
    { t: 'tool', at: '2026-11-12T11:00:07.000Z', provider: 'claude', name: 'mcp__stvorio__list_assets', input: {}, callId: 'd' },
    { t: 'result', at: '2026-11-12T11:00:08.000Z', ok: true, detail: `{"assets":[{"url":"${IMG}"}]}`, callId: 'd' },
    { t: 'tool', at: '2026-11-12T11:00:09.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'x' }, callId: 'e' },
    { t: 'result', at: '2026-11-12T11:00:10.000Z', ok: true, detail: 'not json at all', callId: 'e' },
  ];
  assert.deepEqual(turnMedia(odd, 'stvorio', '2026-11-12T11:00:00.000Z'), []);
  assert.deepEqual(turnMedia([], 'stvorio', ''), []);
});

test('a job from an earlier turn still gets its kind and prompt; a poster is kept; the newest TURN_MEDIA_MAX go', () => {
  const later: Record_[] = [
    ...turn().slice(0, 5),
    { t: 'user', at: '2026-11-12T12:00:00.000Z', text: 'gotovo?' },
    { t: 'tool', at: '2026-11-12T12:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__check_job', input: { job_id: 'j9' }, callId: 'k9' },
    { t: 'result', at: '2026-11-12T12:00:02.000Z', ok: true, detail: JSON.stringify({ status: 'completed', result: { wasabiUrl: 'https://s3.example/v/no-ext', thumbnailUrl: 'https://s3.example/t.jpg' } }), callId: 'k9' },
  ];
  assert.deepEqual(turnMedia(later, 'stvorio', '2026-11-12T12:00:00.000Z'), [
    { url: 'https://s3.example/v/no-ext', kind: 'video', prompt: 'dawn harbour', model: 'seedance', poster: 'https://s3.example/t.jpg' },
  ]);
  const many: Record_[] = Array.from({ length: TURN_MEDIA_MAX + 5 }, (_, i): Record_[] => [
    { t: 'tool', at: '2026-11-12T13:00:00.000Z', provider: 'claude', name: 'mcp__stvorio__generate_image', input: { prompt: `p${i}` }, callId: `m${i}` },
    { t: 'result', at: '2026-11-12T13:00:00.000Z', ok: true, detail: `URL: https://s3.example/${i}.png`, callId: `m${i}` },
  ]).flat();
  const got = turnMedia(many, 'stvorio', '2026-11-12T13:00:00.000Z');
  assert.equal(got.length, TURN_MEDIA_MAX);
  assert.equal(got.at(-1)?.url, `https://s3.example/${TURN_MEDIA_MAX + 4}.png`);
});

test('the report draws the gallery live and on replay, drops what it cannot draw, and the viewer plays video and closes on Escape', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  assert.match(src, /appendOpenSteps\(el, e\.openSteps\);\r?\n\s*(?:appendApps\(el, e\.apps\);\r?\n\s*)?appendMedia\(el, e\.media\);/, 'live outcome');
  assert.match(src, /appendOpenSteps\(box, r\.openSteps\);\r?\n\s*(?:appendApps\(box, r\.apps\);\r?\n\s*)?appendMedia\(box, r\.media\);/, 'replayed outcome');
  assert.match(src, /function mediaList\(media\) \{\r?\n\s*if \(!Array\.isArray\(media\)\) return \[\];\r?\n\s*return media\.filter\(\(m\) => m && typeof m\.url === 'string' && \/\^https\?:.*MEDIA_LABEL\[m\.kind\] !== undefined\);/, 'empty or odd media draws nothing; a local page (http) is a card');
  assert.match(src, /el\.preload = 'metadata';/, 'a video tile never loads the whole file');
  assert.match(src, /el\.addEventListener\('error', \(\) => \{\r?\n\s*tile\.classList\.remove\('fo-tile-loading'\);\r?\n\s*tile\.classList\.add\('fo-tile-failed'\);/, 'a file that fails says so on its tile');
  assert.match(src, /viewable\(frame, \(\) => openViewer\(items, i\)\)/, 'a tile opens the viewer');
  assert.match(src, /const list = fresh\.length > 0 \? fresh : pics;/, 'a turn shows its own pictures, not the ones an earlier answer showed');
  assert.match(src, /for \(const g of earlier\) g\.senkaFold\(\);/, 'only the newest gallery stands open');
  assert.match(src, /edit: \(\) => editMedia\(m\)/, 'the viewer\'s Change carries the chosen file');
  assert.match(src, /if \(video && k !== 'Escape'/, 'Escape still closes over a video');
  assert.match(src, /vid\.pause\(\);\r?\n\s*vid\.removeAttribute\('src'\);\r?\n\s*vid\.load\(\);/, 'closing stops the video');
  assert.match(css, /@media \(max-width: 640px\) \{\r?\n\s*\.fo-gallery-grid/, 'phone layout for the gallery');
  assert.match(css, /@media \(max-width: 640px\) \{\r?\n\s*\.fo-viewer-bar \{ flex-wrap: wrap/, 'phone layout for the viewer bar');
});

test('an MCP App is rendered live and on replay inside a networkless opaque iframe', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const css = await readFile(join(WEB, 'app.css'), 'utf8');
  assert.match(src, /function appendApps\(box, apps\)/);
  assert.match(src, /frame\.sandbox = 'allow-scripts';/);
  assert.match(src, /default-src \\'none\\'; script-src \\'unsafe-inline\\';/);
  assert.match(src, /appendApps\(el, e\.apps\);/, 'live outcome');
  assert.match(src, /appendApps\(box, r\.apps\);/, 'replayed outcome');
  assert.match(css, /\.fo-mcp-app-frame \{ display: block; width: 100%; min-height: 320px;/);
});

test('an MCP App card gets its srcdoc only when it first comes into view, once', async () => {
  const src = (await readFile(join(WEB, 'app.js'), 'utf8')).replace(/\r\n/g, '\n');
  const start = src.indexOf('  function appendApps(');
  const fn = src.slice(start, src.indexOf('\n  }\n', start) + 4);
  const observers: { cb: (e: { isIntersecting: boolean }[]) => void; off: boolean }[] = [];
  const el = (): Record<string, unknown> => {
    const kids: unknown[] = [];
    return { kids, append: (...k: unknown[]) => kids.push(...k), addEventListener: () => {} };
  };
  const box = el();
  const frame = vm.runInNewContext(`${fn}; appendApps(box, [{ uri: 'ui://t/table', html: '<table></table>', data: { rows: [1] } }]); box.kids[0].kids[0]`, {
    box,
    document: { createElement: () => el() },
    IntersectionObserver: class {
      o: { cb: (e: { isIntersecting: boolean }[]) => void; off: boolean };
      constructor(cb: (e: { isIntersecting: boolean }[]) => void) { this.o = { cb, off: false }; observers.push(this.o); }
      observe() {}
      disconnect() { this.o.off = true; }
    },
  }) as { srcdoc?: string };
  assert.equal(frame.srcdoc, undefined, 'nothing loads while the card is out of view');
  observers[0]!.cb([{ isIntersecting: false }]);
  assert.equal(frame.srcdoc, undefined);
  observers[0]!.cb([{ isIntersecting: true }]);
  assert.match(frame.srcdoc ?? '', /__SENKA_MCP_APP_DATA__=\{"rows":\[1\]\};<\/script><table><\/table>$/);
  assert.equal(observers[0]!.off, true, 'opened once, then the observer lets go');
});

test('a run_in_copilot answer brings the room\'s own files; a dispatch without them adds none; two dispatches keep their own', () => {
  const room = (url: string, kind: string, extra: Record<string, string> = {}): Record<string, string> => ({ url, kind, ...extra });
  const answer = (media: readonly Record<string, string>[] | null): string =>
    ['Stvorio Copilot finished in session t1.', 'destination: p1 / image', 'binding: replace', ...(media !== null ? [`media: ${JSON.stringify(media)}`] : []), '', 'Gotovo: https://s3.example/in-text-only.png'].join('\n');
  const rec: Record_[] = [
    { t: 'user', at: '2026-11-21T10:00:00.000Z', text: 'slika i video' },
    { t: 'tool', at: '2026-11-21T10:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__run_in_copilot', input: { request: 'r', generator: 'image' }, callId: 'r1' },
    { t: 'result', at: '2026-11-21T10:00:02.000Z', ok: true, detail: answer([room(IMG, 'image', { prompt: 'a fox', model: 'nano' }), room(VID, 'video', { poster: 'https://s3.example/p.jpg' }), room('http://x/y.png', 'image'), room('https://s3.example/z', 'audio')]), callId: 'r1' },
  ];
  assert.deepEqual(turnMedia(rec, 'stvorio', '2026-11-21T10:00:00.000Z'), [
    { url: IMG, kind: 'image', prompt: 'a fox', model: 'nano' },
    { url: VID, kind: 'video', poster: 'https://s3.example/p.jpg' },
  ], 'checked like any gallery entry; a link only in the reply text is not one');
  const none: Record_[] = [rec[0]!, rec[1]!, { ...(rec[2] as Extract<Record_, { t: 'result' }>), detail: answer(null) }];
  assert.deepEqual(turnMedia(none, 'stvorio', '2026-11-21T10:00:00.000Z'), [], 'a dispatch that made nothing');
  const two: Record_[] = [
    ...rec,
    { t: 'user', at: '2026-11-21T11:00:00.000Z', text: 'jos jedna' },
    { t: 'tool', at: '2026-11-21T11:00:01.000Z', provider: 'claude', name: 'mcp__stvorio__run_in_copilot', input: { request: 'r2', generator: 'image' }, callId: 'r2' },
    { t: 'result', at: '2026-11-21T11:00:02.000Z', ok: true, detail: answer([room('https://s3.example/second.png', 'image')]), callId: 'r2' },
  ];
  assert.deepEqual(turnMedia(two, 'stvorio', '2026-11-21T11:00:00.000Z').map((m) => m.url), ['https://s3.example/second.png'], 'the earlier dispatch is the earlier report\'s');
  assert.deepEqual(turnMedia(two, 'other', '2026-11-21T10:00:00.000Z'), [], 'another app\'s door is not this one');
});

test('a video sent in a message opens in the big viewer, and the desktop window lets it go full screen', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const main = await readFile(join(WEB, '..', 'app', 'main.js'), 'utf8');
  assert.match(src, /kind: s\.tagName === 'VIDEO' \? 'video' : 'image'/, 'a message video goes to the viewer as a video');
  assert.doesNotMatch(src, /window\.open\(a\.preview/, 'a pasted clip opens in the viewer, not in a tab');
  assert.match(main, /permission === 'fullscreen'/, 'the window grants full screen to its own page');
  assert.match(main, /enter-html-full-screen[\s\S]*leave-html-full-screen/, 'the page gets the whole window in full screen and gives it back');
  assert.match(main, /const granted = \(permission\) => [^\n]*permission === 'fullscreen'/, 'the chat column may go full screen too');
  assert.match(main, /followFullScreen\(page\)[\s\S]*followFullScreen\(view\)/, 'both the page and the chat column follow full screen');
});
