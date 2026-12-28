/**
 * The film description a blocking video is drawn from, as Senka reads it.
 *
 * The description IS the film: proxy shapes on a checker ground, a camera,
 * hard cuts. A model writes it (blocking-write.ts), the three.js player in
 * Stvorio draws it (src/lib/blocking-film/ there -- the Director's monitor and
 * the page blocking-render.ts films), and this file is Senka's OWN reading of
 * the same rules, written apart from the player on purpose: a player that
 * drifts is caught by numbers, not by eye. Both repositories test against the
 * same probe film and the same expected numbers (test-fixtures/blocking-probe-film.ts).
 *
 * World: right-handed, Z up, metres; the ground is z = 0. Frame i of a shot
 * shows t = i / fps on the shot's own clock. Every keyed value is interpolated
 * linearly between the two keys around t and holds the nearest key outside them.
 */

export type Vec3 = readonly [number, number, number];

/** What the shape is in the real film, for the video model (Stvorio's partPrompt); the blocking does not draw it. */
interface StandsFor {
  readonly stands_for?: string;
}

export type BlockingObject =
  | ({ readonly id: string; readonly shape: 'box'; readonly size_xyz_m: Vec3; readonly color: string } & StandsFor)
  | ({ readonly id: string; readonly shape: 'cylinder'; readonly radius_m: number; readonly height_m: number; readonly color: string } & StandsFor);

export interface CameraKey {
  readonly t: number;
  readonly pos?: Vec3;
  readonly look_at?: Vec3;
  readonly fov_v_deg?: number;
}

export interface ObjectKey {
  readonly t: number;
  readonly pos?: Vec3;
  readonly yaw_deg?: number;
}

export interface BlockingShot {
  /** Stays with the shot when shots are reordered. */
  readonly id: string | number;
  readonly name?: string;
  readonly seconds: number;
  readonly camera: { readonly keys: readonly CameraKey[] };
  readonly objects: Readonly<Record<string, { readonly keys: readonly ObjectKey[] }>>;
}

export interface BlockingFilm {
  readonly film: { readonly name?: string; readonly fps: number; readonly width: number; readonly height: number };
  readonly world: {
    readonly background: string;
    readonly ground: { readonly square_m: number; readonly half_extent_m: number; readonly colors: readonly [string, string] };
    readonly light: { readonly direction_to_light: Vec3; readonly ambient: number };
  };
  readonly objects: readonly BlockingObject[];
  readonly shots: readonly BlockingShot[];
}

/**
 * The longest ONE part of a blocking video, in seconds (owner, 2026-12-18: no
 * limit on a film's length, delivered in parts; his "45sec" is read as this).
 * If he meant the whole film's limit instead, this is the one number to move:
 * a film over it would then be refused in filmProblems rather than split.
 */
export const PART_SECONDS = 45;

/** How far the player's position may be from Senka's own, in fractions of the picture: the tolerance every engine was measured against. */
export const POSITION_TOLERANCE = 0.02;
/** This close to the picture's edge, "in frame" may honestly differ by rounding. */
const EDGE_SKIP = 0.03;
/** The longer side a video model takes in a reference clip (SeeDance 2.5, carried from the first plan, not measured again). */
const MAX_SIDE = 1920;
const MAX_PROBLEMS = 20;

// ---------------------------------------------------------------- maths

const UP: Vec3 = [0, 0, 1];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: Vec3): Vec3 => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / l, a[1] / l, a[2] / l];
};
const mix = (x: number, y: number, u: number): number => x + (y - x) * u;

interface Keyed {
  readonly t: number;
}

/** The two keys around t that carry the field, and how far t is between them. */
function span<K extends Keyed>(keys: readonly K[], t: number, has: (k: K) => boolean): readonly [K, K, number] | null {
  const ks = keys.filter(has);
  const first = ks[0];
  const last = ks[ks.length - 1];
  if (first === undefined || last === undefined) return null;
  if (t <= first.t) return [first, first, 0];
  if (t >= last.t) return [last, last, 0];
  const j = ks.findIndex((k) => k.t > t);
  const a = ks[j - 1] ?? first;
  const b = ks[j] ?? last;
  return [a, b, (t - a.t) / (b.t - a.t)];
}

function numAt<K extends Keyed>(keys: readonly K[], t: number, get: (k: K) => number | undefined): number | undefined {
  const s = span(keys, t, (k) => get(k) !== undefined);
  if (s === null) return undefined;
  return mix(get(s[0]) ?? 0, get(s[1]) ?? 0, s[2]);
}

