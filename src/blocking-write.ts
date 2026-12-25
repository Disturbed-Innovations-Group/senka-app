/**
 * A model writes the film description of a blocking video -- DATA, never
 * drawing code (owner, 2026-12-18: the fixed three.js player draws; Astra
 * writes only the description).
 *
 * The timeline says the shots in words: id, seconds, what happens. The model
 * answers with the objects and, per shot, the camera's and the objects' keys.
 * Senka adds what the model has no say in (frame rate, picture size, the
 * world), then checks the film with blocking-film.ts and against the timeline;
 * what is wrong goes back to the model in words, WRITE_ATTEMPTS times at most.
 * A description that never passes is an error -- never a film.
 *
 *   SENKA_REAL_CLI=1 node --experimental-strip-types src/blocking-write.ts <timeline.json> <film.json>
 */

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AIRBORNE_SECONDS, filmProblems, standProblems, type BlockingFilm } from './blocking-film.ts';
import type { Usage } from './cost.ts';
import type { Attachment, Message, Provider } from './providers.ts';

export interface TimelineShot {
  /** Stays with the shot: the film's shot carries the same id. */
  readonly id: string | number;
  readonly seconds: number;
  /** What happens in the shot, in words: who is where, what moves, what the camera does. */
  readonly text: string;
}

export interface Timeline {
  readonly name?: string;
  /** Who and what the film is about, in words: the cast, the props, the place. */
  readonly about?: string;
  readonly fps?: number;
  readonly width?: number;
  readonly height?: number;
  readonly shots: readonly TimelineShot[];
}

export const WRITE_ATTEMPTS = 3;

const DEFAULT_FILM = { fps: 24, width: 1280, height: 720 } as const;
/** The grey-box world every blocking film stands in; a model has nothing to decide here. */
const WORLD: BlockingFilm['world'] = {
  background: '#c8ccd0',
  ground: { square_m: 1, half_extent_m: 60, colors: ['#b4b4b4', '#6e6e6e'] },
  light: { direction_to_light: [-0.4, -0.6, 0.7], ambient: 0.45 },
};

