/**
 * `director_blocking`: the Director's blocking from any session, not only from
 * Stvorio's page. Measured 2026-12-30 (to-do 984): a session asked for
 * "blocking with the Director" found no tool and no skill, and built eight
 * videos of single boxes with the old Blender skill.
 *
 * The same steps as the page's jobs (blocking-jobs.ts): the shot list from the
 * story, the film description, the video. Two calls, because the shots are
 * confirmed before the blocking (owner, 2026-12-20): without `shots` it
 * answers with the list and draws nothing; with `shots` it writes the film and
 * renders it into the session's downloads folder.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cardLacks, readCard } from './blocking-craft.ts';
import { renderFilm } from './blocking-render.ts';
import { directTimeline, planTimeline, timelineProblems, writeFilm, WriteFailed, type PlanShot, type WriteAttempt } from './blocking-write.ts';
import type { HostTools } from './copilot-tools.ts';
import type { Provider } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

export const DIRECTOR_BLOCKING_TOOL: ToolDefinition = {
  name: 'director_blocking',
  description:
    'The Director: make a BLOCKING video (previz, animatic: a motion reference for a video model, in which figures and a set ' +
    'built of plain shapes play the action while the camera moves as in the film) from a description of what happens. Use it ' +
    'whenever the person asks for blocking, bloking, previz or "the Director" (direktor) -- never build one by hand in Blender ' +
    'or with a script. Two calls. First with `story` (and `about`, `look`): it answers with the shot list -- seconds and a ' +
    'camera card per shot -- and draws nothing. Show the list or correct it, then call again with `shots` (and the same ' +
    '`about`, `look`, `name`): the film is written and rendered, and the video is saved in this session\'s downloads folder. ' +
    'Look at it with view_media; it goes to a video generator as the reference video (run_in_copilot local_files). Each call ' +
    'takes minutes.',
  parameters: {
    type: 'object',
    properties: {
      story: { type: 'string', description: 'What happens, in plain words, in any language. Needed for the first call.' },
      about: { type: 'string', description: 'Who and what the film is about: the cast, the props, the place.' },
      look: { type: 'string', description: 'The light and look of the finished film, for the video model; the blocking does not draw it.' },
      name: { type: 'string', description: 'A short name of the film; names its folder. A name used again replaces that film.' },
      shots: {
        type: 'array',
        description: 'The confirmed shot list, in order, as the first call returned it or corrected. Its presence starts the render.',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'What happens in the shot: who is where, what moves.' },
            seconds: { type: 'number', description: 'From 1 to 12, in steps of 0.5. Left out: the Director decides.' },
            camera: { type: 'string', description: 'What the card cannot say: from which side, toward what, how fast.' },
            card: { type: 'object', description: 'size, angle, lens, move, composition, light -- as the first call returned them.' },
          },
          required: ['text'],
        },
      },
    },
  },
};

export interface DirectorDeps {
  /** The model that writes, pinned; null when none is available now. */
  writer(): Provider | null;
  /** Where the blocking player page is served. */
  readonly playerUrl: string;
  /** The session's downloads folder. */
  outDir(): Promise<string>;
  readonly blockedPorts?: () => readonly number[];
  /** Tests only. */
  readonly render?: typeof renderFilm;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const cost = (a: readonly WriteAttempt[]): string => `${a.length} attempt(s), ${Math.round(a.reduce((n, x) => n + x.ms, 0) / 1000)} s`;
/** Why each refused attempt was refused, for the session that waited for it. */
const refused = (a: readonly WriteAttempt[]): { attempt: number; seconds: number; why: readonly string[] }[] =>
  a.flatMap((x, k) => (x.problems.length > 0 ? [{ attempt: k + 1, seconds: Math.round(x.ms / 1000), why: x.problems }] : []));
const folder = (name: string): string => name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'film';

// One render at a time on this computer: each drives a browser of its own.
// shortcut: not shared with the page's jobs (blocking-jobs.ts), so one of each can overlap; give both one queue if that is ever measured to hurt.
let rendering: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const next = rendering.then(work, work);
  rendering = next.catch(() => {});
  return next;
}

