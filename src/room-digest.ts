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
  `- id ${p.id} · ${p.skill} · ${p.title}\n  izmena: ${p.change.slice(0, 600)}\n  zašto: ${p.why.slice(0, 300)}`;

/** The message that opens the digest session. In the owner's language: they read and decide here. */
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
    `[${p} soba — nedeljni izveštaj tima, sedmica od ${input.day}]`,
    '',
    `Ti si Senka u ${p} sobi. Ovo je nedeljni pregled kako je CEO tim koristio ${p} Copilot, za vlasnika tima.${input.since === undefined ? '' : ` Period koji pregled pokriva počinje ${input.since}.`} Piši ceo izveštaj na jeziku koji je vlasnik izabrao u Settings-u. Tvoj posao:`,
    '1. Kratko sažmi nedelju (3-8 rečenica): šta se radilo, koji generatori i modeli, gde je išlo glatko, gde je zapinjalo. Ako odeljak „Ruke" ispod ne pokazuje nule, reci koliko je poziva sistem odbio i koliko puta je Senka rekla da nešto ne može, i šta se ponavlja.',
    `2. Gledaj ŠUMU, ne pojedinačna stabla: isto pitanje ili ista ispravka kod više ljudi ili više puta, potez koji je propao ili bio prespor, odgovor koji je osoba odmah ispravila (vidi niti: uzastopni potezi iste niti), model koji je pogrešno opisan u skillu. Izaberi najviše ${MAX_WEEKLY_PROPOSALS} najvažnijih predloga za poboljšanje; manje je bolje ako nema dovoljno stvarnih obrazaca. Svaki predlog mora biti razumljiv laiku: naslov, „Šta se desilo” u 2-3 kratke rečenice i „Šta predlažemo” u 2-3 kratke rečenice. U izveštaj uključi i kvarove ili probleme u radu koji traže popravku proizvoda. U room_review proposals upiši samo izmene uputstava za Copilot, sa imenom skilla, tačnim tekstom izmene i potezima na koje se oslanjaš. Bez predloga koji se ne oslanja na nešto što se ove nedelje stvarno desilo.`,
    '3. Predloge članova koji govore o događajima iz ovog perioda uključi u isti izbor, do ukupnog ograničenja. Spoji duplikate i poređaj predloge po tome koliko bi pomogli ljudima. Ako nema razloga za poboljšanje, reci to i ostavi listu praznu.',
    `4. U polje summary upiši ceo izveštaj koji vlasnik treba da pročita: kratak uvod i numerisanu Markdown listu (1., 2., 3.) od najviše ${MAX_WEEKLY_PROPOSALS} predloga sa oba laička odeljka. Ako svi potezi nisu učitani, reci to kratko u uvodu. Ostani ispod 7.500 znakova. Zapiši ga i SVOJE nove predloge alatom \`room_review\` (action "digest", day "${input.day}", summary, observations ${input.observations.length}, proposals). Predlozi članova su već zapisani.`,
    `5. Završi odgovor istim nedeljnim izveštajem, sa najviše ${MAX_WEEKLY_PROPOSALS} predloga ukupno. Uz predloge koje prikazuješ zadrži vezu sa njihovim zapisom radi odobravanja. Pitaj šta vlasnik odobrava samo ako ima predloga.`,
    'Kad vlasnik odgovori: za svaki skill koji menja napravi NOVO telo skilla od tela ispod (odobrene izmene upisane pod "## Learned in use", ili ispravka na mestu gde je stari tekst pogrešan), pa `room_review` action "publish" sa skill, body, base_version (verzija tog skilla navedena ispod) i id-jevima odobrenih predloga tog skilla. Odbijene: action "reject". Ništa ne objavljuj bez njegove odluke. Ako publish kaže da se skill u međuvremenu promenio, pročitaj ga ponovo (action "versions") i uradi izmenu na novom telu.',
    `Ne generiši ništa u ${p}-u i ne troši kredite.`,
    '',
    `## Potezi ove nedelje (${input.observations.length}${input.more ? '+, ima ih još koji nisu učitani' : ''}${cut > 0 ? `, prikazano poslednjih ${shown.length}` : ''})`,
    shown.length === 0 ? '(nijedan)' : shown.map(line).join('\n'),
    '',
    `## Otvoreni predlozi članova (${members.length})`,
    members.length === 0 ? '(nijedan)' : members.map(proposalLine).join('\n'),
    '',
    `## Ranije Senkine predloge koji još čekaju odluku (${earlier.length})`,
    earlier.length === 0 ? '(nijedan)' : earlier.map(proposalLine).join('\n'),
    '',
    ...(input.hands !== undefined && input.hands !== '' ? [input.hands, ''] : []),
    `## Skillovi sobe danas (${input.skills.length})`,
    ...input.skills.map((s) => `### ${s.name} — verzija ${input.versions[s.name] ?? 0}${(input.versions[s.name] ?? 0) === 0 ? ' (osnovni iz paketa)' : ''}\n${s.description}\n\n<telo skilla>\n${s.body}\n</telo skilla>`),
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
        return `## Ruke\nBrojač odbijanja nije mogao da se pročita: ${(e as Error).message}`;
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