export const WRITE_SYSTEM = `You write the description of a "blocking" film: a grey-box motion reference in which simple coloured shapes stand in for the cast and the props on a checkerboard ground while the camera moves. A fixed player draws the film from your description. You write DATA only -- one JSON object -- never code.

The user gives a TIMELINE: the shots in order, each with an id, its length in seconds and what happens in words. Turn it into numbers.

ANSWER FORMAT (one JSON object, exactly these two fields)
{
  "objects": [
    { "id": "hero", "shape": "box", "size_xyz_m": [0.5, 0.35, 1.8], "color": "#d02828" },
    { "id": "can", "shape": "cylinder", "radius_m": 0.3, "height_m": 1.0, "color": "#2878d0" }
  ],
  "shots": [
    {
      "id": 1,
      "name": "push in on the hero",
      "seconds": 3,
      "camera": { "keys": [
        { "t": 0, "pos": [0, -9, 1.7], "look_at": [0, 0, 0.9], "fov_v_deg": 40 },
        { "t": 3, "pos": [0, -4.5, 1.5], "look_at": [0, 0, 0.9], "fov_v_deg": 40 }
      ] },
      "objects": {
        "hero": { "keys": [ { "t": 0, "pos": [0, 0, 0], "yaw_deg": 0 } ] },
        "can": { "keys": [ { "t": 0, "pos": [1.6, 1, 0], "yaw_deg": 0 } ] }
      }
    }
  ]
}

HOW THE PLAYER READS IT (binding)
- World: right-handed, Z up, metres. The ground is the plane z = 0, a checkerboard of 1 m squares reaching 60 m from the origin in X and Y. Stay well inside it.
- Shots: one per timeline shot, in the same order, with the SAME id and the SAME seconds. Shots are joined by hard cuts.
- Time: t is seconds on the shot's own clock, from 0 to the shot's seconds. Keys are in rising t.
- Keys: every value is interpolated LINEARLY between the two keys around t, with no easing, and holds the nearest key's value before the first and after the last. One key means a constant.
- Camera: at "pos", looking at "look_at", up is +Z, no roll. "fov_v_deg" is the full VERTICAL field of view (20 is a long lens, 40 is normal, 60 is wide). The picture is 16:9.
- Between two keys the camera moves in a STRAIGHT line. A curved path (an orbit, an arc around someone) needs a key every half second along the curve.
- Objects: "pos" is the centre of the object's BASE, where it stands on the ground (z = 0 unless it is lifted). "yaw_deg" turns it about the vertical axis, counter-clockwise seen from above. A box has size_xyz_m = [along its X, along its Y, height]. A cylinder stands upright.
- A shot draws only the objects it lists: a house left out of a shot is gone from behind its own door.

HOW TO BLOCK (binding)
- Every person and every prop that matters is one object with its own id and its own clearly different, saturated colour ("#rrggbb"). A standing person is a box about 0.5 x 0.35 x 1.8 m; make props their real size.
- An object keeps its id, shape and colour through the whole film. Where it stands at the end of one shot is where it stands at the start of the next, unless the timeline says the story jumped.
- The set (buildings, walls, paths, trees, furniture) stands in the same place in every shot of that place. List all of it in each of those shots, also when the camera sees only a part of it.
- Everyone and everything that moves in a shot must be seen in that shot, and its main subject must be in the picture in the first, the middle and the last frame.
- The camera stays above the ground (z above 0.2) and never looks straight up or straight down.
- The camera angle the timeline names is binding. "From above", "from a height", "bird's eye" is a camera high over the action looking steeply DOWN, 60 to 85 degrees below the horizon: its horizontal distance from look_at is at most half its height above it. A distant camera at the side is not from above.
- A chase reads as a chase: the one who is chased runs ahead, alone, with a clear gap (4 m or more) to the pursuers, who run BEHIND along the same path, one a little behind the other, never abreast of the chased one. Put the camera where the picture shows that gap: from the side, or in front of the chased one and off the path, so that nobody covers anybody.
- A high place the timeline names (a roof, a building, a balcony, a bridge) is BUILT: a box of the real size whose top is where they stand, listed in every shot of that place. Who stands on it has pos z = its top (a 12 m building puts them at z 12). Nobody stands in the air: a lifted object needs something under it, except for a jump of at most ${AIRBORNE_SECONDS} s.
- People walk at about 1.4 m/s and run at about 4 m/s; keep speeds plausible for the shot's length.

Answer with the complete JSON object and nothing else: no explanation, no code fence.`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What is wrong with a timeline, before any model is asked. */
export function timelineProblems(t: unknown): string[] {
  if (!isObj(t) || !Array.isArray(t['shots']) || t['shots'].length === 0) return ['the timeline needs at least one shot'];
  const out: string[] = [];
  const fps = typeof t['fps'] === 'number' ? t['fps'] : DEFAULT_FILM.fps;
  const seen = new Set<unknown>();
  for (const [k, s] of t['shots'].entries()) {
    const id: unknown = isObj(s) ? s['id'] : undefined;
    if (!isObj(s) || (typeof id !== 'string' && typeof id !== 'number')) {
      out.push(`shot at index ${k}: needs an id`);
      continue;
    }
    if (seen.has(id)) out.push(`shot ${id}: the id is used twice`);
    seen.add(id);
    const seconds: unknown = s['seconds'];
    if (typeof seconds !== 'number' || !(seconds > 0) || Math.abs(seconds * fps - Math.round(seconds * fps)) > 1e-6) {
      out.push(`shot ${id}: seconds must be above 0 and a whole number of frames at ${fps} fps`);
    }
    if (typeof s['text'] !== 'string' || s['text'].trim() === '') out.push(`shot ${id}: needs words saying what happens`);
  }
  return out;
}

