/**
 * The film terms of a shot card, and what each means in the blocking's numbers.
 * The Director (Stvorio, src/lib/blocking-film/craft.ts) holds the same lists
 * with what each term says to the video model: the ids and labels are the same
 * in both, and a test in each pins them.
 *
 * The planner picks terms by id (CARD_CHOICES); the picked terms stand under a
 * shot's words by label ("Shot size: Medium") -- written there by the Director,
 * or by cardLines when the card comes as data -- and the writer reads what each
 * label means from CARD_RULES.
 *
 * People and action first; product shots come later. The shares of the picture
 * are starting values, not measured ones.
 */

import type { CameraMove, FigureSeen, FrameSeen, ShotSeen } from './blocking-film.ts';

export interface Term {
  readonly id: string;
  readonly label: string;
  /** What the term means to the one who writes the camera and the objects. */
  readonly draw: string;
}

export const SHOT_SIZES: readonly Term[] = [
  { id: 'extreme-wide', label: 'Extreme wide', draw: "the main figure is 5 to 15% of the picture's height" },
  { id: 'wide', label: 'Wide', draw: "the whole main figure is in the picture, 20 to 45% of the picture's height" },
  { id: 'full', label: 'Full', draw: "the whole main figure from head to feet, 75 to 90% of the picture's height" },
  { id: 'medium-wide', label: 'Medium wide', draw: "from the knees up: the picture is 0.8 of the figure's height high, look_at at 0.66 of its height" },
  { id: 'medium', label: 'Medium', draw: "from the waist up: the picture is 0.55 of the figure's height high, look_at at 0.78 of its height" },
  { id: 'medium-close-up', label: 'Medium close-up', draw: "from the chest up: the picture is 0.35 of the figure's height high, look_at at 0.9 of its height" },
  { id: 'close-up', label: 'Close-up', draw: "head and shoulders: the picture is 0.22 of the figure's height high, look_at at 0.94 of its height" },
  { id: 'insert', label: 'Insert', draw: 'one detail (a hand, a prop) fills the picture: the picture is about 1.5 times as high as the detail' },
];

export const ANGLES: readonly Term[] = [
  { id: 'eye-level', label: 'Eye level', draw: "the camera is at the height of the subject's eyes (0.93 of its height above where it stands) and looks level" },
  { id: 'low', label: 'Low angle', draw: "the camera is below the subject's waist, 0.3 to 0.9 m above where it stands, and looks up at it" },
  { id: 'high', label: 'High angle', draw: "the camera is 1 to 3 m above the subject's head and looks down at it, 20 to 45 degrees below the horizon" },
  { id: 'top-down', label: 'Top-down', draw: 'from above: the camera looks 60 to 85 degrees below the horizon (the rule for "from above" below)' },
  { id: 'ground', label: 'Ground level', draw: 'the camera is 0.25 to 0.4 m above the ground the subject stands on and looks level or slightly up' },
  { id: 'over-shoulder', label: 'Over the shoulder', draw: "the camera is just behind and beside one figure at its shoulder height; that figure's back fills one side edge of the picture, and look_at is on the other figure" },
];

/** The picture is 16:9 on a 36 mm wide sensor, so it is 20.25 mm high. */
const fov = (mm: number): number => Number(((2 * Math.atan(20.25 / 2 / mm) * 180) / Math.PI).toFixed(1));

export const LENSES: readonly Term[] = [18, 24, 35, 50, 85, 135].map((mm) => ({ id: String(mm), label: `${mm} mm`, draw: `fov_v_deg ${fov(mm)}` }));

