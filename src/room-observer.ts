/**
 * The Copilot room's observations (copilot-room.ts): after every Copilot turn,
 * one short, redacted record of what was asked, what was done and how it ended
 * goes to the team's Senka Cloud (record_room_observations); and a `remember`
 * the person asked for goes there as a proposal to the room's skills
 * (propose_team_skill_change). Once a day the owner's Senka reads them all and
 * proposes how the room's skills should improve (room-digest.ts) -- the team's
 * use is what the room learns from.
 *
 * Kept on disk until the cloud took it, so a restart, an offline hour or a
 * person not signed in yet loses nothing: the queue is sent when it can be.
 * Each record carries the team it happened in and goes only to that team.
 * Bounded (QUEUE_MAX): a Senka that is never signed in keeps the newest
 * records, never an ever-growing file -- and says so.
 *
 * A record the cloud REFUSES (a check it breaks) is moved to
 * `room-rejected.json` and logged every time, never retried forever in front of
 * the good ones. Nothing here ever throws into the turn that produced a record.
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { RoomObservation } from './cloud.ts';
import type { CopilotTurn, RememberItem } from './copilot-bridge.ts';
import { redactValue } from './share-redact.ts';

/** Records kept while the cloud cannot take them; the oldest go first. */
export const QUEUE_MAX = 500;
/** An observation's `actions`, serialised, stay under the table's 8 KB check with room to spare. */
const ACTIONS_MAX_BYTES = 6000;
const GENERATORS = new Set(['image', 'video', 'audio', 'model', 'storyboard']);

export interface ObserverCloud {
  /** The picked team, or null when not signed in / none picked: then nothing is sent and the queues wait. */
  teamOrNull(): string | null;
  recordObservations(team: string, rows: readonly RoomObservation[]): Promise<{ recorded: number; rejected: readonly { turn_ref: string; error: string }[] }>;
  /** For the CURRENT team (cloud.ts requireTeam); only queued proposals of that team are sent. */
  propose(p: { skill: string; title: string; change: string; why: string; source?: 'member' | 'senka' }): Promise<string>;
}

/** How a Copilot turn ended, as the bridge saw it. */
export type TurnEnd =
  | {
      readonly ok: true;
      readonly reply: string;
      readonly actions: readonly unknown[];
      /** What took effect (plan A1): the page's receipt plus what the server dropped. Absent: nothing was checked. */
      readonly receipt?: {
        readonly applied: number;
        readonly rejected: readonly string[];
        readonly dropped: readonly string[];
        readonly missing?: true;
        readonly saveError?: string;
      };
    }
  | { readonly ok: false; readonly error: string };

/** The model the generator had picked, from its state, when it names one. */
function modelOf(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null) return undefined;
  const o = state as Record<string, unknown>;
  for (const k of ['model', 'selectedModel', 'modelId', 'engine']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim() !== '') return v.trim().slice(0, 80);
  }
  return undefined;
}

/** An action, small: its type and its short fields, never a long prompt or a data URL. */
function smallAction(a: unknown): unknown {
  if (typeof a !== 'object' || a === null) return a;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v.startsWith('data:') ? '[data]' : v.length > 300 ? `${v.slice(0, 300)}…` : v;
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
  }
  return out;
}

/** As many of the actions as fit ACTIONS_MAX_BYTES, in order; a cut is marked by a last entry. */
function boundedActions(actions: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  let bytes = 2;
  for (const a of actions.slice(0, 20).map(smallAction)) {
    const size = Buffer.byteLength(JSON.stringify(a), 'utf8') + 1;
    if (bytes + size > ACTIONS_MAX_BYTES) {
      out.push({ type: '[cut]', left: actions.length - out.length });
      break;
    }
    out.push(a);
    bytes += size;
  }
  return out;
}

const actorOf = (turn: CopilotTurn): string =>
  typeof turn.actorUserId === 'string' && turn.actorUserId !== '' ? turn.actorUserId.slice(0, 64) : 'owner';

