/**
 * standProblems (blocking-film.ts) and the writer's use of it: a figure up on a
 * roof must have the building under it, a jump across a gap is short, and a
 * timeline that names a roof gets something tall enough to be one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AIRBORNE_SECONDS, filmProblems, standProblems, type BlockingFilm } from './blocking-film.ts';
import { filmFromAnswer, type Timeline } from './blocking-write.ts';
import { PROBE_FILM } from './test-fixtures/blocking-probe-film.ts';

type Loose = { [k: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
const k = (t: number, pos: number[]): Loose => ({ t, pos, yaw_deg: 270 });

const OBJECTS = [
  { id: 'roof_a', shape: 'box', size_xyz_m: [10, 10, 12], color: '#888888' },
  { id: 'roof_b', shape: 'box', size_xyz_m: [10, 10, 12], color: '#777777' },
  { id: 'runner', shape: 'box', size_xyz_m: [0.5, 0.35, 1.8], color: '#d02828' },
  { id: 'chaser_legs', shape: 'box', size_xyz_m: [0.45, 0.3, 0.9], color: '#2828d0' },
  { id: 'chaser_torso', shape: 'box', size_xyz_m: [0.5, 0.35, 0.9], color: '#2828d0' },
];
const SET = { roof_a: { keys: [k(0, [0, 0, 0])] }, roof_b: { keys: [k(0, [0, -14, 0])] } };
const CAMERA = { keys: [{ t: 0, pos: [24, -7, 18], look_at: [0, -6, 12], fov_v_deg: 50 }] };

/** A 4 s rooftop shot: the runner crosses the 4 m gap between y -5 and y -9 in the air from 1.6 s to 2.4 s. */
function film(edit: (objects: Loose) => void = () => {}): BlockingFilm {
  const objects: Loose = {
    ...structuredClone(SET),
    runner: { keys: [k(0, [0, 2, 12]), k(1.6, [0, -4.5, 12]), k(2, [0, -7, 13]), k(2.4, [0, -9.5, 12]), k(4, [0, -15, 12])] },
    chaser_legs: { keys: [k(0, [1, 4, 12]), k(4, [1, -3, 12])] },
    chaser_torso: { keys: [k(0, [1, 4, 12.9]), k(4, [1, -3, 12.9])] },
  };
  edit(objects);
  return { ...PROBE_FILM, objects: OBJECTS, shots: [{ id: 1, name: 'roof chase', seconds: 4, camera: CAMERA, objects }] } as unknown as BlockingFilm;
}

test('a figure on the built roof, a short jump and a figure made of parts stand', () => {
  assert.deepEqual(filmProblems(film()), []);
  assert.deepEqual(standProblems(film(), 'they race across the roof and jump to the next one'), []);
});

test('a figure left hanging in the air longer than a jump is named once, by its lowest part', () => {
  // The chaser stops over the gap: 1.5 s up there is a jump, the rest of the shot is not.
  const hang = film((o) => {
    o['chaser_legs'].keys = [k(0, [1, 4, 12]), k(2, [1, -7, 12])];
    o['chaser_torso'].keys = [k(0, [1, 4, 12.9]), k(2, [1, -7, 12.9])];
  });
  const got = standProblems(hang);
  assert.equal(got.length, 1, got.join('\n'));
  assert.match(got[0] ?? '', /^shot 1: chaser_legs is 12\.0 m up with nothing under it from 1\.\d s to 4\.0 s; build what it stands on/);
});

test('the roof the timeline names must be built, and what stands up there needs it under it', () => {
  // The old failure: the "rooftop" chase is run on the ground with no building at all.
  const flat = film((o) => {
    delete o['roof_a'];
    delete o['roof_b'];
    for (const id of ['runner', 'chaser_legs', 'chaser_torso']) for (const key of o[id].keys) key.pos[2] -= 12;
  });
  const onGround = { ...flat, objects: flat.objects.filter((x) => !x.id.startsWith('roof')) };
  assert.match(standProblems(onGround, 'the courier runs across the rooftop').join('\n'), /the timeline says "rooftop", but no object is 3 m tall/);
  assert.match(standProblems(onGround, 'kurir trči po krovu zgrade').join('\n'), /the timeline says "krovu", but no object is 3 m tall/);
  assert.deepEqual(standProblems(onGround, 'a chase on an empty lot'), []);
  // Lifted to roof height with no building: nobody stands in the air.
  const floating = film((o) => {
    delete o['roof_a'];
    delete o['roof_b'];
  });
  const named = standProblems({ ...floating, objects: floating.objects.filter((x) => !x.id.startsWith('roof')) }).map((p) => p.split(' is ')[0]);
  assert.deepEqual(named, ['shot 1: runner', 'shot 1: chaser_legs']);
  assert.ok(AIRBORNE_SECONDS >= 1 && AIRBORNE_SECONDS <= 2);
});

test('the writer refuses a rooftop film without the building and keeps a good one as written', () => {
  const timeline: Timeline = { name: 'roof', shots: [{ id: 1, seconds: 4, text: 'The runner races across the rooftop and jumps the gap.' }] };
  const good = film();
  const answer = (f: BlockingFilm): string => JSON.stringify({ objects: f.objects, shots: f.shots });
  const passed = filmFromAnswer(answer(good), timeline);
  assert.ok('film' in passed, JSON.stringify(passed));
  assert.deepEqual(passed.film.shots, good.shots); // meaning and order exactly as written
  const flat = film((o) => {
    delete o['roof_a'];
    delete o['roof_b'];
    for (const id of ['runner', 'chaser_legs', 'chaser_torso']) for (const key of o[id].keys) key.pos[2] -= 12;
  });
  const refused = filmFromAnswer(answer({ ...flat, objects: flat.objects.filter((x) => !x.id.startsWith('roof')) }), timeline);
  assert.ok('problems' in refused);
  assert.match(refused.problems.join('\n'), /the timeline says "rooftop", but no object is 3 m tall/);
});