export const MOVES: readonly Term[] = [
  { id: 'static', label: 'Static', draw: 'pos, look_at and fov_v_deg never change' },
  { id: 'push-in', label: 'Push in', draw: 'pos moves toward look_at along the line between them, by a quarter to a half of the distance; look_at stays' },
  { id: 'pull-out', label: 'Pull out', draw: 'pos moves away from look_at along the line between them, to up to twice the distance; look_at stays' },
  { id: 'pan', label: 'Pan', draw: 'pos stays; look_at moves sideways, with the one it follows or from one thing to another' },
  { id: 'tilt', label: 'Tilt', draw: 'pos stays; look_at moves up or down' },
  { id: 'track', label: 'Track beside', draw: "pos and look_at move together, parallel to the subject's path and at its speed, the camera at the side of the path" },
  { id: 'follow', label: 'Follow behind', draw: "the camera moves along the subject's path behind it, at its speed, keeping its distance" },
  { id: 'lead', label: 'Lead in front', draw: "the camera moves along the subject's path in front of it, backward, at its speed, looking back at it" },
  { id: 'orbit', label: 'Orbit', draw: 'pos goes around look_at on a circle of one radius and one height, a key every half second, 30 to 120 degrees in all' },
  { id: 'crane-up', label: 'Crane up', draw: 'pos rises 2 to 6 m while look_at stays on the subject' },
  { id: 'crane-down', label: 'Crane down', draw: 'pos comes down 2 to 6 m while look_at stays on the subject' },
  { id: 'handheld', label: 'Handheld', draw: 'the camera is close to the action (2 to 4 m) and moves with the subject; the shake is not drawn' },
  { id: 'whip-pan', label: 'Whip pan', draw: 'pos stays; look_at holds on one subject, then sweeps to the other within 0.3 to 0.4 s' },
  { id: 'zoom-in', label: 'Zoom in', draw: 'pos and look_at stay; fov_v_deg goes down to about half' },
  { id: 'zoom-out', label: 'Zoom out', draw: 'pos and look_at stay; fov_v_deg goes up to about double' },
];

/** Offered, not enforced: other words are followed as written. */
export const COMPOSITIONS: readonly Omit<Term, 'id'>[] = [
  { label: 'Centred', draw: "the main subject is on the picture's centre line" },
  { label: 'Left third', draw: "the main subject is a third of the picture's width from the left edge: aim look_at beside it" },
  { label: 'Right third', draw: "the main subject is a third of the picture's width from the right edge: aim look_at beside it" },
  { label: 'Lead room', draw: 'the main subject is off the centre, with the open space on the side it moves or looks toward' },
  { label: 'Symmetrical', draw: 'the camera is on the axis of the place, the subject on the centre line, the set the same on both sides' },
  { label: 'Foreground frame', draw: 'a piece of the set stands close to the camera at one edge of the picture, the subject beyond it' },
  { label: 'Deep staging', draw: 'one figure is close to the camera and the other far behind it, both in the picture' },
];

/** Not drawn: the blocking has one light. They only tell the planner what a shot's own light may say. */
export const LIGHTS: readonly string[] = ['Soft daylight', 'Golden hour', 'Overcast', 'Hard noon sun', 'Blue hour', 'Night, practical lights', 'Neon night', 'Backlit silhouette'];

/** A shot in a cinematographer's six terms. '' is "not said". */
export interface ShotCard {
  readonly size: string;
  readonly angle: string;
  readonly lens: string;
  readonly move: string;
  /** A label of COMPOSITIONS, or other words. */
  readonly composition: string;
  /** Only when this shot's light differs from the film's look. */
  readonly light: string;
}

export const EMPTY_CARD: ShotCard = { size: '', angle: '', lens: '', move: '', composition: '', light: '' };

const PICKED = [['size', SHOT_SIZES, 'Shot size'], ['angle', ANGLES, 'Angle'], ['lens', LENSES, 'Lens'], ['move', MOVES, 'Move']] as const;

/** "Medium close-up", "medium_close_up" and "50mm" are the terms they name. */
const plain = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/**
 * A card from a request or from a model's answer. A term is taken by its id or
 * its label; one that is on no list is left unsaid and named in `unknown`.
 */
