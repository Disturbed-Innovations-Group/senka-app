/**
 * blocking-film.ts: Senka's own reading of a film description. The probe film
 * and its numbers are the ones Stvorio's player is tested against, so a
 * mismatch between the two repositories fails here or there, never silently.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkReport, expected, filmProblems, frames, PART_SECONDS, shotSeen, splitParts, type BlockingFilm } from './blocking-film.ts';
import { PROBE_EXPECTED, PROBE_FILM } from './test-fixtures/blocking-probe-film.ts';

type Loose = { [k: string]: any }; // eslint-disable-line @typescript-eslint/no-explicit-any
/** The probe film with one thing changed. */
function changed(edit: (f: Loose) => void): unknown {
  const f = structuredClone(PROBE_FILM) as Loose;
  edit(f);
  return f;
}

test('the probe film is usable, and its objects land where the shared numbers say', () => {
  assert.deepEqual(filmProblems(PROBE_FILM), []);
  for (const e of PROBE_EXPECTED) {
    const shot = PROBE_FILM.shots[e.shot];
    assert.ok(shot);
    const got = expected(PROBE_FILM, shot, e.frame)[e.id];
    assert.ok(got);
    assert.ok(Math.abs(got.x - e.x) < 1e-5 && Math.abs(got.y - e.y) < 1e-5, `${e.id}: ${got.x},${got.y}`);
    assert.equal(got.in_frame, e.in_frame);
  }
  assert.deepEqual(PROBE_FILM.shots.map((s) => frames(PROBE_FILM, s)), [72, 96, 72]);
});

