/**
 * Linked sessions (owner, 2026-12-22): several sessions about one thing hang
 * under a MAIN session, and the main keeps a short STATE CARD -- what is true
 * now -- that they read and add to on the owner's word.
 *
 * Apart from sub-sessions (subsessions.ts) on purpose: Stop, Done and delete of
 * the main never reach a linked session, a link is made and undone at any
 * time, and there is one level only. The link is a `link` record in the linked
 * session's own log; the card is one file per main session.
 *
 * Why a card and not the main's conversation (measured 2026-12-22 on the house
 * sessions): the conversation was 85 KB and held every corrected value beside
 * the current one; the card written from it was 4.5 KB, and two workers given
 * only the card answered 10 of 10 questions with the current values.
 */

import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { renameWithRetry } from './owner-file.ts';
import { parseQuery, searchRecords } from './session-search.ts';
import type { Record_ } from './state.ts';
import type { ToolDefinition } from './tools.ts';
import type { HostTools } from './copilot-tools.ts';

/** The whole card, all lines together: about two pages, 1-2 thousand tokens. */
export const CARD_MAX_CHARS = 8000;
export const LINE_MAX_CHARS = 400;
/** How many versions are kept to go back to, and to say what changed since a session last read. */
export const HISTORY_KEEP = 30;
/** Whoever edits the card by hand on the main session's page. */
export const OWNER = 'owner';

export interface CardLine {
  readonly id: string;
  readonly section: string;
  readonly text: string;
  readonly at: string;
  /** The session that wrote it, or `owner`. */
  readonly from: string;
}

/** A change to ANOTHER session's line: it waits for the owner. `text` null removes the line. */
export interface CardPending {
  readonly id: string;
  readonly line: string;
  readonly text: string | null;
  readonly from: string;
  readonly at: string;
}

export interface CardVersion {
  readonly version: number;
  readonly at: string;
  readonly from: string;
  readonly lines: readonly CardLine[];
}

export interface Card {
  readonly version: number;
  readonly lines: readonly CardLine[];
  readonly pending: readonly CardPending[];
  /** Session id -> the version it last read. */
  readonly seen: Readonly<Record<string, number>>;
  readonly history: readonly CardVersion[];
}

export const EMPTY_CARD: Card = { version: 0, lines: [], pending: [], seen: {}, history: [] };

export interface CardChange {
  readonly set?: readonly { readonly id?: string; readonly section?: string; readonly text: string }[];
  readonly remove?: readonly string[];
}

/** A request's or a model's `set` / `remove`, kept only where it has the right shape. */
export function cardChangeOf(raw: Readonly<Record<string, unknown>>): CardChange {
  const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
  const set = Array.isArray(raw['set'])
    ? raw['set'].filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object').map((x) => {
        const id = str(x['id']);
        const section = str(x['section']);
        return { text: str(x['text']) ?? '', ...(id !== undefined && id !== '' ? { id } : {}), ...(section !== undefined ? { section } : {}) };
      })
    : [];
  const remove = Array.isArray(raw['remove']) ? raw['remove'].filter((x): x is string => typeof x === 'string') : [];
  return { set, remove };
}

/**
 * Why `child` cannot hang under `main`, or null. One level: a main is linked to
 * nobody, and a linked session has none of its own. A sub-session Senka opened
 * is neither -- it already follows its task. `rows` carry only links whose main
 * still exists.
 */
export function linkRefusal(
  rows: readonly { readonly id: string; readonly parent?: string; readonly linkedTo?: string }[],
  child: string,
  main: string,
): string | null {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const c = byId.get(child);
  const m = byId.get(main);
  if (c === undefined || m === undefined) return 'no such session';
  if (child === main) return 'a session cannot be linked to itself';
  if (c.parent !== undefined || m.parent !== undefined) return 'a sub-session follows its own task and is not linked';
  if (m.linkedTo !== undefined) return 'that session is itself linked to a main session; link to its main instead';
  if (rows.some((r) => r.linkedTo === child && r.id !== main)) return 'this session is a main session with linked sessions; unlink them first';
  return null;
}

function nextId(card: Card, taken: readonly string[]): string {
  let max = 0;
  const all = [...card.lines.map((l) => l.id), ...card.pending.map((p) => p.id), ...card.history.flatMap((h) => h.lines.map((l) => l.id)), ...taken];
  for (const id of all) max = Math.max(max, Number.parseInt(id, 10) || 0);
  return String(max + 1);
}

