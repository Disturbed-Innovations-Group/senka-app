/**
 * writeFilm (blocking-write.ts) with a stand-in model: a refused description
 * goes back with its reasons, the timeline's shots and lengths are the owner's,
 * and three refusals are an error -- never a film.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardRows } from './blocking-craft.ts';
import { filmProblems, shotSeen } from './blocking-film.ts';
import { directTimeline, filmFromAnswer, timelineBrief, timelineProblems, writeFilm, WriteFailed, WRITE_ATTEMPTS, type Timeline } from './blocking-write.ts';
import { ProviderFailure, type Message, type Provider, type ProviderError } from './providers.ts';
import { PROBE_FILM } from './test-fixtures/blocking-probe-film.ts';

const TIMELINE: Timeline = {
  name: 'proba',
  about: 'A red hero, a blue can and a yellow disc on an empty lot.',
  shots: PROBE_FILM.shots.map((s) => ({ id: s.id, seconds: s.seconds, text: s.name ?? 'a shot' })),
};

const good = JSON.stringify({ objects: PROBE_FILM.objects, shots: PROBE_FILM.shots });
/** The probe answer with one shot changed. */
function answer(edit: (shots: { [k: string]: any }[]) => void): string { // eslint-disable-line @typescript-eslint/no-explicit-any
  const shots = structuredClone(PROBE_FILM.shots) as unknown as { [k: string]: any }[]; // eslint-disable-line @typescript-eslint/no-explicit-any
  edit(shots);
  return JSON.stringify({ objects: PROBE_FILM.objects, shots });
}

/** Answers in order, and keeps what it was asked. */
function model(answers: readonly string[]): { provider: Provider; asked: (readonly Message[])[]; systems: string[] } {
  const asked: (readonly Message[])[] = [];
  const systems: string[] = [];
  let k = 0;
  const provider: Provider = {
    id: 'stand-in',
    capabilities: [],
    send: async (messages, tools, system) => {
      assert.deepEqual(tools, []);
      asked.push([...messages]);
      systems.push(system);
      return { text: answers[k++] ?? '', toolCalls: [], stop: 'end', model: 'stand-in-1', usage: { inputTokens: 100, outputTokens: 50 } };
    },
  };
  return { provider, asked, systems };
}

test('a good description becomes a film on the first attempt, with the frame and the world added by Senka', async () => {
  const m = model([good]);
  const w = await writeFilm(m.provider, TIMELINE);
  assert.deepEqual(filmProblems(w.film), []);
  assert.deepEqual(w.film.film, { name: 'proba', fps: 24, width: 1280, height: 720 });
  assert.equal(w.film.world.ground.half_extent_m, 60);
  assert.deepEqual(w.film.shots, PROBE_FILM.shots);
  assert.equal(w.attempts.length, 1);
  assert.deepEqual(w.attempts[0]?.problems, []);
  assert.equal(w.attempts[0]?.model, 'stand-in-1');
  assert.deepEqual(w.attempts[0]?.usage, { inputTokens: 100, outputTokens: 50 });
  assert.equal(m.asked[0]?.[0]?.content, timelineBrief(TIMELINE));
  assert.match(m.asked[0]?.[0]?.content ?? '', /^TIMELINE "proba": 3 shot\(s\), 10 s in all\.\nABOUT: A red hero.*\nSHOT id 1, 3 s: push in on a standing hero\n/);
  assert.match(m.systems[0] ?? '', /never code/);
});

test('the writer is asked what every shape stands for, and the film keeps the answer for the video model', async () => {
  const named = JSON.stringify({ objects: PROBE_FILM.objects.map((o) => ({ ...o, stands_for: `the ${o.id}` })), shots: PROBE_FILM.shots });
  const m = model([named]);
  const w = await writeFilm(m.provider, TIMELINE);
  assert.deepEqual(w.film.objects.map((o) => o.stands_for), PROBE_FILM.objects.map((o) => `the ${o.id}`));
  assert.match(m.systems[0] ?? '', /"stands_for": "the hero, a tall woman in a long coat"/);
  assert.match(m.systems[0] ?? '', /Every object says in "stands_for" what it is in the finished film/);
  // Measured 2026-12-28: without this Astra wrote "the olive-green hut" from the colour of its boxes; told only "not its colour", it drew the courier in red as a yellow box.
  assert.match(m.systems[0] ?? '', /A thing they give a colour \(a person in red\) is a shape of that colour; for every other thing the colour is only a marker, never a word in stands_for/);
});

