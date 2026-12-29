/**
 * The Copilot room's weekly digest (owner's model, 2026-11-25): once a week the
 * OWNER's (or an admin's) Senka reads how the whole team used the room -- every
 * Copilot turn's observation (room-observer.ts) and every member's own
 * suggestion -- and opens a session in the room that:
 *
 *   1. sums the day up shortly ("today the team did ...")
 *   2. turns what it saw into concrete, short proposals: which room skill, the
 *      exact sentence to add or change, and why (it sees the forest -- the same
 *      correction made by three people -- where each person saw one tree)
 *   3. records both in the team cloud (room_review action `digest`)
 *
 * The owner then decides in that same session, on their own computer: approved
 * changes are merged into the skill and published as a new version (room_review
 * `publish`, one transaction with the approvals, refused when the skill moved
 * on since the version the brief showed), which every Senka on the team
 * mirrors; rejected ones are marked. Nothing reaches a skill without that
 * decision.
 *
 * The session runs in the room (its folder is under copilot-work/), so its
 * CONTEXT carries none of the owner's coding rules, repository or vault. It is
 * the owner's own session, so it keeps the owner's session tools (journal,
 * todo); the context hooks are not run for it (daemon.ts).
 */

import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { RoomDigestRow, RoomObservationRow, TeamSkillProposalRow } from './cloud.ts';
import type { Doc } from './knowledge.ts';

/** The local hour the weekly digest is due from, every Monday. */
export const DIGEST_HOUR = 20;
/** At most this much of the week goes into one brief; a cut is SAID in the brief. */
export const MAX_OBSERVATIONS = 300;
/** The owner receives no more than this many ranked improvements in one report. */
export const MAX_WEEKLY_PROPOSALS = 20;

