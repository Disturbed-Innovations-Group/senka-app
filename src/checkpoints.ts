/**
 * Checkpoints: what a file held before a worker wrote it, so a turn can be undone.
 *
 * Every `write`, `edit` and accepted proposal records the file's previous
 * content -- or that it did not exist -- before the new bytes land, together
 * with a hash of what is about to be written. Rewinding to a turn puts back the
 * content from before that turn's FIRST write to each file.
 *
 * WHAT IT DOES NOT COVER, said here because it is the first thing anyone will
 * assume it does: changes made by a shell command (`npm install`, `git`, a
 * generator, `sed`) and by delegates in their own worktrees. Those never pass
 * through `write`/`edit`, so there is nothing recorded to put back. The rewind
 * result and the panel say so.
 *
 * NEVER OVERWRITES SOMEONE ELSE'S WORK. A file whose current content is not
 * one the session can account for has been changed by something else since --
 * the person's editor, another session, a shell command -- and putting the old
 * bytes back would silently destroy that. Such a file is a conflict. A rewind
 * with any conflict changes nothing at all unless forced: a half-applied rewind
 * leaves a tree that matches no point in history.
 *
 * "Accounted for" is three states, not one: what the session last wrote; what
 * the file held before that last write (the write was recorded and then failed
 * -- disk full, a lock -- so its bytes never landed); and the content a rewind
 * puts back (an earlier rewind already restored this file and then stopped on
 * another one). Without the second, one failed write blocks every later rewind
 * of that file; without the third, a retry blames the person for the rewind's
 * own work.
 *
 * Fails CLOSED on record: a write whose checkpoint cannot be saved is refused
 * (see tools.ts). A rewind that silently lacks one file is worse than a write
 * that says the disk is in trouble. For the same reason a damaged line in the
 * middle of the log refuses the rewind -- a lost snapshot is a file the rewind
 * would report as done and leave alone. Only a torn LAST line, the shape of a
 * crash mid-append, is dropped.
 *
 * Storage: `<root>/<session>.jsonl`, append-only like the session log. A
 * rewind does not delete lines; it appends a `rewound` line, and entries from
 * the rewound turns stop being live. A rewind that fails part-way appends
 * nothing, so it can be retried and finishes what it started.
 */

import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

/** Above this a file's previous content is not kept; rewinding it is named as not restorable. */
export const MAX_SNAPSHOT_BYTES = 2_000_000;

interface SnapLine {
  readonly k: 'snap';
  readonly at: string;
  /** The `at` of the user record whose turn made this write. */
  readonly turnAt: string;
  readonly path: string;
  /** Null: the file did not exist. Absent with `tooLarge`: not kept. */
  readonly before?: string | null;
  readonly tooLarge?: true;
  readonly afterHash: string;
}

interface RewoundLine {
  readonly k: 'rewound';
  readonly at: string;
  readonly toAt: string;
}

/**
 * The conversation was rewound to `fromAt` but the files were KEPT
 * (docs/PLAN-selektivno-vracanje.md): the snapshots of those turns stay live,
 * re-dated to `at`, so a later rewind to any earlier turn still puts them back.
 * shortcut: a rewind to a turn sent AFTER this line does not reach them; the plan's rebind-on-next-turn would.
 */
interface RebindLine {
  readonly k: 'rebind';
  readonly at: string;
  readonly fromAt: string;
}

type Line = SnapLine | RewoundLine | RebindLine;

export interface RewindConflict {
  readonly path: string;
  readonly why: string;
}

export type RewindResult =
  | {
      readonly ok: true;
      /** Files put back to their earlier content. */
      readonly restored: readonly string[];
      /** Files the rewound turns created, now removed. */
      readonly removed: readonly string[];
      /** Conflicts overridden by `force` -- their current content WAS replaced. */
      readonly forced: readonly RewindConflict[];
      /** Files a forced rewind could not put back (no earlier content kept). They hold the rewound turn's content. */
      readonly notRestored: readonly RewindConflict[];
    }
  | { readonly ok: false; readonly kind: 'conflict'; readonly conflicts: readonly RewindConflict[] }
  /** Some files were put back, then one failed. Nothing recorded as rewound; a retry continues. */
  | {
      readonly ok: false;
      readonly kind: 'partial';
      readonly restored: readonly string[];
      readonly removed: readonly string[];
      readonly failed: readonly RewindConflict[];
    }
  | { readonly ok: false; readonly kind: 'corrupt'; readonly why: string };