test('a planned shot reaches the writer with its camera words and its card, in the lines the Director writes', async () => {
  // The card says what the probe film's first shot draws: a film that draws something else is refused (the last test below).
  const card = { size: 'wide', angle: 'eye-level', lens: '24', move: 'push-in', composition: 'Lead room', light: 'Neon night' };
  const [first, ...rest] = TIMELINE.shots;
  const planned: Timeline = { ...TIMELINE, shots: [{ ...first!, camera: ' from her left ', card }, ...rest] };
  const m = model([good]);
  await writeFilm(m.provider, planned);
  const said = m.asked[0]?.[0]?.content ?? '';
  const lines = ['push in on a standing hero', 'Camera: from her left', 'Shot size: Wide', 'Angle: Eye level', 'Lens: 24 mm', 'Move: Push in', 'Composition: Lead room'].join('\n');
  assert.ok(said.includes(`\nSHOT id 1, 3 s: ${lines}\nSHOT id 2, `), said);
  // The blocking has one light: the shot's own is for the video model only.
  assert.ok(!said.includes('Neon night'));
  // The Director's form of the same shot -- everything already in the words -- reads the same.
  assert.equal(timelineBrief({ ...TIMELINE, shots: [{ ...first!, text: lines }, ...rest] }), said);
  // A term on no list is refused by name before a model is asked, never dropped in silence.
  assert.deepEqual(timelineProblems({ shots: [{ ...first!, camera: 5, card: { ...card, size: 'gigantic' } }] }), ['shot 1: camera must be words', 'shot 1: card.size "gigantic" is not on the list']);
});

test('the talk can take out a shot\'s own light, its composition and its camera words; what the answer leaves out stays', async () => {
  const card = { size: 'medium', angle: 'eye-level', lens: '50', move: 'static', composition: 'Centred', light: 'Neon night' };
  const shot = { id: 7, seconds: 3, text: 'She crosses the room.', camera: 'locked off', card };
  const after = async (answered: object): Promise<unknown> => {
    const m = model([JSON.stringify({ reply: 'Done.', shots: [{ id: 7, seconds: 3, ...answered }] })]);
    const d = await directTimeline(m.provider, { task: 'chat', about: 'A woman.', look: 'Soft daylight.', story: 'S', shots: [shot], chat: [{ role: 'user', text: 'change it' }] }, []);
    assert.match(m.systems[0] ?? '', /"" for camera, composition or light takes out what the shot had there/);
    return d.shots?.[0];
  };
  assert.deepEqual(await after({ text: shot.text, camera: shot.camera, card: { ...card, light: '' } }), { ...shot, card: { ...card, light: '' } });
  // The move goes into the card, so the old camera words, which say the opposite, go.
  assert.deepEqual(await after({ text: shot.text, camera: '', card: { ...card, move: 'push-in', composition: ' ' } }), { ...shot, camera: '', card: { ...card, move: 'push-in', composition: '' } });
  // Left out, or empty where a shot may not be empty: nothing is lost.
  assert.deepEqual(await after({}), shot);
  assert.deepEqual(await after({ text: '', card: { size: '', lens: '85' } }), { ...shot, card: { ...card, lens: '85' } });
});

test('a refused description goes back with its reasons, and the corrected one is taken', async () => {
  // First the model shortens a shot, then answers in a code fence with the right film.
  const m = model([answer((s) => (s[1]!['seconds'] = 5)), `Here it is:\n\`\`\`json\n${good}\n\`\`\``]);
  const w = await writeFilm(m.provider, TIMELINE);
  assert.equal(w.attempts.length, 2);
  assert.deepEqual(w.attempts[0]?.problems, ['shot 2: the timeline gives it 4 s, the answer 5 s']);
  assert.deepEqual(w.film.shots, PROBE_FILM.shots);
  const second = m.asked[1] ?? [];
  assert.equal(second.length, 3);
  assert.equal(second[1]?.role, 'assistant');
  assert.match(second[2]?.content ?? '', /^Your film description was refused \(attempt 1 of 3\):\n- shot 2: the timeline gives it 4 s, the answer 5 s\n/);
});