/** `partial` with the reason when not every action took effect, or when the page never said (never read as success). */
function receiptOutcome(r: Extract<TurnEnd, { ok: true }>['receipt']): Pick<RoomObservation, 'outcome' | 'correction'> {
  if (r === undefined) return { outcome: 'done' };
  const why = [
    ...(r.rejected.length > 0 ? [`the page rejected: ${r.rejected.join('; ')}`] : []),
    ...(r.dropped.length > 0 ? [`the server dropped: ${r.dropped.join('; ')}`] : []),
    ...(r.missing === true ? ['receipt: missing -- the page did not report what it applied'] : []),
    ...(r.saveError !== undefined ? [`not saved: ${r.saveError}`] : []),
  ];
  return why.length === 0 ? { outcome: 'done' } : { outcome: 'partial', correction: why.join(' | ').slice(0, 1000) };
}

/** One observation from one turn. Redacted here, before it is ever written to disk. */
export function observationFrom(turn: CopilotTurn, end: TurnEnd, at: string): RoomObservation {
  const generator = GENERATORS.has(turn.generator) ? (turn.generator as RoomObservation['generator']) : 'other';
  const model = modelOf(turn.request.currentState);
  const base = {
    // The app's thread first: the digest reads a thread's turns in order,
    // which is how it sees a person correcting the answer before.
    turn_ref: `${turn.threadId.slice(0, 27)}:${turn.id.slice(0, 36)}`,
    actor: actorOf(turn),
    generator,
    ...(model !== undefined ? { model } : {}),
    request: String(turn.request.userMessage ?? '').slice(0, 2000),
    skills: [],
    at,
  };
  const row: RoomObservation = end.ok
    ? { ...base, answer: end.reply.slice(0, 2000), actions: boundedActions(end.actions), ...receiptOutcome(end.receipt) }
    : { ...base, answer: '', actions: [], outcome: 'failed', correction: `the turn failed: ${end.error}`.slice(0, 1000) };
  return redactValue(row);
}

/** A `remember` as a proposal: who asked is said in its reason, since the host's account sends it. */
export function proposalFrom(turn: CopilotTurn, item: RememberItem): { skill: string; title: string; change: string; why: string } {
  const who = actorOf(turn) === 'owner' ? 'the owner' : `team member ${actorOf(turn)}`;
  return redactValue({
    skill: item.skill,
    title: item.title,
    change: item.change,
    why: `${item.why}${item.why === '' ? '' : ' -- '}asked to remember by ${who} in the ${turn.generator} Copilot`.slice(0, 2000),
  });
}

/** What the queue holds: the record and the team it happened in (null: no team was picked then). */
interface Queued<T> {
  readonly team: string | null;
  readonly item: T;
}

let tmpSeq = 0;

/**
 * A list on disk, sent to the cloud a batch at a time. Every operation runs
 * after the previous one finished (`serial`), so a push during a send can
 * neither interleave two writes nor cut records out from under it.
 */
class DiskQueue<T> {
  private items: Queued<T>[] | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly label: string;
  private readonly log: (reason: string, line: string) => void;

  constructor(file: string, label: string, log: (reason: string, line: string) => void) {
    this.file = file;
    this.label = label;
    this.log = log;
  }