/** The local calendar day of `t` (YYYY-MM-DD). */
export function localDay(t: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${t.getFullYear()}-${p(t.getMonth() + 1)}-${p(t.getDate())}`;
}

/** Monday that starts the local calendar week containing `t` (YYYY-MM-DD). */
export function weekStart(t: Date): string {
  const monday = new Date(t);
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
  return localDay(monday);
}

/** Due Monday evening, or later that week if the daemon missed Monday. */
export function digestDue(now: Date, lastWeek: string | null, hour = DIGEST_HOUR): boolean {
  return (now.getDay() !== 1 || now.getHours() >= hour) && lastWeek !== weekStart(now);
}

/** One observation as one short block for the brief. */
function line(o: RoomObservationRow, i: number): string {
  const actions = Array.isArray(o.actions) ? o.actions.map((a) => (typeof a === 'object' && a !== null ? String((a as Record<string, unknown>)['type'] ?? '?') : '?')).join(', ') : '';
  return [
    `${i + 1}. [${o.at.slice(0, 16).replace('T', ' ')}] ${o.generator}${o.model ? ` / ${o.model}` : ''} · ${o.actor === 'owner' ? 'owner' : `member ${o.actor.slice(0, 8)}`} · thread ${o.turn_ref.split(':')[0]?.slice(0, 8) ?? '?'} · ${o.outcome}`,
    `   asked: ${o.request.replace(/\s+/g, ' ').slice(0, 400)}`,
    `   answered: ${o.answer.replace(/\s+/g, ' ').slice(0, 300)}${actions !== '' ? ` [actions: ${actions}]` : ''}`,
    ...(o.correction ? [`   note: ${o.correction.slice(0, 300)}`] : []),
  ].join('\n');
}

const proposalLine = (p: TeamSkillProposalRow): string =>
  `- id ${p.id} · ${p.skill} · ${p.title}\n  change: ${p.change.slice(0, 600)}\n  why: ${p.why.slice(0, 300)}`;

/** The message that opens the digest session: English, like every text of the panel. The REPORT is written in the owner's language (daemon.ts openRoomDigest). */
export function digestBrief(input: {
  readonly product: string;
  readonly day: string;
  readonly observations: readonly RoomObservationRow[];
  readonly since?: string;
  /** True when there were more than were fetched: said, never hidden. */
  readonly more: boolean;
  readonly proposals: readonly TeamSkillProposalRow[];
  readonly skills: readonly Doc[];
  /** The current published version of each room skill; absent = only the kit's base (version 0). */
  readonly versions: Readonly<Record<string, number>>;
  /** What the system refused and where Senka said "I cannot" (hands-count.ts), as a ready block. */
  readonly hands?: string;
}): string {
  const shown = input.observations.slice(-MAX_OBSERVATIONS);
  const cut = input.observations.length - shown.length;
  const members = input.proposals.filter((p) => p.source === 'member');
  const earlier = input.proposals.filter((p) => p.source === 'senka');
  const p = input.product;
  return [
    `[${p} room — weekly team report, week of ${input.day}]`,
    '',
    `You are Senka in the ${p} room. This is the weekly look at how the WHOLE team used the ${p} Copilot, for the team's owner.${input.since === undefined ? '' : ` The period it covers starts ${input.since}.`} Write the whole report in the language the owner chose in Settings. Your job:`,
    '1. Sum the week up shortly (3-8 sentences): what was worked on, which generators and models, where it went smoothly, where it got stuck. If the "Hands" section below shows anything but zeros, say how many calls the system refused and how many times Senka said she could not do something, and what repeats.',
    `2. Look at the FOREST, not at single trees: the same question or the same correction from several people or several times, a turn that failed or was too slow, an answer the person corrected at once (see the threads: consecutive turns of one thread), a model described wrongly in a skill. Choose at most ${MAX_WEEKLY_PROPOSALS} of the most important proposals for improvement; fewer is better when there are not enough real patterns. Every proposal must be clear to a layperson: a title, "What happened" in 2-3 short sentences and "What we propose" in 2-3 short sentences. Include in the report also faults and problems that need a fix in the product. Into room_review proposals write only changes to the Copilot's instructions, with the skill's name, the exact text of the change and the turns you rely on. No proposal that does not rest on something that really happened this week.`,
    '3. Include the members\' proposals about events of this period in the same selection, within the total limit. Merge duplicates and order the proposals by how much they would help people. If there is no reason for an improvement, say so and leave the list empty.',
    `4. In the summary field write the whole report the owner is to read: a short introduction and a numbered Markdown list (1., 2., 3.) of at most ${MAX_WEEKLY_PROPOSALS} proposals with both plain-language sections. If not all turns were loaded, say so briefly in the introduction. Stay under 7,500 characters. Record it and YOUR OWN new proposals with the tool \`room_review\` (action "digest", day "${input.day}", summary, observations ${input.observations.length}, proposals). The members' proposals are already recorded.`,
    `5. End your answer with the same weekly report, with at most ${MAX_WEEKLY_PROPOSALS} proposals in total. Keep every proposal you show tied to its record, for the approval. Ask what the owner approves only when there are proposals.`,
    'When the owner answers: for every skill that changes, make a NEW skill body from the body below (approved changes written under "## Learned in use", or a correction in place where the old text is wrong), then `room_review` action "publish" with skill, body, base_version (the version of that skill given below) and the ids of the approved proposals of that skill. Rejected ones: action "reject". Publish nothing without the owner\'s decision. If publish says the skill changed in the meantime, read it again (action "versions") and make the change on the new body.',
    `Generate nothing in ${p} and spend no credits.`,
    '',
    `## This week's turns (${input.observations.length}${input.more ? '+, more were not loaded' : ''}${cut > 0 ? `, the last ${shown.length} shown` : ''})`,
    shown.length === 0 ? '(none)' : shown.map(line).join('\n'),
    '',
    `## Open proposals from members (${members.length})`,
    members.length === 0 ? '(none)' : members.map(proposalLine).join('\n'),
    '',
    `## Senka's earlier proposals still waiting for a decision (${earlier.length})`,
    earlier.length === 0 ? '(none)' : earlier.map(proposalLine).join('\n'),
    '',
    ...(input.hands !== undefined && input.hands !== '' ? [input.hands, ''] : []),
    `## The room's skills today (${input.skills.length})`,
    ...input.skills.map((s) => `### ${s.name} — version ${input.versions[s.name] ?? 0}${(input.versions[s.name] ?? 0) === 0 ? ' (the base from the kit)' : ''}\n${s.description}\n\n<skill body>\n${s.body}\n</skill body>`),
  ].join('\n');
}

/** How many digests and proposals `room_review` "history" reads at most; a cut is SAID. */
export const HISTORY_LIMIT = 1000;

/**
 * `room_review` "history": every saved report and proposal (any status),
 * oldest first, each proposal under the day of the digest that made it -- what
 * the Copilot to-do Playbook ranks from. Members' proposals carry no digest.
 */
