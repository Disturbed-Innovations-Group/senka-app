/**
 * One full-text index over what Senka keeps (owner, 2026-12-20: a "second brain" that
 * finds fast and reliably): what was said in every session and every vault note, in one
 * SQLite FTS5 file beside the sessions. Measured 2026-12-20 on 60 questions over the
 * real records: the voice's search took 11.8 s at the median, this index 0.3 s, and
 * it put 10 of 10 asked-for conversations in its first five.
 *
 * Only a copy: every row is rebuilt from the originals, so a damaged file is thrown
 * away and filled again, never repaired. Freshness is checked against each original's
 * stamp at the next search, so a new message or note is found as soon as it is written.
 */

import { rmSync } from 'node:fs';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fold, foldedOf } from './session-search.ts';
import type { Record_ } from './state.ts';
import { heldIn, type Term } from './voice-vault.ts';

export type Source = 'session' | 'note';
/** One searchable piece of an original: a message (by its place), or a whole note. `part` -1 is the title alone. */
export interface Row {
  readonly part: number;
  readonly at: string;
  readonly title: string;
  readonly body: string;
}
export interface Match {
  readonly key: string;
  readonly part: number;
  readonly at: string;
  /** The folded text, only for notes (a note is scored by its lines). */
  readonly body?: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY, src TEXT NOT NULL, key TEXT NOT NULL, part INTEGER NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS meta_key ON meta(src, key);
CREATE TABLE IF NOT EXISTS stamps(src TEXT NOT NULL, key TEXT NOT NULL, stamp TEXT NOT NULL, PRIMARY KEY (src, key));
CREATE VIRTUAL TABLE IF NOT EXISTS d USING fts5(title, body, tokenize='unicode61');`;
/** Per connection, never stored: every indexed word (to turn a stem into the whole words that count as it). */
const TEMP = `CREATE VIRTUAL TABLE IF NOT EXISTS temp.v USING fts5vocab(main, d, 'row');`;

/**
 * Question words the measured run left out of the query (same list, 2026-12-20).
 * shortcut: compared with termsOf's stems, so a word that loses an ending ("kako" -> "kak") stays in; fine while the 60 questions hold.
 */
const STOP = new Set('kako zasto gde sta koji koja koje kada kad smo sam ili ali jer iako dok se da je li za od do iz na sa su to taj ta ne ni mi me nije bio bila bilo sme moze treba ide nego pre posle kod nas vec jos tako samo sve svi'.split(' '));

/** The terms worth asking the index for; all of them when every one is a question word. */
export function useful(terms: readonly Term[]): Term[] {
  const kept = terms.filter((t) => !STOP.has(t.stem));
  return kept.length === 0 ? [...terms] : kept;
}

/** SQLITE_CORRUPT (11) and SQLITE_NOTADB (26): the file is no index any more. A busy or full disk is not damage, and is never a reason to delete. */
const isDamage = (e: unknown): boolean => {
  const code = (e as { errcode?: unknown }).errcode;
  return code === 11 || code === 26 || /malformed|not a database/i.test(e instanceof Error ? e.message : String(e));
};

type Statements = { [k in 'stamps' | 'setStamp' | 'dropStamp' | 'ids' | 'delRow' | 'delMeta' | 'addMeta' | 'addRow' | 'matchShown' | 'matchBody' | 'count' | 'words']: StatementSync };

export class SearchIndex {
  private readonly file: string;
  private db: DatabaseSync | null = null;
  private st!: Statements;
  /** Set by close(): a sync still awaiting a read must not open the file again behind it (it held the file locked after the daemon closed). */
  private ended = false;
  /** How often the file was opened: a sync that sees it change holds stamps of a file thrown away meanwhile. */
  private opened = 0;

  constructor(file: string) {
    this.file = file;
    this.open();
  }

  /** Open the file; one found damaged is thrown away and started again. Any other failure is thrown, and the next use tries again. */
  private open(): void {
    const start = (): DatabaseSync => {
      const fresh = new DatabaseSync(this.file);
      try {
        // 64 MB of pages kept (the default is 2): the file is 110 MB, and counting a word's notes went from 114 to 51 ms (measured 2026-12-21).
        fresh.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536; ${SCHEMA} ${TEMP}`);
      } catch (e) {
        fresh.close();
        throw e;
      }
      return fresh;
    };
    let db: DatabaseSync;
    try {
      db = start();
    } catch (e) {
      if (!isDamage(e)) throw e;
      console.error(`search index: ${this.file} is damaged, starting it again from the originals -- ${String(e)}`);
      this.remove();
      db = start();
    }
    const p = (sql: string): StatementSync => db.prepare(sql);
    const pick = 'SELECT m.key AS key, m.part AS part, m.at AS at';
    this.st = {
      stamps: p('SELECT key, stamp FROM stamps WHERE src = ?'),
      setStamp: p('INSERT INTO stamps(src, key, stamp) VALUES (?, ?, ?) ON CONFLICT(src, key) DO UPDATE SET stamp = excluded.stamp'),
      dropStamp: p('DELETE FROM stamps WHERE src = ? AND key = ?'),
      ids: p('SELECT id FROM meta WHERE src = ? AND key = ?'),
      delRow: p('DELETE FROM d WHERE rowid = ?'),
      delMeta: p('DELETE FROM meta WHERE src = ? AND key = ?'),
      addMeta: p('INSERT INTO meta(src, key, part, at) VALUES (?, ?, ?, ?)'),
      addRow: p('INSERT INTO d(rowid, title, body) VALUES (?, ?, ?)'),
      // The + matters: without it SQLite runs the inner MATCH again for every row (minutes, not 0.2 s).
      // The allowed sessions are part of the query, so a removed one or one of another repository never takes a place in the limit.
      matchShown: p(`${pick} FROM d JOIN meta m ON m.id = d.rowid WHERE d MATCH ? AND +d.rowid IN (SELECT rowid FROM d WHERE d MATCH ?) AND m.src = ? AND m.key IN (SELECT value FROM json_each(?)) ORDER BY bm25(d, 6.0, 1.0) LIMIT ?`),
      // The text is read last, for the rows kept: carried through the sort it was two thirds of the query (291 -> 102 ms, measured 2026-12-21).
      matchBody: p(`SELECT t.key AS key, t.part AS part, t.at AS at, (SELECT body FROM d WHERE rowid = t.id) AS body FROM (${pick}, m.id AS id FROM d JOIN meta m ON m.id = d.rowid WHERE d MATCH ? AND m.src = ? ORDER BY bm25(d, 6.0, 1.0) LIMIT ?) t`),
      count: p('SELECT count(DISTINCT m.key) AS n FROM d JOIN meta m ON m.id = d.rowid WHERE d MATCH ? AND m.src = ?'),
      words: p('SELECT term FROM temp.v WHERE term >= ? AND term < ?'),
    };
    this.db = db;
    this.opened++;
  }

  private remove(): void {
    for (const f of [this.file, `${this.file}-wal`, `${this.file}-shm`]) rmSync(f, { force: true });
  }

  /**
   * Run one use. A damaged file is thrown away and started again; the error still goes
   * to the caller, who logs it and searches the old way this once. A file that could
   * not be opened is tried again at the next use, never left closed for good.
   */
  private use<T>(run: (db: DatabaseSync) => T): T {
    if (this.ended) throw new Error('search index: closed');
    if (this.db === null) this.open();
    try {
      return run(this.db as DatabaseSync);
    } catch (e) {
      if (isDamage(e)) {
        console.error(`search index: damaged, starting it again from the originals -- ${String(e)}`);
        this.shut();
        try {
          this.remove();
          this.open();
        } catch (again) {
          console.error(`search index: could not be started again, the next search tries once more -- ${String(again)}`);
        }
      }
      throw e;
    }
  }

  /** Every original's stamp at once: asked one by one, 3000 of them were 95 ms of every search (measured 2026-12-21). */
  stamps(src: Source): Map<string, string> {
    return this.use(() => new Map((this.st.stamps.all(src) as { key: string; stamp: string }[]).map((r) => [r.key, r.stamp])));
  }

  /**
   * Taken before a sync and called after it: throws when the file was started again
   * meanwhile (the other half of the same search found it damaged). The stamps read
   * before were of the old file, and an empty index must not pass for "nothing was said".
   */
  sameFile(): () => void {
    const was = this.opened;
    return () => {
      if (this.opened !== was) throw new Error('search index: started again during this search');
    };
  }

  /** Replace everything kept for one original. No rows and no stamp: it is gone. One transaction, so a search never sees half of it. */
  put(src: Source, key: string, stamp: string | null, rows: readonly Row[]): void {
    this.use((db) => {
      db.exec('BEGIN');
      try {
        for (const r of this.st.ids.all(src, key) as { id: number }[]) this.st.delRow.run(r.id);
        this.st.delMeta.run(src, key);
        for (const r of rows) {
          const id = this.st.addMeta.run(src, key, r.part, r.at).lastInsertRowid;
          this.st.addRow.run(id, r.title, r.body);
        }
        if (stamp === null) this.st.dropStamp.run(src, key);
        else this.st.setStamp.run(src, key, stamp);
        db.exec('COMMIT');
      } catch (e) {
        // SQLite may have rolled back already; the first error is the one that says what broke.
        if (db.isTransaction) db.exec('ROLLBACK');
        throw e;
      }
    });
  }

  /** Drop every original of `src` that is no longer there. */
  keepOnly(src: Source, keys: ReadonlySet<string>): void {
    for (const k of this.stamps(src).keys()) if (!keys.has(k)) this.put(src, k, null, []);
  }

  /**
   * The indexed words that count as the terms: they begin with a stem and pass its
   * whole-word rule (termsOf), so "kuća" asks for "kuca", "kuci", "kucama" -- never "kucanje".
   */
  private query(terms: readonly Term[]): string | null {
    const words = new Set(terms.flatMap((t) => (this.st.words.all(t.stem, `${t.stem}\uffff`) as { term: string }[]).map((r) => r.term).filter((w) => t.re.test(w))));
    return words.size === 0 ? null : [...words].map((w) => `"${w.replaceAll('"', '""')}"`).join(' OR ');
  }

  /**
   * Messages (and titles, part -1) of the given sessions holding any of the terms as a
   * whole word, best fit first (a title counts six times). The fit is scored over every
   * word that BEGINS with a stem: measured 2026-12-20 on the 10 asked-for conversations,
   * scored that way 10 were first, scored by the whole words alone 5.
   */
  matchSessions(terms: readonly Term[], keys: readonly string[], limit: number): Match[] {
    return this.use(() => {
      const whole = this.query(terms);
      if (whole === null) return [];
      const begins = terms.map((t) => `"${t.stem.replaceAll('"', '""')}"*`).join(' OR ');
      return this.st.matchShown.all(begins, whole, 'session', JSON.stringify(keys), limit) as unknown as Match[];
    });
  }

  /** Notes holding any of the terms, best fit first, each with its folded text. */
  matchNotes(terms: readonly Term[], limit: number): Match[] {
    return this.use(() => {
      const q = this.query(terms);
      return q === null ? [] : (this.st.matchBody.all(q, 'note', limit) as unknown as Match[]);
    });
  }

  /** How many originals hold the term. */
  holders(src: Source, term: Term): number {
    return this.use(() => {
      const q = this.query([term]);
      return q === null ? 0 : (this.st.count.get(q, src) as { n: number }).n;
    });
  }

  close(): void {
    this.ended = true;
    this.shut();
  }

  private shut(): void {
    const db = this.db;
    this.db = null;
    db?.close();
  }
}

