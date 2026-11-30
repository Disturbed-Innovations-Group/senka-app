/**
 * Sub-sessions: sessions a session opened (senka_start / senka_fanout) to do
 * part of its own task. The link is one field, `parent`, on the child's
 * session record; everything else here is derived from it (owner's plan,
 * 2026-11-18): at most 8 children of one parent run at once and the rest wait
 * in line, Stop and delete reach the whole tree, and the parent's row shows
 * the tokens of the whole tree.
 */

import { wishWithinShare } from './balance.ts';

/** How many children of ONE parent may run at the same time (owner, 2026-11-18). */
export const MAX_RUNNING_CHILDREN = 8;

/** Every session below `root`, parents before their children. A cycle is cut, never followed. */
export function descendants(parentOf: ReadonlyMap<string, string>, root: string): string[] {
  const kids = new Map<string, string[]>();
  for (const [child, parent] of parentOf) {
    const list = kids.get(parent);
    if (list === undefined) kids.set(parent, [child]);
    else list.push(child);
  }
  const out: string[] = [];
  const seen = new Set([root]);
  for (let i = -1; i < out.length; i++) {
    for (const k of kids.get(i < 0 ? root : out[i]!) ?? []) {
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

/**
 * Everything deleting `root` takes besides itself: its sub-sessions, every
 * conversation copy of it or of anything under it (a copy at the depth limit
 * has no parent, only `copiedFrom`), and theirs. A session comes after the one
 * it hangs under, so deleting in reverse never leaves a child without its parent.
 */
export function deleteSet(
  rows: readonly { readonly id: string; readonly parent?: string; readonly copiedFrom?: string }[],
  root: string,
): { readonly below: string[]; readonly copies: number } {
  const below: string[] = [];
  const seen = new Set([root]);
  for (let i = -1; i < below.length; i++) {
    const at = i < 0 ? root : below[i]!;
    for (const r of rows) {
      if (seen.has(r.id) || (r.parent !== at && r.copiedFrom !== at)) continue;
      seen.add(r.id);
      below.push(r.id);
    }
  }
  const copied = new Set(rows.flatMap((r) => (r.copiedFrom === undefined ? [] : [r.id])));
  return { below, copies: below.filter((id) => copied.has(id)).length };
}

/**
 * The line children wait in, one per parent.
 *
 * `runningUnder(parent)` is the daemon's own count (its `busy` set), and each
 * `start` must claim that slot synchronously -- send() does -- so a drain that
 * starts one sees it counted before it considers the next.
 */
export class ChildQueue {
  private readonly waiting = new Map<string, { readonly id: string; readonly start: () => void }[]>();

  private readonly runningUnder: (parent: string) => number;
  private readonly max: number;
  /** Whether the whole tree above `parent` has a free slot (MAX_RUNNING_IN_TREE). */
  private readonly treeRoom: (parent: string) => boolean;

  constructor(runningUnder: (parent: string) => number, max = MAX_RUNNING_CHILDREN, treeRoom: (parent: string) => boolean = () => true) {
    this.runningUnder = runningUnder;
    this.max = max;
    this.treeRoom = treeRoom;
  }

  private room(parent: string): boolean {
    return this.runningUnder(parent) < this.max && this.treeRoom(parent);
  }

  /** Start now when a slot is free and nobody is ahead in line; otherwise wait. */
  offer(parent: string, id: string, start: () => void): 'started' | 'queued' {
    const line = this.waiting.get(parent) ?? [];
    if (line.length === 0 && this.room(parent)) {
      start();
      return 'started';
    }
    line.push({ id, start });
    this.waiting.set(parent, line);
    return 'queued';
  }

  /** Start waiting children while there are free slots. Called when a child's turn ends. */
  drain(parent: string): void {
    const line = this.waiting.get(parent);
    while (line !== undefined && line.length > 0 && this.room(parent)) line.shift()!.start();
    if (line !== undefined && line.length === 0) this.waiting.delete(parent);
  }

  /** Drain every line: a slot freed anywhere in a tree may be the one a sibling branch waits for. */
  drainAll(): void {
    for (const parent of [...this.waiting.keys()]) this.drain(parent);
  }

  /** Empty this parent's line; the ids that will now never start. */
  clear(parent: string): string[] {
    const line = this.waiting.get(parent) ?? [];
    this.waiting.delete(parent);
    return line.map((q) => q.id);
  }

  /** Take one waiting child out of line (it was stopped or deleted); whether it was waiting. */
  drop(id: string): boolean {
    for (const [parent, line] of this.waiting) {
      const i = line.findIndex((q) => q.id === id);
      if (i < 0) continue;
      line.splice(i, 1);
      if (line.length === 0) this.waiting.delete(parent);
      return true;
    }
    return false;
  }

  isQueued(id: string): boolean {
    for (const line of this.waiting.values()) if (line.some((q) => q.id === id)) return true;
    return false;
  }

  /** How many wait under this parent. */
  waitingUnder(parent: string): number {
    return this.waiting.get(parent)?.length ?? 0;
  }
}

/**
 * The parent's row: its own tokens plus every descendant's, done, stopped or
 * running alike, and how many sessions are below it. Only rows that have
 * children appear. Each session's tokens are counted once: its own ledger
 * line, never a child's total folded into its parent's.
 */
export function treeTotals(
  rows: readonly { readonly id: string; readonly parent?: string; readonly tokens: number }[],
): Map<string, { readonly tokens: number; readonly children: number }> {
  const parentOf = new Map<string, string>();
  const own = new Map<string, number>();
  for (const r of rows) {
    own.set(r.id, Number.isFinite(r.tokens) && r.tokens > 0 ? r.tokens : 0);
    if (r.parent !== undefined && r.parent !== r.id) parentOf.set(r.id, r.parent);
  }
  const out = new Map<string, { tokens: number; children: number }>();
  for (const r of rows) {
    const below = descendants(parentOf, r.id);
    if (below.length === 0) continue;
    out.set(r.id, { tokens: below.reduce((n, id) => n + (own.get(id) ?? 0), own.get(r.id) ?? 0), children: below.length });
  }
  return out;
}

// --- Subtasks: the Multi menu's "Subtasks" verb (owner, 2026-11-19) ----------

/** How deep a tree may go: a main task is level 1, its subtasks 2, theirs 3. */
export const MAX_DEPTH = 3;
/** How many subtasks one split may make; more is refused, never trimmed. */
export const MAX_SPLIT_ITEMS = 10;
/** How many subtasks of ONE tree may run at once, over all its levels. */
export const MAX_RUNNING_IN_TREE = 16;

/** The level of `id`: 1 for a main task, +1 per parent above it. A cycle is cut. */
export function depthOf(parentOf: ReadonlyMap<string, string>, id: string): number {
  let depth = 1;
  const seen = new Set([id]);
  for (let p = parentOf.get(id); p !== undefined && !seen.has(p); p = parentOf.get(p)) {
    seen.add(p);
    depth++;
  }
  return depth;
}

/** The main task at the top of `id`'s tree (itself when it has no parent). */
export function rootOf(parentOf: ReadonlyMap<string, string>, id: string): string {
  let root = id;
  const seen = new Set([id]);
  for (let p = parentOf.get(id); p !== undefined && !seen.has(p); p = parentOf.get(p)) {
    seen.add(p);
    root = p;
  }
  return root;
}

/**
 * A model for each of `n` subtasks: different models in turn, but only those
 * within their Spend share (wishWithinShare). None within its share: undefined
 * for every subtask, and the auto pick decides each one.
 */
export function assignProviders(
  n: number,
  eligible: readonly string[],
  shares: Readonly<Record<string, number>>,
  used: Readonly<Record<string, number>>,
): (string | undefined)[] {
  const ok = eligible.filter((id) => wishWithinShare(id, shares, used));
  return Array.from({ length: n }, (_, i) => (ok.length === 0 ? undefined : ok[i % ok.length]));
}