export function readCard(v: unknown): { readonly card: ShotCard; readonly unknown: readonly string[] } {
  const o: Record<string, unknown> = typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  const words = (k: string): string => (typeof o[k] === 'string' || typeof o[k] === 'number' ? String(o[k]).trim().slice(0, 200) : '');
  const card = { ...EMPTY_CARD, composition: words('composition'), light: words('light') };
  const unknown: string[] = [];
  for (const [k, list] of PICKED) {
    const said = words(k);
    const term = list.find((t) => plain(t.id) === plain(said) || plain(t.label) === plain(said));
    if (term !== undefined) card[k] = term.id;
    else if (said !== '') unknown.push(`card.${k} "${said}" is not on the list`);
  }
  return { card, unknown };
}

/** `mine` with what it leaves unsaid taken from `theirs`. */
export const fillCard = (mine: ShotCard, theirs: ShotCard): ShotCard =>
  Object.fromEntries((Object.keys(EMPTY_CARD) as (keyof ShotCard)[]).map((k) => [k, mine[k] || theirs[k]])) as unknown as ShotCard;

/** The terms of a card that say something, as `size=medium, lens=50`; '' for an empty card. */
export const cardSaid = (c: ShotCard): string =>
  (Object.keys(EMPTY_CARD) as (keyof ShotCard)[]).filter((k) => c[k] !== '').map((k) => `${k}=${c[k]}`).join(', ');

/** The card as the writer reads it: the lines CARD_RULES explains, the same ones the Director writes. The light is not drawn, so it is not among them. */
export const cardLines = (c: ShotCard): string[] =>
  [...PICKED.map(([k, list, name]) => [name, list.find((t) => t.id === c[k])?.label ?? '']), ['Composition', c.composition]].filter(([, said]) => said !== '').map(([name, said]) => `${name}: ${said}`);

/** Which of the four picked terms a card still lacks. */
export const cardLacks = (c: ShotCard): string[] => PICKED.map(([k]) => k).filter((k) => c[k] === '');

/** What the planner may pick, by id. */
export const CARD_CHOICES = [
  `  size: ${SHOT_SIZES.map((t) => t.id).join(' | ')}`,
  `  angle: ${ANGLES.map((t) => t.id).join(' | ')}`,
  `  lens (mm): ${LENSES.map((t) => t.id).join(' | ')}`,
  `  move: ${MOVES.map((t) => t.id).join(' | ')}`,
  `  composition: where the main subject sits, in a few words; one of ${COMPOSITIONS.map((t) => `"${t.label}"`).join(', ')} when it fits.`,
  `  light: "" unless this shot's light differs from the rest of the film; then a few words, e.g. ${LIGHTS.map((t) => `"${t}"`).join(', ')}.`,
].join('\n');

const rules = (name: string, list: readonly Omit<Term, 'id'>[]): string => [`${name}:`, ...list.map((t) => `  ${t.label} = ${t.draw}`)].join('\n');

/** The card a shot's words end with: the lines cardLines writes, read back. */
export const cardInWords = (text: string): ShotCard =>
  readCard(Object.fromEntries([...PICKED.map(([k, , name]) => [k, name] as const), ['composition', 'Composition'] as const].map(([k, name]) => [k, new RegExp(`^${name}:[ \\t]*(.+)$`, 'm').exec(text)?.[1] ?? '']))).card;

// ---------------------------------------------------------------- is the card what was drawn

/**
 * The numbers below are the lists' own rules with one tolerance, set before any film was measured: a term owns
 * what is nearer to its rule than to its neighbour's (or than to "nothing happens"), so a drawing is refused
 * only when it reads as something else. What the film's numbers cannot show is left unmeasured and said so.
 */

/** A figure's height over the picture's height at its distance, as SHOT_SIZES says each size (0.8 of a figure high is 1 / 0.8). An insert shows no figure. */
export const SIZE_SHARE = [
  ['extreme-wide', 0.05, 0.15],
  ['wide', 0.2, 0.45],
  ['full', 0.75, 0.9],
  ['medium-wide', 1 / 0.8, 1 / 0.8],
  ['medium', 1 / 0.55, 1 / 0.55],
  ['medium-close-up', 1 / 0.35, 1 / 0.35],
  ['close-up', 1 / 0.22, 1 / 0.22],
] as const;