/** The timeline as the model reads it. */
export function timelineBrief(t: Timeline): string {
  const total = t.shots.reduce((a, s) => a + s.seconds, 0);
  return [
    `TIMELINE${t.name !== undefined ? ` "${t.name}"` : ''}: ${t.shots.length} shot(s), ${total} s in all.`,
    ...(t.about !== undefined && t.about.trim() !== '' ? [`ABOUT: ${t.about.trim()}`] : []),
    ...t.shots.map((s) => `SHOT id ${JSON.stringify(s.id)}, ${s.seconds} s: ${s.text.trim()}`),
  ].join('\n');
}

/** The JSON object in an answer: the answer itself, or its longest fenced block. */
function answerObject(text: string): unknown {
  const fenced = [...text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1] ?? '').sort((a, b) => b.length - a.length)[0];
  return JSON.parse(fenced ?? text);
}

/** The film an answer makes, or what is wrong with it. The film's frame, size and world are Senka's, not the model's. */
export function filmFromAnswer(text: string, t: Timeline): { readonly film: BlockingFilm } | { readonly problems: string[] } {
  let raw: unknown;
  try {
    raw = answerObject(text);
  } catch (e) {
    return { problems: [`the answer is not one JSON object: ${e instanceof Error ? e.message : String(e)}`] };
  }
  if (!isObj(raw)) return { problems: ['the answer is not a JSON object with "objects" and "shots"'] };
  const film = {
    film: { ...(t.name !== undefined ? { name: t.name } : {}), fps: t.fps ?? DEFAULT_FILM.fps, width: t.width ?? DEFAULT_FILM.width, height: t.height ?? DEFAULT_FILM.height },
    world: WORLD,
    objects: raw['objects'],
    shots: raw['shots'],
  };
  const problems = filmProblems(film);
  // The timeline is the owner's: its shots, in its order, at its lengths.
  const shots: unknown[] = Array.isArray(raw['shots']) ? raw['shots'] : [];
  if (shots.length !== t.shots.length) problems.push(`the timeline has ${t.shots.length} shot(s), the answer has ${shots.length}`);
  for (const [k, want] of t.shots.entries()) {
    const got = shots[k];
    if (!isObj(got)) continue;
    if (got['id'] !== want.id) problems.push(`shot at index ${k}: the id must be ${JSON.stringify(want.id)}, the answer has ${JSON.stringify(got['id'])}`);
    else if (got['seconds'] !== want.seconds) problems.push(`shot ${want.id}: the timeline gives it ${want.seconds} s, the answer ${JSON.stringify(got['seconds'])} s`);
  }
  if (problems.length > 0) return { problems };
  const stand = standProblems(film as unknown as BlockingFilm, [t.about ?? '', ...t.shots.map((s) => s.text)].join(' '));
  return stand.length > 0 ? { problems: stand } : { film: film as unknown as BlockingFilm };
}

export interface WriteAttempt {
  readonly ms: number;
  readonly model?: string;
  readonly usage?: Usage;
  /** Why this attempt's description was refused; empty for the one that passed. */
  readonly problems: readonly string[];
}

export interface Written {
  readonly film: BlockingFilm;
  readonly attempts: readonly WriteAttempt[];
}

/** Carries the attempts, so a caller can still say what the failed writing cost. */
export class WriteFailed extends Error {
  readonly attempts: readonly WriteAttempt[];
  constructor(message: string, attempts: readonly WriteAttempt[]) {
    super(message);
    this.attempts = attempts;
  }
}

/** A passing failure (a busy computer, a dropped line) gets one more try after a pause; anything else is told at once. */
async function sendPatiently(provider: Provider, messages: readonly Message[], system: string, signal?: AbortSignal): ReturnType<Provider['send']> {
  try {
    return await provider.send(messages, [], system, signal);
  } catch (e) {
    const detail = (e as { detail?: { kind?: string; retryAfterMs?: number } } | null)?.detail;
    if (detail?.kind !== 'transient' || signal?.aborted === true) throw e;
    await wait(Math.min(detail.retryAfterMs ?? 10_000, 60_000), undefined, signal !== undefined ? { signal } : {});
    return provider.send(messages, [], system, signal);
  }
}

