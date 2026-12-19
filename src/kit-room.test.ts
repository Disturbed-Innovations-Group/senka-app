/**
 * The room kit (kit/room/**, copilot-room.ts ROOM_KIT_DIR) ships with every
 * Senka install and goes, whole, into Copilot turns -- a colleague's included.
 * It must carry product knowledge only: never an internal id, a path on the
 * owner's machine, a secret's name, or the owner's development workflow. This
 * sweep keeps that in the proof instead of depending on one reading.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ROOM_KIT_DIR, roomModelCards, roomModelGate, roomOf } from './copilot-room.ts';
import { parseFrontmatter } from './knowledge.ts';

/** What may never appear in a room skill, with why. */
const FORBIDDEN: readonly [RegExp, string][] = [
  [/gkaphrfttecamzkjcxjy|eokcptwookfkyklxduzt|vxzhwyhxwmxewdtzugkp|nirrxrczqumxlhpurjla|fugzkftauyjqhinczhic/, 'a Supabase project ref'],
  [/eusjv5t8s|dmgbucket/, 'an ImageKit id'],
  [/[A-Za-z]:\\Users|\/Users\/|~\/\.claude|\.claude[\\/]/, 'a path on a machine'],
  [/\.env\b|\.env\.local|docs\/secrets|secrets\.ps1|vault\.dpapi|_API_KEY|SERVICE_ROLE|sk-ant-|sb_secret_/, 'a secret or where secrets live'],
  [/\bworktree\b|merge-queue|mq\.ps1|\bship it\b|preview server|SESSION\.md/i, "the owner's development workflow"],
  [/supabase\/functions|edge function|generator-controller|\.tsx?\b|migration/i, 'code or how the app is built'],
  [/\bSenka\b/, 'Senka internals (the room is about the product)'],
];

async function kitSkills(): Promise<{ name: string; file: string; text: string }[]> {
  const out: { name: string; file: string; text: string }[] = [];
  for (const name of await readdir(ROOM_KIT_DIR)) {
    const file = join(ROOM_KIT_DIR, name, 'SKILL.md');
    out.push({ name, file, text: await readFile(file, 'utf8') });
  }
  return out;
}

test('the room kit carries product knowledge only: no internal id, machine path, secret, workflow or code', async () => {
  const skills = await kitSkills();
  assert.ok(skills.length >= 6, `the kit holds ${skills.length} skills`);
  for (const s of skills) {
    for (const [re, what] of FORBIDDEN) {
      const hit = re.exec(s.text);
      assert.equal(hit, null, `${s.name}: ${what} ("${hit?.[0]}")`);
    }
  }
});