function advance(card: Card, lines: readonly CardLine[], from: string, at: string): Card {
  const version = card.version + 1;
  return {
    ...card,
    version,
    lines,
    // Whoever wrote while up to date has read their own change too.
    seen: card.seen[from] === card.version ? { ...card.seen, [from]: version } : card.seen,
    history: [...card.history, { version, at, from, lines }].slice(-HISTORY_KEEP),
  };
}

/**
 * Apply `change` as `from`. New lines and `from`'s own lines go in at once; a
 * change to a line someone else wrote waits in `pending` unless `free` (the
 * owner, or the main session itself). All or nothing: an error changes nothing.
 */
export function changeCard(
  card: Card,
  from: string,
  change: CardChange,
  free: boolean,
  at: string,
): { readonly card: Card; readonly entered: number; readonly waiting: readonly CardPending[] } | { readonly error: string } {
  let lines = [...card.lines];
  const waiting: CardPending[] = [];
  const made: string[] = [];
  let entered = 0;
  const mine = (l: CardLine): boolean => free || l.from === from;
  for (const s of change.set ?? []) {
    const text = typeof s.text === 'string' ? s.text.replace(/\s+/g, ' ').trim() : '';
    if (text === '' || text.length > LINE_MAX_CHARS) return { error: `a line is 1-${LINE_MAX_CHARS} characters of text` };
    if (s.id === undefined) {
      const section = (s.section ?? '').trim().slice(0, 60);
      if (section === '') return { error: 'a new line needs its section' };
      const id = nextId(card, made);
      made.push(id);
      lines.push({ id, section, text, at, from });
      entered++;
      continue;
    }
    const old = lines.find((l) => l.id === s.id);
    if (old === undefined) return { error: `the card has no line ${s.id}` };
    if (!mine(old)) {
      const id = nextId(card, made);
      made.push(id);
      waiting.push({ id, line: old.id, text, from, at });
      continue;
    }
    lines = lines.map((l) => (l.id === old.id ? { ...l, section: (s.section ?? '').trim().slice(0, 60) || l.section, text, at, from } : l));
    entered++;
  }
  for (const id of change.remove ?? []) {
    const old = lines.find((l) => l.id === id);
    if (old === undefined) return { error: `the card has no line ${id}` };
    if (!mine(old)) {
      const pid = nextId(card, made);
      made.push(pid);
      waiting.push({ id: pid, line: old.id, text: null, from, at });
      continue;
    }
    lines = lines.filter((l) => l.id !== id);
    entered++;
  }
  if (entered === 0 && waiting.length === 0) return { error: 'nothing to change: give `set` or `remove`' };
  const size = lines.reduce((n, l) => n + l.text.length, 0);
  if (size > CARD_MAX_CHARS) return { error: `the card would be ${size} characters; its limit is ${CARD_MAX_CHARS}. Shorten or remove lines that are no longer the current state.` };
  const next = entered > 0 ? advance(card, lines, from, at) : card;
  return { card: { ...next, pending: [...next.pending, ...waiting] }, entered, waiting };
}

/** The owner's answer to one waiting change. An accepted line belongs to the session that proposed it. */
export function resolvePending(card: Card, id: string, accept: boolean, at: string): Card | { readonly error: string } {
  const p = card.pending.find((x) => x.id === id);
  if (p === undefined) return { error: 'that change is no longer waiting' };
  const rest = { ...card, pending: card.pending.filter((x) => x.id !== id) };
  if (!accept) return rest;
  if (!card.lines.some((l) => l.id === p.line)) return { error: 'that line no longer exists; dismiss the proposed change' };
  const r = changeCard(rest, p.from, p.text === null ? { remove: [p.line] } : { set: [{ id: p.line, text: p.text }] }, true, at);
  return 'error' in r ? r : r.card;
}

/** Put an earlier version's lines back, as a NEW version: nothing is ever lost from the history. */
export function restoreCard(card: Card, version: number, from: string, at: string): Card | { readonly error: string } {
  const old = card.history.find((h) => h.version === version);
  if (old === undefined) return { error: `version ${version} is no longer kept` };
  return advance(card, old.lines, from, at);
}

export function markSeen(card: Card, session: string): Card {
  return card.seen[session] === card.version ? card : { ...card, seen: { ...card.seen, [session]: card.version } };
}

/** What changed since `version`; null when that version is no longer kept (then the whole card is given). */
export function cardSince(card: Card, version: number): { readonly added: readonly CardLine[]; readonly changed: readonly CardLine[]; readonly removed: readonly CardLine[] } | null {
  const base = card.history.find((h) => h.version === version);
  if (base === undefined) return null;
  const was = new Map(base.lines.map((l) => [l.id, l]));
  const now = new Set(card.lines.map((l) => l.id));
  return {
    added: card.lines.filter((l) => !was.has(l.id)),
    changed: card.lines.filter((l) => was.has(l.id) && (was.get(l.id)!.text !== l.text || was.get(l.id)!.section !== l.section)),
    removed: base.lines.filter((l) => !now.has(l.id)),
  };
}