function vecAt<K extends Keyed>(keys: readonly K[], t: number, get: (k: K) => Vec3 | undefined): Vec3 | undefined {
  const s = span(keys, t, (k) => get(k) !== undefined);
  if (s === null) return undefined;
  const a = get(s[0]);
  const b = get(s[1]);
  if (a === undefined || b === undefined) return undefined;
  return [mix(a[0], b[0], s[2]), mix(a[1], b[1], s[2]), mix(a[2], b[2], s[2])];
}

function cameraAt(shot: BlockingShot, t: number): { readonly pos: Vec3; readonly look: Vec3; readonly fov: number } | null {
  const pos = vecAt(shot.camera.keys, t, (k) => k.pos);
  const look = vecAt(shot.camera.keys, t, (k) => k.look_at);
  const fov = numAt(shot.camera.keys, t, (k) => k.fov_v_deg);
  return pos === undefined || look === undefined || fov === undefined ? null : { pos, look, fov };
}

const heightOf = (o: BlockingObject): number => (o.shape === 'box' ? o.size_xyz_m[2] : o.height_m);

export const frames = (film: BlockingFilm, shot: BlockingShot): number => Math.round(shot.seconds * film.film.fps);

export interface Seen {
  /** Across the picture: 0 at the left edge, 1 at the right. */
  readonly x: number;
  /** Down the picture: 0 at the top edge, 1 at the bottom. */
  readonly y: number;
  /** Metres along the view axis; not above 0 means behind the camera. */
  readonly depth: number;
  readonly in_frame: boolean;
}

/** Where a point of the world lands in the picture at frame i. */
function viewAt(film: BlockingFilm, shot: BlockingShot, i: number): (p: Vec3) => Seen {
  const cam = cameraAt(shot, i / film.film.fps);
  if (cam === null) throw new Error(`shot ${shot.id}: the camera keys do not give pos, look_at and fov_v_deg`);
  const f = norm(sub(cam.look, cam.pos));
  const r = norm(cross(f, UP));
  const u = cross(r, f);
  const tan = Math.tan((cam.fov * Math.PI) / 360);
  const aspect = film.film.width / film.film.height;
  return (p) => {
    const v = sub(p, cam.pos);
    const depth = dot(v, f);
    const x = 0.5 + dot(v, r) / (depth * tan * aspect) / 2;
    const y = 0.5 - dot(v, u) / (depth * tan) / 2;
    return { x, y, depth, in_frame: depth > 0 && x >= 0 && x <= 1 && y >= 0 && y <= 1 };
  };
}

/** Where the CENTRE of each object of the shot (its base plus half its height) must land in the picture at frame i. */
export function expected(film: BlockingFilm, shot: BlockingShot, i: number): Record<string, Seen> {
  const t = i / film.film.fps;
  const see = viewAt(film, shot, i);
  const out: Record<string, Seen> = {};
  for (const [id, track] of Object.entries(shot.objects)) {
    const o = film.objects.find((x) => x.id === id);
    const base = vecAt(track.keys, t, (k) => k.pos);
    if (o === undefined || base === undefined) throw new Error(`shot ${shot.id}: ${id} is not an object of the film with a position`);
    out[id] = see([base[0], base[1], base[2] + heightOf(o) / 2]);
  }
  return out;
}

/**
 * Is any edge of the object in the picture at frame i: a box's eight corners, a cylinder's top and bottom
 * rim at four points each. An over-the-shoulder shot shows a part of somebody whose middle is out of the
 * picture, and that is shown, not a mistake (TODO -586). The player is still compared by the centre (`expected`).
 */
function edgeInFrame(film: BlockingFilm, shot: BlockingShot, i: number, id: string): boolean {
  const t = i / film.film.fps;
  const o = film.objects.find((x) => x.id === id);
  const track = shot.objects[id];
  const base = track === undefined ? undefined : vecAt(track.keys, t, (k) => k.pos);
  if (o === undefined || track === undefined || base === undefined) return false;
  const a = ((numAt(track.keys, t, (k) => k.yaw_deg) ?? 0) * Math.PI) / 180;
  const flat: readonly (readonly [number, number])[] = o.shape === 'box'
    ? [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([sx, sy]) => [((sx ?? 0) * o.size_xyz_m[0]) / 2, ((sy ?? 0) * o.size_xyz_m[1]) / 2] as const)
    : [[o.radius_m, 0], [-o.radius_m, 0], [0, o.radius_m], [0, -o.radius_m]];
  const see = viewAt(film, shot, i);
  return [0, heightOf(o)].some((z) => flat.some(([lx, ly]) => see([base[0] + lx * Math.cos(a) - ly * Math.sin(a), base[1] + lx * Math.sin(a) + ly * Math.cos(a), base[2] + z]).in_frame));
}

