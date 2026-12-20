/**
 * writeFilm (blocking-write.ts) with a stand-in model: a refused description
 * goes back with its reasons, the timeline's shots and lengths are the owner's,
 * and three refusals are an error -- never a film.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filmProblems } from './blocking-film.ts';
import { filmFromAnswer, timelineBrief, timelineProblems, writeFilm, WriteFailed, WRITE_ATTEMPTS, type Timeline } from './blocking-write.ts';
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