  private serial<R>(work: () => Promise<R>): Promise<R> {
    const run = this.chain.then(work, work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async load(): Promise<Queued<T>[]> {
    if (this.items !== null) return this.items;
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (e) {
      // Only "not there" is an empty queue. Anything else (a file held by an
      // antivirus scan) is thrown: the next attempt reads it again, and nothing
      // is written over it meanwhile.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return (this.items = []);
      throw new Error(`${this.file} could not be read: ${(e as Error).message}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      // Not JSON: set aside under a new name, then start empty. A rename that
      // fails throws -- the file is never overwritten with an empty queue.
      const aside = `${this.file}.bad-${Date.now()}`;
      await rename(this.file, aside);
      this.log(`bad:${aside}`, `room ${this.label}: ${this.file} was not JSON (${(e as Error).message}); moved to ${aside}, starting empty`);
      return (this.items = []);
    }
    this.items = Array.isArray(parsed) ? (parsed as Queued<T>[]) : [];
    return this.items;
  }

  private async save(): Promise<void> {
    const tmp = `${this.file}.${process.pid}.${++tmpSeq}.tmp`;
    await writeFile(tmp, JSON.stringify(this.items ?? []), 'utf8');
    await rename(tmp, this.file);
  }

  push(team: string | null, item: T): Promise<void> {
    return this.serial(async () => {
      const q = await this.load();
      q.push({ team, item });
      if (q.length > QUEUE_MAX) {
        const dropped = q.length - QUEUE_MAX;
        q.splice(0, dropped);
        this.log(`overflow:${this.label}`, `room ${this.label}: queue over ${QUEUE_MAX}, the ${dropped} oldest UNSENT record(s) dropped (not signed in to the team cloud?)`);
      }
      await this.save();
    });
  }

  /**
   * Send `team`'s records (and those queued with no team) `batch` at a time.
   * `send` answers which of a batch the cloud refused; those go to `reject`.
   * Records of another team stay and are counted. Throws what `send` threw.
   */
  drain(team: string, batch: number, send: (items: readonly T[]) => Promise<readonly { index: number; error: string }[]>, reject: (items: readonly T[], why: readonly string[]) => Promise<void>): Promise<{ sent: number; otherTeam: number }> {
    return this.serial(async () => {
      const q = await this.load();
      let sent = 0;
      for (;;) {
        const mine = q.filter((x) => x.team === null || x.team === team);
        if (mine.length === 0) break;
        const part = mine.slice(0, batch);
        const refused = (await send(part.map((x) => x.item))).filter((r) => part[r.index] !== undefined);
        if (refused.length > 0) await reject(refused.map((r) => (part[r.index] as Queued<T>).item), refused.map((r) => r.error));
        const taken = new Set(part);
        for (let i = q.length - 1; i >= 0; i--) if (taken.has(q[i] as Queued<T>)) q.splice(i, 1);
        sent += part.length - refused.length;
        await this.save();
      }
      return { sent, otherTeam: q.length };
    });
  }

  size(): number | null {
    return this.items?.length ?? null;
  }
}

export class RoomObserver {
  private readonly cloud: ObserverCloud;
  private readonly logLine: (line: string) => void;
  private readonly enabled: boolean;
  private readonly rejectedFile: string;
  private readonly observations: DiskQueue<RoomObservation>;
  private readonly proposals: DiskQueue<{ skill: string; title: string; change: string; why: string }>;
  private sending: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly said = new Set<string>();
  private last: { at: string; sent: number; error: string | null } | null = null;

  /**
   * `dir`: the state folder; the queues are room-observations.json and
   * room-proposals.json in it. `enabled: false` (SENKA_ROOM_OBSERVE=0) keeps
   * and sends NOTHING: an off switch that only stopped the timer would still
   * send on every turn.
   */
  constructor(opts: { dir: string; cloud: ObserverCloud; log?: (line: string) => void; enabled?: boolean }) {
    this.cloud = opts.cloud;
    this.logLine = opts.log ?? ((l) => console.warn(l));
    this.enabled = opts.enabled ?? true;
    this.rejectedFile = join(opts.dir, 'room-rejected.json');
    const once = (reason: string, line: string): void => this.once(reason, line);
    this.observations = new DiskQueue(join(opts.dir, 'room-observations.json'), 'observations', once);
    this.proposals = new DiskQueue(join(opts.dir, 'room-proposals.json'), 'proposals', once);
  }

  status(): Record<string, unknown> {
    return { enabled: this.enabled, queuedObservations: this.observations.size(), queuedProposals: this.proposals.size(), last: this.last };
  }

  /** Queue one turn's observation and try to send. Never throws. */
  async observe(turn: CopilotTurn, end: TurnEnd): Promise<void> {
    if (!this.enabled) return;
    await this.keep(() => this.observations.push(this.cloud.teamOrNull(), observationFrom(turn, end, new Date().toISOString())));
    await this.flush();
  }

  /** Queue one `remember` as a proposal and try to send. Never throws. */
  async remember(turn: CopilotTurn, item: RememberItem): Promise<void> {
    if (!this.enabled) return;
    await this.keep(() => this.proposals.push(this.cloud.teamOrNull(), proposalFrom(turn, item)));
    await this.flush();
  }

  private async keep(work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (e) {
      // Every time: each one is a record lost.
      console.error(`room observer: a record could not be kept on disk and is LOST: ${(e as Error).message}`);
    }
  }

  /** Records the cloud refused, kept for a person to look at; logged every time. */
  private async rejected(kind: string, items: readonly unknown[], why: readonly string[]): Promise<void> {
    console.error(`room observer: the team cloud refused ${items.length} ${kind} (${why.join('; ').slice(0, 300)}); kept in ${this.rejectedFile}`);
    let prior: unknown[] = [];
    try {
      const p: unknown = JSON.parse(await readFile(this.rejectedFile, 'utf8'));
      if (Array.isArray(p)) prior = p;
    } catch {
      // Absent or unreadable: start a new list (the refusal itself was logged above).
    }
    const all = [...prior, ...items.map((item, i) => ({ kind, why: why[i] ?? '', at: new Date().toISOString(), item }))].slice(-200);
    const tmp = `${this.rejectedFile}.${process.pid}.${++tmpSeq}.tmp`;
    await writeFile(tmp, JSON.stringify(all), 'utf8');
    await rename(tmp, this.rejectedFile);
  }

  /** Send both queues. One send at a time; never throws. */
  flush(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    if (this.sending !== null) return this.sending;
    this.sending = this.send().finally(() => { this.sending = null; });
    return this.sending;
  }

  private async send(): Promise<void> {
    const team = this.cloud.teamOrNull();
    if (team === null) {
      this.once('no-team', 'room observer: records wait on disk -- sign in to the team cloud and pick a team (Settings -> Team) to send them');
      return;
    }
    let sent = 0;
    const errors: string[] = [];
    // Each queue on its own: a cloud refusing observations must not hold back
    // a member's `remember`, and the other way round.
    try {
      const r = await this.observations.drain(team, 50, async (rows) => {
        const res = await this.cloud.recordObservations(team, rows);
        const refs = new Map(rows.map((row, i) => [row.turn_ref, i]));
        return res.rejected.flatMap((x) => {
          const index = refs.get(x.turn_ref);
          return index === undefined ? [] : [{ index, error: x.error }];
        });
      }, (items, why) => this.rejected('observation(s)', items, why));
      sent += r.sent;
      if (r.otherTeam > 0) this.once(`other-team:${r.otherTeam}`, `room observer: ${r.otherTeam} observation(s) belong to another team than the one picked now; they wait until it is picked again`);
    } catch (e) {
      errors.push(`observations: ${(e as Error).message}`);
    }
    try {
      const r = await this.proposals.drain(team, 1, async ([p]) => {
        if (p !== undefined) await this.cloud.propose({ ...p, source: 'member' });
        return [];
      }, (items, why) => this.rejected('proposal(s)', items, why));
      sent += r.sent;
    } catch (e) {
      errors.push(`proposals: ${(e as Error).message}`);
    }
    this.last = { at: new Date().toISOString(), sent, error: errors.length === 0 ? null : errors.join('; ') };
    if (errors.length === 0) this.said.clear();
    else this.once(`send:${errors.join('; ')}`, `room observer: not everything was sent (${errors.join('; ')}); trying again`);
  }

  start(intervalMs = 5 * 60_000): void {
    if (!this.enabled) return;
    void this.flush();
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private once(reason: string, line: string): void {
    if (this.said.has(reason)) return;
    this.said.add(reason);
    this.logLine(line);
  }
}
