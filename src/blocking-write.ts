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
import { fileURLToPath } from 'node:url';
import { filmProblems, type BlockingFilm } from './blocking-film.ts';
import type { Usage } from './cost.ts';
import type { Message, Provider } from './providers.ts';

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
- A shot draws only the objects it lists. List what the shot shows and nothing else.

HOW TO BLOCK (binding)
- Every person and every prop that matters is one object with its own id and its own clearly different, saturated colour ("#rrggbb"). A standing person is a box about 0.5 x 0.35 x 1.8 m; make props their real size.
- An object keeps its id, shape and colour through the whole film. Where it stands at the end of one shot is where it stands at the start of the next, unless the timeline says the story jumped.
- Every object a shot lists must be seen in that shot, and its main subject must be in the picture in the first, the middle and the last frame.
- The camera stays above the ground (z above 0.2) and never looks straight up or straight down.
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
  return problems.length > 0 ? { problems } : { film: film as unknown as BlockingFilm };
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

/** `provider` is already pinned to the model that writes (the router's pick; Astra 6.3 by the owner's decision). */
export async function writeFilm(provider: Provider, timeline: Timeline, signal?: AbortSignal): Promise<Written> {
  const bad = timelineProblems(timeline);
  if (bad.length > 0) throw new WriteFailed(`the timeline cannot be written as a film:\n${bad.join('\n')}`, []);
  const messages: Message[] = [{ role: 'user', content: timelineBrief(timeline) }];
  const attempts: WriteAttempt[] = [];
  for (let k = 1; k <= WRITE_ATTEMPTS; k++) {
    const t0 = Date.now();
    const turn = await provider.send(messages, [], WRITE_SYSTEM, signal);
    const made = filmFromAnswer(turn.text, timeline);
    const problems = 'film' in made ? [] : made.problems;
    attempts.push({ ms: Date.now() - t0, ...(turn.model !== undefined ? { model: turn.model } : {}), ...(turn.usage !== undefined ? { usage: turn.usage } : {}), problems });
    if ('film' in made) return { film: made.film, attempts };
    messages.push(
      { role: 'assistant', content: turn.text },
      { role: 'user', content: `Your description was refused (attempt ${k} of ${WRITE_ATTEMPTS}):\n${problems.map((p) => `- ${p}`).join('\n')}\n\nAnswer again with the complete corrected JSON object and nothing else.` },
    );
  }
  throw new WriteFailed(`no usable film description in ${WRITE_ATTEMPTS} attempts; the last one:\n${(attempts.at(-1)?.problems ?? []).join('\n')}`, attempts);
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