export function historyText(digests: readonly RoomDigestRow[], proposals: readonly TeamSkillProposalRow[], limit = HISTORY_LIMIT): string {
  const dayOf = new Map(digests.map((d) => [d.id, d.day] as const));
  const days = [...digests].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const byDigest = new Map<string, TeamSkillProposalRow[]>();
  for (const p of [...proposals].reverse()) {
    const k = p.digest !== null && dayOf.has(p.digest) ? p.digest : '';
    byDigest.set(k, [...(byDigest.get(k) ?? []), p]);
  }
  const prop = (p: TeamSkillProposalRow): string =>
    `- ${p.id} · ${p.status}${p.applied_version !== null ? ` (v${p.applied_version})` : ''} · ${p.source} · ${p.skill} · ${p.title}\n  change: ${p.change}\n  why: ${p.why}`;
  const cut = digests.length >= limit || proposals.length >= limit ? `\nNOTE: the cloud answered ${limit} rows -- older ones may be missing.` : '';
  return [
    `${digests.length} digest(s) ${days[0]?.day ?? '-'}..${days.at(-1)?.day ?? '-'}, ${proposals.length} proposal(s).${cut}`,
    ...days.map((d) => [`\n## ${d.day} · digest ${d.id} · ${d.observations} turn(s)`, d.summary, ...(byDigest.get(d.id) ?? []).map(prop)].join('\n')),
    ...((byDigest.get('') ?? []).length > 0 ? ['\n## Without a digest (members\')', ...(byDigest.get('') ?? []).map(prop)] : []),
  ].join('\n');
}

/**
 * Why `publish` refused its ids, one by one, from the open list. The cloud's
 * refusal only counts them; a retyped UUID (2026-11-06: b693135f's tail copied
 * from another id) looked like an open proposal that publish would not take.
 */
export function notOpenIds(ids: readonly string[], open: readonly TeamSkillProposalRow[], skill: string): string {
  const bad = ids.filter((id) => !open.some((p) => p.id === id && p.skill === skill));
  return bad.map((id) => {
    const elsewhere = open.find((p) => p.id === id);
    if (elsewhere !== undefined) return `${id} is open for ${elsewhere.skill}, not ${skill}`;
    const near = open.find((p) => p.id.slice(0, 8) === id.slice(0, 8));
    return near !== undefined ? `${id} is no proposal id; the open one starting ${id.slice(0, 8)} is ${near.id} (${near.skill}) -- copy ids exactly` : `${id} is not open (approved, rejected or unknown)`;
  }).join('; ');
}

/** What the digest needs from the cloud; Cloud satisfies it. */
export interface DigestCloud {
  teamOrNull(): string | null;
  teams(): Promise<readonly { readonly id: string; readonly role: string }[]>;
  /** Received since `since`, oldest first, up to `limit`; `more` when there were more. */
  observationsReceived(since: string, limit: number): Promise<{ rows: RoomObservationRow[]; more: boolean }>;
  proposals(status: 'open'): Promise<TeamSkillProposalRow[]>;
  roomSkillHeads(): Promise<Record<string, number>>;
}

export interface RoomDigestOptions {
  readonly stateRoot: string;
  readonly product: string;
  readonly cloud: DigestCloud;
  /** The room's skills as a turn would read them (kit, then the team hub). */
  readonly skills: () => Promise<readonly Doc[]>;
  /** Refusals and "I cannot" answers on this computer since `since`, as a block for the brief. */
  readonly hands?: (since: string) => Promise<string>;
  /** Open the digest session with this brief; answers its id. */
  readonly open: (week: string, brief: string) => Promise<string>;
  readonly now?: () => Date;
  readonly log?: (line: string) => void;
}

interface Marker {
  /** Absent in the old daily markers. */
  readonly lastWeek?: string;
  readonly lastDay?: string;
  readonly at?: string;
  readonly observationSince?: string;
  readonly sessionId?: string;
}

/** How one check ended. Only `opened` moves the week on. */
export type DigestOutcome =
  | { readonly kind: 'not-due' }
  | { readonly kind: 'opened'; readonly sessionId: string; readonly observations: number; readonly proposals: number }
  | { readonly kind: 'skipped'; readonly why: string }
  | { readonly kind: 'error'; readonly error: string };

/**
 * The scheduler: checks every few minutes whether the weekly report is due, and
 * opens its session when it is. Skips when this Senka is not the team's owner
 * or an admin (members' Senkas never open one) or when no team is picked --
 * each said once in the log and kept in status().
 */
export class RoomDigest {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<DigestOutcome> | null = null;
  private readonly said = new Set<string>();
  private last: { at: string; outcome: DigestOutcome } | null = null;
  /**
   * Remember a successfully opened week in this process even if the marker write fails.
   */
  private openedWeek: string | null = null;
  private readonly opts: RoomDigestOptions;

  constructor(opts: RoomDigestOptions) {
    this.opts = opts;
  }

  private get markerFile(): string {
    return join(this.opts.stateRoot, 'room-digest.json');
  }

