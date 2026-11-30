/**
 * The Team tab's team-skill and session-share routes, kept out of daemon.ts so
 * they can be driven with a stubbed cloud and a temp Store. The daemon calls
 * `teamKnowledgeRoute` from inside cloudRoute, so the owner-only gate and the
 * credential-class gate on /api/cloud/* apply unchanged.
 *
 * For READS, "not possible right now" is not an error: a project without the
 * migration, an unreachable cloud, or no team answer 200 {available:false,
 * reason}, so the panel can hide the two sections with one line instead of
 * drawing a red error for a Senka that is simply standalone. WRITES never get
 * that treatment -- a publish, revoke or import that did not happen fails, so
 * nothing can report success for it. Every other failure is thrown back to
 * cloudRoute and keeps its 400/502/500.
 */

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CloudError, type Cloud, type TeamSkillRow } from './cloud.ts';
import { redactForShare, shareableRecord } from './share-redact.ts';
import { validateSkillName, type SkillIndex } from './skills.ts';
import type { Record_, Store } from './state.ts';
import { pickedRecords } from './state.ts';
import { unavailableReason, type SyncOutcome, type TeamSkills, type UnavailableReason } from './team-skills.ts';

/** The database's cap (session_shares), checked here first so the person is told why. */
export const SHARE_MAX_BYTES = 8_388_608;
const SKILL_MAX_BYTES = 65_536;
const NOTE_MAX = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOO_LARGE = 'rewind or share a shorter session';

/**
 * What an imported share may put in a local session is share-redact.ts
 * SHAREABLE -- the same list the sender applies. A payload is written by
 * another person's Senka, or by anyone holding their token, so it is treated
 * as untrusted input: an approval would pre-approve commands here, a move
 * would point the session at a folder on this machine, a mode or desktop
 * record would switch autonomy on. Everything outside the list is dropped and
 * counted.
 */

const UNAVAILABLE_TEXT: Record<UnavailableReason, string> = {
  schema: 'team skills and session sharing need a Senka Cloud update',
  offline: 'the team cloud cannot be reached',
  'no-team': 'create or join a team first',
  'no-team-selected': 'this Senka has no team selected; pick one in Settings → Team',
};

const skillHead = (r: TeamSkillRow) => ({ name: r.name, publishedBy: r.published_by, updatedAt: r.updated_at, bytes: Buffer.byteLength(r.body, 'utf8') });

/**
 * After a publish or unpublish: a sync that starts NOW (not one already in
 * flight, which read the table before the change). Returns why this machine's
 * copy did not refresh, or null. The write itself already succeeded, so this
 * never fails the request -- it is reported beside it, and logged.
 */
async function refreshAfterWrite(deps: TeamRouteDeps): Promise<string | null> {
  const log = deps.log ?? ((l: string) => console.warn(l));
  try {
    const out = await deps.teamSkills.syncFresh();
    if (!out.available) return UNAVAILABLE_TEXT[out.reason];
    if (out.report.failed.length > 0) return out.report.failed.map((f) => `${f.name}: ${f.error}`).join('; ');
    return null;
  } catch (e) {
    log(`team skills: refresh after a publish failed: ${(e as Error).message}`);
    return (e as Error).message;
  }
}

export interface TeamRouteDeps {
  readonly cloud: Cloud;
  readonly store: Store;
  readonly teamSkills: TeamSkills;
  /** The person's own skill index (user + repo), for publishing. */
  readonly localSkills: (repo: string | undefined) => Promise<SkillIndex>;
  /** Where an imported session works: an empty sandbox under the daemon's state, never a repository. */
  readonly shareWorkDir: string;
  /** Where failures nobody awaits are written. Defaults to console.warn. */
  readonly log?: (line: string) => void;
}

export interface RouteAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const ok = (body: Record<string, unknown>): RouteAnswer => ({ status: 200, body });
const fail = (status: number, error: string): RouteAnswer => ({ status, body: { ok: false, error } });

