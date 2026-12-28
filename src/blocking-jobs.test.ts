/** The Director's blocking jobs with a stand-in app, model and renderer. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlockingWorker, putVideo, type BlockingDeps } from './blocking-jobs.ts';
import { filmProblems, type BlockingFilm } from './blocking-film.ts';
import type { Message, Provider } from './providers.ts';
import { PROBE_FILM } from './test-fixtures/blocking-probe-film.ts';

const IDS = ['aaa', 'bbb', 'ccc'];
const FILM: BlockingFilm = { ...PROBE_FILM, shots: PROBE_FILM.shots.map((s, k) => ({ ...s, id: IDS[k] ?? '' })) };
const TIMELINE = { about: 'a hero', fps: 24, width: 1280, height: 720, shots: FILM.shots.map((s) => ({ id: s.id, seconds: s.seconds, text: s.name })) };

function app(job: Record<string, unknown>, over: Partial<BlockingDeps> = {}, answers: string[] = [], reply: (b: Record<string, unknown>) => Record<string, unknown> | null = () => null) {
  const sent: Record<string, unknown>[] = [];
  const asked: (readonly Message[])[] = [];
  const log: string[] = [];
  let given = false;
  const writer: Provider = {
    id: 'stand-in',
    capabilities: [],
    send: async (messages) => {
      asked.push([...messages]);
      return { text: answers.shift() ?? '', toolCalls: [], stop: 'end' };
    },
  };
  const worker = new BlockingWorker({
    post: async (body) => {
      sent.push(body);
      const own = reply(body);
      if (own !== null) return own;
      if (body['action'] === 'blocking_claim') {
        if (given) return { job: null };
        given = true;
        return { job: { id: 'job-1', projectId: 'p', ...job } };
      }
      if (body['action'] === 'blocking_upload_init') return { upload: { upload_id: `u${String(body['fileName'])}`, presigned_put_url: 'https://storage/put' } };
      if (body['action'] === 'blocking_upload_complete') return { asset: { asset_id: 'a1', url: `https://storage/${String(body['uploadId'])}` } };
      return { ok: true };
    },
    writer: () => writer,
    playerUrl: 'https://app.example/blocking-player.html',
    put: async () => {},
    picture: async () => ({ mime: 'image/png', base64: 'AA==' }),
    track: (work) => work(),
    log: (line) => log.push(line),
    ...over,
  });
  const last = (): Record<string, unknown> => sent.at(-1) ?? {};
  return { worker, sent, asked, log, last };
}

test('a whole film is written with short numbers and comes back under the page\'s own ids', async () => {
  const a = app({ kind: 'write', request: { timeline: TIMELINE, film: null, shotIds: IDS } }, {}, [JSON.stringify({ objects: PROBE_FILM.objects, shots: PROBE_FILM.shots })]);
  assert.equal(await a.worker.round(), 0);
  assert.match(a.asked[0]?.[0]?.content ?? '', /SHOT id 1, 3 s: push in/);
  assert.equal(a.last()['action'], 'blocking_complete');
  const film = (a.last()['result'] as { film: BlockingFilm }).film;
  assert.deepEqual(film.shots.map((s) => s.id), IDS);
  assert.deepEqual(filmProblems(film), []);
  assert.ok(a.worker.idle);
});

test('one shot is written and the others stay as they were, to the last number', async () => {
  const shot = { ...PROBE_FILM.shots[1], name: 'again', camera: { keys: [{ t: 0, pos: [-6, 3, 1.6], look_at: [0, 3, 0.9], fov_v_deg: 50 }] } };
  const a = app({ kind: 'write', request: { timeline: TIMELINE, film: FILM, shotIds: ['bbb'] } }, {}, [
    JSON.stringify({ objects: [PROBE_FILM.objects[0]], shot }), // gives an object again: refused
    JSON.stringify({ objects: [], shot }),
  ]);
  await a.worker.round();
  assert.match(a.asked[1]?.at(-1)?.content ?? '', /object hero is already in the film/);
  const film = (a.last()['result'] as { film: BlockingFilm }).film;
  assert.equal(film.shots[1]?.name, 'again');
  assert.equal(film.shots[1]?.id, 'bbb');
  assert.deepEqual([film.shots[0], film.shots[2]], [FILM.shots[0], FILM.shots[2]]);
  assert.deepEqual(film.objects, FILM.objects);
});

test('a shot written alone keeps the house another shot shows, and not one that stands elsewhere', async () => {
  const house = { id: 'house', shape: 'box', size_xyz_m: [2, 2, 3], color: '#a87a2c' } as const;
  const at = (pos: readonly [number, number, number]) => ({ house: { keys: [{ t: 0, pos, yaw_deg: 0 }] } });
  const [one, ...rest] = FILM.shots;
  assert.ok(one);
  const film: BlockingFilm = { ...FILM, objects: [...FILM.objects, house], shots: [{ ...one, objects: { ...one.objects, ...at([-9, 8, 0]) } }, ...rest] };
  // The new shot's camera has the house behind its back.
  const base = { ...PROBE_FILM.shots[1], camera: { keys: [{ t: 0, pos: [-6, 3, 1.6], look_at: [0, 3, 0.9], fov_v_deg: 50 }] } };
  const answer = (pos: readonly [number, number, number]): string => JSON.stringify({ objects: [], shot: { ...base, objects: { ...base.objects, ...at(pos) } } });
  const a = app({ kind: 'write', request: { timeline: TIMELINE, film, shotIds: ['bbb'] } }, {}, [answer([-9, 3, 0]), answer([-9, 8, 0])]);
  await a.worker.round();
  assert.match(a.asked[1]?.at(-1)?.content ?? '', /house is never in the picture/);
  assert.ok((a.last()['result'] as { film: BlockingFilm }).film.shots[1]?.objects['house']);
});

const CARD = { size: 'medium', angle: 'eye-level', lens: '50', move: 'push-in', composition: 'Left third', light: '' };
const NO_CARD = { size: '', angle: '', lens: '', move: '', composition: '', light: '' };

test('a plan gets the pictures, and a shot with neither words nor a picture is named', async () => {
  const shots = [{ id: 'aaa', seconds: 3, text: '', camera: '', imageUrl: 'https://x/a.png' }, { id: 'bbb', seconds: 3, text: 'she runs', camera: '' }];
  const plan = JSON.stringify({ shots: [{ id: 1, seconds: 2.4, text: 'a door', camera: 'locked off', card: CARD }, { id: 2, seconds: 4, text: 'she runs', camera: '', card: { ...CARD, move: 'track' } }] });
  const a = app({ kind: 'plan', request: { about: '', shots } }, {}, [plan]);
  await a.worker.round();
  assert.equal(a.asked[0]?.[0]?.images?.length, 1);
  assert.deepEqual((a.last()['result'] as { shots: unknown }).shots, [
    { id: 'aaa', seconds: 2.5, text: 'a door', camera: 'locked off', card: CARD },
    { id: 'bbb', seconds: 4, text: 'she runs', camera: '', card: { ...CARD, move: 'track' } },
  ]);
  const blind = app({ kind: 'plan', request: { about: '', shots } }, { picture: async () => Promise.reject(new Error('HTTP 404')) });
  await blind.worker.round();
  assert.equal(blind.last()['action'], 'blocking_fail');
  assert.match(String(blind.last()['error']), /^Shot 1 has no words and no picture/);
});

test('a plan gives every shot a card from the lists, and a term the person picked stays', async () => {
  const shots = [{ id: 'aaa', seconds: 3, text: 'she runs', camera: '', card: { ...NO_CARD, lens: '85', light: 'Neon night' } }];
  const answer = (card: unknown): string => JSON.stringify({ shots: [{ id: 1, seconds: 3, text: 'she runs', camera: 'from her left', card }] });
  const a = app({ kind: 'plan', request: { about: '', shots } }, {}, [
    answer({ size: 'gigantic', angle: 'eye-level', lens: '24' }), // a size that is on no list, and no move
    answer({ size: 'Medium close-up', angle: 'low', lens: '24', move: 'follow', composition: 'Lead room', light: '' }), // a label is the term it names
  ]);
  await a.worker.round();
  assert.match(a.asked[0]?.[0]?.content ?? '', /she runs -- card already picked: lens=85, light=Neon night/);
  assert.match(a.asked[1]?.at(-1)?.content ?? '', /shot 1: card\.size "gigantic" is not on the list[\s\S]*shot 1: the card needs size, move/);
  assert.deepEqual((a.last()['result'] as { shots: unknown }).shots, [
    { id: 'aaa', seconds: 3, text: 'she runs', camera: 'from her left', card: { size: 'medium-close-up', angle: 'low', lens: '85', move: 'follow', composition: 'Lead room', light: 'Neon night' } },
  ]);
});

test('a story becomes new shots, the shots before it are only told, and a picture that did not open is named', async () => {
  const shots = [{ id: 'aaa', seconds: 3, text: 'a door', camera: 'locked off' }];
  const pictures = [{ url: 'https://x/ok.png', note: 'this is the courier' }, { url: 'https://x/gone.png', note: '' }];
  const answer = (list: unknown): string => JSON.stringify({ reply: 'Two shots.', story: 'S', about: 'A courier in red.', look: 'Soft morning light.', shots: list });
  const a = app({ kind: 'plan', request: { task: 'brief', story: 'A courier brings a parcel.', about: '', shots, pictures } }, {
    picture: async (url) => (url.includes('gone') ? Promise.reject(new Error('HTTP 404')) : { mime: 'image/png', base64: 'AA==' }),
  }, [answer([]), answer([{ id: 1, seconds: 2.4, text: 'he walks', camera: 'tracks' }]), answer([{ id: 1, seconds: 2.4, text: 'he walks', camera: 'tracks', card: CARD }, { id: null, seconds: 3, text: 'he leaves', camera: '', card: { ...CARD, size: 'wide' } }])]);
  await a.worker.round();
  const first = a.asked[0]?.[0];
  assert.match(first?.content ?? '', /ALREADY STARTS WITH THESE SHOTS[\s\S]*a door[\s\S]*1\. this is the courier/);
  assert.equal(first?.images?.length, 1);
  assert.match(first?.content ?? '', /LOOK: \(not written yet\)/);
  assert.match(a.asked[1]?.at(-1)?.content ?? '', /must be a list of 1 to 60 shots/);
  assert.match(a.asked[2]?.at(-1)?.content ?? '', /entry 0: a new shot's card needs size, angle, lens, move/);
  const r = a.last()['result'] as Record<string, unknown>;
  assert.deepEqual(r['shots'], [{ id: null, seconds: 2.5, text: 'he walks', camera: 'tracks', card: CARD }, { id: null, seconds: 3, text: 'he leaves', camera: '', card: { ...CARD, size: 'wide' } }]);
  assert.deepEqual([r['about'], r['look'], r['missed']], ['A courier in red.', 'Soft morning light.', ['picture 2']]);
});

test('the Copilot keeps the shots it was given by their own ids, and may change nothing', async () => {
  // The first shot is from before the card and stays so; the second one's card comes back untouched.
  const shots = [{ id: 'aaa', seconds: 20, text: 'a door', camera: '' }, { id: 'bbb', seconds: 3, text: 'she runs', camera: 'tracks', card: CARD }];
  const request = { task: 'chat', story: 'S', about: 'A', look: 'Night, neon.', shots, chat: [{ role: 'user', text: 'add a close-up' }] };
  const close = { id: null, seconds: 2, text: 'her eyes', camera: '', card: { ...CARD, size: 'close-up', lens: '85' } };
  const same = { id: 1, seconds: 20, text: 'a door', camera: '', card: NO_CARD };
  const a = app({ kind: 'plan', request }, {}, [
    JSON.stringify({ reply: 'Added.', story: '', about: '', shots: [same, { ...close, id: 7 }] }), // a shot that does not exist: refused
    JSON.stringify({ reply: 'Added.', story: '', about: '', shots: [{ ...same, text: '' }, close] }), // no words: it keeps its own
  ]);
  await a.worker.round();
  assert.match(a.asked[0]?.[0]?.content ?? '', /PERSON: add a close-up/);
  assert.match(a.asked[1]?.at(-1)?.content ?? '', /the id 7 is used twice or is not on the list/);
  const r = a.last()['result'] as Record<string, unknown>;
  assert.deepEqual(r['shots'], [{ ...same, id: 'aaa' }, close]);
  assert.deepEqual([r['reply'], r['story'], r['about'], r['look']], ['Added.', 'S', 'A', 'Night, neon.']);
  assert.match(a.asked[0]?.[0]?.content ?? '', /LOOK: Night, neon\.[\s\S]*she runs -- camera: tracks -- card: size=medium, angle=eye-level, lens=50, move=push-in, composition=Left third/);
  const talk = app({ kind: 'plan', request }, {}, [JSON.stringify({ reply: 'It is 23 s long.', shots: null })]);
  await talk.worker.round();
  assert.equal((talk.last()['result'] as Record<string, unknown>)['shots'], null);
});

test('the blocking is written with the person\'s pictures and the frames of the shots being written', async () => {
  const timeline = { ...TIMELINE, shots: TIMELINE.shots.map((s) => ({ ...s, imageUrl: `https://x/${s.id}.png` })) };
  const opened: string[] = [];
  const a = app({ kind: 'write', request: { timeline, film: FILM, shotIds: ['bbb'], pictures: [{ url: 'https://x/me.png', note: 'the hero' }] } }, {
    picture: async (url) => {
      opened.push(url);
      return { mime: 'image/png', base64: 'AA==' };
    },
  }, [JSON.stringify({ objects: [], shot: PROBE_FILM.shots[1] })]);
  await a.worker.round();
  assert.deepEqual(opened, ['https://x/me.png', 'https://x/bbb.png']);
  assert.match(a.asked[0]?.[0]?.content ?? '', /1\. the hero\n2\. The storyboard frame of shot id 2\./);
  assert.equal(a.asked[0]?.[0]?.images?.length, 2);
  assert.equal(a.last()['action'], 'blocking_complete');
});

test('a render uploads every part to the job and returns them in order', async () => {
  const put: string[] = [];
  let seconds = 0;
  const a = app({ kind: 'render', request: { film: FILM, partSeconds: 500 } }, {
    put: async (_url, file) => void put.push(file),
    render: async (film, o) => {
      seconds = o.partSeconds ?? 0;
      assert.deepEqual(film.shots.map((s) => s.id), [1, 2, 3]);
      const file = (k: number): string => join(o.outDir, `part-0${k}.mp4`);
      await writeFile(file(1), 'one');
      await writeFile(file(2), 'three');
      return { parts: [{ file: file(1), seconds: 7 }, { file: file(2), seconds: 3 }] };
    },
  });
  await a.worker.round();
  assert.equal(seconds, 45);
  assert.equal(put.length, 2);
  assert.deepEqual(a.sent.filter((b) => b['action'] === 'blocking_upload_init').map((b) => b['sizeBytes']), [3, 5]);
  const parts = (a.last()['result'] as { parts: { url: string; seconds: number }[] }).parts;
  assert.deepEqual(parts.map((p) => [p.url, p.seconds]), [['https://storage/udirector-blocking-1.mp4', 7], ['https://storage/udirector-blocking-2.mp4', 3]]);
});

test('a cancelled job stops the work and reports nothing more', async () => {
  let aborted = false;
  const a = app({ kind: 'render', request: { film: FILM } }, {
    render: async (_film, o) => {
      aborted = o.signal?.aborted === true;
      throw new Error('must not start');
    },
  }, [], (b) => (b['action'] === 'blocking_progress' ? { ignored: true } : null));
  await a.worker.round();
  assert.equal(aborted, false);
  assert.ok(!a.sent.some((b) => b['action'] === 'blocking_fail' || b['action'] === 'blocking_complete'));
  assert.match(a.log.join('\n'), /job-1 cancelled/);
});

test('a failure is told in its own words, and an app without the queue is left alone', async () => {
  const a = app({ kind: 'write', request: { timeline: TIMELINE, film: null, shotIds: IDS } }, { writer: () => null });
  await a.worker.round();
  assert.deepEqual([a.last()['action'], a.last()['error']], ['blocking_fail', 'No model can write right now. Try again in a few minutes.']);
  const old = app({}, {}, [], () => {
    throw Object.assign(new Error('blocking_claim: HTTP 400 turnId is required'), { status: 400 });
  });
  assert.equal(await old.worker.round(), 600_000);
  assert.equal(await old.worker.round(), 600_000);
  assert.equal(old.log.length, 1);
});

test('a video part is sent with the headers its address was signed for, and a refusal says why', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-put-'));
  const file = join(dir, 'part.mp4');
  await writeFile(file, 'video');
  let got: IncomingHttpHeaders = {};
  const server = createServer((req, res) => {
    got = req.headers;
    req.resume();
    req.on('end', () => {
      if (req.url === '/ok') return void res.end();
      res.statusCode = 403;
      res.end('<Error><Code>SignatureDoesNotMatch</Code><AWSAccessKeyId>KEY123</AWSAccessKeyId></Error>');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const signal = new AbortController().signal;
  await putVideo(`${base}/ok`, file, signal);
  assert.deepEqual([got['content-type'], got['x-amz-acl']], ['video/mp4', 'public-read']);
  await assert.rejects(putVideo(`${base}/no`, file, signal), { message: 'the video was not taken by the storage (HTTP 403 SignatureDoesNotMatch)' });
});
