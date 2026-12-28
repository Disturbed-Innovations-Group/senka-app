/** The shot card's terms: the lists the Director holds too, the lens numbers, and what a card may say. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANGLES, CARD_CHOICES, CARD_RULES, COMPOSITIONS, EMPTY_CARD, LENSES, LENS_BANDS, LIGHTS, MOVES, SHOT_SIZES, SIZE_BANDS, SIZE_SHARE, cardInWords, cardLacks, cardLines, cardProblems, cardRows, cardSaid, fillCard, readCard, type ShotCard } from './blocking-craft.ts';
import { shotSeen, type BlockingFilm } from './blocking-film.ts';
import { PROBE_FILM } from './test-fixtures/blocking-probe-film.ts';
import { WRITE_SYSTEM } from './blocking-write.ts';

test('the lists are the ones the Director offers (Stvorio, src/lib/blocking-film/timeline.test.ts pins the same)', () => {
  assert.deepEqual([SHOT_SIZES, ANGLES, LENSES, MOVES].map((l) => l.map((t) => `${t.id}=${t.label}`).join('|')), [
    'extreme-wide=Extreme wide|wide=Wide|full=Full|medium-wide=Medium wide|medium=Medium|medium-close-up=Medium close-up|close-up=Close-up|insert=Insert',
    'eye-level=Eye level|low=Low angle|high=High angle|top-down=Top-down|ground=Ground level|over-shoulder=Over the shoulder',
    '18=18 mm|24=24 mm|35=35 mm|50=50 mm|85=85 mm|135=135 mm',
    'static=Static|push-in=Push in|pull-out=Pull out|pan=Pan|tilt=Tilt|track=Track beside|follow=Follow behind|lead=Lead in front|orbit=Orbit|crane-up=Crane up|crane-down=Crane down|handheld=Handheld|whip-pan=Whip pan|zoom-in=Zoom in|zoom-out=Zoom out',
  ]);
  assert.deepEqual([COMPOSITIONS.map((t) => t.label).join('|'), LIGHTS.join('|')], [
    'Centred|Left third|Right third|Lead room|Symmetrical|Foreground frame|Deep staging',
    'Soft daylight|Golden hour|Overcast|Hard noon sun|Blue hour|Night, practical lights|Neon night|Backlit silhouette',
  ]);
});

test('a lens is its vertical field of view in a 16:9 picture', () => {
  assert.deepEqual(LENSES.map((t) => t.draw), ['fov_v_deg 58.7', 'fov_v_deg 45.7', 'fov_v_deg 32.3', 'fov_v_deg 22.9', 'fov_v_deg 13.6', 'fov_v_deg 8.6']);
});

test('the writer is told what every term the Director can write means, and the planner every id it may pick', () => {
  for (const t of [...SHOT_SIZES, ...ANGLES, ...LENSES, ...MOVES, ...COMPOSITIONS]) assert.ok(WRITE_SYSTEM.includes(`  ${t.label} = ${t.draw}`), t.label);
  assert.ok(CARD_RULES.includes('Lens:\n  18 mm = fov_v_deg 58.7'));
  assert.ok(!/40 is normal/.test(WRITE_SYSTEM));
  for (const t of [...SHOT_SIZES, ...ANGLES, ...LENSES, ...MOVES]) assert.match(CARD_CHOICES, new RegExp(`[:|] ${t.id}( \\||$)`, 'm'), t.id);
});

test('a card is read by id or by label, and what is on no list is named and left unsaid', () => {
  assert.deepEqual(readCard({ size: 'Medium close-up', angle: 'low', lens: 50, move: 'push_in', composition: ' Left third ', light: 'Neon night' }), {
    card: { size: 'medium-close-up', angle: 'low', lens: '50', move: 'push-in', composition: 'Left third', light: 'Neon night' },
    unknown: [],
  });
  assert.deepEqual(readCard({ size: 'gigantic', lens: '50mm', move: ['pan'] }), { card: { ...EMPTY_CARD, lens: '50' }, unknown: ['card.size "gigantic" is not on the list'] });
  assert.deepEqual(readCard('nothing'), { card: EMPTY_CARD, unknown: [] });
});

test('what one card leaves unsaid another fills, and a card says which picked terms it lacks', () => {
  const mine = { ...EMPTY_CARD, lens: '85', light: 'Golden hour' };
  const filled = fillCard(mine, { size: 'close-up', angle: 'eye-level', lens: '24', move: '', composition: 'Centred', light: 'Overcast' });
  assert.deepEqual(filled, { size: 'close-up', angle: 'eye-level', lens: '85', move: '', composition: 'Centred', light: 'Golden hour' });
  assert.deepEqual(cardLacks(filled), ['move']);
  assert.equal(cardSaid(mine), 'lens=85, light=Golden hour');
  assert.equal(cardSaid(EMPTY_CARD), '');
});

// ---------------------------------------------------------------- the card against what is drawn

test("each term owns the numbers nearer to its own rule than to its neighbour's, cut from the rules the writer is told", () => {
  const said = (b: ReadonlyMap<string, readonly [number, number]>, d: number): string => [...b].map(([id, [lo, hi]]) => `${id} ${lo.toFixed(d)}-${hi.toFixed(d)}`).join(' | ');
  assert.equal(said(SIZE_BANDS, 3), 'extreme-wide 0.043-0.173 | wide 0.173-0.581 | full 0.581-1.061 | medium-wide 1.061-1.508 | medium 1.508-2.279 | medium-close-up 2.279-3.604 | close-up 3.604-5.733');
  assert.equal(said(LENS_BANDS, 1), '135 6.8-10.8 | 85 10.8-17.6 | 50 17.6-27.2 | 35 27.2-38.4 | 24 38.4-51.8 | 18 51.8-66.5');
  for (const [id, lo, hi] of SIZE_SHARE) {
    const draw = SHOT_SIZES.find((t) => t.id === id)?.draw ?? '';
    assert.ok(draw.includes(lo === hi ? `the picture is ${Number((1 / lo).toFixed(2))} of the figure's height high` : `${Math.round(lo * 100)} to ${Math.round(hi * 100)}% of the picture's height`), `${id}: ${draw}`);
  }
});

const card = (c: Partial<ShotCard>): ShotCard => ({ ...EMPTY_CARD, ...c });
const [PUSH, TRACK, ORBIT] = PROBE_FILM.shots.map((s) => shotSeen(PROBE_FILM, s));

test("a card that says what the probe film draws passes, and the lines under a shot's words are the same card", () => {
  assert.ok(PUSH && TRACK && ORBIT);
  const first = card({ size: 'wide', angle: 'eye-level', lens: '24', move: 'push-in', composition: 'Centred', light: 'Neon night' });
  assert.deepEqual(cardRows(first, PUSH).map((r) => [r.field, r.ok]), [['size', true], ['angle', true], ['lens', true], ['move', true], ['composition', true], ['light', null]]);
  assert.deepEqual(cardProblems(1, first, PUSH), []);
  assert.deepEqual(cardProblems(2, card({ size: 'wide', angle: 'eye-level', lens: '35', move: 'track' }), TRACK), []);
  assert.deepEqual(cardProblems(3, card({ lens: '24', move: 'orbit' }), ORBIT), []);
  assert.deepEqual(cardInWords(['She runs.', 'Camera: from her left', ...cardLines(first)].join('\n')), { ...first, light: '' });
  assert.deepEqual(cardInWords('A medium shot of the courier. Move: none'), EMPTY_CARD);
});

test('a card that says something else than what is drawn is refused, each term by its own number', () => {
  assert.ok(PUSH && TRACK && ORBIT);
  const off = (c: Partial<ShotCard>, seen = PUSH): string => cardProblems(1, card(c), seen).join(' | ');
  // The wrong shot on purpose: the card says a close-up, the film draws a wide.
  assert.equal(off({ size: 'close-up' }), 'shot 1: the card says Shot size "Close-up", but hero is 0.27 times as high as the picture at frame 0 (that reads as Wide). It needs the figure 3.6 to 5.73 times as high as the picture, its head in the picture: with fov_v_deg 40 that is the camera 0.43 to 0.69 m from the middle of the figure.');
  assert.equal(off({ size: 'full' }), 'shot 1: the card says Shot size "Full", but hero is 0.27 times as high as the picture at frame 0 (that reads as Wide). It needs the figure 0.58 to 1.06 times as high as the picture, its head and feet in the picture: with fov_v_deg 40 that is the camera 2.33 to 4.26 m from the middle of the figure.');
  assert.equal(off({ angle: 'top-down' }), 'shot 1: the card says Angle "Top-down", but the camera looks 5.1 degrees down at frame 0, 1.7 m above where hero (1.8 m tall) stands. It needs looking 52.5 degrees down or steeper.');
  assert.match(off({ angle: 'low' }), /Angle "Low angle", but the camera looks 5\.1 degrees down.* It needs not looking down, the camera below 0\.715 of the figure's height\./);
  assert.match(off({ angle: 'high' }), /Angle "High angle".* It needs looking 10 to 52\.5 degrees down, the camera 0\.5 m or more over the figure's head\./);
  assert.equal(off({ lens: '85' }), 'shot 1: the card says Lens "85 mm", but fov_v_deg 40 (that reads as 24 mm). It needs fov_v_deg 10.8 to 17.6 (a 85 mm lens is 13.6).');
  assert.match(off({ move: 'static' }), /Move "Static", but pos moves 4\.44 m and the view turns 2\.4 degrees\./);
  assert.match(off({ move: 'pull-out' }), /Move "Pull out", but pos ends at 0\.51 of its first distance from look_at\. It needs pos ends at 1\.14 of its first distance from look_at or farther\./);
  assert.match(off({ move: 'track' }), /Move "Track beside", but pos travels 4\.44 m, 0 degrees from the way the camera looks\./);
  assert.match(off({ move: 'push-in' }, TRACK), /Move "Push in", but pos ends at 1 of its first distance/);
  assert.match(off({ move: 'pan' }, TRACK), /Move "Pan", but pos moves 5\.94 m/);
  assert.match(off({ move: 'zoom-in' }), /Move "Zoom in", but fov_v_deg ends at 1 of its start, pos moves 4\.44 m/);
  assert.match(off({ move: 'crane-down' }, ORBIT), /Move "Crane down", but pos rises 2\.96 m\. It needs pos comes down 1 m or more\./);
  assert.match(off({ composition: 'Left third' }), /Composition "Left third", but hero's middle is 0\.5 across the picture at frame 0\. It needs the figure's middle 0\.17 to 0\.42 across the picture/);
  // ONE move per shot: a push in that also zooms is two.
  const both = structuredClone(PROBE_FILM) as unknown as { shots: { camera: { keys: { fov_v_deg: number }[] } }[] };
  both.shots[0]!.camera.keys[1]!.fov_v_deg = 30;
  const seen = shotSeen(both as unknown as BlockingFilm, (both as unknown as BlockingFilm).shots[0]!);
  assert.match(off({ move: 'push-in' }, seen), /Move "Push in", but pos ends at 0\.51 of its first distance from look_at, and fov_v_deg changes by 25%\. It needs .*, fov_v_deg the same in every frame\./);
  assert.equal(off({ move: 'push-in' }), '');
});

test("what the film's numbers cannot show is named as not measured, never passed or refused", () => {
  assert.ok(PUSH);
  const rows = cardRows(card({ size: 'insert', angle: 'over-shoulder', move: 'handheld', composition: 'Deep staging', light: 'Golden hour' }), PUSH);
  assert.deepEqual(rows.map((r) => [r.field, r.ok]), [['size', null], ['angle', null], ['move', null], ['composition', null], ['light', null]]);
  for (const r of rows) assert.match(r.got, /not measured|are measured/, r.field);
  // A shot with nobody standing in it (a van drives off): the figure's terms are not measured, the view still is.
  const empty = { ...PUSH, frames: PUSH.frames.map((f) => ({ ...f, figures: [] })) };
  assert.deepEqual(cardRows(card({ size: 'wide', angle: 'top-down', composition: 'Centred' }), empty).map((r) => [r.field, r.ok]), [['size', null], ['angle', false], ['composition', null]]);
});