/**
 * Answer one team-knowledge route, or null when `path` is not one of them.
 * `body` is read lazily so a GET never touches the request stream.
 */
export async function teamKnowledgeRoute(
  deps: TeamRouteDeps,
  method: string,
  path: string,
  body: () => Promise<Record<string, unknown>>,
): Promise<RouteAnswer | null> {
  const isSkills = path === '/api/cloud/skills' || path.startsWith('/api/cloud/skills/');
  const isShares = path === '/api/cloud/shares' || path.startsWith('/api/cloud/shares/');
  if (!isSkills && !isShares) return null;
  try {
    return (await (isSkills ? skillRoute(deps, method, path, body) : shareRoute(deps, method, path, body))) ?? fail(404, `no such cloud route: ${method} ${path}`);
  } catch (e) {
    // Only a READ may answer "not available here" with a 200. A write that did
    // not happen must fail as a failure: the panel would otherwise say
    // "Revoked." or "published" about something that never reached the cloud.
    const reason = unavailableReason(e);
    if (reason !== null && method === 'GET') return ok({ available: false, reason });
    // The database's own cap, reached because jsonb's text form is a little
    // larger than JSON.stringify's: the same answer as the local check.
    if (e instanceof CloudError && /share_too_large/.test(e.message)) return fail(413, TOO_LARGE);
    throw e;
  }
}

async function skillRoute(deps: TeamRouteDeps, method: string, path: string, body: () => Promise<Record<string, unknown>>): Promise<RouteAnswer | null> {
  const { cloud, teamSkills } = deps;

  if (path === '/api/cloud/skills' && method === 'GET') {
    // Listing IS a sync: the panel asking is the moment the copies should be
    // current, and the sync already fetched every row. A sync that fails on
    // DISK still lists what the table holds, with the failure beside it --
    // the cloud's answer does not depend on this machine's folder.
    let out: SyncOutcome;
    try {
      out = await teamSkills.sync();
    } catch (e) {
      // Logged first: if the fallback read below fails too, its error is the
      // one the request reports, and this one must not vanish with it.
      (deps.log ?? ((l: string) => console.warn(l)))(`team skills: sync failed, listing from the cloud instead: ${(e as Error).message}`);
      const rows = await cloud.listTeamSkills();
      return ok({ available: true, skills: rows.map(skillHead), syncError: (e as Error).message, sync: teamSkills.status() });
    }
    if (!out.available) return ok({ available: false, reason: out.reason });
    const partial = out.report.failed.length > 0 ? out.report.failed.map((f) => `${f.name}: ${f.error}`).join('; ') : null;
    return ok({
      available: true,
      skills: out.rows.map(skillHead),
      sync: { ...out.report, ...teamSkills.status() },
      ...(partial !== null ? { syncError: partial } : {}),
    });
  }

  if (path === '/api/cloud/skills/sync' && method === 'POST') {
    const out = await teamSkills.syncFresh();
    // A sync that could not run is an error for the button that asked for
    // it, never a 200 the panel would read as "synced".
    if (!out.available) return fail(out.reason === 'offline' ? 502 : 409, UNAVAILABLE_TEXT[out.reason]);
    return ok({ available: true, sync: out.report, ...(out.report.failed.length > 0 ? { syncError: out.report.failed.map((f) => `${f.name}: ${f.error}`).join('; ') } : {}) });
  }

  if (path === '/api/cloud/skills/publish' && method === 'POST') {
    const b = await body();
    const v = validateSkillName(b['name']);
    if (!v.ok) return fail(400, v.error);
    const repo = typeof b['repo'] === 'string' && b['repo'] !== '' ? b['repo'] : undefined;
    const index = await deps.localSkills(repo);
    const entry = index.entries.find((e) => e.name === v.name);
    if (entry === undefined) return fail(404, `no local skill named "${v.name}"`);
    // Only the person's own: a plugin skill is someone else's work and
    // versioned elsewhere; a team skill is already published.
    if (entry.source !== 'user' && entry.source !== 'repo') return fail(400, `"${v.name}" is a ${entry.source} skill; only your own (user or repo) skills can be published`);
    const text = await readFile(entry.path, 'utf8');
    if (Buffer.byteLength(text, 'utf8') > SKILL_MAX_BYTES) return fail(400, 'a team skill is capped at 64 KB');
    await cloud.publishSkill(v.name, text);
    const syncError = await refreshAfterWrite(deps);
    return ok({
      available: true,
      published: v.name,
      bytes: Buffer.byteLength(text, 'utf8'),
      ...(entry.files.length > 0 ? { warning: 'extra files not published', extraFiles: entry.files.length } : {}),
      ...(syncError !== null ? { syncError } : {}),
    });
  }

  if (path === '/api/cloud/skills/unpublish' && method === 'POST') {
    const b = await body();
    const v = validateSkillName(b['name']);
    if (!v.ok) return fail(400, v.error);
    const removed = await cloud.unpublishSkill(v.name);
    const syncError = await refreshAfterWrite(deps);
    return ok({ available: true, removed, ...(syncError !== null ? { syncError } : {}) });
  }

  return null;
}