/** Each term from the geometric middle to its neighbour below to the one above; the two outer ends get the slack of their inner side. */
function bands(rules: readonly (readonly [string, number, number])[]): ReadonlyMap<string, readonly [number, number]> {
  const edge = rules.slice(1).map((r, k) => Math.sqrt((rules[k]?.[2] ?? r[1]) * r[1]));
  return new Map(rules.map(([id, lo, hi], k) => [id, [edge[k - 1] ?? (lo * hi) / (edge[k] ?? hi), edge[k] ?? (lo * hi) / (edge[k - 1] ?? lo)] as const]));
}

export const SIZE_BANDS = bands(SIZE_SHARE);
/** By fov_v_deg, from the longest lens to the shortest. */
export const LENS_BANDS = bands([...LENSES].reverse().map((t) => [t.id, fov(Number(t.id)), fov(Number(t.id))] as const));

/** Level ends midway to the least a high angle looks down (20); a high angle ends midway from its steepest (45) to the shallowest top-down (60). */
const LEVEL_DEG = 10;
const STEEP_DEG = 52.5;
/** Of the figure's height: midway from the waist (0.5, the top of a low angle) to the eyes (0.93). */
const LOW_BELOW = 0.715;
/** Above the head: midway from eye height to the lowest high-angle camera, 1 m over the head. */
const HIGH_ABOVE_M = 0.5;
/** A ground-level camera is 0.25 to 0.4 m up; a quarter more. */
const GROUND_M = 0.5;
/** "Never changes" and "stays": equal but for rounding. More than this is a move. */
const POS_EPS_M = 0.02;
const AIM_EPS_DEG = 0.5;
const FOV_EPS = 0.01;
/** A push in closes a quarter to a half of the distance: midway from none to a quarter. A pull out has no least, so it mirrors it. */
const PUSH_REACH = 0.875;
/** A zoom halves or doubles the angle: midway from no zoom. */
const ZOOM = [0.75, 1.5] as const;
/** Half of the least a crane rises (2 m), half of the least an orbit turns (30 degrees), and what a walker covers in half a second. */
const CRANE_M = 1;
const ORBIT_DEG = 15;
const TRAVEL_M = 0.7;
/** "One radius", with room for the straight runs between an orbit's keys. */
const ORBIT_RADIUS = 1.2;
/** The middles between the centre line, the third lines and the edges. */
const THIRDS: Readonly<Record<string, readonly [number, number]>> = { centred: [5 / 12, 7 / 12], leftthird: [1 / 6, 5 / 12], rightthird: [7 / 12, 5 / 6] };

/** One term of a card against the drawn shot. ok null: not measured, and `got` says why. */
export interface CardRow {
  readonly field: keyof ShotCard;
  readonly said: string;
  /** What the term asks of the numbers, tolerance included. */
  readonly want: string;
  readonly got: string;
  readonly ok: boolean | null;
}

const n = (v: number, d = 2): string => String(Number(v.toFixed(d)));
const within = (v: number, b: readonly [number, number] | undefined): boolean => b !== undefined && v >= b[0] && v <= b[1];
const labelOf = (list: readonly Term[], id: string): string => list.find((t) => t.id === id)?.label ?? id;
/** The term whose band holds v, when it is another one than `id`. */
const readsAs = (b: ReadonlyMap<string, readonly [number, number]>, list: readonly Term[], v: number, id: string): string => {
  const other = [...b].find(([, band]) => within(v, band))?.[0];
  return other === undefined || other === id ? '' : ` (that reads as ${labelOf(list, other)})`;
};