const lineText = (l: CardLine, who: (id: string) => string): string => `- [${l.id}] ${l.text} (${l.at.slice(0, 10)}, ${who(l.from)})`;

/** The card as the model reads it: by section, each line with its id, date and who wrote it. */
export function cardText(lines: readonly CardLine[], who: (id: string) => string): string {
  const sections = [...new Set(lines.map((l) => l.section))];
  return sections.map((s) => [`## ${s}`, ...lines.filter((l) => l.section === s).map((l) => lineText(l, who))].join('\n')).join('\n\n');
}

/** One card per main session, in `state/cards/<id>.json`. Ids come from the store, never from a request's free text. */
export class CardStore {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, Card>();
  private readonly removing = new Set<string>();
  private readonly dir: string;

  constructor(stateRoot: string) {
    this.dir = join(stateRoot, 'cards');
  }

  private file(main: string): string {
    return join(this.dir, `${main}.json`);
  }

  /** Missing is empty; a file that exists and cannot be read THROWS, so it is never written over. */
  async read(main: string): Promise<Card> {
    const hit = this.cache.get(main);
    if (hit !== undefined) return hit;
    let card = EMPTY_CARD;
    try {
      const o = JSON.parse(await readFile(this.file(main), 'utf8')) as Partial<Card>;
      if (typeof o.version !== 'number' || !Array.isArray(o.lines) || !Array.isArray(o.pending) || !Array.isArray(o.history) || o.seen === null || typeof o.seen !== 'object') {
        throw new Error(`${this.file(main)} has an unknown format`);
      }
      card = o as Card;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    this.cache.set(main, card);
    return card;
  }

  /** One write at a time per card; `edit` returning the same card writes nothing. */
  change<T>(main: string, edit: (card: Card) => { readonly card: Card; readonly out: T }): Promise<T> {
    if (this.removing.has(main)) return Promise.reject(new Error('the main session was deleted'));
    const run = (this.chains.get(main) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const before = await this.read(main);
      const { card, out } = edit(before);
      if (card !== before) {
        await mkdir(this.dir, { recursive: true });
        const tmp = `${this.file(main)}.${randomBytes(4).toString('hex')}.tmp`;
        await writeFile(tmp, JSON.stringify(card, null, 2), 'utf8');
        await renameWithRetry(tmp, this.file(main));
        this.cache.set(main, card);
      }
      return out;
    });
    this.chains.set(main, run);
    return run;
  }

  /** The main session was deleted: its card goes with it. */
  async remove(main: string): Promise<void> {
    this.removing.add(main);
    // Finish edits already in line before removing the file. Later edits are refused.
    await this.chains.get(main)?.catch(() => undefined);
    await rm(this.file(main), { force: true });
    this.cache.delete(main);
    this.chains.delete(main);
  }
}

// ------------------------------------------------------------ the tool

export const MAIN_CARD_TOOL: ToolDefinition = {
  name: 'main_card',
  description:
    'The STATE CARD of the main session this session is linked to (or this session\'s own card when it is the main one): a short list of what is TRUE NOW, by section, each line with an id, a date and the session that wrote it. ' +
    'op "read": the card -- for a linked session only what changed since it last read, unless `whole` is true. Use it when the person says to update THIS session from the main one ("ažuriraj se iz glavne"), then work by the card: it overrules older values in this conversation. ' +
    'op "update": change the card from what THIS session established ("ažuriraj glavnu iz ove"): `set` [{section, text}] adds a line, [{id, text}] replaces one, `remove` [ids] takes lines out. ' +
    'Read the card first; write only the current state (measures, versions, file names, decisions, what is open), one fact per line, never the story of how it was reached; replace or remove a line that is no longer true instead of adding beside it. ' +
    'A change to a line ANOTHER session wrote is not applied: it waits for the owner, and you say so. ' +
    'op "find": look one detail up in the MAIN session\'s conversation (`query`: words or a "quoted phrase") when the card does not say it.',
  parameters: {
    type: 'object',
    properties: {
      op: { type: 'string', enum: ['read', 'update', 'find'] },
      whole: { type: 'boolean' },
      set: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, section: { type: 'string' }, text: { type: 'string' } },
          required: ['text'],
        },
      },
      remove: { type: 'array', items: { type: 'string' } },
      query: { type: 'string' },
    },
    required: ['op'],
  },
};

