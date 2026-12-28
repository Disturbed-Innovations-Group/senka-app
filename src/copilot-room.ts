/**
 * The Copilot room: the one door through which Senka operates the app its
 * Copilot bridge answers (config/copilot-bridge.json `product`) for a person
 * on the team (owner's model, 2026-10-14). A Copilot turn runs in this room
 * and in nothing else.
 *
 * Senka has two jobs. Its main one is an AI coding tool, and that job's
 * context -- the owner's ~/.claude/CLAUDE.md, the repository's CLAUDE.md, the
 * Obsidian vault, the owner's skill library and context hooks -- is the
 * owner's. The app's room is the second job and carries none of it. Measured
 * 2026-10-14 (TODO -354): every Copilot turn, a colleague's included, carried
 * the owner's whole 51 KB rules file, the Senka repo's rules and the Senka
 * vault map, because the turn's work folder sits inside the Senka checkout and
 * the context engine chose what to load from the folder.
 *
 * What the room DOES carry, in this order:
 *   1. the brief the app sends with the turn (site map, generator state, chat)
 *   2. roomRules() below -- short, fixed
 *   3. the room skills: tier 1 (how the app, its generators and its models work
 *      and how each is prompted) and tier 2 (what the team learned in use),
 *      `<prefix>core`, the open generator's skill and the active model's
 *      family skill always, others by match
 *   4. the product's memories (copilot-work.ts copilotMemorySlug)
 *
 * A room skill is named `<product slug>-<topic>` (for the product "Acme":
 * `acme-core`, `acme-video`). The prefix is what keeps the owner's coding
 * skills out of a Copilot turn even when one is handed over by mistake, and
 * what tells the team-skill sync which rows are the room's.
 *
 * Room skills come from two folders, later wins:
 *   - the KIT: `kit/room/<name>/SKILL.md`, shipped with every Senka install --
 *     the base a new team starts from
 *   - the HUB: the team's room skills from Senka Cloud, mirrored by
 *     team-skills.ts into `<stateRoot>/room-skills/<teamId>/` -- the team's
 *     own, improved versions
 *
 * Import-light on purpose: the context worker loads it.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { COPILOT_WORK_ROOT, slug } from './copilot-work.ts';

/**
 * Sent with every Copilot bridge heartbeat. The app hands a COLLEAGUE's turn
 * only to a host that sends it: a Senka from before the room carries the
 * owner's coding context into every turn, so a colleague's turn on it goes to
 * the app's built-in Copilot instead.
 */
export const ROOM_VERSION = 'room-v1';

/** Folder of the room skills shipped with this Senka (the base for a new team). */
export const ROOM_KIT_DIR = fileURLToPath(new URL('../kit/room/', import.meta.url));

/** Under the state root: one folder per team, the hub's room skills mirrored. */
export const ROOM_HUB_FOLDER = 'room-skills';

/** The room of one product: its display name and its skills' name prefix. */
export interface Room {
  readonly product: string;
  /** `<product slug>-`, e.g. `acme-`. */
  readonly prefix: string;
}

/** The room for the bridge's product name; with none configured, a generic one. */
export function roomOf(product: string | undefined): Room {
  const s = product === undefined ? '' : slug(product);
  return { product: product ?? 'the app', prefix: `${s === '' ? 'copilot' : s}-` };
}

/** Is `name` one of this room's skills (`<prefix><kebab topic>`)? */
export function isRoomSkillName(room: Room, name: string): boolean {
  return name.startsWith(room.prefix) && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) && name.length > room.prefix.length;
}

/** The entries of a skill set that a room turn may see. */
export function roomSkills<T extends { readonly name: string }>(room: Room, entries: readonly T[]): T[] {
  return entries.filter((e) => isRoomSkillName(room, e.name));
}

/** The app's generators (its Copilot vocabulary) -> the topic of their room skill. */
const GENERATOR_TOPIC: Readonly<Record<string, string>> = {
  image: 'image',
  video: 'video',
  audio: 'audio',
  model: '3d',
  storyboard: 'storyboard',
  canvas: 'canvas',
  editor: 'editor',
};

/** The skill every room turn loads. */
export function roomCoreSkill(room: Room): string {
  return `${room.prefix}core`;
}

/**
 * The skills a turn of `generator` always loads: core first, then the
 * generator's own, then the family skill or skills this workflow needs
 * (roomModelCards). Single-model pages pass one; multi-model workflows pass several.
 */
export function roomSkillsFor(room: Room, generator: string | undefined, familySkills?: string | readonly string[]): string[] {
  const topic = generator === undefined ? undefined : GENERATOR_TOPIC[generator];
  const families = familySkills === undefined ? [] : typeof familySkills === 'string' ? [familySkills] : familySkills;
  return [...new Set([roomCoreSkill(room), ...(topic === undefined ? [] : [`${room.prefix}${topic}`]), ...families])];
}

/**
 * A model's version card: a `### \`<model id>\`` heading under a family
 * skill's `## Version cards` (owner's decision, 2026-11-13: one family skill
 * per model family, `<prefix><topic>-<family>`, with a card per exact id). The
 * family says how its models read a prompt; a card says only what differs for
 * that id. In the skill's BODY, not a file beside it: the hub publishes bodies
 * only (team-skills.ts), and a card must travel with its family.
 */