// ---------------------------------------------------------------- the check

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isPos = (v: unknown): v is number => isNum(v) && v > 0;
const isVec = (v: unknown): v is Vec3 => Array.isArray(v) && v.length === 3 && v.every(isNum);
const isHex = (v: unknown): v is string => typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v);
/** One entry of the prompt's colour map; the prompt of a part has 2000 characters for everything. */
const STANDS_FOR_MAX = 120;

interface Field {
  readonly name: string;
  readonly ok: (v: unknown) => boolean;
  readonly what: string;
  /** At least one key of the track must carry it. */
  readonly needed: boolean;
}

const CAMERA_FIELDS: readonly Field[] = [
  { name: 'pos', ok: isVec, what: 'three numbers', needed: true },
  { name: 'look_at', ok: isVec, what: 'three numbers', needed: true },
  { name: 'fov_v_deg', ok: (v) => isNum(v) && v >= 5 && v <= 120, what: 'a number from 5 to 120', needed: true },
];
const OBJECT_FIELDS: readonly Field[] = [
  { name: 'pos', ok: isVec, what: 'three numbers', needed: true },
  { name: 'yaw_deg', ok: isNum, what: 'a number', needed: false },
];

function keyProblems(where: string, keys: unknown, seconds: number, fields: readonly Field[], say: (text: string) => void): void {
  if (!Array.isArray(keys) || keys.length === 0) return say(`${where}: needs at least one key`);
  const has = new Set<string>();
  let last = -Infinity;
  for (const [k, key] of keys.entries()) {
    const t: unknown = isObj(key) ? key['t'] : undefined;
    if (!isObj(key) || !isNum(t) || t < 0 || t > seconds + 1e-9) {
      say(`${where}: key ${k} needs t from 0 to ${seconds}`);
      continue;
    }
    if (t <= last) say(`${where}: key ${k} (t ${t}) is not after the key before it`);
    last = t;
    for (const f of fields) {
      if (key[f.name] === undefined) continue;
      if (f.ok(key[f.name])) has.add(f.name);
      else say(`${where}: key ${k} ${f.name} must be ${f.what}`);
    }
  }
  for (const f of fields) if (f.needed && !has.has(f.name)) say(`${where}: no key gives ${f.name}`);
}

/** What a well-formed film still gets wrong as a FILM: a camera that cannot be aimed, or one that looks at nothing. */
function senseProblems(film: BlockingFilm, seen: boolean): string[] {
  const out: string[] = [];
  /** "id@place" of what stands still and is seen; and of what stands unseen, with its shot. */
  const stood = new Set<string>();
  const unseen: { readonly at: string; readonly text: string }[] = [];
  for (const shot of film.shots) {
    const said = new Set<string>();
    const say = (text: string): void => {
      if (said.has(text) || out.length >= MAX_PROBLEMS) return;
      said.add(text);
      out.push(text);
    };
    const n = frames(film, shot);
    const shown = new Set<string>();
    let aimed = true;
    for (let i = 0; i < n && aimed; i++) {
      const cam = cameraAt(shot, i / film.film.fps);
      if (cam === null) break;
      const f = sub(cam.look, cam.pos);
      const len = Math.hypot(f[0], f[1], f[2]);
      if (len < 1e-6) {
        say(`shot ${shot.id}: the camera's pos and look_at are the same point at frame ${i}`);
        aimed = false;
      } else if (Math.hypot(f[0], f[1]) / len < 1e-3) {
        say(`shot ${shot.id}: the camera looks straight up or down at frame ${i}, which leaves its roll undefined`);
        aimed = false;
      } else {
        if (cam.pos[2] <= 0) say(`shot ${shot.id}: the camera is at or below the ground`);
        let inView = 0;
        for (const [id, s] of Object.entries(expected(film, shot, i))) {
          if (!s.in_frame && !edgeInFrame(film, shot, i, id)) continue;
          shown.add(id);
          inView++;
        }
        if (seen && inView === 0 && (i === 0 || i === Math.floor(n / 2) || i === n - 1)) say(`shot ${shot.id}: the camera sees none of the shot's objects at frame ${i} of ${n}`);
      }
    }
    if (!aimed || !seen) continue;
    // Who moves must be seen moving. What stands (a house, a hedge) is the set: it belongs in a
    // shot that shows only its corner, or the wall vanishes from behind its own door. It may go
    // unseen only where another shot shows it standing.
    for (const [id, o] of Object.entries(shot.objects)) {
      const places = new Set(o.keys.flatMap((k) => (k.pos === undefined ? [] : [k.pos.join()])));
      const at = places.size === 1 ? `${id}@${[...places].join()}` : null;
      const text = `shot ${shot.id}: ${id} is never in the picture; aim the camera at it or leave it out of the shot`;
      if (shown.has(id)) {
        if (at !== null) stood.add(at);
      } else if (at !== null) unseen.push({ at, text });
      else say(text);
    }
  }
  for (const u of unseen) if (!stood.has(u.at) && out.length < MAX_PROBLEMS) out.push(u.text);
  return out;
}