export async function directorBlocking(input: Readonly<Record<string, unknown>>, deps: DirectorDeps, signal?: AbortSignal): Promise<{ ok: boolean; text: string }> {
  const writer = deps.writer();
  if (writer === null) return { ok: false, text: 'no model that writes a blocking film is available now' };
  const about = str(input['about']);
  const look = str(input['look']);
  const story = str(input['story']);
  const given: unknown = input['shots'];

  if (!Array.isArray(given) || given.length === 0) {
    if (story === '') return { ok: false, text: 'say what happens in `story`, or give the confirmed `shots`' };
    const d = await directTimeline(writer, { task: 'brief', about, look, story, shots: [], chat: [] }, [], signal);
    if (d.shots === null || d.shots.length === 0) return { ok: false, text: `the Director made no shots: ${d.reply}` };
    const shots = d.shots.map((s, k) => ({ ...s, id: k + 1 }));
    return {
      ok: true,
      text: JSON.stringify({
        step: 'shots',
        drawn: false,
        next: 'Nothing is drawn yet. Show the person these shots, or correct them yourself when they asked for the whole blocking at once, then call director_blocking again with `shots`, `about`, `look` and `name`.',
        reply: d.reply,
        about: d.about,
        look: d.look,
        seconds: shots.reduce((n, s) => n + s.seconds, 0),
        shots,
        writing: cost(d.attempts),
      }, null, 1),
    };
  }

  const want = given.map((s, k) => ({
    id: k + 1,
    text: str(isObj(s) ? s['text'] : s),
    camera: str(isObj(s) ? s['camera'] : ''),
    card: readCard(isObj(s) ? s['card'] : undefined).card,
    seconds: isObj(s) && typeof s['seconds'] === 'number' ? s['seconds'] : null,
  }));
  // A shot without its length or its whole card is planned first, as the page's "Make shots" does; what was given stays.
  let shots: readonly PlanShot[];
  let planning: readonly WriteAttempt[] = [];
  if (want.every((s) => s.seconds !== null && cardLacks(s.card).length === 0)) {
    shots = want.map((s) => ({ ...s, seconds: s.seconds ?? 0 }));
  } else {
    const p = await planTimeline(writer, about, want.map((s) => ({ id: s.id, text: s.text, camera: s.camera, card: s.card })), [], signal);
    planning = p.attempts;
    shots = p.shots.map((s, k) => ({ ...s, seconds: want[k]?.seconds ?? s.seconds }));
  }
  const name = str(input['name']) || 'film';
  const timeline = { name, ...(about !== '' ? { about } : {}), shots };
  const bad = timelineProblems(timeline);
  if (bad.length > 0) return { ok: false, text: `these shots cannot be written as a film:\n${bad.join('\n')}` };

  let written;
  try {
    written = await writeFilm(writer, timeline, signal);
  } catch (e) {
    if (e instanceof WriteFailed) return { ok: false, text: `the film description was refused (${cost(e.attempts)}): ${e.message}
every refusal: ${JSON.stringify(refused(e.attempts))}` };
    throw e;
  }
  const dir = join(await deps.outDir(), `blocking-${folder(name)}`);
  await mkdir(dir, { recursive: true });
  // Kept beside the video: the shots it was made from, and the description the player drew.
  await writeFile(join(dir, 'shots.json'), JSON.stringify({ name, about, look, story, shots }, null, 1), 'utf8');
  await writeFile(join(dir, 'description.json'), JSON.stringify(written.film), 'utf8');
  const r = await inTurn(() =>
    (deps.render ?? renderFilm)(written.film, { playerUrl: deps.playerUrl, outDir: dir, ...(signal !== undefined ? { signal } : {}), ...(deps.blockedPorts !== undefined ? { blockedPorts: deps.blockedPorts } : {}) }),
  );
  return {
    ok: true,
    text: JSON.stringify({
      step: 'film',
      video: r.film,
      folder: dir,
      seconds: r.seconds,
      shots: shots.map((s) => ({ id: s.id, seconds: s.seconds, text: s.text })),
      parts: r.parts.map((p) => p.file),
      worst_offset: r.worst_offset,
      writing: cost([...planning, ...written.attempts]),
      refused: { shots: refused(planning), film: refused(written.attempts) },
      render_seconds: Math.round(r.ms / 1000),
      next: 'Open the video with view_media and compare it with the shots. To change a shot, call again with the corrected `shots` and the same `name`.',
    }, null, 1),
  };
}

/** The tool as the loop's host tool, for one session. */
export function directorHostTools(deps: DirectorDeps): HostTools {
  return {
    defs: [DIRECTOR_BLOCKING_TOOL],
    call: (_name, input, _ctx, signal) => directorBlocking(input, deps, signal),
  };
}