type MoveRule = (m: CameraMove) => readonly [want: string, got: string, ok: boolean];
const stays = (m: CameraMove): boolean => m.moved_m <= POS_EPS_M;
const travels = (name: string, lo: number, hi: number): MoveRule => (m) => [
  `pos travels ${TRAVEL_M} m or more, ${name} to the way the camera looks (${lo} to ${hi} degrees between the two)`,
  `pos travels ${n(m.moved_m)} m${m.side_deg === null ? '' : `, ${n(m.side_deg, 0)} degrees from the way the camera looks`}`,
  m.moved_m >= TRAVEL_M && m.side_deg !== null && m.side_deg >= lo && m.side_deg <= hi,
];
const turns = (m: CameraMove): string => `pos moves ${n(m.moved_m)} m, the view turns ${n(Math.abs(m.turned_deg), 1)} degrees sideways and ${n(Math.abs(m.tilted_deg), 1)} up or down`;
const pan: MoveRule = (m) => [`pos stays (within ${POS_EPS_M} m) and the view turns sideways, more than it tilts`, turns(m), stays(m) && Math.abs(m.turned_deg) > AIM_EPS_DEG && Math.abs(m.turned_deg) >= Math.abs(m.tilted_deg)];
const crane = (up: boolean): MoveRule => (m) => [`pos ${up ? 'rises' : 'comes down'} ${CRANE_M} m or more`, `pos ${m.rose_m >= 0 ? 'rises' : 'comes down'} ${n(Math.abs(m.rose_m))} m`, (up ? m.rose_m : -m.rose_m) >= CRANE_M];
const zoom = (tighter: boolean): MoveRule => (m) => [
  `fov_v_deg ends at ${tighter ? `${ZOOM[0]} of its start or less` : `${ZOOM[1]} of its start or more`}, pos and the view stay`,
  `fov_v_deg ends at ${n(m.zoom)} of its start, pos moves ${n(m.moved_m)} m, the view turns ${n(m.aim_deg, 1)} degrees`,
  (tighter ? m.zoom <= ZOOM[0] : m.zoom >= ZOOM[1]) && stays(m) && m.aim_deg <= AIM_EPS_DEG,
];

/** By the ids of MOVES. Handheld is drawn as a camera that moves with the subject, which no number tells from a track or a follow. */
const MOVE_RULES: Readonly<Record<string, MoveRule>> = {
  static: (m) => ['pos, look_at and fov_v_deg the same in every frame', `pos moves ${n(m.moved_m)} m and the view turns ${n(m.aim_deg, 1)} degrees`, stays(m) && m.aim_deg <= AIM_EPS_DEG],
  'push-in': (m) => [`pos ends at ${PUSH_REACH} of its first distance from look_at or nearer`, `pos ends at ${n(m.reach)} of its first distance from look_at`, m.reach <= PUSH_REACH],
  'pull-out': (m) => [`pos ends at ${n(1 / PUSH_REACH)} of its first distance from look_at or farther`, `pos ends at ${n(m.reach)} of its first distance from look_at`, m.reach >= 1 / PUSH_REACH],
  pan,
  'whip-pan': pan,
  tilt: (m) => [`pos stays (within ${POS_EPS_M} m) and the view tilts up or down, more than it turns`, turns(m), stays(m) && Math.abs(m.tilted_deg) > AIM_EPS_DEG && Math.abs(m.tilted_deg) > Math.abs(m.turned_deg)],
  track: travels('sideways', 45, 135),
  follow: travels('forward', 0, 45),
  lead: travels('backward', 135, 180),
  orbit: (m) => [
    `pos goes ${ORBIT_DEG} degrees or more around look_at, its farthest at most ${ORBIT_RADIUS} of its nearest`,
    `pos goes ${n(m.around_deg, 0)} degrees around look_at and moves ${n(m.moved_m)} m, ${n(m.radius_m[0])} to ${n(m.radius_m[1])} m from it`,
    // A pan turns the same angle about look_at with pos in one place: an orbit's pos covers the chord of its arc.
    m.around_deg >= ORBIT_DEG && m.radius_m[1] <= ORBIT_RADIUS * m.radius_m[0] && m.moved_m >= 2 * m.radius_m[0] * Math.sin((ORBIT_DEG * Math.PI) / 360),
  ],
  'crane-up': crane(true),
  'crane-down': crane(false),
  'zoom-in': zoom(true),
  'zoom-out': zoom(false),
};