/** Longest a lifted object may have nothing under it: a running jump across a gap, not a figure left hanging in the air. */
export const AIRBORNE_SECONDS = 1.5;
const LIFT_M = 0.1;
/** How far a base may be off the top it stands on, and how far apart two parts of one figure (a leg and the torso, an arm beside it) may be. */
const STAND_M = 0.2;
const REACH_M = 0.5;

interface Placed {
  readonly id: string;
  readonly base: Vec3;
  readonly top: number;
  /** Horizontal distance from (x, y) to the object's footprint; 0 inside it. */
  readonly off: (x: number, y: number) => number;
}

function placed(film: BlockingFilm, shot: BlockingShot, t: number): Placed[] {
  const out: Placed[] = [];
  for (const [id, track] of Object.entries(shot.objects)) {
    const o = film.objects.find((x) => x.id === id);
    const base = vecAt(track.keys, t, (k) => k.pos);
    if (o === undefined || base === undefined) continue;
    const a = ((numAt(track.keys, t, (k) => k.yaw_deg) ?? 0) * Math.PI) / 180;
    const off = (x: number, y: number): number => {
      const dx = x - base[0];
      const dy = y - base[1];
      if (o.shape === 'cylinder') return Math.max(0, Math.hypot(dx, dy) - o.radius_m);
      const lx = Math.abs(dx * Math.cos(a) + dy * Math.sin(a)) - o.size_xyz_m[0] / 2;
      const ly = Math.abs(-dx * Math.sin(a) + dy * Math.cos(a)) - o.size_xyz_m[1] / 2;
      return Math.hypot(Math.max(0, lx), Math.max(0, ly));
    };
    out.push({ id, base, top: base[2] + heightOf(o), off });
  }
  return out;
}

/** p stands on q's top, or is a part held beside q (an arm at the torso). */
const holds = (q: Placed, p: Placed): boolean => {
  // Either footprint may hold the other's centre: a truck's body on its small wheels.
  const near = Math.min(q.off(p.base[0], p.base[1]), p.off(q.base[0], q.base[1])) <= REACH_M;
  return near && (Math.abs(q.top - p.base[2]) <= STAND_M || (q.base[2] - STAND_M <= p.base[2] && p.base[2] <= q.top + STAND_M));
};

/** The ids that rest on the ground at time t: on it, or held by something that is (a roof on its building, a figure on the roof). */
function grounded(all: readonly Placed[]): Set<string> {
  const on = new Set(all.filter((p) => p.base[2] <= LIFT_M).map((p) => p.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of all) {
      if (on.has(p.id) || !all.some((q) => on.has(q.id) && q.id !== p.id && holds(q, p))) continue;
      on.add(p.id);
      grew = true;
    }
  }
  return on;
}

/**
 * What a model's film gets wrong about where things STAND: someone up on a roof
 * the film never built, so the picture shows a figure in the air, or the place
 * the timeline names (a roof, a building) with nothing tall enough to be it.
 * A figure made of parts is named once, by its lowest part. Asked only of a
 * written film; `words` is the timeline's text.
 */
export function standProblems(film: BlockingFilm, words = ''): string[] {
  const out: string[] = [];
  const step = 1 / film.film.fps;
  for (const shot of film.shots) {
    const open = new Map<string, { from: number; z: number }>();
    const close = (id: string, to: number): void => {
      const run = open.get(id);
      open.delete(id);
      if (run !== undefined && to - run.from > AIRBORNE_SECONDS + 1e-9 && out.length < MAX_PROBLEMS) {
        out.push(`shot ${shot.id}: ${id} is ${run.z.toFixed(1)} m up with nothing under it from ${run.from.toFixed(1)} s to ${to.toFixed(1)} s; build what it stands on (an object whose top is at that height, listed in the shot) or bring it down`);
      }
    };
    const n = frames(film, shot);
    for (let i = 0; i <= n; i++) {
      const t = Math.min(i * step, shot.seconds);
      const all = placed(film, shot, t);
      const on = grounded(all);
      for (const p of all) {
        // The lowest loose part speaks for the figure resting on it.
        const root = !on.has(p.id) && !all.some((q) => q.id !== p.id && !on.has(q.id) && q.base[2] < p.base[2] - 1e-6 && holds(q, p));
        if (root) {
          const run = open.get(p.id);
          if (run === undefined) open.set(p.id, { from: t, z: p.base[2] });
          else run.z = Math.max(run.z, p.base[2]);
        } else close(p.id, t);
      }
    }
    for (const id of [...open.keys()]) close(id, shot.seconds);
  }
  // shortcut: a fixed word list (English and Serbian); a timeline in another language is not checked for its high places.
  const high = /\b(rooftops?|roofs?|building|tower|krov\w*|zgrad\w*|neboder\w*|balkon\w*|teras\w*)/i.exec(words);
  if (high !== null && !film.objects.some((o) => heightOf(o) >= 3)) {
    out.push(`the timeline says "${high[0]}", but no object is 3 m tall or more; build it (a box the size of the real thing) and put the people on top of it`);
  }
  return out;
}

