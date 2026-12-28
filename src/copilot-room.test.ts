/**
 * The Copilot room (copilot-room.ts, TODO -354): a Copilot turn carries the
 * room and nothing of the owner's coding context.
 *
 * Measured 2026-10-14 before this: a Copilot turn's work folder sits inside the
 * Senka checkout, and every such turn -- a colleague's included -- carried the
 * owner's whole ~/.claude/CLAUDE.md (51 KB), the repository's CLAUDE.md and
 * the vault map, and could be handed the body of any owner skill whose name
 * matched a word of the brief.
 *
 * Proven with canaries: one distinct word in each place the coding context
 * comes from. None may reach a Copilot turn; all must still reach an ordinary
 * turn in the same folder (control), or the test proves nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';
import { isRoomSkillName, roomModelCards, roomModelGate, roomOf, roomRules, roomSkillDirs, roomSkillsFor, ROOM_KIT_DIR } from './copilot-room.ts';

const CANARY = {
  ownerRules: 'CANARY-OWNER-RULES-7Q1',
  projectRules: 'CANARY-PROJECT-RULES-7Q2',
  vault: 'CANARY-VAULT-MAP-7Q3',
  ownerSkill: 'CANARY-OWNER-SKILL-7Q4',
  ownerSkillName: 'CANARY-OWNER-SKILL-NAME-7Q5',
} as const;

function recording() {
  const seen: { system: string; tools: readonly ToolDefinition[]; messages: readonly Message[] }[] = [];
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[], tools: readonly ToolDefinition[], system: string): Promise<Turn> {
      seen.push({ system, tools, messages });
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };
  return { provider, seen };
}

/** Everything the model was handed on one call, as one string. */
function everything(call: { system: string; tools: readonly ToolDefinition[]; messages: readonly Message[] }): string {
  return [call.system, ...call.messages.map((m) => m.content), ...call.tools.map((t) => `${t.name} ${t.description ?? ''}`)].join('\n');
}

async function skill(dir: string, name: string, description: string, body: string): Promise<void> {
  await mkdir(join(dir, name), { recursive: true });
  await writeFile(join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`, 'utf8');
}

/** One version card, as a family skill carries it. */
const card = (id: string, lines: readonly string[]): string => ['### `' + id + '`', '- Name: x', ...lines].join('\n');

/** A family skill's body: its rules, then one whole version card. */
const familyBody = (marker: string, id: string): string =>
  [`${marker}: how the family reads a prompt.`, '', '## Version cards', '', card(id, ['- Status: active', '- Check: asked for a clip, a correct answer keeps this model.']), '', '## Learned in use', '_Nothing yet._'].join('\n');

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'senka-room-'));
  const stateRoot = join(root, 'state');
  await mkdir(stateRoot, { recursive: true });

  // The owner's coding context, one canary each.
  const claudeDir = join(root, 'claude');
  await mkdir(claudeDir, { recursive: true });
  const rulesFile = join(claudeDir, 'CLAUDE.md');
  await writeFile(rulesFile, `# Owner rules\n\n${CANARY.ownerRules}: ship it is the production phrase.\n`, 'utf8');
  const userSkills = join(claudeDir, 'skills');
  // Its trigger word is in the Copilot brief below, so a matcher over the
  // owner's library WOULD pull its body in.
  await skill(userSkills, 'seedance-blocking', `Blocking for seedance shots ${CANARY.ownerSkillName}`, `${CANARY.ownerSkill} body of the owner's blocking skill.`);
  // A room-shaped name in the OWNER's library is still the owner's: room
  // skills come from the kit and the hub only.
  await skill(userSkills, 'copilot-video', 'owner copy', `${CANARY.ownerSkill} owner copilot-video copy.`);

  // The work folder: a git repository with its own CLAUDE.md, and a vault map for it.
  const workDir = join(root, 'repo');
  await mkdir(workDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: workDir });
  await writeFile(join(workDir, 'CLAUDE.md'), `# Repo rules\n\n${CANARY.projectRules}\n`, 'utf8');
  const vault = join(root, 'vault');
  await mkdir(join(vault, 'Projects', 'Repo'), { recursive: true });
  // The path as git spells it: tmpdir() may be an 8.3 short name on Windows.
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: workDir, encoding: 'utf8' }).trim();
  await writeFile(join(vault, 'Projects', 'Repo', 'Repo.md'), `---\nrepo: ${top}\n---\n\n# Repo\n\n${CANARY.vault}\n`, 'utf8');

  // The room kit. No bridge is configured in this daemon, so the room is the
  // generic one: prefix `copilot-`, title "the app room".
  const kit = join(root, 'kit');
  await skill(kit, 'copilot-core', 'How the app works', 'ROOM-CORE-BODY: events hold folders.');
  await skill(kit, 'copilot-video', 'Video models and how to prompt them', 'ROOM-VIDEO-BODY: Kling takes 5 or 10 s.');
  await skill(kit, 'copilot-image', 'Image models', 'ROOM-IMAGE-BODY: never loaded on a video turn unless matched.');
  // Two model families of the video generator, each with one version card.
  await skill(kit, 'copilot-video-alpha', 'The Alpha family', familyBody('ROOM-ALPHA-BODY', 'alpha-2'));
  await skill(kit, 'copilot-video-beta', 'The Beta family', familyBody('ROOM-BETA-BODY', 'beta-1'));

  const r = recording();
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [r.provider],
    system: 'BASE',
    judgeWaitMs: 0,
    todoFile: join(root, 'TODO.md'),
    knowledge: { rulesFile, skillsDir: userSkills },
    skills: { userSkillsDir: userSkills, claudeSettingsPath: join(claudeDir, 'settings.json'), installedPluginsPath: join(claudeDir, 'installed.json') },
    claudeProjectsDir: join(claudeDir, 'projects'),
    vaultDir: vault,
    roomKitDir: kit,
  });
  const { close } = await daemon.start();
  const store = (daemon as unknown as { store: { create: (...a: unknown[]) => Promise<string> } }).store;
  return { daemon, store, workDir, r, close };
}