/** Size, angle and composition of one figure at one frame; g null when no figure stands in the picture. */
function framed(card: ShotCard, f: FrameSeen, g: FigureSeen | null): CardRow[] {
  const rows: CardRow[] = [];
  const none = 'no standing figure is in the picture in any frame; not measured';
  if (card.size === 'insert') rows.push({ field: 'size', said: card.size, want: 'one detail fills the picture', got: 'a detail is not a standing figure; not measured', ok: null });
  else if (card.size !== '') {
    const band = SIZE_BANDS.get(card.size);
    const whole = ['extreme-wide', 'wide', 'full'].includes(card.size);
    const share = `the figure ${n(band?.[0] ?? 0)} to ${n(band?.[1] ?? 0)} times as high as the picture, its head${whole ? ' and feet' : ''} in the picture`;
    // The writer sets a distance, not a share: said for the card's own lens, so a wrong lens and a wrong size are put right together.
    const view = LENSES.some((t) => t.id === card.lens) ? fov(Number(card.lens)) : f.fov_v_deg;
    const away = (size: number): string => n((g?.height_m ?? 0) / (2 * size * Math.tan((view * Math.PI) / 360)));
    const want = g === null || band === undefined ? share : `${share}: with fov_v_deg ${n(view, 1)} that is the camera ${away(band[1])} to ${away(band[0])} m from the middle of the figure`;
    if (g === null) rows.push({ field: 'size', said: card.size, want, got: none, ok: null });
    else {
      const cut = !g.head || (whole && !g.feet);
      rows.push({
        field: 'size',
        said: card.size,
        want,
        got: `${g.id} is ${n(g.size)} times as high as the picture at frame ${f.frame}${readsAs(SIZE_BANDS, SHOT_SIZES, g.size, card.size)}${cut ? `, and its ${!g.head ? 'head is' : 'feet are'} out of the picture` : ''}`,
        ok: within(g.size, band) && !cut,
      });
    }
  }
  if (card.angle === 'over-shoulder') rows.push({ field: 'angle', said: card.angle, want: "one figure's back at a side edge, the other in the middle", got: 'two figures read together are not measured yet', ok: null });
  else if (card.angle !== '') {
    const p = f.pitch_deg;
    const up = g === null ? null : g.camera_above_m;
    const h = g?.height_m ?? 0;
    const rule: Readonly<Record<string, readonly [string, boolean]>> = {
      'eye-level': [`level within ${LEVEL_DEG} degrees, the camera from ${LOW_BELOW} of the figure's height to ${HIGH_ABOVE_M} m over its head`, Math.abs(p) <= LEVEL_DEG && (up === null || (up >= LOW_BELOW * h && up <= h + HIGH_ABOVE_M))],
      low: [`not looking down, the camera below ${LOW_BELOW} of the figure's height`, p <= AIM_EPS_DEG && (up === null || up <= LOW_BELOW * h)],
      high: [`looking ${LEVEL_DEG} to ${STEEP_DEG} degrees down, the camera ${HIGH_ABOVE_M} m or more over the figure's head`, p >= LEVEL_DEG && p <= STEEP_DEG && (up === null || up >= h + HIGH_ABOVE_M)],
      'top-down': [`looking ${STEEP_DEG} degrees down or steeper`, p >= STEEP_DEG],
      ground: [`the camera at most ${GROUND_M} m above where the figure stands, looking at most ${LEVEL_DEG} degrees down`, p <= LEVEL_DEG && (up === null || up <= GROUND_M)],
    };
    const [want, ok] = rule[card.angle] ?? ['', true];
    rows.push({
      field: 'angle',
      said: card.angle,
      want,
      got: `the camera looks ${n(Math.abs(p), 1)} degrees ${p >= 0 ? 'down' : 'up'} at frame ${f.frame}${g === null || up === null ? '; no standing figure to take its height from' : `, ${n(up)} m above where ${g.id} (${n(h)} m tall) stands`}`,
      ok,
    });
  }
  const third = THIRDS[plain(card.composition)];
  if (card.composition !== '' && third === undefined) rows.push({ field: 'composition', said: card.composition, want: 'as worded', got: 'only Centred, Left third and Right third are measured', ok: null });
  else if (third !== undefined) {
    const want = `the figure's middle ${n(third[0])} to ${n(third[1])} across the picture (0 is the left edge)`;
    rows.push(g === null ? { field: 'composition', said: card.composition, want, got: none, ok: null } : { field: 'composition', said: card.composition, want, got: `${g.id}'s middle is ${n(g.x)} across the picture at frame ${f.frame}`, ok: within(g.x, third) });
  }
  return rows;
}