test('a passing failure is asked once more, any other is told at once', async () => {
  const failing = (detail: ProviderError, times: number): { provider: Provider; calls: () => number } => {
    const m = model([good]);
    let calls = 0;
    return {
      calls: () => calls,
      provider: {
        ...m.provider,
        send: async (...a) => {
          if (++calls <= times) throw new ProviderFailure(detail, 'it failed');
          return m.provider.send(...a);
        },
      },
    };
  };
  const busy: ProviderError = { kind: 'transient', status: 503, retryAfterMs: 1 };
  const once = failing(busy, 1);
  assert.equal((await writeFilm(once.provider, TIMELINE)).attempts.length, 1);
  assert.equal(once.calls(), 2);
  const always = failing(busy, 9);
  await assert.rejects(writeFilm(always.provider, TIMELINE), /it failed/);
  assert.equal(always.calls(), 2);
  const signedOut = failing({ kind: 'auth' }, 9);
  await assert.rejects(writeFilm(signedOut.provider, TIMELINE), /it failed/);
  assert.equal(signedOut.calls(), 1);
});

test('what an answer can get wrong is named', () => {
  const problems = (text: string): string => {
    const r = filmFromAnswer(text, TIMELINE);
    return 'problems' in r ? r.problems.join(' | ') : 'PASSED';
  };
  assert.equal(problems(good), 'PASSED');
  assert.match(problems('I cannot do that.'), /^the answer is not one JSON object: /);
  assert.match(problems('[1, 2]'), /not a JSON object with "objects" and "shots"/);
  assert.match(problems(answer((s) => s.pop())), /the timeline has 3 shot\(s\), the answer has 2/);
  assert.match(problems(answer((s) => s.reverse())), /shot at index 0: the id must be 1, the answer has 3/);
  // The film's own check speaks through the same list.
  assert.match(problems(answer((s) => (s[0]!['camera'].keys = [{ t: 0, pos: [0, 0, 9], look_at: [0, 0, 0], fov_v_deg: 40 }]))), /shot 1: the camera looks straight up or down/);
  // A model that writes its own frame rate or size changes nothing: those are not its fields.
  const own = filmFromAnswer(JSON.stringify({ film: { fps: 12, width: 64, height: 64 }, objects: PROBE_FILM.objects, shots: PROBE_FILM.shots }), TIMELINE);
  assert.ok('film' in own);
  assert.equal(own.film.film.fps, 24);
});

test('three refused descriptions are an error that still says what each attempt cost', async () => {
  const bad = answer((s) => (s[0]!['seconds'] = 4));
  const m = model([bad, bad, bad, good]);
  await assert.rejects(writeFilm(m.provider, TIMELINE), (e: unknown) => {
    assert.ok(e instanceof WriteFailed);
    assert.match(e.message, /^no usable film description in 3 attempts; the last one:\nshot 1: the timeline gives it 3 s, the answer 4 s$/);
    assert.equal(e.attempts.length, WRITE_ATTEMPTS);
    assert.ok(e.attempts.every((a) => a.usage?.outputTokens === 50));
    return true;
  });
  assert.equal(m.asked.length, 3);
});

test('a timeline that is not one is refused before any model is asked', async () => {
  const m = model([good]);
  assert.deepEqual(timelineProblems(TIMELINE), []);
  assert.deepEqual(timelineProblems({ shots: [] }), ['the timeline needs at least one shot']);
  assert.deepEqual(timelineProblems({ shots: [{ id: 1, seconds: 3.01, text: 'x' }, { id: 1, seconds: 2, text: ' ' }] }), [
    'shot 1: seconds must be above 0 and a whole number of frames at 24 fps',
    'shot 1: the id is used twice',
    'shot 1: needs words saying what happens',
  ]);
  await assert.rejects(writeFilm(m.provider, { shots: [] }), /the timeline cannot be written as a film:\nthe timeline needs at least one shot/);
  assert.equal(m.asked.length, 0);
});

