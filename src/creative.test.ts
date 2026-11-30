import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CREATIVE_ON, drovesScene, isPerson, parseCreativeCommand, parseReviewCommand, proposalNote, proposedBefore } from './creative.ts';
import { reviewPlan } from './session-state.ts';
import { Store, type Record_ } from './state.ts';

const at = '2026-11-19T12:00:00.000Z';
const bash = (command: string): Record_ => ({ t: 'tool', at, provider: 'claude', name: 'bash', input: { command } }) as Record_;

test('the commands: /creative on|off with an optional message, /review with an optional message', () => {
  assert.deepEqual(parseCreativeCommand('/creative on'), { on: true, rest: '' });
  assert.deepEqual(parseCreativeCommand('/Creative OFF then render frame 10'), { on: false, rest: 'then render frame 10' });
  assert.equal(parseCreativeCommand('please /creative on'), null, 'only at the start of the message');
  assert.equal(parseCreativeCommand('/creativeon'), null);
  assert.deepEqual(parseReviewCommand('/review'), { rest: '' });
  assert.deepEqual(parseReviewCommand('/review check the car lines'), { rest: 'check the car lines' });
  assert.equal(parseReviewCommand('/reviewer'), null);
});

test('only a person switches it: the supervisor, auto-commit and nobody do not', () => {
  assert.equal(isPerson('owner'), true);
  assert.equal(isPerson('elmer.ona'), true);
  assert.equal(isPerson('supervisor'), false);
  assert.equal(isPerson('auto-commit'), false);
  assert.equal(isPerson(undefined), false);
});

test('Cinema 4D / Blender work is recognised from the calls; ordinary code work is not', () => {
  assert.equal(drovesScene([bash('python .scratch/c4d/build8.py')]), true);
  assert.equal(drovesScene([bash('"C:/Program Files/Maxon Cinema 4D 2025/c4dpy.exe" check.py')]), true);
  assert.equal(drovesScene([bash('blender -b scene.blend -P render.py')]), true);
  assert.equal(drovesScene([{ t: 'tool', at, provider: 'claude', name: 'mcp__blender__get_scene_info', input: {} } as Record_]), true);
  assert.equal(drovesScene([bash('npm test'), bash('git status --short')]), false);
});

test('the proposal carries the one-click button and is made once per session', () => {
  const note = proposalNote(true);
  assert.match(note, /<!-- senka:action \{"label":"Uključi kreativni rad","send":"\/creative on"\} -->/);
  assert.match(proposalNote(false), /"send":"\/creative on"/);
  const before: Record_[] = [{ t: 'outcome', at, provider: 'claude', status: 'done', report: `work${note}` } as Record_];
  assert.equal(proposedBefore(before), true);
  assert.equal(proposedBefore([{ t: 'outcome', at, provider: 'claude', status: 'done', report: 'work' } as Record_]), false);
  assert.equal(CREATIVE_ON, '/creative on');
});

test('the switch is off by default, and an unanswered proposal is not an "on"', async () => {
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-creative-')));
  const id = await store.create('c4d', 'C:/scenes', []);
  assert.equal((await store.load(id))?.creative, false, 'off by default');
  // Senka's proposal is an outcome with a button; nobody clicked it.
  await store.append(id, { t: 'outcome', at: new Date().toISOString(), provider: 'claude', status: 'done', report: `done${proposalNote(false)}` });
  assert.equal((await store.load(id))?.creative, false, 'a proposal alone switches nothing');
  // The click: the person's `/creative on` becomes this mode record.
  await store.append(id, { t: 'mode', at: new Date().toISOString(), creative: true });
  assert.equal((await store.load(id))?.creative, true);
  // A record about another switch does not touch it.
  await store.append(id, { t: 'mode', at: new Date().toISOString(), autoMerge: false });
  assert.equal((await store.load(id))?.creative, true);
  await store.append(id, { t: 'mode', at: new Date().toISOString(), creative: false, by: 'senka' });
  assert.equal((await store.load(id))?.creative, false, 'turned off (a folder that holds code)');
});

const base = { status: 'done', asked: false, callsMayHaveWritten: true, inFix: false, foreignFiles: 0, report: 'done' } as const;

test('review: creative and not asked -> none; asked -> it runs even with no file changed; code work unchanged', () => {
  // What the daemon passes in a creative session: supervised only on request.
  assert.equal(reviewPlan({ ...base, supervised: false, ownFiles: 3 }), null, 'creative, not asked: no review');
  assert.equal(reviewPlan({ ...base, supervised: true, requested: true, ownFiles: 0 }), 'review', 'asked: the reviewer runs');
  assert.equal(reviewPlan({ ...base, supervised: true, requested: true, ownFiles: null }), 'review', 'asked, folder unmeasured: still runs');
  // The code path, as before.
  assert.equal(reviewPlan({ ...base, supervised: true, ownFiles: 3 }), 'review');
  assert.equal(reviewPlan({ ...base, supervised: true, ownFiles: 0 }), null);
  assert.equal(reviewPlan({ ...base, supervised: true, requested: true, ownFiles: 3, asked: true }), null, 'a question to the owner is not reviewed');
});

test('creative proof: a saved scene read back from disk AND a render opened with view_media, both from this task', async () => {
  const { creativeProof } = await import('./creative.ts');
  const { canonicalPath } = await import('./worktree.ts');
  const { writeFile, utimes } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'senka-creative-proof-'));
  const since = Date.now() - 1000;
  const scene = join(dir, 'SCOTTISH BLOCKING.c4d');
  const render = join(dir, 'still_1900.png');
  await writeFile(scene, Buffer.from('C4D6scene-bytes'));
  await writeFile(render, Buffer.from('png'));
  const viewed = new Set([canonicalPath(render)]);

  const ok = await creativeProof({ scene, render }, viewed, since, dir);
  assert.equal(ok.kind, 'pass', JSON.stringify(ok));
  assert.match(ok.kind === 'pass' ? ok.output : '', /read back from disk 15 bytes, sha256 [0-9a-f]{16}/);

  // "Saved" without a scene on disk, or no scene named at all: refused.
  assert.equal((await creativeProof({ render }, viewed, since, dir)).kind, 'fail');
  assert.equal((await creativeProof({ scene: join(dir, 'missing.c4d'), render }, viewed, since, dir)).kind, 'fail');
  // A render made but never opened: refused.
  const notLooked = await creativeProof({ scene, render }, new Set<string>(), since, dir);
  assert.equal(notLooked.kind, 'fail');
  assert.match(notLooked.kind === 'fail' ? notLooked.output : '', /not opened with view_media/);
  // A scene from before the task (the change never saved): refused.
  const old = new Date(Date.now() - 3_600_000);
  await utimes(scene, old, old);
  const stale = await creativeProof({ scene, render }, viewed, since, dir);
  assert.equal(stale.kind, 'fail');
  assert.match(stale.kind === 'fail' ? stale.output : '', /before this task began/);
});