/** Ask until the answer passes, giving back what was wrong with it; WRITE_ATTEMPTS times at most. */
async function asking<T>(
  provider: Provider,
  first: Message,
  system: string,
  read: (text: string) => { readonly made: T } | { readonly problems: readonly string[] },
  what: string,
  signal?: AbortSignal,
): Promise<{ readonly made: T; readonly attempts: readonly WriteAttempt[] }> {
  const messages: Message[] = [first];
  const attempts: WriteAttempt[] = [];
  for (let k = 1; k <= WRITE_ATTEMPTS; k++) {
    const t0 = Date.now();
    const turn = await sendPatiently(provider, messages, system, signal);
    const got = read(turn.text);
    const problems = 'made' in got ? [] : got.problems;
    attempts.push({ ms: Date.now() - t0, ...(turn.model !== undefined ? { model: turn.model } : {}), ...(turn.usage !== undefined ? { usage: turn.usage } : {}), problems });
    if ('made' in got) return { made: got.made, attempts };
    messages.push(
      { role: 'assistant', content: turn.text },
      { role: 'user', content: `Your ${what} was refused (attempt ${k} of ${WRITE_ATTEMPTS}):\n${problems.map((p) => `- ${p}`).join('\n')}\n\nAnswer again with the complete corrected JSON object and nothing else.` },
    );
  }
  throw new WriteFailed(`no usable ${what} in ${WRITE_ATTEMPTS} attempts; the last one:\n${(attempts.at(-1)?.problems ?? []).join('\n')}`, attempts);
}

/** A picture that goes with a request, and what the person says it shows. */
export interface NotedPicture {
  readonly says: string;
  readonly image: Attachment;
}

/** The words and the pictures of one request. `use` says what the pictures are for. */
function asked(lines: readonly string[], pictures: readonly NotedPicture[], use: string): Message {
  const about = pictures.length === 0 ? [] : ['ATTACHED PICTURES, in order:', ...pictures.map((p, k) => `${k + 1}. ${p.says}`), use];
  return { role: 'user', content: [...lines, ...about].join('\n'), ...(pictures.length > 0 ? { images: pictures.map((p) => p.image) } : {}) };
}

const BLOCK_FROM_PICTURES = 'Take from them who and what is there, how the place is laid out, real proportions, main colours and framing. The film is still made of plain shapes.';

/** `provider` is already pinned to the model that writes (the router's pick; Astra 6.3 by the owner's decision). */
export async function writeFilm(provider: Provider, timeline: Timeline, signal?: AbortSignal, pictures: readonly NotedPicture[] = []): Promise<Written> {
  const bad = timelineProblems(timeline);
  if (bad.length > 0) throw new WriteFailed(`the timeline cannot be written as a film:\n${bad.join('\n')}`, []);
  const r = await asking(
    provider,
    asked([timelineBrief(timeline)], pictures, BLOCK_FROM_PICTURES),
    WRITE_SYSTEM,
    (text) => {
      const f = filmFromAnswer(text, timeline);
      return 'film' in f ? { made: f.film } : f;
    },
    'film description',
    signal,
  );
  return { film: r.made, attempts: r.attempts };
}

// ---------------------------------------------------------------- one shot

const SHOT_SYSTEM = `${WRITE_SYSTEM}

THIS TIME ONLY ONE SHOT IS WRITTEN. The film already exists; the user gives its objects and the shots beside the one to write. This replaces the answer format above -- answer with exactly these two fields:
{ "objects": [ only objects the film does NOT have yet, usually none ], "shot": { the one shot, in the shot format above } }
Use the film's existing objects by their ids, exactly as they are. Start the shot where the shot before it leaves everyone, and end it so that the next shot still follows, unless the timeline says otherwise.`;