  status(): Record<string, unknown> {
    return { last: this.last };
  }

  private async marker(): Promise<Marker | null> {
    try {
      return JSON.parse(await readFile(this.markerFile, 'utf8')) as Marker;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      this.once(`marker:${(e as Error).message}`, `room digest: ${this.markerFile} unreadable (${(e as Error).message}); no completed week could be read`);
      return null;
    }
  }

  private async mark(m: Marker): Promise<void> {
    const tmp = `${this.markerFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(m), 'utf8');
      await rename(tmp, this.markerFile);
    } catch (e) {
      console.error(`room digest: could not record that week ${m.lastWeek ?? 'unknown'} was done (${(e as Error).message}); a restart could open it again`);
    }
  }

  /** One check. `force` opens it now regardless of the hour (the owner asked for it). Never throws. */
  tick(force = false): Promise<DigestOutcome> {
    if (this.running !== null) return this.running;
    this.running = this.run(force)
      .catch((e: unknown): DigestOutcome => {
        this.once(`run:${(e as Error).message}`, `room digest: ${(e as Error).message}`);
        return { kind: 'error', error: (e as Error).message };
      })
      .then((outcome) => {
        if (outcome.kind !== 'not-due') this.last = { at: new Date().toISOString(), outcome };
        return outcome;
      })
      .finally(() => { this.running = null; });
    return this.running;
  }

  private async run(force: boolean): Promise<DigestOutcome> {
    const now = (this.opts.now ?? (() => new Date()))();
    const week = weekStart(now);
    const prior = await this.marker();
    // A weekly report must not replace a daily report saved during the transition week.
    if (prior?.lastWeek === undefined && prior?.lastDay !== undefined && prior.lastDay >= week) {
      return { kind: 'skipped', why: 'the first weekly report starts next Monday, so this week’s daily reports are kept' };
    }
    if (!force && (this.openedWeek === week || !digestDue(now, prior?.lastWeek ?? null))) return { kind: 'not-due' };
    const team = this.opts.cloud.teamOrNull();
    if (team === null) {
      this.once('no-team', 'room digest: not signed in to the team cloud or no team picked -- no digest');
      return { kind: 'skipped', why: 'not signed in to the team cloud, or no team picked (Settings -> Team)' };
    }
    const mine = (await this.opts.cloud.teams()).find((t) => t.id === team);
    if (mine === undefined || (mine.role !== 'owner' && mine.role !== 'admin')) {
      this.once('member', "room digest: this Senka is a team member, not its owner or an admin -- the digest is opened on the owner's");
      return { kind: 'skipped', why: 'this Senka is a team member, not its owner or an admin' };
    }
    // Continue from the last report boundary, even if this report starts late.
    const start = new Date(now);
    start.setDate(start.getDate() - 7);
    const previous = prior?.lastWeek !== undefined && prior.lastWeek !== week ? prior : null;
    const since = previous?.at ?? start.toISOString();
    const observationSince = (prior?.lastWeek === undefined ? undefined : prior.observationSince) ?? since;
    const [got, proposals, skills, versions, hands] = await Promise.all([
      this.opts.cloud.observationsReceived(observationSince, MAX_OBSERVATIONS),
      this.opts.cloud.proposals('open'),
      this.opts.skills(),
      this.opts.cloud.roomSkillHeads(),
      // A counter that cannot be read is said -- in the log and in the brief -- never shown as zero.
      (this.opts.hands?.(since) ?? Promise.resolve('')).catch((e: unknown) => {
        this.once(`hands:${(e as Error).message}`, `room digest: the refusal counter could not be read (${(e as Error).message})`);
        return `## Hands\nThe refusal counter could not be read: ${(e as Error).message}`;
      }),
    ]);
    const brief = digestBrief({ product: this.opts.product, day: week, since: observationSince, observations: got.rows, more: got.more, proposals, skills, versions, hands });
    const sessionId = await this.opts.open(week, brief);
    this.openedWeek = week;
    const unreadFrom = got.more ? got.rows.at(-1)?.received_at : undefined;
    await this.mark({ lastWeek: week, sessionId, at: now.toISOString(), ...(unreadFrom === undefined ? {} : { observationSince: unreadFrom }) });
    return { kind: 'opened', sessionId, observations: got.rows.length, proposals: proposals.length };
  }

  start(intervalMs = 10 * 60_000): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private once(reason: string, line: string): void {
    if (this.said.has(reason)) return;
    this.said.add(reason);
    (this.opts.log ?? ((l: string) => console.warn(l)))(line);
  }
}