/**
 * Everything wrong with a film description, in words a model can act on; empty
 * means the film can be drawn. Shape first -- sense is only asked of a film
 * that is well-formed. `seen: false` leaves out who is in the picture: a
 * model's film must show what it lists, but a shot the person cut in two may not.
 */
export function filmProblems(x: unknown, seen = true): string[] {
  if (!isObj(x)) return ['the film description is not a JSON object'];
  const out: string[] = [];
  const say = (text: string): void => {
    if (out.length < MAX_PROBLEMS) out.push(text);
  };

  const f = x['film'];
  const fps: unknown = isObj(f) ? f['fps'] : undefined;
  if (!isObj(f)) say('film: missing');
  else {
    if (!isNum(fps) || !Number.isInteger(fps) || fps < 1 || fps > 60) say('film.fps must be a whole number from 1 to 60');
    for (const side of ['width', 'height'] as const) {
      const v: unknown = f[side];
      // Even: the clip is yuv420p, which has no odd sizes.
      if (!isNum(v) || !Number.isInteger(v) || v % 2 !== 0 || v < 16 || v > MAX_SIDE) say(`film.${side} must be an even whole number from 16 to ${MAX_SIDE}`);
    }
  }

  const w = x['world'];
  if (!isObj(w)) say('world: missing');
  else {
    if (!isHex(w['background'])) say('world.background must be a colour like "#c8ccd0"');
    const g = w['ground'];
    const colors: unknown = isObj(g) ? g['colors'] : undefined;
    if (!isObj(g) || !isPos(g['square_m']) || !isPos(g['half_extent_m']) || !Array.isArray(colors) || colors.length !== 2 || !colors.every(isHex)) {
      say('world.ground must give square_m above 0, half_extent_m above 0 and two colours');
    }
    const l = w['light'];
    const dir: unknown = isObj(l) ? l['direction_to_light'] : undefined;
    const ambient: unknown = isObj(l) ? l['ambient'] : undefined;
    if (!isVec(dir) || Math.hypot(dir[0], dir[1], dir[2]) === 0 || !isNum(ambient) || ambient < 0 || ambient > 1) {
      say('world.light must give direction_to_light (not all zeros) and ambient from 0 to 1');
    }
  }

  const ids = new Set<string>();
  const objects = x['objects'];
  if (!Array.isArray(objects) || objects.length === 0) say('objects: the film needs at least one object');
  else {
    for (const [k, o] of objects.entries()) {
      const id: unknown = isObj(o) ? o['id'] : undefined;
      if (!isObj(o) || typeof id !== 'string' || id === '') {
        say(`objects[${k}]: needs an id`);
        continue;
      }
      const where = `object ${id}`;
      if (ids.has(id)) say(`${where}: the id is used twice`);
      ids.add(id);
      if (!isHex(o['color'])) say(`${where}: color must be like "#d02828"`);
      const is: unknown = o['stands_for'];
      if (is !== undefined && (typeof is !== 'string' || is.trim() === '' || is.length > STANDS_FOR_MAX)) say(`${where}: stands_for must be a few words, at most ${STANDS_FOR_MAX} characters`);
      const size: unknown = o['size_xyz_m'];
      if (o['shape'] === 'box') {
        if (!isVec(size) || !size.every((n) => n > 0)) say(`${where}: a box needs size_xyz_m, three numbers above 0`);
      } else if (o['shape'] === 'cylinder') {
        if (!isPos(o['radius_m']) || !isPos(o['height_m'])) say(`${where}: a cylinder needs radius_m and height_m above 0`);
      } else say(`${where}: shape must be "box" or "cylinder"`);
    }
  }

  const shots = x['shots'];
  if (!Array.isArray(shots) || shots.length === 0) say('shots: the film needs at least one shot');
  else {
    const seen = new Set<string | number>();
    for (const [k, s] of shots.entries()) {
      const id: unknown = isObj(s) ? s['id'] : undefined;
      if (!isObj(s) || (typeof id !== 'string' && typeof id !== 'number')) {
        say(`shot at index ${k}: needs an id`);
        continue;
      }
      const where = `shot ${id}`;
      if (seen.has(id)) say(`${where}: the id is used twice`);
      seen.add(id);
      const seconds: unknown = s['seconds'];
      if (!isPos(seconds)) {
        say(`${where}: seconds must be above 0`);
        continue;
      }
      if (isNum(fps) && fps > 0) {
        const n = seconds * fps;
        if (Math.round(n) < 1 || Math.abs(n - Math.round(n)) > 1e-6) say(`${where}: ${seconds} s is not a whole number of frames at ${fps} fps`);
      }
      const cam = s['camera'];
      keyProblems(`${where} camera`, isObj(cam) ? cam['keys'] : undefined, seconds, CAMERA_FIELDS, say);
      const listed = s['objects'];
      if (!isObj(listed) || Object.keys(listed).length === 0) {
        say(`${where}: lists no object; a blocking shot shows at least one`);
        continue;
      }
      for (const [oid, track] of Object.entries(listed)) {
        if (!ids.has(oid)) say(`${where}: ${oid} is not one of the film's objects`);
        keyProblems(`${where} ${oid}`, isObj(track) ? track['keys'] : undefined, seconds, OBJECT_FIELDS, say);
      }
    }
  }
  return out.length > 0 ? out : senseProblems(x as unknown as BlockingFilm, seen);
}