/** The film with the answer's shot in it, or what is wrong. Every other shot stays as it was, to the last number. */
export function filmWithShot(text: string, t: Timeline, film: BlockingFilm, shotId: string | number): { readonly film: BlockingFilm } | { readonly problems: string[] } {
  let raw: unknown;
  try {
    raw = answerObject(text);
  } catch (e) {
    return { problems: [`the answer is not one JSON object: ${e instanceof Error ? e.message : String(e)}`] };
  }
  const shot: unknown = isObj(raw) ? raw['shot'] : undefined;
  const want = t.shots.find((s) => s.id === shotId);
  if (!isObj(raw) || !isObj(shot) || want === undefined) return { problems: ['the answer is not a JSON object with "objects" and "shot"'] };
  const added: unknown[] = Array.isArray(raw['objects']) ? raw['objects'] : [];
  const known = new Set(film.objects.map((o) => o.id));
  const problems: string[] = [];
  for (const o of added) if (isObj(o) && known.has(String(o['id']))) problems.push(`object ${String(o['id'])} is already in the film; use it as it is and leave it out of "objects"`);
  if (shot['id'] !== want.id) problems.push(`the shot's id must be ${JSON.stringify(want.id)}`);
  if (shot['seconds'] !== want.seconds) problems.push(`the timeline gives the shot ${want.seconds} s, the answer ${JSON.stringify(shot['seconds'])} s`);
  const all = [...film.objects, ...added] as BlockingFilm['objects'];
  const judged = (shots: readonly unknown[]): string[] => {
    const uses = new Set(shots.flatMap((s) => (isObj(s) && isObj(s['objects']) ? Object.keys(s['objects']) : [])));
    return filmProblems({ ...film, objects: all.filter((o) => !isObj(o) || uses.has(String(o['id']))), shots });
  };
  // The new shot is judged among the others, which show the set it may only touch; what was
  // already wrong with them is the person's and not this answer's.
  const others = film.shots.filter((s) => s.id !== shotId);
  const before = new Set(others.length > 0 ? judged(others) : []);
  problems.push(...judged([shot, ...others]).filter((x) => !before.has(x)));
  if (problems.length > 0) return { problems };
  const stand = standProblems({ ...film, objects: all, shots: [shot] } as unknown as BlockingFilm, want.text);
  if (stand.length > 0) return { problems: stand };
  const order = new Map(t.shots.map((s, k) => [s.id, k]));
  const shots = [...others, shot as unknown as BlockingFilm['shots'][number]].sort((x, y) => (order.get(x.id) ?? 0) - (order.get(y.id) ?? 0));
  const used = new Set(shots.flatMap((s) => Object.keys(s.objects)));
  return { film: { ...film, objects: all.filter((o) => used.has(o.id)), shots } };
}

/** Write one shot of a film that already has the others. */
export async function writeShot(provider: Provider, timeline: Timeline, film: BlockingFilm, shotId: string | number, signal?: AbortSignal, pictures: readonly NotedPicture[] = []): Promise<Written> {
  const at = timeline.shots.findIndex((s) => s.id === shotId);
  const one = timeline.shots[at];
  // Only this shot needs its words: another one may still be empty on the timeline.
  const bad = [...(one === undefined ? [`the timeline has no shot ${shotId}`] : timelineProblems({ ...timeline, shots: [one] })), ...filmProblems(film, false)];
  if (bad.length > 0) throw new WriteFailed(`the shot cannot be written:\n${bad.join('\n')}`, []);
  const beside = [at - 1, at, at + 1].flatMap((k) => film.shots.filter((s) => s.id === timeline.shots[k]?.id));
  const lines = [
    timelineBrief(timeline),
    `THE FILM'S OBJECTS: ${JSON.stringify(film.objects)}`,
    ...beside.map((s) => `${s.id === shotId ? 'THE SHOT AS IT IS NOW' : 'A SHOT BESIDE IT'}: ${JSON.stringify(s)}`),
    `WRITE SHOT id ${JSON.stringify(shotId)} as the timeline now says it.`,
  ];
  const r = await asking(
    provider,
    asked(lines, pictures, BLOCK_FROM_PICTURES),
    SHOT_SYSTEM,
    (text) => {
      const f = filmWithShot(text, timeline, film, shotId);
      return 'film' in f ? { made: f.film } : f;
    },
    'shot',
    signal,
  );
  return { film: r.made, attempts: r.attempts };
}