test('a Copilot turn carries the room and none of the owner\'s coding context; an ordinary turn in the same folder still does (control)', async () => {
  const { daemon, store, workDir, r, close } = await fixture();
  try {
    // Names an owner skill outright, so the owner-library matcher fires on it.
    const brief = '[App Copilot — video generator] Use seedance-blocking and write a seedance prompt for a wolf.';

    // Control first: the canaries are reachable at all.
    const plain = await store.create('plain', workDir, [], false, false, false);
    await daemon.send(plain, brief, 'claude', 'owner');
    const control = everything(r.seen[r.seen.length - 1]!);
    assert.match(control, new RegExp(CANARY.ownerRules), 'control: owner rules reach an ordinary turn');
    assert.match(control, new RegExp(CANARY.projectRules), 'control: repository rules reach an ordinary turn');
    assert.match(control, new RegExp(CANARY.vault), 'control: the vault map reaches an ordinary turn');
    assert.match(control, /Relevant skill: seedance-blocking/, 'control: an ordinary turn gets the matching skill description');
    assert.doesNotMatch(control, new RegExp(CANARY.ownerSkill), 'an ordinary turn reads the procedure only on request');

    const room = await store.create('copilot', workDir, [], false, false, false);
    await daemon.send(room, brief, 'claude', 'owner', undefined, undefined, 'copilot', undefined, undefined, { generator: 'video' });
    const call = r.seen[r.seen.length - 1]!;
    const all = everything(call);
    for (const [where, word] of Object.entries(CANARY)) {
      assert.doesNotMatch(all, new RegExp(word), `${where} reached a Copilot turn`);
    }
    assert.doesNotMatch(call.system, /# Standing rules|# Project rules|VAULT MAP|# Session start|# Compass in this panel/, 'no coding-session section');

    // What it DOES carry: the room's rules, core + the open generator's skill in whole.
    assert.match(call.system, /# the app room/);
    assert.match(call.system, /ROOM-CORE-BODY/);
    assert.match(call.system, /ROOM-VIDEO-BODY/);
    assert.doesNotMatch(call.system, /ROOM-IMAGE-BODY/, 'another generator\'s skill is not pinned on a video turn');
    // The skill tool lists the room's skills only, and create_skill is never offered.
    const skillTool = call.tools.find((t) => t.name === 'skill');
    assert.ok(skillTool !== undefined, 'the room skills are readable');
    assert.match(skillTool.description ?? '', /copilot-image/);
    assert.doesNotMatch(skillTool.description ?? '', /seedance-blocking/);
    assert.ok(!call.tools.some((t) => t.name === 'create_skill'));
  } finally {
    await close();
  }
});

test('a Copilot turn for a generator with no room skill still loads core, and nothing of the owner\'s', async () => {
  const { daemon, store, workDir, r, close } = await fixture();
  try {
    const room = await store.create('copilot', workDir, [], false, false, false);
    await daemon.send(room, 'hello', 'claude', 'owner', undefined, undefined, 'copilot', undefined, undefined, { generator: 'audio' });
    const call = r.seen[r.seen.length - 1]!;
    assert.match(call.system, /ROOM-CORE-BODY/);
    assert.doesNotMatch(call.system, /CANARY-/);
  } finally {
    await close();
  }
});

test('the room is the bridge product\'s: its name prefixes the skills; pins per generator; the kit and hub folders', () => {
  const room = roomOf('Stvorio');
  assert.deepEqual(room, { product: 'Stvorio', prefix: 'stvorio-' });
  assert.equal(roomOf(undefined).prefix, 'copilot-');
  assert.equal(roomOf('Čarobni Štap').prefix, 'carobni-stap-');
  assert.ok(isRoomSkillName(room, 'stvorio-core'));
  assert.ok(isRoomSkillName(room, 'stvorio-video-kling'));
  for (const n of ['stvorio-', 'stvorio', 'seedance-prompt', 'stvorio-dev:edge', 'Stvorio-core', 'x-stvorio-core', 'copilot-core']) assert.ok(!isRoomSkillName(room, n), n);
  assert.deepEqual(roomSkillsFor(room, 'video'), ['stvorio-core', 'stvorio-video']);
  assert.deepEqual(roomSkillsFor(room, 'model'), ['stvorio-core', 'stvorio-3d']);
  assert.deepEqual(roomSkillsFor(room, 'canvas'), ['stvorio-core', 'stvorio-canvas']);
  assert.deepEqual(roomSkillsFor(room, 'editor'), ['stvorio-core', 'stvorio-editor']);
  assert.deepEqual(roomSkillsFor(room, undefined), ['stvorio-core']);
  assert.deepEqual(roomSkillsFor(room, 'nonsense'), ['stvorio-core']);
  assert.deepEqual(roomSkillsFor(room, 'model', ['stvorio-3d-meshy', 'stvorio-3d-tripo', 'stvorio-3d-meshy']), ['stvorio-core', 'stvorio-3d', 'stvorio-3d-meshy', 'stvorio-3d-tripo'], 'multi-model workflows pin every family once');
  assert.match(roomRules(room), /Senka's Stvorio room/);
  assert.match(roomRules(room), /"type": "remember"/);
  // The hub folder is used only when it exists; the kit always.
  assert.deepEqual(roomSkillDirs('/nowhere', 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', '/kit'), ['/kit']);
  assert.deepEqual(roomSkillDirs('/nowhere', null, '/kit'), ['/kit']);
  // The kit shipped in this repository is the Stvorio room's base: core plus one skill per generator.
  for (const n of ['stvorio-core', 'stvorio-image', 'stvorio-video', 'stvorio-audio', 'stvorio-3d', 'stvorio-storyboard', 'stvorio-canvas', 'stvorio-editor']) {
    assert.ok(existsSync(join(ROOM_KIT_DIR, n, 'SKILL.md')), `${n} missing from the kit at ${ROOM_KIT_DIR}`);
  }
});

test('video gets the editor workflow alongside its model even without a keyword match', async () => {
  const { ContextEngine } = await import('./context-engine.ts');
  const options = { stateRoot: tmpdir(), copilotProduct: 'Stvorio', vault: null, vaultOff: { path: '', why: 'test' } };
  const engine = new ContextEngine(options);
  const input = { options, snap: { id: 'room', workDir: tmpdir() }, system: '', firstTurn: true, text: 'nastavi' };
  const video = await engine.prepare({ ...input, copilot: { generator: 'video', model: 'seedance-2.5' } });
  assert.ok(video.context?.loadedSkills.includes('stvorio-video-seedance'));
  assert.ok(video.context?.loadedSkills.includes('stvorio-frame-composition'));
  const image = await engine.prepare({ ...input, copilot: { generator: 'image' } });
  assert.ok(image.context && !image.context.loadedSkills.includes('stvorio-frame-composition'));
});

test('a Copilot turn pins the family skill of the active model, and no other family', async () => {
  const { daemon, store, workDir, r, close } = await fixture();
  try {
    const room = await store.create('copilot', workDir, [], false, false, false);
    await daemon.send(room, 'make it slower', 'claude', 'owner', undefined, undefined, 'copilot', undefined, undefined, { generator: 'video', model: 'alpha-2' });
    const call = r.seen[r.seen.length - 1]!;
    assert.match(call.system, /ROOM-CORE-BODY/);
    assert.match(call.system, /ROOM-VIDEO-BODY/);
    assert.match(call.system, /ROOM-ALPHA-BODY/, "the active model's family skill, whole");
    assert.doesNotMatch(call.system, /ROOM-BETA-BODY/, 'another family stays out of the turn');
    // A model with no card: core and the generator's skill, as before.
    await daemon.send(room, 'make it slower', 'claude', 'owner', undefined, undefined, 'copilot', undefined, undefined, { generator: 'video', model: 'gamma-9' });
    const bare = r.seen[r.seen.length - 1]!;
    assert.match(bare.system, /ROOM-VIDEO-BODY/);
    assert.doesNotMatch(bare.system, /ROOM-ALPHA-BODY|ROOM-BETA-BODY/);
    // A multi-model workflow pins each offered family's whole skill.
    await daemon.send(room, 'plan the pipeline', 'claude', 'owner', undefined, undefined, 'copilot', undefined, undefined, { generator: 'model', models: ['alpha-2', 'beta-1'] });
    const multi = r.seen[r.seen.length - 1]!;
    assert.match(multi.system, /ROOM-ALPHA-BODY/);
    assert.match(multi.system, /ROOM-BETA-BODY/);
  } finally {
    await close();
  }
});

test('the model gate reads the room skills strictly: one that cannot be read fails the read, it is never taken for "no profiles, nothing gated"', async () => {
  const { daemon, close } = await fixture();
  try {
    const d = daemon as unknown as { roomSkillDocs: (strict?: boolean) => Promise<{ name: string }[]>; opts: { roomKitDir: string } };
    assert.ok((await d.roomSkillDocs(true)).some((s) => s.name === 'copilot-video-alpha'), 'a readable kit reads strictly too');
    // A family skill whose file lost its frontmatter: the loader skips it.
    await mkdir(join(d.opts.roomKitDir, 'copilot-video-gamma'), { recursive: true });
    await writeFile(join(d.opts.roomKitDir, 'copilot-video-gamma', 'SKILL.md'), '## Version cards\n', 'utf8');
    await assert.rejects(d.roomSkillDocs(true), /room skill unreadable: .*copilot-video-gamma/);
    // The turn's own read stays as it was: the rest of the room still loads.
    assert.ok((await d.roomSkillDocs()).some((s) => s.name === 'copilot-core'));
  } finally {
    await close();
  }
});

test("version cards are read from a family skill's body; the strict gate opens a model only with a profile AND a test", () => {
  const room = roomOf('Acme');
  const alpha = [
    '## Tier 1 — how it works', 'rules',
    '## Version cards',
    card('both', ['- Status: active', '- Check: asked for a clip, a correct answer keeps it.']),
    card('no-test', ['- Status: active']),
    card('empty-test', ['- Status: active', '- Check: ']),
    card('no-status', ['- Check: asked, answered.']),
    card('hidden-one', ['- Status: hidden', '- Check: asked, answered.']),
    card('retired-one', ['- Status: retired']),
    // What a hand edit varies must not drop the card: words after the id, the case and spacing of the status.
    '### `loose` (new)', '- Status:  ACTIVE', '- Check: asked, answered.',
    '## Learned in use',
    card('after-the-section', ['- Status: active', '- Check: asked, answered.']),
  ].join('\r\n');
  const cards = roomModelCards([
    { name: 'acme-video', body: ['the generator skill has no cards', card('not-a-card', ['- Status: active', '- Check: x y'])].join('\n') },
    { name: 'acme-video-alpha', body: alpha },
  ]);
  assert.deepEqual([...cards.keys()], ['both', 'no-test', 'empty-test', 'hidden-one', 'retired-one', 'loose'], 'only cards under "## Version cards", and only those with a status');
  assert.deepEqual(cards.get('both'), { id: 'both', skill: 'acme-video-alpha', status: 'active', tested: true });
  assert.deepEqual(cards.get('loose'), { id: 'loose', skill: 'acme-video-alpha', status: 'active', tested: true });
  assert.equal(cards.get('no-test')!.tested, false);
  assert.equal(cards.get('empty-test')!.tested, false);

  // The gate: visible with both; hidden without a profile, without a test, or when not active.
  const offered = ['both', 'no-test', 'empty-test', 'no-status', 'hidden-one', 'retired-one', 'no-profile'];
  assert.deepEqual(roomModelGate(room, cards, 'video', offered), { open: ['both'], closed: ['no-test', 'empty-test', 'no-status', 'hidden-one', 'retired-one', 'no-profile'] });
  // A card in another generator's family does not open a model here.
  const mixed = roomModelCards([
    { name: 'acme-image-alpha', body: alpha },
    { name: 'acme-video-beta', body: ['## Version cards', card('other', ['- Status: active', '- Check: a b'])].join('\n') },
  ]);
  assert.deepEqual(roomModelGate(room, mixed, 'video', ['both', 'other']), { open: ['other'], closed: ['both'] });
  // Rolled out generator by generator: with no family skill for it, nothing is gated.
  assert.deepEqual(roomModelGate(room, cards, 'image', offered), { open: offered, closed: [] });
  assert.deepEqual(roomModelGate(room, cards, undefined, offered), { open: offered, closed: [] });
  assert.deepEqual(roomModelGate(room, new Map(), 'video', offered), { open: offered, closed: [] });

  // Pins: core, the generator's skill, then the family skill handed in.
  assert.deepEqual(roomSkillsFor(room, 'video', cards.get('both')!.skill), ['acme-core', 'acme-video', 'acme-video-alpha']);
  assert.deepEqual(roomSkillsFor(room, 'video', cards.get('no-profile')?.skill), ['acme-core', 'acme-video']);
});
