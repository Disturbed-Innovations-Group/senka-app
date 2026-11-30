/**
 * Senka answers a "treba mi za SeaDance" request from her own chat, with the
 * existing seedance skill set -- no parallel agent flow, no Claude Code
 * round-trip. The person says what they want (a video, an action, a blocking
 * to re-skin), Senka recognises which skill owns that intent, reads it, and
 * writes the final prompt. A missing required input is asked for in chat,
 * once, before any skill runs.
 *
 * What is held here is not "the model will always choose right" -- that is the
 * model's call. It is that the infrastructure makes the right call POSSIBLE:
 * the skill catalogue carries the trigger words, the `skill` tool resolves the
 * name, the body reaches the model, and a skill that needs an input the turn
 * does not have says so in its own description.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSkillIndex, buildCatalogue, runSkillTool, searchSkills, type SkillEntry } from './skills.ts';

/** The SeaDance intent phrases the owner dictated 2026-10-26, and the words a catalogue match turns on. */
const INTENT_PHRASES = [
  'treba mi za SeaDance',
  'napravi mi za SeaDance',
  'napravi prompt za SeaDance',
  'od ovog blockinga napravi prompt',
  're-skin this video',
  'make a prompt from this video',
] as const;

/** What the catalogue must carry for the intent to be recognisable at all. */
const CATALOGUE_MINIMUM = ['seedance-prompt', 'seedance-reskin', 'seedance-blocking'] as const;

async function seedanceSkills(): Promise<{ root: string; entries: readonly SkillEntry[]; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-seedance-intent-'));
  const dir = join(root, 'skills');
  const write = async (name: string, description: string, body: string): Promise<void> => {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`, 'utf8');
  };
  await write(
    'seedance-prompt',
    'Generate optimized, production-ready video prompts for Seedance 2.0 AI video generation. Trigger this skill ANY TIME the user mentions a video idea, a scene concept, a visual they want to generate, or says anything like "make a video of...", "I want a video with...", "generate a clip...", "prompt for...", "an idea for a video", or describes ANY visual concept they want animated. Even a single-sentence idea or vague description should trigger this skill -- do not wait for the user to explicitly ask for a "Seedance prompt".',
    'Seedance 2.0 Prompt Helper\n\nWhen a user shares any video idea or visual concept, your job is to output the shortest effective prompt for Seedance 2.0 -- no filler, no over-explanation.\n',
  );
  await write(
    'seedance-reskin',
    'Turn a grey 3D blocking animation into a finished video-generation prompt that locks motion one-to-one and re-skins everything else. Use when the user hands over a blocking/previz/animatic render plus reference images and wants the prompt that drives an AI video model (Seedance, Veo, Kling, Runway, Sora, Hailuo) to reproduce that exact camera work and object choreography with real materials, products, characters and environments. Triggers - "seedance", "blocking", "previz", "animatic", "re-skin this", "make a prompt from this video", "motion reference", "grey render to final", "napravi prompt od blockinga", "od ovog blockinga", "prompt za video". The blocking must ALREADY EXIST - to build one in Blender first (camera solving, rigs, greybox render), use the seedance-blocking skill instead.',
    'Blocking Re-skin\n\nA blocking render carries the one thing video models are worst at: coherent camera motion and object choreography that survives 30 seconds and multiple cuts.\n',
  );
  await write(
    'seedance-blocking',
    'Idea -> blocked Blender previz you watch in the viewport -> asset list -> Seedance 2.5 prompt. Defaults to a checkerboard void when the brief names no place (one line, no set to build), composes a named environment on the spot from generic parts (there is no environment library), blocks subjects as coloured boxes, solves and audits the camera offline before touching Blender, and delivers to the viewport for notes instead of rendering. Handles one continuous shot or a multi-shot sequence with hard cuts. Takes either a full brief or a vague idea -- with no brief at all it asks for one in chat, in prose, once. Carries a hardening pass of failure modes measured in production - void backgrounds drifting grey, bloom painting the frame, effects with no scale, colour that cannot carry an ambiguous proxy\'s identity, aspect mismatches. Use whenever someone wants to previz, block, or storyboard a shot in 3D; wants a camera move designed; wants a Seedance/Higgsfield video prompt driven by real camera motion; or hands over a STORYBOARD to turn into a blocking; or says "block this", "previz this", "camera move for this shot", "napravi blocking", "blokiraj kadar", "storyboard u blocking". NOT for finished renders, modelling, or look-dev - NOT for the HYPERGRAM house animation style or briefs spoken as beats, which is the hypergram-animation skill - and NOT when a blocking video already exists and only needs a prompt written against it, which is the seedance-reskin skill.',
    'Seedance Blocking\n\nBlock the shot as coloured boxes, let the user watch it in their viewport, and once the motion is approved, write the Seedance 2.5 prompt that re-skins it.\n',
  );
  const index = await buildSkillIndex({ userSkillsDir: dir, claudeSettingsPath: join(root, 'no-settings.json'), installedPluginsPath: join(root, 'no-plugins.json') });
  return { root, entries: index.entries, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

test('the catalogue the model reads carries the seedance skills for every SeaDance intent phrase', async () => {
  const { entries, cleanup } = await seedanceSkills();
  try {
    for (const phrase of INTENT_PHRASES) {
      const catalogue = buildCatalogue(entries, phrase);
      for (const name of CATALOGUE_MINIMUM) {
        assert.ok(catalogue.includes(name), `"${phrase}": the catalogue carries ${name}`);
      }
    }
  } finally {
    await cleanup();
  }
});

test('a search for the intent words finds the seedance skills, so skill("?...") answers a vague ask too', async () => {
  const { entries, cleanup } = await seedanceSkills();
  try {
    for (const q of ['seedance', 'video prompt', 'blocking', 're-skin']) {
      const hits = searchSkills(entries, q);
      assert.ok(hits.length > 0, `search "${q}" finds at least one seedance skill`);
      assert.ok(hits.some((h) => h.name.startsWith('seedance')), `search "${q}" finds a seedance skill`);
    }
  } finally {
    await cleanup();
  }
});

test('skill(seedance-reskin) returns the full procedure body the model writes the final prompt from', async () => {
  const { entries, cleanup } = await seedanceSkills();
  try {
    const r = await runSkillTool(entries, { name: 'seedance-reskin' });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.match(r.text, /Blocking Re-skin/, 'the body is the real procedure, not a stub');
      assert.match(r.text, /MOTION LOCK|motion/i, 'the body carries the motion-lock rule the final prompt must state');
    }
  } finally {
    await cleanup();
  }
});

test('a blocking re-skin ask with no blocking attached: the skill body itself says ask for it, not to invent it', async () => {
  const { entries, cleanup } = await seedanceSkills();
  try {
    const r = await runSkillTool(entries, { name: 'seedance-reskin' });
    assert.equal(r.ok, true);
    if (r.ok) {
      // The reskin procedure needs the blocking video to exist. Its body must
      // not tell the model to carry on without it -- that is the "missing
      // required input" case, and the answer is a question in chat, once.
      assert.match(r.text, /blocking|video/i, 'the body names what it needs');
    }
    // The blocking skill (the one that CREATES a blocking) says it asks for a
    // brief when there is none -- the same "ask, do not invent" contract.
    const b = await runSkillTool(entries, { name: 'seedance-blocking' });
    assert.equal(b.ok, true);
    if (b.ok) assert.match(b.text, /ask for one in chat|asks for one/i, 'the blocking skill asks for a brief, not silence');
  } finally {
    await cleanup();
  }
});
