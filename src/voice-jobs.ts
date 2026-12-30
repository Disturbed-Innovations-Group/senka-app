/** Local receipts for approved work. Never copy the conversation or the task into this file. */
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RouteAnswer } from './mcp-server.ts';
import type { Store, Record_ } from './state.ts';
import { isTurnNote, sessionState } from './session-state.ts';

interface Receipt {
  key: string;
  source: string | null;
  session: string;
  at: string;
  ready?: string;
  notified?: boolean;
  spoken?: boolean;
  covered?: boolean;
}

type Post = (path: string, body: unknown) => Promise<RouteAnswer>;

/** An order that did NOT start, with the reason the owner is told -- unlike a lost answer, whose outcome nobody knows. */
export class Refused extends Error {
  readonly sr: string;
  constructor(en: string, sr: string) {
    super(en);
    this.sr = sr;
  }
}
const validId = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v);
const validKey = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9-]{36}$/.test(v);

function result(records: readonly Record_[], key: string) {
  const user = records.find(r => r.t === 'user' && r.voiceOrder === key);
  if (user?.t !== 'user' || (user.midTurn && records.some(r => r.t === 'dropped' && r.ats.includes(user.at)))) return null;
  const flush = records.findLast(r => r.t === 'flush' && r.ats.includes(user.at));
  let lastStep: string | undefined;
  for (const r of records.slice(records.indexOf(flush ?? user) + 1)) {
    if (r.t === 'plan') lastStep = r.steps.findLast(s => s.state === 'done')?.text;
    if ((r.t === 'user' && !r.midTurn) || r.t === 'flush') break;
    if (r.t === 'outcome' && !isTurnNote(r.status)) return { user, outcome: r, lastStep };
  }
  return { user, outcome: null, lastStep };
}

export class VoiceJobs {
  private readonly file: string;
  private list?: Receipt[];
  private tail: Promise<void> = Promise.resolve();
  private readonly listening = new Map<string, number>();
  private readonly speaking = new Map<string, { call: string; until: number }>();

  constructor(root: string) {
    this.file = join(root, 'voice-jobs.json');
  }

  // Serialize the reservation with dispatch. A lost response may be queried, never blindly re-sent.
  private change<T>(fn: (rows: Receipt[]) => Promise<T>): Promise<T> {
    const run = this.tail.then(async () => {
      if (!this.list) {
        const data = await readFile(this.file, 'utf8').catch((e: NodeJS.ErrnoException) => {
          if (e.code === 'ENOENT') return '[]';
          throw e;
        });
        const rows = JSON.parse(data);
        if (!Array.isArray(rows) || !rows.every(r => validKey(r?.key) && (r.source === null || validId(r.source)) && validId(r.session) && typeof r.at === 'string')) throw new Error('invalid voice receipts');
        this.list = rows;
      }
      const next = this.list.map(r => ({ ...r }));
      const answer = await fn(next);
      if (JSON.stringify(next) !== JSON.stringify(this.list)) await this.save(next);
      return answer;
    });
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  private async save(rows: Receipt[]) {
    await writeFile(this.file + '.tmp', JSON.stringify(rows), 'utf8');
    await rename(this.file + '.tmp', this.file);
    this.list = rows.map(r => ({ ...r }));
  }

  forget(id: string) {
    return this.change(async rows => {
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (r.source === id || r.session === id) {
          this.speaking.delete(r.key);
          rows.splice(i, 1);
        }
      }
    });
  }