// ---------------------------------------------------------------- lengths and camera

export interface PlanShot {
  readonly id: string | number;
  readonly seconds: number;
  readonly text: string;
  readonly camera: string;
}

const PLAN_SYSTEM = `You are the director of a short film. The user gives its shots in order -- storyboard frames or lines of text, some with a picture. For each shot decide how long it lasts and what the camera does, so that the film reads clearly and has rhythm.

Answer with one JSON object and nothing else:
{ "shots": [ { "id": 1, "seconds": 3, "text": "what happens, who is where, what moves", "camera": "one camera move in plain words" } ] }

- One entry per shot, the same ids in the same order.
- seconds: from 1 to 12, in steps of 0.5. Most shots last 2 to 5 seconds; a busy move needs longer than a still look.
- camera: ONE simple physical move with its framing, e.g. "wide, slow push in from the front", "medium, tracks beside her from the left", "locked off, low angle". Vary neighbouring shots.
- text: keep the user's words when there are any; when a shot has only a picture, say what the picture shows.
- Write in the language of the user's words; English when there are none.`;

/** Lengths and camera words for every shot. `pictures` go with the request, each named by its shot. */
export async function planTimeline(
  provider: Provider,
  about: string,
  shots: readonly { readonly id: string | number; readonly text: string; readonly camera: string }[],
  pictures: readonly { readonly shot: string | number; readonly image: Attachment }[],
  signal?: AbortSignal,
): Promise<{ readonly shots: readonly PlanShot[]; readonly attempts: readonly WriteAttempt[] }> {
  const content = [
    ...(about.trim() !== '' ? [`ABOUT: ${about.trim()}`] : []),
    ...shots.map((s) => `SHOT id ${JSON.stringify(s.id)}: ${s.text.trim() || '(no words)'}${s.camera.trim() !== '' ? ` -- camera already decided: ${s.camera.trim()}` : ''}`),
    ...(pictures.length > 0 ? [`The attached pictures, in order, belong to shots ${pictures.map((p) => JSON.stringify(p.shot)).join(', ')}.`] : []),
  ].join('\n');
  const r = await asking<readonly PlanShot[]>(
    provider,
    { role: 'user', content, ...(pictures.length > 0 ? { images: pictures.map((p) => p.image) } : {}) },
    PLAN_SYSTEM,
    (text) => {
      let raw: unknown;
      try {
        raw = answerObject(text);
      } catch (e) {
        return { problems: [`the answer is not one JSON object: ${e instanceof Error ? e.message : String(e)}`] };
      }
      const got: unknown = isObj(raw) ? raw['shots'] : undefined;
      if (!Array.isArray(got) || got.length !== shots.length) return { problems: [`"shots" must have exactly ${shots.length} entries`] };
      const problems: string[] = [];
      const made = shots.map((want, k): PlanShot => {
        const s: unknown = got[k];
        const f = (name: string): unknown => (isObj(s) ? s[name] : undefined);
        const words = (name: string): string => {
          const v = f(name);
          return typeof v === 'string' ? v.trim().slice(0, 2_000) : '';
        };
        const seconds = f('seconds');
        if (f('id') !== want.id) problems.push(`entry ${k}: the id must be ${JSON.stringify(want.id)}`);
        if (typeof seconds !== 'number' || !(seconds >= 1 && seconds <= 12)) problems.push(`shot ${want.id}: seconds must be from 1 to 12`);
        if (words('text') === '' || words('camera') === '') problems.push(`shot ${want.id}: needs text and camera`);
        return { id: want.id, seconds: Math.round(Number(seconds) * 2) / 2, text: words('text'), camera: words('camera') };
      });
      return problems.length > 0 ? { problems } : { made };
    },
    'plan',
    signal,
  );
  return { shots: r.made, attempts: r.attempts };
}

// ---------------------------------------------------------------- the story and the talk about it