test('a shot drawn as something else than its card says goes back in words, and the one that follows the card is taken', async () => {
  const card = { size: 'close-up', angle: 'eye-level', lens: '85', move: 'static', composition: 'Centred', light: '' };
  const [first, ...rest] = TIMELINE.shots;
  const planned: Timeline = { ...TIMELINE, shots: [{ ...first!, card }, ...rest] };
  // The card says a close-up; the probe film's first shot is a wide push in on a 24 mm lens.
  const refused = filmFromAnswer(good, planned);
  assert.ok('problems' in refused);
  // Something out of the picture does not hide what the card says: both are told in the same attempt.
  const lost = filmFromAnswer(answer((s) => { s[0]!['objects'].can = { keys: [{ t: 0, pos: [300, 300, 0] }] }; }), planned);
  assert.ok('problems' in lost);
  assert.match(lost.problems[0] ?? '', /^shot 1: can is never in the picture; /);
  assert.deepEqual(lost.problems.slice(1), refused.problems);
  assert.deepEqual(refused.problems, [
    'shot 1: the card says Shot size "Close-up", but hero is 0.27 times as high as the picture at frame 0 (that reads as Wide). It needs the figure 3.6 to 5.73 times as high as the picture, its head in the picture: with fov_v_deg 13.6 that is the camera 1.32 to 2.09 m from the middle of the figure.',
    'shot 1: the card says Lens "85 mm", but fov_v_deg 40 (that reads as 24 mm). It needs fov_v_deg 10.8 to 17.6 (a 85 mm lens is 13.6).',
    'shot 1: the card says Move "Static", but pos moves 4.44 m and the view turns 2.4 degrees. It needs pos, look_at and fov_v_deg the same in every frame.',
  ]);
  // The Director sends the same card as lines under the shot's words.
  assert.deepEqual(filmFromAnswer(good, { ...TIMELINE, shots: [{ ...first!, text: `${first!.text}\nShot size: Close-up\nLens: 85 mm\nMove: Static` }, ...rest] }), refused);

  // Head and shoulders of the 1.8 m hero on an 85 mm lens: the picture is 0.4 m high at 1.66 m.
  const close = answer((s) => {
    s[0]!['camera'] = { keys: [{ t: 0, pos: [0, -1.66, 1.69], look_at: [0, 0, 1.69], fov_v_deg: 13.6 }] };
    s[0]!['objects'] = { hero: s[0]!['objects'].hero };
  });
  const m = model([good, close]);
  const w = await writeFilm(m.provider, planned);
  assert.equal(w.attempts.length, 2);
  assert.deepEqual(w.attempts[0]?.problems, refused.problems);
  assert.match(m.asked[1]?.[2]?.content ?? '', /was refused \(attempt 1 of 3\):\n- shot 1: the card says Shot size "Close-up"/);
  assert.equal(w.film.shots[0]?.camera.keys[0]?.fov_v_deg, 13.6);
  // Taken because it was measured, not because nothing could be: in a close-up the figure's middle is below the picture.
  assert.deepEqual(cardRows(card, shotSeen(w.film, w.film.shots[0]!)).map((r) => [r.field, r.ok]), [['size', true], ['angle', true], ['lens', true], ['move', true], ['composition', true]]);

  // Aimed at the chest, the same distance is no close-up: the head is what the card asks for.
  const away = answer((s) => {
    s[0]!['camera'] = { keys: [{ t: 0, pos: [0, -1.66, 1.69], look_at: [0, 0, 1], fov_v_deg: 13.6 }] };
    s[0]!['objects'] = { hero: s[0]!['objects'].hero };
  });
  const low = filmFromAnswer(away, planned);
  assert.ok('problems' in low);
  assert.match(low.problems[0] ?? '', /^shot 1: the card says Shot size "Close-up", but hero is 4\.\d+ times as high as the picture at frame 0, and its head is out of the picture\./);
});