export interface TurnFiles {
  readonly turnAt: string;
  /** Distinct files this turn wrote. */
  readonly files: number;
  /** Distinct files a rewind to this turn would touch: this turn and every later one. */
  readonly fromHere: number;
}

export const hashText = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** What tools.ts calls before a write; bound to one session and one turn by the daemon. */
export type CheckpointSink = (absPath: string, before: string | null, after: string) => Promise<void>;

interface Parsed {
  readonly lines: Line[];
  /** Unparseable lines other than a torn last one. */
  readonly damaged: number;
}

export class Checkpoints {
  /** One chain per session, so two writes in one tool loop append in order. */
  private readonly chains = new Map<string, Promise<unknown>>();

  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private file(sessionId: string): string {
    // Session ids are uuids; anything else is refused rather than used as a path.
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(sessionId)) throw new Error(`invalid session id for checkpoints: ${sessionId}`);
    return join(this.root, `${sessionId}.jsonl`);
  }

  private serial<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(sessionId, next.catch(() => undefined));
    return next;
  }

  sink(sessionId: string, turnAt: string): CheckpointSink {
    return (absPath, before, after) => this.record(sessionId, turnAt, absPath, before, after);
  }

  record(sessionId: string, turnAt: string, absPath: string, before: string | null, after: string): Promise<void> {
    const big = before !== null && Buffer.byteLength(before, 'utf8') > MAX_SNAPSHOT_BYTES;
    const line: SnapLine = {
      k: 'snap',
      at: new Date().toISOString(),
      turnAt,
      path: absPath,
      ...(big ? { tooLarge: true as const } : { before }),
      afterHash: hashText(after),
    };
    return this.serial(sessionId, async () => {
      const f = this.file(sessionId);
      await mkdir(dirname(f), { recursive: true });
      await appendFile(f, `${JSON.stringify(line)}\n`, 'utf8');
    });
  }

  private async parse(sessionId: string): Promise<Parsed> {
    let text: string;
    try {
      text = await readFile(this.file(sessionId), 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { lines: [], damaged: 0 };
      throw e;
    }
    const raw = text.split('\n').filter((l) => l.trim() !== '');
    const lines: Line[] = [];
    let damaged = 0;
    for (const [i, l] of raw.entries()) {
      try {
        lines.push(JSON.parse(l) as Line);
      } catch {
        // A torn LAST line is a crash mid-append: one record lost. Anywhere
        // else it is damage, and counted -- see the header.
        if (i !== raw.length - 1) damaged++;
      }
    }
    return { lines, damaged };
  }

  private static liveOf(lines: readonly Line[]): SnapLine[] {
    let live: SnapLine[] = [];
    for (const l of lines) {
      if (l.k === 'snap') live.push(l);
      else if (l.k === 'rewound') live = live.filter((s) => s.turnAt < l.toAt);
      else if (l.k === 'rebind') live = live.map((s) => (s.turnAt >= l.fromAt ? { ...s, turnAt: l.at } : s));
    }
    return live;
  }

  /** A conversation-only rewind: the files stay as they are, and their snapshots stay live (RebindLine). */
  rebind(sessionId: string, fromAt: string): Promise<void> {
    return this.serial(sessionId, async () => {
      const line: RebindLine = { k: 'rebind', at: new Date().toISOString(), fromAt };
      await mkdir(this.root, { recursive: true });
      await appendFile(this.file(sessionId), `${JSON.stringify(line)}\n`, 'utf8');
    });
  }

  /** Snapshots still in effect: not belonging to a turn an earlier rewind already undid. */
  async live(sessionId: string): Promise<SnapLine[]> {
    return Checkpoints.liveOf((await this.parse(sessionId)).lines);
  }

  /** Per turn, how many files it wrote and how many a rewind to it would touch. For the panel. */
  async turns(sessionId: string): Promise<TurnFiles[]> {
    const live = await this.live(sessionId);
    const turnAts = [...new Set(live.map((s) => s.turnAt))].sort();
    return turnAts.map((turnAt) => ({
      turnAt,
      files: new Set(live.filter((s) => s.turnAt === turnAt).map((s) => s.path)).size,
      fromHere: new Set(live.filter((s) => s.turnAt >= turnAt).map((s) => s.path)).size,
    }));
  }

  /**
   * Put every file back to what it held before the turn at `toAt` first wrote it.
   * All or nothing unless `force`: see the header.
   */
  rewind(sessionId: string, toAt: string, force = false): Promise<RewindResult> {
    return this.serial(sessionId, async (): Promise<RewindResult> => {
      const parsed = await this.parse(sessionId);
      if (parsed.damaged > 0) {
        return {
          ok: false,
          kind: 'corrupt',
          why: `the checkpoint log has ${parsed.damaged} damaged line${parsed.damaged === 1 ? '' : 's'}; a rewind could miss files and report them as done`,
        };
      }
      const undo = Checkpoints.liveOf(parsed.lines).filter((s) => s.turnAt >= toAt);

      // Per path: the FIRST snapshot holds the content to restore, the LAST one
      // what the session believes is on disk now.
      const plan = new Map<string, { first: SnapLine; last: SnapLine }>();
      for (const s of undo) {
        const p = plan.get(s.path);
        plan.set(s.path, p === undefined ? { first: s, last: s } : { first: p.first, last: s });
      }

      const conflicts: RewindConflict[] = [];
      const notRestorable: RewindConflict[] = [];
      for (const [path, { first, last }] of plan) {
        if (first.tooLarge === true) {
          notRestorable.push({ path, why: `its earlier content was over ${MAX_SNAPSHOT_BYTES} bytes and was not kept` });
          continue;
        }
        const current = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
        if (!accountedFor(current, first, last)) {
          conflicts.push({ path, why: current === null ? 'deleted since the session wrote it' : 'changed by something else since the session wrote it' });
        }
      }
      if (!force && conflicts.length + notRestorable.length > 0) {
        return { ok: false, kind: 'conflict', conflicts: [...conflicts, ...notRestorable] };
      }

      const restored: string[] = [];
      const removed: string[] = [];
      const failed: RewindConflict[] = [];
      for (const [path, { first }] of plan) {
        if (first.tooLarge === true) continue; // named in notRestored
        try {
          if (first.before === null || first.before === undefined) {
            await rm(path, { force: true });
            removed.push(path);
          } else {
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, first.before, 'utf8');
            restored.push(path);
          }
        } catch (e) {
          failed.push({ path, why: (e as Error).message });
        }
      }
      // Not recorded as rewound: the snapshots stay live, and a retry finds
      // the files already put back as "accounted for" and finishes the rest.
      if (failed.length > 0) return { ok: false, kind: 'partial', restored, removed, failed };

      const line: RewoundLine = { k: 'rewound', at: new Date().toISOString(), toAt };
      await mkdir(this.root, { recursive: true });
      await appendFile(this.file(sessionId), `${JSON.stringify(line)}\n`, 'utf8');
      return { ok: true, restored, removed, forced: force ? conflicts : [], notRestored: notRestorable };
    });
  }
}

/** Is the file in a state the session can explain? See the header for the three states. */
function accountedFor(current: string | null, first: SnapLine, last: SnapLine): boolean {
  if (current === null) {
    // Already removed by an earlier, interrupted rewind; or the last write
    // created it and never landed.
    return first.before === null || last.before === null;
  }
  return (
    hashText(current) === last.afterHash ||
    (typeof last.before === 'string' && current === last.before) ||
    (typeof first.before === 'string' && current === first.before)
  );
}