export interface RoomModelCard {
  readonly id: string;
  /** The family skill that holds the card. */
  readonly skill: string;
  readonly status: 'active' | 'hidden' | 'retired';
  /** The card carries its `- Check:` line: the test the profile is held to. */
  readonly tested: boolean;
}

/** Every version card in these skills, by model id. A card with no `- Status:` line is no profile and is left out. */
export function roomModelCards(skills: readonly { readonly name: string; readonly body: string }[]): Map<string, RoomModelCard> {
  const cards = new Map<string, RoomModelCard>();
  for (const s of skills) {
    let inCards = false;
    let cur: { id: string; status?: RoomModelCard['status']; tested: boolean } | null = null;
    const close = (): void => {
      if (cur?.status !== undefined) cards.set(cur.id, { id: cur.id, skill: s.name, status: cur.status, tested: cur.tested });
      cur = null;
    };
    for (const line of s.body.split(/\r?\n/)) {
      if (/^## /.test(line)) {
        close();
        inCards = line.trim() === '## Version cards';
        continue;
      }
      if (!inCards) continue;
      // Lenient on what a hand edit varies (words after the id, the case of the status): a card dropped for that closes its model.
      const head = /^### `([^`]+)`/.exec(line);
      if (head !== null) {
        close();
        cur = { id: head[1]!, tested: false };
        continue;
      }
      if (cur === null) continue;
      const status = /^- Status:\s*(active|hidden|retired)\b/i.exec(line);
      if (status !== null) cur.status = status[1]!.toLowerCase() as RoomModelCard['status'];
      if (/^- Check: \S/.test(line)) cur.tested = true;
    }
    close();
  }
  return cards;
}

/**
 * The strict model gate (owner's decision, 2026-11-13): of the ids the page
 * offers, the room may pick only those with a profile AND a test -- an active
 * version card of this generator that carries its Check. Rolled out generator
 * by generator: one with no family skill yet (`<prefix><topic>-*`) is not
 * gated at all.
 */
export function roomModelGate(
  room: Room,
  cards: ReadonlyMap<string, RoomModelCard>,
  generator: string | undefined,
  offered: readonly string[],
): { open: string[]; closed: string[] } {
  const topic = generator === undefined ? undefined : GENERATOR_TOPIC[generator];
  const mine = (c: RoomModelCard): boolean => topic !== undefined && c.skill.startsWith(`${room.prefix}${topic}-`);
  if (![...cards.values()].some(mine)) return { open: [...offered], closed: [] };
  const ok = (id: string): boolean => {
    const c = cards.get(id);
    return c !== undefined && mine(c) && c.status === 'active' && c.tested;
  };
  return { open: offered.filter(ok), closed: offered.filter((id) => !ok(id)) };
}

/** The folders room skills are read from, lowest precedence first. Missing hub folders are left out. */
export function roomSkillDirs(stateRoot: string, teamId: string | null, kitDir: string = ROOM_KIT_DIR): string[] {
  const dirs = [kitDir];
  if (teamId !== null && teamId !== '') {
    const hub = join(stateRoot, ROOM_HUB_FOLDER, teamId);
    if (existsSync(hub)) dirs.push(hub);
  }
  return dirs;
}

/**
 * Under copilot-work/: the daily digest sessions (room-digest.ts), one folder
 * a day. Inside copilot-work so the room context applies to them; the leading
 * underscore cannot be an event's folder (those are slugs, copilot-bridge.ts).
 */
export const ROOM_DIGEST_FOLDER = '_digest';

export function roomDigestDir(stateRoot: string, day: string): string {
  return join(stateRoot, COPILOT_WORK_ROOT, ROOM_DIGEST_FOLDER, day);
}

/** Is this a digest session's folder -- the only place `room_review` is offered? */
export function isRoomDigestDir(stateRoot: string, dir: string): boolean {
  const norm = (p: string): string => {
    const r = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(dir).startsWith(`${norm(join(stateRoot, COPILOT_WORK_ROOT, ROOM_DIGEST_FOLDER))}/`);
}

/**
 * The room's own standing rules. Short: the brief the app sends carries the
 * product rules (what may be spent, what an action is); this only says where
 * the worker is, what its knowledge is, and how the room learns.
 */
export function roomRules(room: Room): string {
  return [
    `You are working in Senka's ${room.product} room: the door through which Senka operates ${room.product} -- its generators, models, prompting and library -- for a person on the team.`,
    "This room carries none of the owner's development context: no repositories, no coding rules, no notes. Do not ask for them and do not act as a development session.",
    `Your knowledge here is: the brief ${room.product} sent with this turn (site map, generator state, chat), the room skills below (how each generator and model works and how to prompt it, and what the team has learned in use), and the product memories listed.`,
    'When the brief and a room skill disagree about what a model accepts right now, the brief wins: it is generated from the live capability matrices. Say so in your answer, so the skill can be corrected.',
    `The room learns from use. When the person asks you to remember something for the team ("remember this", "zapamti", "from now on", "always/never do X"), or corrects how a model behaves or how a prompt should be written, add ONE action to your json block: {"type": "remember", "skill": "<the room skill it belongs to, e.g. ${room.prefix}video, or ${roomCoreSkill(room)}>", "title": "<a few words>", "change": "<the exact sentence that should go into that skill>", "why": "<what happened that shows it>"}. It changes nothing in the generator: it becomes a proposal the team owner reviews. Never add it on your own guess, only for what the person said or corrected.`,
  ].join('\n');
}