/**
 * A card against what the shot shows (shotSeen), term by term. The figure-bound terms are judged on ONE figure at
 * ONE frame -- the one that fits the card best -- because the film does not say who its main figure is, and a
 * figure that crosses the picture is not in one place: the card is refused only when at no frame of the shot
 * anybody in the picture is framed as it says.
 */
export function cardRows(card: ShotCard, seen: ShotSeen): CardRow[] {
  const bad = (rows: readonly CardRow[]): number => rows.filter((r) => r.ok === false).length;
  const inside = seen.frames.flatMap((f) => f.figures.filter((g) => g.shown).map((g) => ({ f, g: g as FigureSeen | null })));
  const tried = (inside.length > 0 ? inside : seen.frames.map((f) => ({ f, g: null }))).map(({ f, g }) => ({ rows: framed(card, f, g), off: g === null ? 0 : Math.abs(g.x - 0.5) }));
  const rows = [...(tried.sort((a, b) => bad(a.rows) - bad(b.rows) || a.off - b.off)[0]?.rows ?? [])];

  const lens = LENS_BANDS.get(card.lens);
  if (lens !== undefined) {
    const fovs = [...new Set([seen.frames[0], seen.frames[seen.frames.length - 1]].flatMap((f) => (f === undefined ? [] : [f.fov_v_deg])))];
    rows.push({
      field: 'lens',
      said: card.lens,
      want: `fov_v_deg ${n(lens[0], 1)} to ${n(lens[1], 1)} (a ${card.lens} mm lens is ${fov(Number(card.lens))})`,
      got: `fov_v_deg ${fovs.map((v) => n(v, 1)).join(', then ')}${readsAs(LENS_BANDS, LENSES, fovs[0] ?? 0, card.lens)}`,
      ok: seen.frames.some((f) => within(f.fov_v_deg, lens)),
    });
  }
  const rule = MOVE_RULES[card.move];
  if (card.move === 'handheld') rows.push({ field: 'move', said: card.move, want: 'the camera close to the action, moving with it', got: 'the shake is not drawn, and the rest reads as a track or a follow; not measured', ok: null });
  else if (rule !== undefined) {
    const [want, got, ok] = rule(seen.move);
    // ONE move per shot: only a zoom changes the lens.
    const zooms = card.move.startsWith('zoom') || seen.move.fov_off <= FOV_EPS;
    rows.push({ field: 'move', said: card.move, want: zooms ? want : `${want}, fov_v_deg the same in every frame`, got: zooms ? got : `${got}, and fov_v_deg changes by ${n(seen.move.fov_off * 100, 0)}%`, ok: ok && zooms });
  }
  if (card.light !== '') rows.push({ field: 'light', said: card.light, want: 'as worded', got: 'the blocking has one light and draws none of this; not measured', ok: null });
  const order = Object.keys(EMPTY_CARD);
  return rows.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));
}

/** What a shot draws against its card, in words its writer can act on. */
export const cardProblems = (shot: string | number, card: ShotCard, seen: ShotSeen): string[] =>
  cardRows(card, seen)
    .filter((r) => r.ok === false)
    .map((r) => `shot ${shot}: the card says ${PICKED.find(([k]) => k === r.field)?.[2] ?? 'Composition'} "${[...SHOT_SIZES, ...ANGLES, ...LENSES, ...MOVES].find((t) => t.id === r.said)?.label ?? r.said}", but ${r.got}. It needs ${r.want}.`);

/** What each term means in numbers, for the one who writes the film. */
export const CARD_RULES = [rules('Shot size', SHOT_SIZES), rules('Angle', ANGLES), rules('Lens', LENSES), rules('Move', MOVES), rules('Composition', COMPOSITIONS)].join('\n');