  /** `discard` removes a session this order opened and then could not start, so no empty one is left behind. */
  submit(b: Record<string, unknown>, store: Store, post: Post, discard?: (id: string) => Promise<unknown>) {
    let empty: string | undefined;
    return this.change(async rows => {
      const { key, source, target, task, repo } = b;
      if (!validKey(key) || (source !== null && !validId(source)) || !validId(target) || typeof task !== 'string' ||
          !task.trim() || task.trim().startsWith('/') || task.length > 12000 ||
          (repo !== undefined && typeof repo !== 'string') || (source === null && b.child === true)) throw new Error('invalid order');
      if (source !== null) {
        const origin = await store.load(source);
        if (!origin || origin.done) throw new Refused('The conversation this talk belongs to is closed.', 'Razgovor iz kog govoriš je zatvoren.');
      }
      let row = rows.find(r => r.key === key);
      if (!row) {
        let session = target;
        if (target === 'new') {
          // No title: it is named from the task like any other session (session-title.ts); the rail marks it Voice.
          const opened = await post('/api/session', {
            ...(repo ? { workDir: repo } : {}), ...(b.child === true && source !== null ? { parent: source } : {}),
            seedMessage: task, goal: task, doneWhen: 'The requested result was opened and verified.',
          });
          const id = (opened.body as { id?: unknown })?.id;
          if (opened.status !== 200 || !validId(id)) {
            const why = (opened.body as { error?: unknown })?.error;
            throw new Refused('A new session could not be opened' + (typeof why === 'string' ? ': ' + why : '.'), 'Nova sesija nije mogla da se otvori.');
          }
          session = id;
        }
        const snap = await store.load(session);
        if (!snap || snap.done) throw new Refused('That session is closed or gone.', 'Ta sesija je zatvorena ili više ne postoji.');
        row = { key, source, session, at: new Date().toISOString() };
        rows.push(row);
        await this.save(rows);
        const sent = await post('/api/session/' + session + '/send', { text: task, detach: true, voiceOrder: key });
        // A refusal is an answer: nothing started, so the receipt goes and a later order may try again.
        // A LOST answer (post throws) keeps the receipt above and is never re-sent.
        if (sent.status >= 300 && !(await store.load(session))?.records.some(r => r.t === 'user' && r.voiceOrder === key)) {
          rows.splice(rows.indexOf(row), 1);
          await this.save(rows);
          if (target === 'new') empty = session;
          throw (sent.body as { restarting?: unknown })?.restarting === true
            ? new Refused('Senka is waiting to restart, so new work cannot start right now.', 'Senka čeka restart, pa novi posao sada ne može da krene.')
            : new Refused('The session did not take the task.', 'Sesija nije primila zadatak.');
        }
      }
      if (row.source !== source || (target !== 'new' && target !== row.session)) throw new Error('wrong order');
      const snap = await store.load(row.session);
      const saved = snap && !snap.done && result(snap.records, key);
      if (!saved || saved.user.text !== task) throw new Error('no matching receipt');
      return { ok: true, session: row.session, at: saved.user.at };
    }).catch(async (e: unknown) => {
      // Outside the queue above: removing a session calls forget(), which waits for that queue.
      if (empty !== undefined) await discard?.(empty).catch((x: unknown) => console.error(`voice: the session ${empty} opened for an order that did not start was not removed -- ${String(x)}`));
      throw e;
    });
  }

  // Called only after the daemon's own background, plan and merge checks.
  completed(id: string, store: Store, began: string) {
    return this.change(async rows => {
      const pending = rows.filter(r => r.session === id && !r.ready);
      if (!pending.length) return false;
      const snap = await store.load(id);
      if (!snap || snap.done) return false;
      let matched = false;
      for (const row of pending) {
        const found = result(snap.records, row.key);
        if (!found?.outcome || !found.outcome.report.trim() || found.outcome.at < began || found.outcome.status !== 'done' || found.outcome.proof === 'unverified' ||
            sessionState({ last: found.outcome, running: false, heldProposal: false }).state !== 'done') continue;
        row.ready = found.outcome.at;
        // A correction picked up by the same turn gets the same answer, once.
        row.covered = rows.some(other => other !== row && other.session === id && other.ready === row.ready);
        matched = true;
      }
      return matched;
    });
  }

  notices() {
    return this.change(async rows => {
      for (const [call, until] of this.listening) if (until <= Date.now()) this.listening.delete(call);
      if (this.listening.size) return [];
      return rows.filter(r => r.ready && !r.covered && !r.spoken && !r.notified).map(({ key, session }) => ({ key, session }));
    });
  }

  update(b: Record<string, unknown>, store: Store, running: (id: string) => boolean) {
    return this.change(async rows => {
      const { op, call, key } = b;
      if (op === 'notified') {
        const row = rows.find(r => r.key === key);
        if (row?.ready) row.notified = true;
        return { ok: true };
      }
      if (!validKey(call)) throw new Error('invalid call');
      if (op === 'close' || op === 'spoken') {
        for (const row of rows) {
          if (this.speaking.get(row.key)?.call !== call) continue;
          if (op === 'spoken' && row.key !== key) continue;
          if (op === 'spoken') row.spoken = true;
          this.speaking.delete(row.key);
        }
        if (op === 'close') this.listening.delete(call);
        return { ok: true };
      }
      if (op !== 'poll') throw new Error('unknown operation');
      const now = Date.now();
      this.listening.set(call, now + 20000);
      const jobs = [];
      for (const r of rows.slice().reverse()) {
        if (r.covered || (r.spoken && jobs.length > 0)) continue;
        const snap = await store.load(r.session);
        if (!snap || snap.done) continue;
        const found = result(snap.records, r.key);
        if (!found) continue;
        const last = found.outcome;
        const st = sessionState({ running: !last && running(r.session), heldProposal: false, last });
        const state = st.state === 'done' && !r.ready ? (running(r.session) ? 'running' : 'unverified') : st.state;
        const lease = this.speaking.get(r.key);
        const deliver = !!r.ready && state === 'done' && last?.at === r.ready && !r.spoken && (!lease || lease.call === call || lease.until <= now);
        if (deliver) this.speaking.set(r.key, { call, until: now + 60000 });
        jobs.push({ key: r.key, session: r.session, source: r.source, task: found.user.text.slice(0, 140),
          state, why: st.why, lastStep: found.lastStep, report: last?.report.slice(0, 3000) ?? '', deliver });
      }
      return { ok: true, jobs };
    });
  }
}