export interface DirectorAsk {
  /** `brief`: make new shots from the story. `chat`: answer the person, changing the shot list when asked. */
  readonly task: 'brief' | 'chat';
  readonly about: string;
  readonly story: string;
  /** The shots on the timeline; with `brief` they stay in front of the new ones and only tell what came before. */
  readonly shots: readonly PlanShot[];
  readonly chat: readonly { readonly role: 'user' | 'assistant'; readonly text: string }[];
}

export interface Directed {
  readonly reply: string;
  readonly about: string;
  readonly story: string;
  /** The whole list after this answer, a new shot with id null; null when the list stays as it is. */
  readonly shots: readonly (Omit<PlanShot, 'id'> & { readonly id: string | number | null })[] | null;
}

const MAX_DIRECTED_SHOTS = 60;

const DIRECT_SYSTEM = `You are the director of a short film and work out its shot list with the person. The list is then drawn as a "blocking" video, in which plain shapes stand in for the cast and the props, so every shot must say who is where, what moves and what the camera does. You cannot make pictures or videos here.

Answer with one JSON object and nothing else:
{ "reply": "...", "story": "...", "about": "...", "shots": [ { "id": 1, "seconds": 3, "text": "what happens, who is where, what moves", "camera": "one camera move in plain words" } ] }

- reply: one to three plain sentences to the person: what you propose, or the answer to the question.
- story: what happens in the film, told in a few sentences. Keep the person's words, with any length or number of shots they gave, unless the story itself changes.
- about: the cast, the props and the place, each with what tells it apart (clothes, colour, size). Keep what is already there and add what is missing.
- shots: the WHOLE list in order, as it should be after this answer. A shot that already exists keeps its id, and its words and length unless they are to change; a new shot has id null; a shot left out is removed. null when the list stays as it is.
- seconds: a new shot lasts 1 to 12, in steps of 0.5; most last 2 to 5.
- camera: ONE simple physical move with its framing, e.g. "wide, slow push in from the front", "medium, tracks beside her from the left", "locked off, low angle". Vary neighbouring shots.
- When the person says how long the film is or how many shots it has, keep to it.
- Write in the language of the person's words; English when there are none.`;

/** What an answer proposes, or what is wrong with it. */
function directedFrom(text: string, ask: DirectorAsk): { readonly made: Directed } | { readonly problems: string[] } {
  let raw: unknown;
  try {
    raw = answerObject(text);
  } catch (e) {
    return { problems: [`the answer is not one JSON object: ${e instanceof Error ? e.message : String(e)}`] };
  }
  if (!isObj(raw)) return { problems: ['the answer is not a JSON object'] };
  const words = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  const reply = words(raw['reply'], 4_000);
  const list = raw['shots'] ?? null;
  const problems: string[] = [];
  if (ask.task === 'chat' && reply === '') problems.push('"reply" must say something to the person');
  if (list === null ? ask.task === 'brief' : !Array.isArray(list) || list.length === 0 || list.length > MAX_DIRECTED_SHOTS) {
    return { problems: [...problems, `"shots" must be a list of 1 to ${MAX_DIRECTED_SHOTS} shots${ask.task === 'chat' ? ', or null' : ''}`] };
  }
  const known = new Set<unknown>(ask.task === 'chat' ? ask.shots.map((s) => s.id) : []);
  const shots = (list as unknown[] | null)?.map((s, k) => {
    const f = (name: string): unknown => (isObj(s) ? s[name] : undefined);
    const id = ask.task === 'brief' ? null : (f('id') ?? null);
    const isNew = id === null;
    const seconds = f('seconds');
    const long = typeof seconds === 'number' ? seconds : NaN;
    if (!isNew && !known.delete(id)) problems.push(`entry ${k}: the id ${JSON.stringify(id)} is used twice or is not on the list; a new shot has id null`);
    if (!(isNew ? long >= 1 && long <= 12 : long >= 0.5 && long <= 60)) problems.push(`entry ${k}: seconds must be from ${isNew ? '1 to 12' : '0.5 to 60'}`);
    // A shot that stays and came back without words keeps its own: an empty field is never a request to erase them.
    const old = isNew ? undefined : ask.shots.find((x) => x.id === id);
    const what = words(f('text'), 2_000) || (old?.text ?? '');
    const camera = words(f('camera'), 2_000) || (old?.camera ?? '');
    if (isNew && (what === '' || camera === '')) problems.push(`entry ${k}: a new shot needs text and camera`);
    return { id: id as string | number | null, seconds: isNew ? Math.round(long * 2) / 2 : long, text: what, camera };
  });
  if (problems.length > 0) return { problems };
  return { made: { reply, about: words(raw['about'], 4_000) || ask.about, story: words(raw['story'], 8_000) || ask.story, shots: shots ?? null } };
}

