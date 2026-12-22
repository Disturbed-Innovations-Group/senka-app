/**
 * Team skills on disk: the cloud's `team_skills` table mirrored into a folder
 * the skill index reads as its lowest-precedence source (skills.ts 'team').
 *
 * Layout: `<root>/<teamId>/<name>/SKILL.md`, root = `<stateRoot>/team-skills`.
 * Under the daemon's own state folder rather than `~/.claude/skills`: that
 * folder is the owner's, shared with Claude Code, and a sync that deletes
 * whatever the table no longer lists must never be pointed at anything a
 * person writes into by hand.
 *
 * The sync is a MIRROR, so it deletes -- but only inside a root that carries
 * its marker file (TEAM_SKILLS_MARKER). A root configured wrong (a home folder,
 * a repo) has no marker, and the sync then refuses to delete anything there
 * and says so, instead of emptying it. A folder it cannot READ is never
 * treated as empty: only "does not exist" is.
 *
 * Every row's name goes through validateSkillName before it becomes a path; a
 * row that fails is skipped and named. The database enforces the same rule,
 * but this machine does not take a folder name on trust from a network answer.
 */

import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CloudError, type TeamSkillRow } from './cloud.ts';
import { TEAM_SKILLS_MARKER, validateSkillName } from './skills.ts';
import { isRoomSkillName, type Room } from './copilot-room.ts';
import { asSkillRow, type TeamKnowledgeRow } from './team-knowledge.ts';

/** Same cap as the table's check. A larger body from the wire is skipped, not written. */
const BODY_MAX = 65_536;
const STAMP = '.synced';

export interface SyncReport {
  readonly teamId: string | null;
  readonly written: readonly string[];
  readonly unchanged: readonly string[];
  readonly removed: readonly string[];
  /** Rows refused on their content (a bad name, an oversized body). */
  readonly skipped: readonly { readonly name: string; readonly why: string }[];
  /** Rows or folders the disk refused; the rest of the sync went on. */
  readonly failed: readonly { readonly name: string; readonly error: string }[];
  readonly at: string;
}

export type UnavailableReason = 'schema' | 'offline' | 'no-team' | 'no-team-selected';
export type Unavailable = { readonly available: false; readonly reason: UnavailableReason };

/**
 * The ways a team-knowledge READ can be "not possible right now" rather than
 * wrong, or null when the error is a real failure that keeps its mapping.
 *   schema  -- the project predates the migration (CloudError.isUnavailable)
 *   offline -- the cloud could not be reached at all (status 0)
 *   no-team -- on no team (requireTeam's 409), or never signed in here
 * Callers use this for reads only: a write that did not happen must fail
 * loudly, never answer "available: false" with a 200.
 */
export function unavailableReason(e: unknown): UnavailableReason | null {
  if (!(e instanceof CloudError)) return null;
  if (e.isUnavailable()) return 'schema';
  if (e.status === 0) return 'offline';
  if (e.status === 409 && /create or join a team first/.test(e.message)) return 'no-team';
  // Never signed in on this machine: from these features' side the same as no
  // team (the Team tab already offers sign-in). An EXPIRED sign-in is a
  // different message and stays an error the person must see.
  if (e.status === 401 && /^sign in to the cloud first$/.test(e.message)) return 'no-team';
  return null;
}

const isMissing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === 'ENOENT';

/** True when present, false only when it does not exist; any other error (EACCES, EPERM) is thrown. */
async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch (e) {
    if (isMissing(e)) return false;
    throw e;
  }
}