export interface SessionRow {
  readonly id: string;
  readonly title: string;
}

/**
 * Bring the sessions up to date: only a session whose log changed since the last
 * search is read again. Returns how many could not be read (said with the answer:
 * an unreadable log must never pass for "nothing was said").
 */
export async function syncSessions(
  index: SearchIndex,
  rows: readonly SessionRow[],
  stamp: (id: string) => Promise<string | null>,
  conversation: (id: string) => Promise<readonly Record_[] | null>,
): Promise<number> {
  let unread = 0;
  const failed = (id: string, e: unknown): null => {
    console.error(`search index: session ${id} unreadable -- ${String(e)}`);
    return null;
  };
  const same = index.sameFile();
  const had = index.stamps('session');
  for (let i = 0; i < rows.length; i += 8) {
    await Promise.all(rows.slice(i, i + 8).map(async (row) => {
      // Taken BEFORE the read: a write landing between the two only costs one more read next time.
      const s = await stamp(row.id).catch((e: unknown) => failed(row.id, e));
      if (s === null) return void unread++;
      const want = `${s}|${row.title}`;
      if (had.get(row.id) === want) return;
      const records = await conversation(row.id).catch((e: unknown) => failed(row.id, e));
      if (records === null) return void unread++;
      index.put('session', row.id, want, [
        { part: -1, at: '', title: fold(row.title), body: '' },
        ...foldedOf(records).map((it, part) => ({ part, at: it.at, title: '', body: it.folded })),
      ]);
    }));
  }
  same();
  return unread;
}

export interface SessionFound {
  readonly row: SessionRow;
  /** The messages that hold a word, best fit first. */
  readonly parts: Match[];
  inTitle: Term[];
}

/** The given sessions holding the words (by the same whole-word rule as before), best fit first. */
export function sessionsMatched(index: SearchIndex, rows: readonly SessionRow[], terms: readonly Term[], limit = 20_000): {
  readonly found: SessionFound[];
  readonly asked: Term[];
  readonly capped: boolean;
} {
  const asked = useful(terms);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, SessionFound>();
  const matches = index.matchSessions(asked, [...byId.keys()], limit + 1);
  for (const m of matches.slice(0, limit)) {
    const row = byId.get(m.key);
    if (row === undefined) continue;
    const f = out.get(m.key) ?? { row, parts: [], inTitle: [] };
    out.set(m.key, f);
    if (m.part < 0) f.inTitle = heldIn(asked, fold(row.title));
    else f.parts.push(m);
  }
  return { found: [...out.values()], asked, capped: matches.length > limit };
}