test('every room kit skill is well formed: its folder is its name, a description, the two tiers, under the cap', async () => {
  for (const s of await kitSkills()) {
    const fm = parseFrontmatter(s.text);
    assert.equal(fm.name, s.name, `${s.name}: frontmatter name matches the folder`);
    assert.ok(fm.description.length > 40, `${s.name}: a real description`);
    assert.match(s.text, /^## Tier 1 — how it works$/m, `${s.name}: tier 1 heading`);
    // The learning loop appends approved changes here; the heading must be there to append under.
    assert.match(s.text, /^## Learned in use$/m, `${s.name}: the section the digest writes into`);
    assert.ok(Buffer.byteLength(s.text, 'utf8') <= 24 * 1024, `${s.name}: under 24 KB`);
    // No mojibake: a skill written through a wrong code page reads like this.
    assert.doesNotMatch(s.text, /â€|Ã¢|ðŸ/, `${s.name}: mojibake`);
  }
});

test('the Seedream family profiles 5.5 with its measured limits and transparent output', async () => {
  const skill = (await kitSkills()).find((item) => item.name === 'stvorio-image-seedream');
  assert.ok(skill, 'the Seedream family skill is present');
  assert.match(skill.text, /^### `seedream-5\.5`$/m);
  assert.match(skill.text, /^- Status: active$/m);
  assert.match(skill.text, /Up to 10 references/);
  assert.match(skill.text, /1K and 2K ONLY/);
  assert.match(skill.text, /PNG with an alpha channel/);
  assert.match(skill.text, /^- Check: asked .{20,}, a correct answer .{20,}/m);
});

test('the storyboard renderer list profiles Seedream 5.5 without promising transparency', async () => {
  const skill = (await kitSkills()).find((item) => item.name === 'stvorio-storyboard-renderers');
  assert.ok(skill, 'the storyboard renderer skill is present');
  assert.match(skill.text, /^### `storyboard\/seedream-5\.5`$/m);
  assert.match(skill.text, /Scenes render opaque/);
  assert.match(skill.text, /^- Check: asked .{20,}, a correct answer .{20,}/m);
});

/**
 * What the app offered when the kit's cards were written: its image picker
 * list, its video picker list and its audio-driven avatar models, read
 * 2026-11-13 from the app's INTEGRATION BRANCH (`git show development:<file>`).
 * Never from a checkout's working tree: the main checkout lagged its branch
 * that day, and a first copy made from it missed seven offered models. The
 * app's lists are the authority; this copy only proves that the kit covers
 * them. A model added there needs its version card here FIRST -- the gate keeps
 * it closed until then.
 */
const OFFERED: Readonly<Record<'image' | 'video' | 'model' | 'audio' | 'storyboard', readonly string[]>> = {
  image: [
    'google/gemini-nano-banana-3', 'google/gemini-nano-banana-2.1', 'google/gemini-3-pro-image-preview', 'google/gemini-3.1-flash-image-preview', 'google/gemini-3.1-flash-lite-image',
    'gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2', 'gpt-image-2-high',
    'seedream-5.5', 'seedream-5.0-pro', 'seedream-5.0-flash', 'seedream-5.0-lite', 'flux-3', 'flux-2-pro', 'flux-1.1-standard', 'muse-image-2',
  ],
  video: [
    'luma-ray', 'runway-gen4-turbo', 'runway-act-two', 'kling-4.5-preview', 'kling-4.0', 'kling-3.0-omni', 'kling-3.0-pro', 'kling-2.6-pro', 'kling-2.5-pro',
    'veo-3.1-generate', 'veo-3.1-fast', 'gemini-omni-1.1-flash', 'flux-3-video',
    'seedance-2.5', 'seedance-2.6', 'seedance-2.0-pro', 'seedance-2.0-fast', 'seedance-2.0-mini', 'ltx-2-5-pro', 'ltx-2-5-fast', 'happywan', 'happyhorse-1.1', 'happyhorse-1.0-pro',
    // Magi-2 (Sand AI via Atlas): in the picker for platform admins only, 2026-12-08.
    'magi-2', 'muse-video-2',
    // The audio-driven avatars: chosen in their own panel, not in the picker.
    'omnihuman-1.5', 'heygen-avatar-iv-photo', 'heygen-avatar-iii-photo',
  ],
  model: ['nano-banana', 'rodin', 'tripo', 'meshy', 'hunyuan'],
  audio: ['seed-audio-1.0'],
  storyboard: ['storyboard/nano', 'storyboard/gpt', 'storyboard/seedream-5.0-pro', 'storyboard/seedream-5.0-lite', 'storyboard/nano-2.1', 'storyboard/seedream-5.0-flash', 'storyboard/gpt-2.5-flare', 'storyboard/seedream-5.5'],
};
/** Not offered any more, or never: a card must exist (old results name the id) and must not be active. */
const NOT_OFFERED = ['google/gemini-2.5-flash-image', 'seedream-4.5', 'seedream-4-0-250828', 'reve-2.0', 'ltx-2-pro', 'ltx-2-fast', 'happyhorse-1.0-std'];

async function kitCards() {
  const skills = (await kitSkills()).map((s) => ({ name: s.name, body: parseFrontmatter(s.text).body, text: s.text }));
  return { skills, cards: roomModelCards(skills) };
}

test('the kit holds a profile and a test for every model the app offers: the strict gate closes none of them', async () => {
  const room = roomOf('Stvorio');
  const { cards } = await kitCards();
  const topic: Readonly<Record<keyof typeof OFFERED, string>> = { image: 'image', video: 'video', model: '3d', audio: 'audio', storyboard: 'storyboard' };
  for (const generator of Object.keys(OFFERED) as Array<keyof typeof OFFERED>) {
    const gate = roomModelGate(room, cards, generator, OFFERED[generator]);
    assert.deepEqual(gate.closed, [], `${generator}: closed by the gate`);
    for (const id of OFFERED[generator]) {
      assert.match(cards.get(id)!.skill, new RegExp(`^stvorio-${topic[generator]}-[a-z0-9-]+$`), `${id}: in a ${generator} family skill`);
    }
  }
  for (const id of NOT_OFFERED) {
    assert.ok(cards.has(id), `${id}: a card, so an old result can be explained`);
    assert.notEqual(cards.get(id)!.status, 'active', `${id}: not offered, so not active`);
  }
  // Nothing invented: every card is one of the app's ids.
  const known = new Set([...Object.values(OFFERED).flat(), ...NOT_OFFERED]);
  assert.deepEqual([...cards.keys()].filter((id) => !known.has(id)), [], 'cards for ids the app does not have');
});

test('every version card in the kit is whole: name, status, what differs, the date it was checked -- and an active one its pick and its check', async () => {
  const { skills, cards } = await kitCards();
  assert.ok(cards.size >= OFFERED.image.length + OFFERED.video.length, `the kit holds ${cards.size} cards`);
  for (const s of skills) {
    const section = /^## Version cards\r?\n([\s\S]*?)^## /m.exec(s.text)?.[1];
    const family = /^stvorio-(image|video|3d|audio|storyboard)-/.test(s.name);
    assert.equal(section !== undefined, family, `${s.name}: version cards belong to family skills, and every family skill has them`);
    if (section === undefined) continue;
    const parts = section.split(/^### /m).slice(1);
    assert.ok(parts.length > 0, `${s.name}: no card`);
    for (const part of parts) {
      const id = /^`([^`]+)`/.exec(part)?.[1];
      assert.ok(id !== undefined && cards.get(id)?.skill === s.name, `${s.name}: a card heading that is not \`id\` or has no status: ${part.slice(0, 40)}`);
      for (const field of ['Name', 'Status', 'Differs', 'Checked']) assert.ok(part.split(/\r?\n/).some((l) => l.startsWith(`- ${field}: `) && l.length > field.length + 4), `${id}: ${field}`);
      assert.match(part, /^- Checked: \d{4}-\d{2}-\d{2} \((vendor|page)(, page)?\)$/m, `${id}: the date and what it was checked against`);
      if (cards.get(id)!.status === 'active') {
        assert.match(part, /^- Pick it for: \S/m, `${id}: what to pick it for`);
        assert.match(part, /^- Check: asked .{20,}, a correct answer .{20,}/m, `${id}: a check that names the ask and the right answer`);
      }
    }
    // The family says where its rules come from, so a vendor fact and a house habit are not mistaken for each other.
    assert.match(s.text, /^### Where this comes from$/m, `${s.name}: provenance`);
  }
});