async function shareRoute(deps: TeamRouteDeps, method: string, path: string, body: () => Promise<Record<string, unknown>>): Promise<RouteAnswer | null> {
  const { cloud, store } = deps;

  if (path === '/api/cloud/shares' && method === 'GET') {
    const list = await cloud.listShares();
    // New = not opened by me yet; RLS already hides revoked and expired ones.
    // null when this cloud cannot tell (no opened_at): the rail then shows no count.
    const unseen = list.openedKnown ? list.inbox.filter((s) => s.opened_at == null).length : null;
    return ok({ available: true, ...list, unseen });
  }

  if (path === '/api/cloud/shares' && method === 'POST') {
    const b = await body();
    const sessionId = typeof b['sessionId'] === 'string' ? b['sessionId'] : '';
    const toUser = typeof b['toUser'] === 'string' ? b['toUser'] : '';
    const noteRaw = typeof b['note'] === 'string' ? b['note'].trim() : '';
    if (!UUID.test(toUser)) return fail(400, 'pick a teammate to share with');
    if (noteRaw.length > NOTE_MAX) return fail(400, `a note is at most ${NOTE_MAX} characters`);
    // Checked before reading the session: "not on a team" must answer as
    // such, not as a preview of something that could never be sent.
    cloud.currentTeam();
    // Store.load joins the id into a path unchecked; session ids are UUIDs,
    // so anything else is refused before it can name a file elsewhere.
    const snap = UUID.test(sessionId) ? await store.load(sessionId) : null;
    if (snap === null) return fail(404, 'no such session');
    // Store.load has already applied every rewind: what is shared is what
    // the session shows, not turns the person took back.
    const red = redactForShare(pickedRecords(snap.records));
    const payload = { version: 1, records: red.records };
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    const preview = { bytes, records: red.records.length, redactedCount: red.redactedCount, note: noteRaw === '' ? null : noteRaw };
    // Refused, never trimmed: a transcript with turns silently missing is
    // worse than no transcript.
    if (bytes > SHARE_MAX_BYTES) return { status: 413, body: { ok: false, error: TOO_LARGE, ...preview } };
    if (b['confirm'] !== true) return ok({ available: true, preview: true, ...preview });
    let shareId: string;
    try {
      shareId = await cloud.createShare(toUser, preview.note, payload);
    } catch (e) {
      // Status 0 covers a timeout AFTER the request left: the share may well
      // exist. "Offline, try again" would make a second one.
      if (e instanceof CloudError && e.status === 0) return fail(502, 'the send may have reached the cloud; check Sent in Settings → Team before retrying');
      throw e;
    }
    return ok({ available: true, shareId, ...preview });
  }

  const m = /^\/api\/cloud\/shares\/([^/]+)(\/import)?$/.exec(path);
  if (m === null) return null;
  const id = m[1] ?? '';
  if (!UUID.test(id)) return fail(400, 'not a share id');

  if (m[2] === undefined && method === 'GET') {
    const share = await cloud.getShare(id);
    if (share === null) return fail(404, 'no such share (revoked, expired, or not yours)');
    await markOpened(deps, id);
    return ok({ available: true, share });
  }

  if (m[2] === undefined && method === 'DELETE') {
    return ok({ available: true, revoked: await cloud.revokeShare(id) });
  }

  if (m[2] === '/import' && method === 'POST') {
    const share = await cloud.getShare(id);
    if (share === null) return fail(404, 'no such share (revoked, expired, or not yours)');
    // Everything that becomes a local PATH or identity below comes from `id`,
    // which this route validated as a UUID -- never from the server's answer.
    // A response whose id differs is not the share that was asked for.
    if (share.id !== id) return fail(400, 'the cloud answered with a different share');
    const p = share.payload as { records?: unknown } | null;
    if (p === null || typeof p !== 'object' || !Array.isArray(p.records)) return fail(400, 'the share holds no session');
    const recs = p.records.map(shareableRecord);
    const kept = recs.filter((r): r is Record_ => r !== null);
    const note = share.note ?? '';
    // One empty folder per share, so two imported sessions never see each
    // other's scratch files and a tool listing it finds nothing.
    const workDir = join(deps.shareWorkDir, id);
    await mkdir(workDir, { recursive: true });
    // A sandbox, not a repository: no workDir from the payload (it is blank
    // by redaction anyway), writes proposed for review, nothing auto-approved,
    // no proof run against a folder that holds no project.
    const sessionId = await store.create(
      note === '' ? 'Shared session' : `Shared: ${note.slice(0, 60)}`,
      workDir,
      [],
      true,
      false,
      false,
      undefined,
      { shareId: id, fromUser: typeof share.from_user === 'string' ? share.from_user.slice(0, 64) : '' },
    );
    let done = 0;
    try {
      for (const r of kept) {
        await store.append(sessionId, r);
        done++;
      }
    } catch (e) {
      // Half a session is worse than none: it looks complete in the rail and
      // a retry would make a second one. The session this call just created
      // goes; if even that fails, it is closed with an outcome that says so.
      // Each fallback's own failure is kept and logged; the message says only
      // what actually happened.
      const log = deps.log ?? ((l: string) => console.warn(l));
      let state: string;
      let removed = false;
      try {
        removed = await store.remove(sessionId);
      } catch (re) {
        log(`share import: could not remove partial session ${sessionId}: ${(re as Error).message}`);
      }
      if (removed) state = 'the partial session was removed';
      else {
        try {
          await store.append(sessionId, { t: 'outcome', at: new Date().toISOString(), provider: 'import', status: 'failed', report: `import incomplete: ${done} of ${kept.length} records` });
          state = 'the partial session is marked failed';
        } catch (me) {
          log(`share import: could not mark partial session ${sessionId} failed: ${(me as Error).message}`);
          state = `could neither remove nor mark the partial session ${sessionId}`;
        }
      }
      throw new Error(`import failed after ${done} of ${kept.length} records (${state}): ${(e as Error).message}`);
    }
    await markOpened(deps, id);
    return ok({ available: true, sessionId, imported: kept.length, dropped: recs.length - kept.length });
  }

  return null;
}

/**
 * Mark a share opened for the Shared count. Never fails the open it follows:
 * the person asked to see the session, not to update a counter -- so a failure
 * is logged and the badge simply stays until the next open.
 */
async function markOpened(deps: TeamRouteDeps, id: string): Promise<void> {
  try {
    await deps.cloud.markShareOpened(id);
  } catch (e) {
    (deps.log ?? ((l: string) => console.warn(l)))(`shared: could not mark share ${id} opened: ${(e as Error).message}`);
  }
}
