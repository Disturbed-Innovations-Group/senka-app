/** `director_blocking` with a stand-in model and renderer: shots first, the film only on confirmed shots. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANGLES, LENSES, MOVES, SHOT_SIZES, cardProblems, type ShotCard } from './blocking-craft.ts';
import { shotSeen, type BlockingFilm } from './blocking-film.ts';
import type { RenderResult } from './blocking-render.ts';
import { DIRECTOR_BLOCKING_TOOL, directorBlocking, directorHostTools, type DirectorDeps } from './blocking-tool.ts';
import { joinHostTools } from './copilot-tools.ts';
import type { PolicyContext } from './policy.ts';
import type { Provider } from './providers.ts';
import { PROBE_FILM } from './test-fixtures/blocking-probe-film.ts';

/** A card the probe film's shot really shows, so the writer's check by numbers passes. */
function fitting(k: number): ShotCard {
  const shot = PROBE_FILM.shots[k];
  assert.ok(shot);
  const seen = shotSeen(PROBE_FILM, shot);
  for (const size of SHOT_SIZES) for (const angle of ANGLES) for (const lens of LENSES) for (const move of MOVES) {
    const card = { size: size.id, angle: angle.id, lens: lens.id, move: move.id, composition: '', light: '' };
    if (cardProblems(shot.id, card, seen).length === 0) return card;
  }
  throw new Error(`no card fits probe shot ${k}`);
}
const SHOTS = PROBE_FILM.shots.map((s, k) => ({ id: s.id, seconds: s.seconds, text: s.name ?? 'a shot', camera: '', card: fitting(k) }));
const FILM = JSON.stringify({ objects: PROBE_FILM.objects, shots: PROBE_FILM.shots });

function setup(dir: string, answers: string[]) {
  const asked: string[] = [];
  const rendered: BlockingFilm[] = [];
  const writer: Provider = {
    id: 'stand-in',
    capabilities: [],
    send: async (_messages, _tools, system) => {
      asked.push(String(system).slice(0, 40));
      return { text: answers.shift() ?? '', toolCalls: [], stop: 'end' };
    },
  };
  const deps: DirectorDeps = {
    writer: () => writer,
    playerUrl: 'https://app.example/blocking-player.html',
    outDir: async () => dir,
    render: async (film, o) => {
      rendered.push(film);
      return { film: join(o.outDir, 'film.mp4'), frames: 240, seconds: 10, fps: 24, parts: [], seams: [], worst_offset: 0, ms: 1200 } satisfies RenderResult;
    },
  };
  return { deps, asked, rendered };
}

test('a story alone answers with the shot list and draws nothing', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-director-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const s = setup(dir, [JSON.stringify({ reply: 'Three shots.', story: 'A hero walks.', about: 'a hero', look: 'dusk', shots: SHOTS.map((x) => ({ ...x, id: null })) })]);
  const r = await directorBlocking({ story: 'A hero walks.' }, s.deps);
  assert.equal(r.ok, true, r.text);
  const out = JSON.parse(r.text) as { step: string; drawn: boolean; seconds: number; shots: { id: number; seconds: number }[] };
  assert.equal(out.step, 'shots');
  assert.equal(out.drawn, false);
  assert.deepEqual(out.shots.map((x) => x.id), [1, 2, 3]);
  assert.equal(out.seconds, 10);
  assert.equal(s.rendered.length, 0, 'the shots are confirmed before the blocking');
});

test('confirmed shots are written as a film and rendered into the session folder', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-director-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const s = setup(dir, [FILM]);
  const r = await directorBlocking({ name: 'Agent u smokingu', about: 'a hero', look: 'dusk', shots: SHOTS }, s.deps);
  assert.equal(r.ok, true, r.text);
  const out = JSON.parse(r.text) as { step: string; video: string; folder: string };
  assert.equal(out.step, 'film');
  assert.equal(out.folder, join(dir, 'blocking-agent-u-smokingu'));
  assert.equal(out.video, join(out.folder, 'film.mp4'));
  assert.equal(s.asked.length, 1, 'shots with their lengths and cards are not planned again');
  assert.deepEqual(s.rendered[0]?.shots, PROBE_FILM.shots);
  const kept = JSON.parse(await readFile(join(out.folder, 'shots.json'), 'utf8')) as { look: string; shots: unknown[] };
  assert.equal(kept.look, 'dusk');
  assert.equal(kept.shots.length, 3);
  assert.deepEqual((JSON.parse(await readFile(join(out.folder, 'description.json'), 'utf8')) as BlockingFilm).objects, PROBE_FILM.objects);
});

test('every refused attempt is told with its reason, also when a later one passed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-director-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const r = await directorBlocking({ shots: SHOTS }, setup(dir, ['not json', FILM]).deps);
  assert.equal(r.ok, true, r.text);
  const out = JSON.parse(r.text) as { refused: { shots: unknown[]; film: { attempt: number; why: string[] }[] } };
  assert.deepEqual(out.refused.shots, []);
  assert.deepEqual(out.refused.film.map((x) => x.attempt), [1]);
  assert.ok((out.refused.film[0]?.why[0] ?? '') !== '');
});

test('a shot given only as words is planned first, and a length the person gave stays', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-director-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const planned = JSON.stringify({ shots: SHOTS.map((x) => ({ ...x, seconds: 5 })) });
  const s = setup(dir, [planned, FILM]);
  const r = await directorBlocking({ shots: SHOTS.map((x) => ({ text: x.text, seconds: x.seconds })) }, s.deps);
  assert.equal(r.ok, true, r.text);
  assert.equal(s.asked.length, 2);
  assert.deepEqual(s.rendered[0]?.shots.map((x) => x.seconds), PROBE_FILM.shots.map((x) => x.seconds));
});

test('nothing is drawn without a writer, without a story, or from a refused description', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-director-tool-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const none = setup(dir, []);
  assert.match((await directorBlocking({ story: 'x' }, { ...none.deps, writer: () => null })).text, /no model/);
  assert.match((await directorBlocking({}, none.deps)).text, /story/);
  const bad = setup(dir, ['not json', 'not json', 'not json']);
  const r = await directorBlocking({ shots: SHOTS }, bad.deps);
  assert.equal(r.ok, false);
  assert.match(r.text, /refused/);
  for (const k of [1, 2, 3]) assert.match(r.text, new RegExp(`"attempt":${k}`));
  assert.equal(bad.rendered.length, 0);
});

test('the Director\'s tool sits beside another host\'s tools and answers under its own name', async () => {
  const other = { defs: [{ name: 'main_card', description: '', parameters: {} }], call: async () => ({ ok: true, text: 'card' }) };
  const director = directorHostTools({ writer: () => null, playerUrl: 'https://app.example/p', outDir: async () => '.' });
  const both = joinHostTools([other, undefined, director]);
  assert.ok(both);
  assert.deepEqual(both.defs.map((d) => d.name), ['main_card', DIRECTOR_BLOCKING_TOOL.name]);
  const ctx = {} as PolicyContext;
  assert.deepEqual(await both.call('main_card', {}, ctx), { ok: true, text: 'card' });
  assert.match((await both.call('director_blocking', { story: 'x' }, ctx)).text, /no model/);
  assert.equal(joinHostTools([undefined]), undefined);
  assert.equal(joinHostTools([director]), director);
});