test('filmProblems names what is wrong with the shape', () => {
  assert.deepEqual(filmProblems('a film'), ['the film description is not a JSON object']);
  const one = (edit: (f: Loose) => void): string => filmProblems(changed(edit)).join(' | ');
  assert.match(one((f) => (f['film'].width = 1281)), /film\.width must be an even whole number/);
  assert.match(one((f) => (f['film'].width = 3840)), /film\.width must be an even whole number from 16 to 1920/);
  assert.match(one((f) => (f['shots'][0].seconds = 3.01)), /shot 1: 3\.01 s is not a whole number of frames at 24 fps/);
  assert.match(one((f) => (f['shots'][1].objects.ghost = { keys: [{ t: 0, pos: [0, 0, 0] }] })), /shot 2: ghost is not one of the film's objects/);
  assert.match(one((f) => (f['shots'][2].id = 1)), /shot 1: the id is used twice/);
  assert.match(one((f) => (f['objects'][1].id = 'hero')), /object hero: the id is used twice/);
  assert.match(one((f) => (f['objects'][0].color = 'red')), /object hero: color must be like/);
  // What a shape stands for is for the video model: a few words or nothing, never an essay or a number.
  assert.equal(one((f) => (f['objects'][0].stands_for = 'the hero, a tall woman in a long coat')), '');
  assert.match(one((f) => (f['objects'][0].stands_for = 7)), /object hero: stands_for must be a few words, at most 120 characters/);
  assert.match(one((f) => (f['objects'][0].stands_for = 'x'.repeat(121))), /object hero: stands_for must be a few words/);
  assert.match(one((f) => (f['shots'][0].camera.keys[1].t = 9)), /shot 1 camera: key 1 needs t from 0 to 3/);
  assert.match(one((f) => f['shots'][2].camera.keys.reverse()), /shot 3 camera: key 1 \(t 2\.5\) is not after the key before it/);
  assert.match(one((f) => f['shots'][0].camera.keys.forEach((k: Loose) => delete k['fov_v_deg'])), /shot 1 camera: no key gives fov_v_deg/);
  assert.match(one((f) => (f['shots'][0].objects = {})), /shot 1: lists no object/);
  assert.match(one((f) => (f['world'].light.ambient = 2)), /world\.light must give/);
});

test('filmProblems names a film that is well-formed and still not a film', () => {
  const one = (edit: (f: Loose) => void): string => filmProblems(changed(edit)).join(' | ');
  // Straight down: there is no telling which way is up in the picture.
  assert.match(one((f) => (f['shots'][0].camera.keys = [{ t: 0, pos: [0, 0, 9], look_at: [0, 0, 0], fov_v_deg: 40 }])), /shot 1: the camera looks straight up or down at frame 0/);
  assert.match(one((f) => (f['shots'][0].camera.keys = [{ t: 0, pos: [0, 0, 1], look_at: [0, 0, 1], fov_v_deg: 40 }])), /shot 1: the camera's pos and look_at are the same point/);
  assert.match(one((f) => f['shots'][0].camera.keys.forEach((k: Loose) => (k['pos'][2] = -1))), /shot 1: the camera is at or below the ground/);
  // Turned its back on everything.
  const away = one((f) => f['shots'][0].camera.keys.forEach((k: Loose) => (k['look_at'] = [0, -50, 0.9])));
  assert.match(away, /shot 1: the camera sees none of the shot's objects at frame 0 of 72/);
  assert.match(away, /shot 1: hero is never in the picture/);
  // One object parked far off to the side.
  assert.deepEqual(filmProblems(changed((f) => (f['shots'][0].objects.can.keys[0].pos = [400, 0, 0]))), [
    'shot 1: can is never in the picture; aim the camera at it or leave it out of the shot',
  ]);
  // A house stands behind shot 1's camera where shot 2 shows it: that is the set, not a mistake. Standing anywhere else, it is one.
  const house = (f: Loose, inFirst: number[]): void => {
    f['objects'].push({ id: 'house', shape: 'box', size_xyz_m: [6, 4, 3], color: '#a87a2c' });
    const cam = f['shots'][1].camera.keys[0];
    const ahead = cam.look_at.map((v: number, k: number) => (k === 2 ? 0 : v));
    f['shots'][1].objects.house = { keys: [{ t: 0, pos: ahead, yaw_deg: 0 }] };
    f['shots'][0].objects.house = { keys: [{ t: 0, pos: inFirst.length > 0 ? inFirst : ahead, yaw_deg: 0 }] };
    f['shots'][0].camera.keys.forEach((k: Loose) => (k['pos'] = [ahead[0], ahead[1] - 6, 1.7]));
    f['shots'][0].camera.keys.forEach((k: Loose) => (k['look_at'] = [ahead[0], ahead[1] - 20, 0.9]));
    for (const id of Object.keys(f['shots'][0].objects)) if (id !== 'house') f['shots'][0].objects[id].keys = [{ t: 0, pos: [ahead[0], ahead[1] - 15, 0], yaw_deg: 0 }];
  };
  assert.deepEqual(filmProblems(changed((f) => house(f, []))), []);
  assert.deepEqual(filmProblems(changed((f) => house(f, [300, 300, 0]))), ['shot 1: house is never in the picture; aim the camera at it or leave it out of the shot']);
});

test('TODO -586: an object whose middle is out of the picture and whose edge is in it is shown; one wholly out is not', () => {
  // A still camera, so the picture's right edge stays where it is for the whole shot.
  const at = (id: 'can' | 'hero', pos: number[]) => changed((f) => {
    f['shots'][0].camera.keys = [{ t: 0, pos: [0, -9, 1.7], look_at: [0, 0, 0.9], fov_v_deg: 40 }];
    f['shots'][0].objects[id].keys = [{ t: 0, pos, yaw_deg: 0 }];
  }) as BlockingFilm;
  const middleOut = (film: BlockingFilm, id: string): boolean => expected(film, film.shots[0]!, 0)[id]?.in_frame === false;
  // Over the shoulder: the cylinder's rim, then the box's corner, reaches into the picture.
  for (const [id, pos] of [['can', [6.7, 1, 0]], ['hero', [6, 0, 0]]] as const) {
    const film = at(id, [...pos]);
    assert.ok(middleOut(film, id), `the middle of ${id} is out of the picture`);
    assert.deepEqual(filmProblems(film), [], id);
  }
  const gone = at('can', [7.2, 1, 0]);
  assert.ok(middleOut(gone, 'can'));
  assert.deepEqual(filmProblems(gone), ['shot 1: can is never in the picture; aim the camera at it or leave it out of the shot']);
});

test('checkReport: the player\'s own numbers pass, a shifted or missing object does not', () => {
  const shot = PROBE_FILM.shots[2];
  assert.ok(shot);
  const report = (dx: number): { frame: number; objects: Loose } => ({
    frame: 10,
    objects: Object.fromEntries(Object.entries(expected(PROBE_FILM, shot, 10)).map(([id, s]) => [id, { x: s.x + dx, y: s.y, in_frame: s.in_frame }])),
  });
  assert.deepEqual(checkReport(PROBE_FILM, shot, 10, report(0)), { worst: 0, problem: null });
  const near = checkReport(PROBE_FILM, shot, 10, report(0.015));
  assert.equal(near.problem, null);
  assert.ok(Math.abs(near.worst - 0.015) < 1e-9);
  assert.match(String(checkReport(PROBE_FILM, shot, 10, report(0.05)).problem), /^shot 3 frame 10: \w+ is drawn at [\d.]+,[\d.]+; the description puts it at/);
  const missing = report(0);
  delete missing.objects['can'];
  assert.match(String(checkReport(PROBE_FILM, shot, 10, missing).problem), /reports no x, y and in_frame for can/);
  assert.match(String(checkReport(PROBE_FILM, shot, 11, report(0)).problem), /shot 3 frame 11: the player's report is not for this frame/);
  const flipped = report(0);
  flipped.objects['hero'].in_frame = false;
  assert.match(String(checkReport(PROBE_FILM, shot, 10, flipped).problem), /says hero is out of the picture/);
});

test('checkReport: an object the description does not put in the shot fails the check and is named', () => {
  const [first] = PROBE_FILM.shots;
  assert.ok(first);
  // The can is an object of the film that this shot leaves out; the film knows no 'unlisted'.
  const shot = { ...first, objects: Object.fromEntries(Object.entries(first.objects).filter(([id]) => id !== 'can')) };
  const objects = expected(PROBE_FILM, shot, 0);
  assert.equal(checkReport(PROBE_FILM, shot, 0, { frame: 0, objects }).problem, null);
  for (const id of ['unlisted', 'can']) {
    const drawn = { ...objects, [id]: { x: 0.5, y: 0.5, in_frame: true } };
    assert.equal(checkReport(PROBE_FILM, shot, 0, { frame: 0, objects: drawn }).problem, `shot 1 frame 0: the player draws ${id}, which the description does not put in this shot`);
  }
});

test('splitParts: a part ends on a cut, and only a shot longer than a part is cut', () => {
  const total = (f: BlockingFilm, s: number): number => splitParts(f, s).reduce((a, p) => a + p.frames, 0);
  assert.equal(PART_SECONDS, 45);
  // Ten seconds fit one part of 45.
  assert.deepEqual(splitParts(PROBE_FILM), [{ frames: 240, segments: [{ shot: 0, from: 0, to: 72 }, { shot: 1, from: 0, to: 96 }, { shot: 2, from: 0, to: 72 }] }]);
  // 3 + 4 fill a 7 s part exactly; the third shot opens the next.
  assert.deepEqual(splitParts(PROBE_FILM, 7).map((p) => p.segments), [[{ shot: 0, from: 0, to: 72 }, { shot: 1, from: 0, to: 96 }], [{ shot: 2, from: 0, to: 72 }]]);
  // 5 s: the 4 s shot does not fit after the 3 s one, so it moves whole -- the part is short rather than the shot cut.
  assert.deepEqual(splitParts(PROBE_FILM, 5).map((p) => p.frames), [72, 96, 72]);
  // 2 s: every shot is longer than a part and is cut at the limit, each starting a part of its own.
  assert.deepEqual(splitParts(PROBE_FILM, 2).map((p) => p.segments), [
    [{ shot: 0, from: 0, to: 48 }],
    [{ shot: 0, from: 48, to: 72 }],
    [{ shot: 1, from: 0, to: 48 }],
    [{ shot: 1, from: 48, to: 96 }],
    [{ shot: 2, from: 0, to: 48 }],
    [{ shot: 2, from: 48, to: 72 }],
  ]);
  for (const s of [0.5, 2, 5, 7, 45]) assert.equal(total(PROBE_FILM, s), 240, `${s} s parts keep every frame`);
});

test('what a shot shows is measured from the film: the figure in the picture, the view, the move', () => {
  const near = (got: number | null | undefined, want: number, by = 0.005): void => assert.ok(typeof got === 'number' && Math.abs(got - want) <= by, `${got} is not ${want}`);
  const [push, track, orbit] = PROBE_FILM.shots.map((s) => shotSeen(PROBE_FILM, s));
  assert.ok(push && track && orbit);
  // Shot 1 by hand: the 1.8 m hero on the view axis, 9.036 m away on a 40 degree lens, is 1.8 / (2 x 9.036 x tan 20) of the picture.
  assert.deepEqual(push.frames.map((f) => f.frame), Array.from({ length: 72 }, (_, i) => i));
  assert.ok(push.frames.every((f) => f.figures.length === 1 && f.figures[0]?.id === 'hero'));
  const first = push.frames[0]?.figures[0];
  near(first?.size, 0.2737, 0.0005);
  near(first?.x, 0.5, 1e-9);
  assert.deepEqual([first?.head, first?.feet, first?.height_m, first?.camera_above_m], [true, true, 1.8, 1.7]);
  near(push.frames[0]?.pitch_deg, 5.08, 0.01);
  near(push.frames[71]?.figures[0]?.size, 0.5373, 0.0005);
  near(push.move.reach, 0.5093, 0.0005);
  near(push.move.moved_m, 4.442, 0.001);
  assert.deepEqual([push.move.zoom, push.move.fov_off, push.move.rose_m < 0], [1, 0, true]);
  // Shot 2: the camera goes 5.94 m along +Y looking along (5, 0.5): 84 degrees off its own way, which is beside.
  near(track.move.moved_m, 5.9375, 0.001);
  near(track.move.side_deg, 84.3, 0.1);
  near(track.move.aim_deg, 0, 1e-6);
  // Shot 3: a sixth of a circle of radius 7 m about look_at, rising 3 m.
  near(orbit.move.around_deg, 59.2, 0.5);
  near(orbit.move.radius_m[0], 6.76, 0.25);
  near(orbit.move.radius_m[1], 7, 0.01);
  near(orbit.move.rose_m, 2.96, 0.01);
});

test('a figure built of parts on a roof is one figure, and the set is none', () => {
  const part = (id: string, size: readonly [number, number, number]) => ({ id, shape: 'box' as const, size_xyz_m: size, color: '#d02828' });
  const film: BlockingFilm = {
    ...PROBE_FILM,
    objects: [part('roof', [30, 12, 12]), part('hut', [4, 3, 2.6]), part('legs', [0.3, 0.5, 0.86]), part('torso', [0.34, 0.56, 0.7]), part('head', [0.28, 0.28, 0.3]), part('lying', [1.75, 0.56, 0.32])],
    shots: [{
      id: 1,
      seconds: 1,
      camera: { keys: [{ t: 0, pos: [0, -8, 13.6], look_at: [0, 0, 12.93], fov_v_deg: 32.3 }] },
      objects: {
        roof: { keys: [{ t: 0, pos: [0, 0, 0] }] },
        hut: { keys: [{ t: 0, pos: [8, 2, 12] }] },
        legs: { keys: [{ t: 0, pos: [0, 0, 12] }] },
        torso: { keys: [{ t: 0, pos: [0, 0, 12.86] }] },
        head: { keys: [{ t: 0, pos: [0, 0, 13.56] }] },
        lying: { keys: [{ t: 0, pos: [3, 0, 12] }] },
      },
    }],
  };
  // The close camera shows no corner of the roof, which is another check's matter.
  assert.deepEqual(filmProblems(film, false), []);
  const seen = shotSeen(film, film.shots[0]!).frames[0];
  assert.deepEqual(seen?.figures.map((g) => [g.id, Number(g.height_m.toFixed(2)), Number(g.camera_above_m.toFixed(2))]), [['legs', 1.86, 1.6]]);
});