/** One frame's report from the player against Senka's own reading: the largest offset seen, and what is wrong (null when nothing is). */
export function checkReport(film: BlockingFilm, shot: BlockingShot, i: number, report: unknown): { readonly worst: number; readonly problem: string | null } {
  const at = `shot ${shot.id} frame ${i}`;
  const objects: unknown = isObj(report) ? report['objects'] : undefined;
  if (!isObj(report) || report['frame'] !== i || !isObj(objects)) return { worst: 0, problem: `${at}: the player's report is not for this frame` };
  const wanted = expected(film, shot, i);
  // The player reports exactly what it draws, so one more name is a shape in the picture nobody described.
  const extra = Object.keys(objects).filter((id) => !Object.hasOwn(wanted, id));
  if (extra.length > 0) return { worst: 0, problem: `${at}: the player draws ${extra.join(', ')}, which the description does not put in this shot` };
  let worst = 0;
  for (const [id, want] of Object.entries(wanted)) {
    const got = objects[id];
    const gx: unknown = isObj(got) ? got['x'] : undefined;
    const gy: unknown = isObj(got) ? got['y'] : undefined;
    const gin: unknown = isObj(got) ? got['in_frame'] : undefined;
    if (!isNum(gx) || !isNum(gy) || typeof gin !== 'boolean') return { worst, problem: `${at}: the player reports no x, y and in_frame for ${id}` };
    // Far outside the picture the numbers run towards infinity and say nothing.
    if (want.depth > 0 && want.x > -0.25 && want.x < 1.25 && want.y > -0.25 && want.y < 1.25) {
      const d = Math.max(Math.abs(gx - want.x), Math.abs(gy - want.y));
      worst = Math.max(worst, d);
      if (d > POSITION_TOLERANCE) {
        return { worst, problem: `${at}: ${id} is drawn at ${gx.toFixed(3)},${gy.toFixed(3)}; the description puts it at ${want.x.toFixed(3)},${want.y.toFixed(3)}` };
      }
    }
    const edge = Math.min(want.x, 1 - want.x, want.y, 1 - want.y);
    if (Math.abs(edge) >= EDGE_SKIP && gin !== want.in_frame) return { worst, problem: `${at}: the player says ${id} is ${gin ? 'in' : 'out of'} the picture; the description says the opposite` };
  }
  return { worst, problem: null };
}

// ---------------------------------------------------------------- what a shot shows, in numbers

/** No part of a figure is wider than this, and no figure is taller than FIGURE_M[1]: anything larger is the set. */
const PART_M = 1;
/** A standing person, from a short one to a tall one in a hat. */
const FIGURE_M = [1.4, 2.3] as const;
/** The widest a figure's parts spread: a runner in full stride. */
const FIGURE_SPREAD_M = 1.5;