async function entries(p: string): Promise<string[]> {
  try {
    return await readdir(p);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

async function dirs(p: string): Promise<string[]> {
  try {
    return (await readdir(p, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  } catch (e) {
    if (isMissing(e)) return [];
    throw e;
  }
}

/** Write-then-rename. A failure removes its temp file rather than leaving `.tmp` litter beside the skill. */
async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, file);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/**
 * Make `<root>/<teamId>` hold exactly `rows`. `teamId` null empties the root
 * -- the caller passes null ONLY when the cloud confirmed this person is on
 * no team at all. Throws when the root exists, is not empty, and has no
 * marker: that folder is not ours to mirror into.
 *
 * One row or folder failing on disk does not stop the rest: it is recorded in
 * `failed` and the sync goes on. Whatever did change, the stamp is rewritten
 * (in `finally`), so the skill index never keeps serving a stale view of a
 * half-finished sync.
 */
export async function syncTeamSkillsDir(root: string, teamId: string | null, rows: readonly TeamSkillRow[]): Promise<SyncReport> {
  const marker = join(root, TEAM_SKILLS_MARKER);
  if (!(await exists(marker))) {
    const present = await entries(root);
    if (present.length > 0) throw new Error(`${root} is not empty and was not created by the team skills sync; refusing to mirror into it`);
    await mkdir(root, { recursive: true });
    await writeFile(marker, 'Written by Senka. Everything in this folder is a copy of the team skills table and is replaced on every sync.\n', 'utf8');
  }
  if (teamId !== null && !/^[0-9a-f-]{36}$/i.test(teamId)) throw new Error(`not a team id: ${teamId}`);

  const written: string[] = [];
  const unchanged: string[] = [];
  const removed: string[] = [];
  const skipped: { name: string; why: string }[] = [];
  const failed: { name: string; error: string }[] = [];
  const at = new Date().toISOString();
  const attempt = async (name: string, fn: () => Promise<void>): Promise<boolean> => {
    try {
      await fn();
      return true;
    } catch (e) {
      failed.push({ name, error: (e as Error).message });
      return false;
    }
  };

  try {
    // Other teams' folders go: a person switched teams, and the old team's
    // procedures must not keep steering their models.
    for (const t of await dirs(root)) {
      if (t === teamId) continue;
      if (await attempt(`${t}/*`, () => rm(join(root, t), { recursive: true, force: true }))) removed.push(`${t}/*`);
    }

    if (teamId !== null) {
      const teamDir = join(root, teamId);
      const keep = new Set<string>();
      for (const r of rows) {
        const v = validateSkillName(r.name);
        // trim() in validateSkillName would accept " x"; a name that needed
        // trimming is not the name the table holds, so it is refused too.
        if (!v.ok || v.name !== r.name) {
          skipped.push({ name: String(r.name), why: v.ok ? 'name has surrounding whitespace' : v.error });
          continue;
        }
        if (typeof r.body !== 'string' || Buffer.byteLength(r.body, 'utf8') > BODY_MAX) {
          skipped.push({ name: r.name, why: 'body missing or over 64 KB' });
          continue;
        }
        keep.add(r.name);
        const file = join(teamDir, r.name, 'SKILL.md');
        await attempt(r.name, async () => {
          let current: string | null = null;
          try {
            current = await readFile(file, 'utf8');
          } catch (e) {
            if (!isMissing(e)) throw e;
          }
          if (current === r.body) {
            unchanged.push(r.name);
            return;
          }
          await writeAtomic(file, r.body);
          written.push(r.name);
        });
      }
      for (const name of await dirs(teamDir)) {
        if (keep.has(name)) continue;
        if (await attempt(name, () => rm(join(teamDir, name), { recursive: true, force: true }))) removed.push(name);
      }
    }
  } finally {
    // Rewritten by rename on every change, so the root's mtime moves and the
    // skill index (skills.ts `signature`) rebuilds -- also after a sync that
    // threw halfway, which is when a stale index would hurt most.
    // Never throws from here: a failing stamp would replace the error that
    // got us here. It is recorded like any other write the disk refused.
    if (written.length > 0 || removed.length > 0) {
      try {
        await writeAtomic(join(root, STAMP), at);
      } catch (e) {
        failed.push({ name: STAMP, error: (e as Error).message });
      }
    }
  }
  return { teamId, written, unchanged, removed, skipped, failed, at };
}

/** What the sync needs from the cloud; Cloud satisfies it. */
export interface TeamSkillsCloud {
  status(): Record<string, unknown>;
  listTeamSkills(): Promise<TeamSkillRow[]>;
  /** Rules and knowledge the team owner gave (team-knowledge.ts); absent where nothing gives them. */
  listTeamKnowledge?(): Promise<TeamKnowledgeRow[]>;
}

export type SyncOutcome =
  | { readonly available: true; readonly rows: readonly TeamSkillRow[]; readonly report: SyncReport; readonly roomReport?: SyncReport }
  | Unavailable;

/**
 * The daemon's sync: on start, every 15 minutes, on demand, and whenever the
 * Team tab lists team skills. One sync at a time; a call during a sync gets
 * that sync's answer -- except `syncFresh`, which waits for it and runs again.
 */
export class TeamSkills {
  readonly root: string;
  /**
   * Where the team's Copilot ROOM skills (`<product>-*`, copilot-room.ts) are
   * mirrored instead: `<stateRoot>/room-skills`. They are rows of the same
   * table, but never land in `root`, which every coding session's skill index
   * reads -- and the coding skills never land here, which a Copilot turn reads.
   * Absent: no room; every row is mirrored to `root` as before.
   */
  readonly roomRoot: string | undefined;
  private readonly room: Room | undefined;
  private readonly cloud: TeamSkillsCloud;
  private readonly log: (line: string) => void;
  private running: Promise<SyncOutcome> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Reasons already logged since the last good sync: each said once, said again after it recovers and fails again. */
  private readonly logged = new Set<string>();
  private last: { at: string; outcome: string; error: string | null } | null = null;

  constructor(opts: { root: string; room?: { readonly root: string; readonly room: Room }; cloud: TeamSkillsCloud; log?: (line: string) => void }) {
    this.root = opts.root;
    this.roomRoot = opts.room?.root;
    this.room = opts.room?.room;
    this.cloud = opts.cloud;
    this.log = opts.log ?? ((l) => console.warn(l));
  }

  status(): Record<string, unknown> {
    return { root: this.root, last: this.last };
  }

  start(intervalMs = 15 * 60_000): void {
    // Background syncs have no caller to throw to; the failure is logged and
    // kept in `status().last` for the Team tab, never an unhandled rejection.
    const background = (): void => {
      this.sync().catch((e: unknown) => this.log(`team skills sync failed: ${(e as Error).message}`));
    };
    background();
    this.timer = setInterval(background, intervalMs);
    // A timer must never be what keeps a stopping daemon alive.
    this.timer.unref();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  sync(): Promise<SyncOutcome> {
    if (this.running !== null) return this.running;
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /**
   * A sync that STARTS after this call. A publish or unpublish that joined a
   * run already in flight would get that run's answer -- read from the table
   * before the change -- and the new skill would wait 15 minutes.
   */
  syncFresh(): Promise<SyncOutcome> {
    const prior = this.running;
    if (prior === null) return this.sync();
    return prior.then(
      () => this.sync(),
      () => this.sync(),
    );
  }

  private once(reason: string, line: string): void {
    if (this.logged.has(reason)) return;
    this.logged.add(reason);
    this.log(line);
  }

  /**
   * The team's rules and knowledge as skill rows; a team skill of the same name wins.
   * A database without the table (migration not run) gives none -- nothing was ever
   * mirrored from it. Any other failure keeps the records already on disk as they are --
   * the mirror never deletes on a bad read -- and the skills still sync.
   */
  private async knowledgeRows(teamId: string, skillNames: ReadonlySet<string>): Promise<TeamSkillRow[]> {
    if (this.cloud.listTeamKnowledge === undefined) return [];
    try {
      return (await this.cloud.listTeamKnowledge()).map(asSkillRow).filter((r) => !skillNames.has(r.name));
    } catch (e) {
      if (e instanceof CloudError && e.isUnavailable()) {
        this.once('knowledge-schema', `team knowledge unavailable (schema): ${e.message}`);
        return [];
      }
      this.log(`team knowledge not read, keeping what this Senka has: ${(e as Error).message}`);
      const dir = join(this.root, teamId);
      const kept: TeamSkillRow[] = [];
      for (const name of (await dirs(dir)).filter((n) => n.startsWith('tim-') && !skillNames.has(n))) {
        kept.push({ name, body: await readFile(join(dir, name, 'SKILL.md'), 'utf8'), published_by: null, updated_at: '' });
      }
      return kept;
    }
  }

  private async run(): Promise<SyncOutcome> {
    const st = this.cloud.status();
    // Not signed in: nothing is known about the team, so nothing is touched.
    if (st['signedIn'] !== true) return { available: false, reason: 'no-team' };
    const teamId = typeof st['teamId'] === 'string' ? st['teamId'] : null;
    try {
      if (teamId === null) {
        // No team SELECTED is not "no team": the pick may have failed offline
        // at sign-in, or the person is on several and has not chosen. Only a
        // confirmed empty list empties the mirror -- and off a team this Senka
        // asks the cloud nothing on its own (local mode, Cloud.isMember), so
        // only what the cloud ALREADY answered counts. No answer: nothing known,
        // nothing touched.
        const listed = st['teamsListed'];
        if (typeof listed !== 'number') return { available: false, reason: 'no-team' };
        if (listed > 0) {
          this.last = { at: new Date().toISOString(), outcome: 'no-team-selected', error: null };
          return { available: false, reason: 'no-team-selected' };
        }
        const report = await syncTeamSkillsDir(this.root, null, []);
        const roomEmptied = this.roomRoot === undefined ? null : await syncTeamSkillsDir(this.roomRoot, null, []);
        const anyFailed = report.failed.length > 0 || (roomEmptied?.failed.length ?? 0) > 0;
        this.last = { at: report.at, outcome: anyFailed ? 'partial' : 'no-team', error: null };
        return { available: false, reason: 'no-team' };
      }
      const rows = await this.cloud.listTeamSkills();
      const room = this.room;
      const isRoom = (r: TeamSkillRow): boolean => room !== undefined && isRoomSkillName(room, String(r.name));
      const coding = [...rows.filter((r) => !isRoom(r)), ...(await this.knowledgeRows(teamId, new Set(rows.map((r) => String(r.name)))))];
      const report = await syncTeamSkillsDir(this.root, teamId, coding);
      const roomReport = this.roomRoot === undefined ? undefined : await syncTeamSkillsDir(this.roomRoot, teamId, rows.filter(isRoom));
      const skipped = [...report.skipped, ...(roomReport?.skipped ?? [])];
      const failed = [...report.failed, ...(roomReport?.failed ?? [])];
      if (skipped.length > 0) this.log(`team skills: skipped ${skipped.map((s) => `"${s.name}" (${s.why})`).join(', ')}`);
      if (failed.length > 0) this.log(`team skills: could not write ${failed.map((f) => `"${f.name}" (${f.error})`).join(', ')}`);
      this.last = {
        at: report.at,
        outcome: failed.length > 0 ? 'partial' : 'synced',
        error: failed.length > 0 ? failed.map((f) => `${f.name}: ${f.error}`).join('; ') : null,
      };
      if (failed.length === 0) this.logged.clear();
      return { available: true, rows, report, ...(roomReport === undefined ? {} : { roomReport }) };
    } catch (e) {
      const reason = unavailableReason(e);
      if (reason !== null) {
        this.once(reason, `team skills unavailable (${reason}): ${(e as Error).message}`);
        this.last = { at: new Date().toISOString(), outcome: reason, error: null };
        return { available: false, reason };
      }
      this.last = { at: new Date().toISOString(), outcome: 'error', error: (e as Error).message };
      throw e;
    }
  }
}