/** The story as shots, or the next answer in the talk about them. */
export async function directTimeline(provider: Provider, ask: DirectorAsk, pictures: readonly NotedPicture[], signal?: AbortSignal): Promise<Directed & { readonly attempts: readonly WriteAttempt[] }> {
  const r = await asking<Directed>(
    provider,
    asked(
      [
        `STORY: ${ask.story.trim() || '(not written yet)'}`,
        `ABOUT: ${ask.about.trim() || '(not written yet)'}`,
        ...(ask.task === 'brief' && ask.shots.length > 0 ? ['THE FILM ALREADY STARTS WITH THESE SHOTS. They stay; yours come after them, so do not repeat them:'] : []),
        ...(ask.task === 'chat' && ask.shots.length === 0 ? ['THE LIST HAS NO SHOTS YET.'] : []),
        ...ask.shots.map((s) => `SHOT id ${JSON.stringify(s.id)}, ${Number(s.seconds.toFixed(2))} s: ${s.text.trim() || '(no words)'}${s.camera.trim() !== '' ? ` -- camera: ${s.camera.trim()}` : ''}`),
        ...ask.chat.map((m) => `${m.role === 'user' ? 'PERSON' : 'YOU'}: ${m.text}`),
        ask.task === 'brief' ? 'Turn the STORY into shots, every one with id null.' : "Answer the person's last message.",
      ],
      pictures,
      'They show what the film is about; use what you see in them.',
    ),
    DIRECT_SYSTEM,
    (text) => directedFrom(text, ask),
    'shot list',
    signal,
  );
  return { ...r.made, attempts: r.attempts };
}

async function main(argv: readonly string[]): Promise<number> {
  const [timelinePath, filmPath] = argv;
  if (timelinePath === undefined || filmPath === undefined) {
    console.error('usage: SENKA_REAL_CLI=1 node --experimental-strip-types src/blocking-write.ts <timeline.json> <film.json>');
    return 2;
  }
  // Loaded here, not at the top: the check and the tests need no provider.
  const { KNOWN_PROVIDERS, createProvider, modelFor } = await import('./providers.ts');
  const gpt = KNOWN_PROVIDERS.find((p) => p.id === 'gpt');
  const model = gpt === undefined ? null : modelFor(gpt, 'frontier');
  if (gpt === undefined || model === null) {
    console.error('BLOCKING WRITE FAILED: the GPT provider has no frontier model');
    return 1;
  }
  const pinned = createProvider(gpt).at?.({ model, effort: 'high' });
  if (pinned === undefined) {
    console.error('BLOCKING WRITE FAILED: the GPT provider cannot be pinned to a model');
    return 1;
  }
  try {
    const timeline = JSON.parse(await readFile(timelinePath, 'utf8')) as Timeline; // writeFilm refuses what is not a timeline
    const w = await writeFilm(pinned, timeline);
    await writeFile(filmPath, JSON.stringify(w.film, null, 2));
    console.log(JSON.stringify({ film: filmPath, model, attempts: w.attempts }, null, 2));
    return 0;
  } catch (e) {
    if (e instanceof WriteFailed) console.log(JSON.stringify({ model, attempts: e.attempts }, null, 2));
    console.error(`BLOCKING WRITE FAILED: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (process.argv[1] !== undefined && resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()) {
  process.exit(await main(process.argv.slice(2)));
}