/** One standing figure at one frame, read from the film's own numbers. */
export interface FigureSeen {
  /** The id of its lowest part. */
  readonly id: string;
  readonly height_m: number;
  /** Its height over the height the picture spans at its distance: 0.3 is a figure 30% of the picture high, 2 is a picture half a figure high. */
  readonly size: number;
  /** Its middle in the picture, as in Seen. */
  readonly x: number;
  readonly y: number;
  /** Is any of it in the picture, from its base to its top: in a close-up its middle is below the picture. */
  readonly shown: boolean;
  /** Are its top and its base in the picture. */
  readonly head: boolean;
  readonly feet: boolean;
  /** The camera's height above where the figure stands. */
  readonly camera_above_m: number;
}

export interface FrameSeen {
  readonly frame: number;
  /** How far below the horizon the camera looks; negative looks up. */
  readonly pitch_deg: number;
  readonly fov_v_deg: number;
  readonly figures: readonly FigureSeen[];
}

/** What the camera does from a shot's first frame to its last. */
export interface CameraMove {
  /** The farthest pos gets from where it starts. */
  readonly moved_m: number;
  readonly rose_m: number;
  /** The distance from pos to look_at at the end over the one at the start. */
  readonly reach: number;
  /** The most the view axis turns away from where it first points, then how it ends: to the side and downward. */
  readonly aim_deg: number;
  readonly turned_deg: number;
  readonly tilted_deg: number;
  /** fov_v_deg at the end over the start, and the most it ever differs from the start (0.1 is 10%). */
  readonly zoom: number;
  readonly fov_off: number;
  /** How far pos goes around look_at, seen from above, and the nearest and farthest it is from it. */
  readonly around_deg: number;
  readonly radius_m: readonly [number, number];
  /** Between the way pos travels and the way the camera looks, seen from above: 0 forward, 90 sideways, 180 backward; null when pos does not travel. */
  readonly side_deg: number | null;
}

export interface ShotSeen {
  /** Every frame of the shot. */
  readonly frames: readonly FrameSeen[];
  readonly move: CameraMove;
}

const deg = (rad: number): number => (rad * 180) / Math.PI;
const flat = (v: Vec3): number => Math.hypot(v[0], v[1]);
const turn = (rad: number): number => Math.atan2(Math.sin(rad), Math.cos(rad));

/** The standing figures at time t: small parts that hold one another (legs, a torso, a head, a bag) and together are as tall as a person. */
function figures(film: BlockingFilm, shot: BlockingShot, t: number): { readonly id: string; readonly at: Vec3; readonly top: number }[] {
  const small = new Set(film.objects.filter((o) => (o.shape === 'box' ? Math.max(o.size_xyz_m[0], o.size_xyz_m[1]) : 2 * o.radius_m) <= PART_M && heightOf(o) <= FIGURE_M[1]).map((o) => o.id));
  const left = placed(film, shot, t).filter((p) => small.has(p.id));
  const out: { readonly id: string; readonly at: Vec3; readonly top: number }[] = [];
  for (let seed = left.shift(); seed !== undefined; seed = left.shift()) {
    const body = [seed];
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of [...left]) {
        if (!body.some((q) => holds(q, p) || holds(p, q))) continue;
        body.push(p);
        left.splice(left.indexOf(p), 1);
        grew = true;
      }
    }
    const span = (k: 0 | 1 | 2): readonly [number, number] => [Math.min(...body.map((p) => p.base[k])), Math.max(...body.map((p) => p.base[k]))];
    const [x, y, z] = [span(0), span(1), span(2)];
    const top = Math.max(...body.map((p) => p.top));
    if (top - z[0] < FIGURE_M[0] || top - z[0] > FIGURE_M[1] || Math.hypot(x[1] - x[0], y[1] - y[0]) > FIGURE_SPREAD_M) continue;
    out.push({ id: body.reduce((a, p) => (p.base[2] < a.base[2] ? p : a)).id, at: [(x[0] + x[1]) / 2, (y[0] + y[1]) / 2, z[0]], top });
  }
  return out;
}

/**
 * What a shot shows, measured from the film alone: how large each standing figure is in the picture and where,
 * how the camera looks at it, and what the camera does. It reads no shot card; blocking-craft.ts compares.
 * shortcut: a figure is found by its size, so a lamp post counts as one and someone crouching or lying does not.
 */