export interface LinkToolDeps {
  /** The session whose turn this is. */
  readonly self: string;
  /** Its main session; `self` when it is the main one. */
  readonly main: string;
  readonly mainTitle: string;
  readonly cards: CardStore;
  /** A session's title, for "who wrote this line". */
  readonly titleOf: (id: string) => Promise<string>;
  /** The main session's records, for `find`; null when it is gone. */
  readonly mainRecords: () => Promise<readonly Record_[] | null>;
}

/** `main_card`, answered by the daemon: the model never names a session or a file. */
export function linkHostTools(deps: LinkToolDeps): HostTools {
  const names = new Map<string, string>();
  const who = (id: string): string => (id === OWNER ? 'owner' : id === deps.self ? 'this session' : `"${names.get(id) ?? id.slice(0, 8)}"`);
  const isMain = deps.self === deps.main;
  return {
    defs: [MAIN_CARD_TOOL],
    async call(_name, input) {
      const op = input['op'];
      if (op === 'read') {
        // Titles first: the card is rendered inside one synchronous edit.
        const card = await deps.cards.read(deps.main);
        for (const l of [...card.lines, ...card.history.flatMap((h) => h.lines)]) {
          if (l.from !== OWNER && l.from !== deps.self && !names.has(l.from)) names.set(l.from, await deps.titleOf(l.from));
        }
      }
      if (op === 'read') {
        const text = await deps.cards.change(deps.main, (card) => {
          const head = `State card of "${deps.mainTitle}", version ${card.version}`;
          if (card.version === 0) return { card: markSeen(card, deps.self), out: `${head}: empty. Nothing has been written to it yet.` };
          const seen = card.seen[deps.self] ?? 0;
          const diff = input['whole'] === true || seen === 0 ? null : cardSince(card, seen);
          const waits = card.pending.length > 0 ? `\n\n${card.pending.length} change(s) to other sessions' lines wait for the owner.` : '';
          const next = markSeen(card, deps.self);
          if (diff === null) return { card: next, out: `${head} (whole card):\n\n${cardText(card.lines, who)}${waits}` };
          if (seen === card.version) return { card: next, out: `${head}: nothing changed since this session last read it.${waits}` };
          const part = (label: string, lines: readonly CardLine[]): string[] => (lines.length === 0 ? [] : [`${label}:\n${cardText(lines, who)}`]);
          return { card: next, out: [`${head}, changes since version ${seen}:`, ...part('NEW', diff.added), ...part('CHANGED (the new text)', diff.changed), ...part('REMOVED (no longer true)', diff.removed)].join('\n\n') + waits };
        });
        return { ok: true, text };
      }
      if (op === 'update') {
        const change = cardChangeOf(input);
        return deps.cards.change<{ ok: boolean; text: string }>(deps.main, (card) => {
          if ((card.seen[deps.self] ?? 0) !== card.version) {
            return { card, out: { ok: false, text: 'The card changed. Read it again and review your proposed changes.' } };
          }
          const r = changeCard(card, deps.self, change, isMain, new Date().toISOString());
          if ('error' in r) return { card, out: { ok: false, text: r.error } };
          const waits = r.waiting.length === 0 ? '' :
            ` ${r.waiting.length} change(s) were NOT applied -- they touch lines another session wrote and now wait for the owner on the main session's card: ${r.waiting.map((w) => `[${w.line}]`).join(', ')}. Tell the person.`;
          return { card: r.card, out: { ok: true, text: `${r.entered} line change(s) entered; the card of "${deps.mainTitle}" is at version ${r.card.version}.${waits}` } };
        });
      }
      if (op === 'find') {
        const terms = parseQuery(typeof input['query'] === 'string' ? input['query'] : '');
        if (terms === null) return { ok: false, text: 'query must be 2-200 characters' };
        const records = await deps.mainRecords();
        if (records === null) return { ok: false, text: 'the main session could not be read (deleted, or its log is unreadable)' };
        const hits = searchRecords(deps.main, records, terms, 5);
        if (hits === null) return { ok: true, text: `Nothing in the conversation of "${deps.mainTitle}" has all of those words.` };
        return { ok: true, text: `${hits.hits} place(s) in "${deps.mainTitle}", newest first (later ones correct earlier ones):\n${hits.top.map((h) => `- ${h.at.slice(0, 10)} ${h.kind}: ${h.snippet}`).join('\n')}` };
      }
      return { ok: false, text: 'op must be read, update or find' };
    },
  };
}