export function shotSeen(film: BlockingFilm, shot: BlockingShot): ShotSeen {
  const n = frames(film, shot);
  const cams = Array.from({ length: n }, (_, i) => cameraAt(shot, i / film.film.fps));
  const first = cams[0];
  const last = cams[n - 1];
  const mid = cams[Math.floor(n / 2)];
  if (first === undefined || first === null || last === undefined || last === null || mid === undefined || mid === null) throw new Error(`shot ${shot.id}: the camera keys do not give pos, look_at and fov_v_deg`);
  const aim = (c: { readonly pos: Vec3; readonly look: Vec3 }): Vec3 => norm(sub(c.look, c.pos));
  const pitch = (c: { readonly pos: Vec3; readonly look: Vec3 }): number => -deg(Math.asin(aim(c)[2]));
  const between = (a: Vec3, b: Vec3): number => deg(Math.acos(Math.max(-1, Math.min(1, dot(a, b)))));

  const seen = cams.map((at, i): FrameSeen => {
    const cam = at ?? first;
    const see = viewAt(film, shot, i);
    return {
      frame: i,
      pitch_deg: pitch(cam),
      fov_v_deg: cam.fov,
      figures: figures(film, shot, i / film.film.fps).flatMap((f): FigureSeen[] => {
        const height = f.top - f.at[2];
        const middle = see([f.at[0], f.at[1], f.at[2] + height / 2]);
        if (middle.depth <= 0) return [];
        return [{
          id: f.id,
          height_m: height,
          size: height / (2 * middle.depth * Math.tan((cam.fov * Math.PI) / 360)),
          x: middle.x,
          y: middle.y,
          shown: Array.from({ length: 9 }, (_, k) => see([f.at[0], f.at[1], f.at[2] + (height * k) / 8]).in_frame).some(Boolean),
          head: see([f.at[0], f.at[1], f.top]).in_frame,
          feet: see(f.at).in_frame,
          camera_above_m: cam.pos[2] - f.at[2],
        }];
      }),
    };
  });

  let moved = 0;
  let aimOff = 0;
  let fovOff = 0;
  let around = 0;
  let before: number | null = null;
  const radius: [number, number] = [Infinity, 0];
  for (const c of cams) {
    if (c === null) continue;
    const arm = sub(c.pos, c.look);
    moved = Math.max(moved, Math.hypot(...sub(c.pos, first.pos)));
    aimOff = Math.max(aimOff, between(aim(c), aim(first)));
    fovOff = Math.max(fovOff, Math.abs(c.fov / first.fov - 1));
    radius[0] = Math.min(radius[0], flat(arm));
    radius[1] = Math.max(radius[1], flat(arm));
    const at = Math.atan2(arm[1], arm[0]);
    if (before !== null) around += turn(at - before);
    before = at;
  }
  const went = sub(last.pos, first.pos);
  const look = aim(mid);
  return {
    frames: seen,
    move: {
      moved_m: moved,
      rose_m: went[2],
      reach: Math.hypot(...sub(last.look, last.pos)) / Math.hypot(...sub(first.look, first.pos)),
      aim_deg: aimOff,
      turned_deg: deg(turn(Math.atan2(aim(last)[1], aim(last)[0]) - Math.atan2(aim(first)[1], aim(first)[0]))),
      tilted_deg: pitch(last) - pitch(first),
      zoom: last.fov / first.fov,
      fov_off: fovOff,
      around_deg: Math.abs(deg(around)),
      radius_m: radius,
      side_deg: flat(went) < 1e-6 ? null : between(norm([went[0], went[1], 0]), norm([look[0], look[1], 0])),
    },
  };
}

// ---------------------------------------------------------------- parts

/** Frames `from` (inclusive) to `to` (exclusive) of the shot at index `shot`. */
export interface Segment {
  readonly shot: number;
  readonly from: number;
  readonly to: number;
}

export interface Part {
  readonly segments: readonly Segment[];
  readonly frames: number;
}

/**
 * The film as parts no longer than `partSeconds`. A part ends on a CUT: a shot
 * that does not fit goes whole into the next part, so a part's end never falls
 * inside a camera move. Only a shot longer than a whole part is cut, at the limit.
 */
export function splitParts(film: BlockingFilm, partSeconds: number = PART_SECONDS): Part[] {
  const cap = Math.max(1, Math.round(partSeconds * film.film.fps));
  const parts: Segment[][] = [[]];
  let room = cap;
  for (const [s, shot] of film.shots.entries()) {
    const n = frames(film, shot);
    let from = 0;
    while (from < n) {
      const open = parts[parts.length - 1] ?? [];
      if (room === 0 || (from === 0 && n > room && open.length > 0)) {
        parts.push([]);
        room = cap;
      }
      const take = Math.min(n - from, room);
      parts[parts.length - 1]?.push({ shot: s, from, to: from + take });
      from += take;
      room -= take;
    }
  }
  return parts.filter((p) => p.length > 0).map((segments) => ({ segments, frames: segments.reduce((a, g) => a + g.to - g.from, 0) }));
}
