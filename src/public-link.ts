/**
 * Public read-only links to a conversation: one per session, a frozen and
 * redacted snapshot stored as a page (pages.ts) and, for a team member who
 * asks, also on the team web host (pages-online.ts).
 *
 * Nothing leaves before `confirm: true`; the same call without it answers what
 * WOULD be published. An account on no team gets the local link and the HTML
 * only -- `online.team()` refuses it before any request is made.
 *
 * Turning a link off closes the local address first; the record stays until the
 * online copy is confirmed gone, so a live link is never one nobody can see.
 */

import { createHash, randomBytes } from 'node:crypto';

import { CHAT_SHARE_TITLE, renderSharedChatHtml } from './chat-share-page.ts';
import { chatExpired, PageError, PAGE_MAX_BYTES, publishOnline, sharePath, type ChatShare, type PageMeta, type PageStore } from './pages.ts';
import { OnlineError, type OnlinePages } from './pages-online.ts';
import { redactForPublicLink } from './share-redact.ts';
import { pickedRecords, type Store } from './state.ts';

export const PUBLIC_LINK_PATH = /^\/api\/(?:public-links|session\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/public-link)$/i;

/** The end dates offered; 0 is "until turned off". */
const DAYS = [0, 7, 30];

export interface PublicLinkDeps {
  readonly pages: PageStore;
  readonly online: OnlinePages;
  readonly sessions: Pick<Store, 'load'>;
  readonly now?: () => number;
}

export interface PublicLinkAnswer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

const ok = (body: Record<string, unknown>): PublicLinkAnswer => ({ status: 200, body: { ok: true, ...body } });
const fail = (status: number, error: string, more: Record<string, unknown> = {}): PublicLinkAnswer => ({ status, body: { ok: false, error, ...more } });

async function links(pages: PageStore): Promise<{ readonly links: PageMeta[]; readonly problems: readonly string[] }> {
  // Only these ids are read: a scan of every page can take seconds, and deleting a session waits on it.
  const all = await pages.list('chat-');
  return { links: all.pages.filter((m) => m.chat !== undefined), problems: all.problems };
}

function row(m: PageMeta, now: number): Record<string, unknown> {
  return {
    id: m.id,
    session: m.chat?.session,
    share: sharePath(m),
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    expiresAt: m.chat?.expiresAt ?? null,
    expired: chatExpired(m, now),
    ...(m.chat?.off === true ? { turningOff: true } : {}),
    ...(m.chat?.untilAt !== undefined ? { untilAt: m.chat.untilAt } : {}),
    ...(m.online !== undefined ? { online: { url: m.online.url, live: m.online.live } } : {}),
  };
}

/**
 * The local address dies first. The record stays, listed as being turned off,
 * until the web host is confirmed to no longer show the copy; the sweep retries.
 */
export async function turnOff(pages: PageStore, online: OnlinePages, meta: PageMeta): Promise<{ readonly offline: boolean; readonly deployError?: string }> {
  if (meta.chat !== undefined && meta.chat.off !== true) await pages.setChat(meta.id, { ...meta.chat, off: true });
  // Another team's list, or its 404, says nothing about this copy.
  const team = meta.online?.team ?? meta.chat?.onlineAsked;
  if (team !== undefined && online.team() !== team) {
    throw new OnlineError('its online copy belongs to another team: switch to that team in Settings -> Team, then turn it off again', 409);
  }
  const slugs = meta.online !== undefined ? [meta.online.slug] : [];
  // A publish whose answer was lost left no slug here; the cloud knows it by this page's id.
  let offline = true;
  let deployError: string | undefined;
  // Gone from the cloud (elsewhere, or past its end); the static site may still show it.
  const checkSite = async (): Promise<void> => {
    const site = await online.status(true);
    if (site['current'] === true) return;
    offline = false;
    deployError = String(site['lastError'] ?? 'the site has not been redeployed yet');
  };
  if (slugs.length === 0 && meta.chat?.onlineAsked !== undefined) {
    for (const r of await online.list()) if (r['local_id'] === meta.id && typeof r['slug'] === 'string') slugs.push(r['slug']);
    if (slugs.length === 0) await checkSite();
  }
  for (const slug of slugs) {
    try {
      const r = await online.unpublish(slug);
      if (!r.offline) {
        offline = false;
        deployError = r.deployError;
      }
    } catch (e) {
      if (!(e instanceof OnlineError && e.status === 404)) throw e;
      await checkSite();
    }
  }
  if (!offline) online.healLater(async () => {});
  else await pages.remove(meta.id);
  return { offline, ...(deployError !== undefined ? { deployError } : {}) };
}

/** Sessions whose link is being changed right now. */
const writing = new Set<string>();

/** Before sessions are deleted. Throws when a link could not be turned off: the caller keeps the session. */
export async function turnOffSessions(pages: PageStore, online: OnlinePages, sessionIds: readonly string[]): Promise<void> {
  if (sessionIds.some((id) => writing.has(id))) throw new Error('its public link is being written right now: try again in a moment');
  const all = await links(pages);
  for (const p of all.problems) console.error(`public links: a record could not be read, its link was not checked -- ${p}`);
  for (const m of all.links) if (sessionIds.includes(m.chat?.session ?? '')) await turnOff(pages, online, m);
}

/** Links past their end are turned off; one that cannot be (offline) stays for the next sweep. */
export async function sweepExpired(pages: PageStore, online: OnlinePages, log: (line: string) => void, now = Date.now()): Promise<void> {
  for (const m of (await links(pages)).links) {
    if (!chatExpired(m, now)) continue;
    try {
      await turnOff(pages, online, m);
    } catch (e) {
      log(`public link ${m.id}: ended, but its online copy could not be taken down yet -- ${(e as Error).message}`);
    }
  }
}

function teamReason(online: OnlinePages): string | null {
  try {
    online.team();
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

export async function publicLinkRoute(
  method: string,
  path: string,
  body: () => Promise<Record<string, unknown>>,
  deps: PublicLinkDeps,
): Promise<PublicLinkAnswer> {
  const id = PUBLIC_LINK_PATH.exec(path)?.[1];
  if (id === undefined || method === 'GET') return answer(method, path, body, deps);
  // One change at a time: a publish still running must not finish after the link was turned off.
  if (writing.has(id)) return fail(409, 'this link is being written right now: try again in a moment');
  writing.add(id);
  try {
    return await answer(method, path, body, deps);
  } finally {
    writing.delete(id);
  }
}

async function answer(
  method: string,
  path: string,
  body: () => Promise<Record<string, unknown>>,
  deps: PublicLinkDeps,
): Promise<PublicLinkAnswer> {
  const { pages, online } = deps;
  const now = (deps.now ?? Date.now)();
  const sessionId = PUBLIC_LINK_PATH.exec(path)?.[1];
  try {
    if (sessionId === undefined) {
      if (method !== 'GET') return fail(405, 'GET only');
      const all = await links(pages);
      const rows: Record<string, unknown>[] = [];
      // So the owner can tell which conversation a link shows; the title never goes on the link's page.
      for (const m of all.links) rows.push({ ...row(m, now), sessionTitle: (await deps.sessions.load(m.chat?.session ?? ''))?.title ?? '' });
      return ok({ links: rows, problems: all.problems });
    }
    const mine = (await links(pages)).links.filter((m) => m.chat?.session === sessionId);
    const had = mine[0];

    if (method === 'DELETE') {
      if (had === undefined) return fail(404, 'this session has no public link');
      let out = { offline: true } as { offline: boolean; deployError?: string };
      for (const m of mine) {
        const r = await turnOff(pages, online, m);
        if (!r.offline) out = r;
      }
      return ok({ ...out });
    }

    const snap = await deps.sessions.load(sessionId);
    if (snap === null) return fail(404, 'no such session');
    // What the session shows: rewinds and picked answers already applied.
    const records = pickedRecords(snap.records);
    const why = teamReason(online);

    if (method === 'GET') {
      const all = redactForPublicLink(records);
      return ok({
        link: had === undefined ? null : row(had, now),
        team: why === null,
        ...(why !== null ? { teamReason: why } : {}),
        // For "up to this message".
        messages: (all?.records ?? []).flatMap((r) => (r.t === 'user' ? [{ at: r.at, text: r.text.slice(0, 80) }] : [])),
      });
    }
    if (method !== 'POST') return fail(405, 'GET, POST or DELETE');
    if (had?.chat?.off === true) return fail(409, 'this link is still being turned off: try again in a few minutes');

    const b = await body();
    const untilAt = typeof b['untilAt'] === 'string' && b['untilAt'] !== '' ? b['untilAt'] : undefined;
    const days = b['days'];
    if (days !== undefined && !(typeof days === 'number' && DAYS.includes(days))) return fail(400, 'days must be 0 (until turned off), 7 or 30');
    const red = redactForPublicLink(records, untilAt !== undefined ? { untilAt } : {});
    if (red === null) return fail(400, 'that message is not in this conversation any more');
    if (red.records.length === 0) return fail(400, 'there is nothing to share yet');
    const html = renderSharedChatHtml(red.records, { sharedAt: new Date(now).toISOString(), redactedCount: red.redactedCount });
    const bytes = Buffer.byteLength(html, 'utf8');
    // Names what was looked at: a turn that ends between the preview and the click changes it.
    const digest = createHash('sha256').update(JSON.stringify(red.records)).digest('hex');
    const preview = { records: red.records.length, bytes, redactedCount: red.redactedCount, digest, html };
    if (bytes > PAGE_MAX_BYTES) return fail(413, `the snapshot is ${bytes} bytes, over the ${PAGE_MAX_BYTES} limit: share up to an earlier message`);
    if (b['confirm'] !== true) return ok({ preview: true, ...preview });
    if (b['digest'] !== undefined && b['digest'] !== digest) return fail(409, 'the conversation changed since the preview: look at it again');

    // Once a link was online, an update goes there too: the old snapshot must not stay up.
    const wantsOnline = b['online'] === true || had?.online !== undefined || had?.chat?.onlineAsked !== undefined;
    if (wantsOnline && why !== null) return fail(409, `a public online link exists only on a team; the local link and the .html file work without one (${why})`);
    // Before anything is written: "online asked" must mean the gateway could have received it.
    if (wantsOnline) await online.requireChatShare();
    const expiresAt =
      days === undefined ? (had?.chat?.expiresAt ?? null) : days === 0 ? null : new Date(now + (days as number) * 86_400_000).toISOString();
    if (expiresAt !== null && Date.parse(expiresAt) <= now) return fail(400, 'that link has ended: pick a new end date');
    const chat: ChatShare = {
      session: sessionId,
      expiresAt,
      ...(untilAt !== undefined ? { untilAt } : {}),
      ...(wantsOnline ? { onlineAsked: online.team() } : {}),
    };
    const id = had?.id ?? `chat-${randomBytes(16).toString('hex')}`;
    const { meta } = await pages.publish({ id, title: CHAT_SHARE_TITLE, html }, { actor: 'owner' }, undefined, [], chat);
    let extra: Record<string, unknown> = {};
    if (wantsOnline) {
      try {
        const o = await publishOnline(pages, online, meta.id, { byName: 'owner' });
        extra = {
          ...(o.deployError !== undefined ? { deployError: o.deployError } : {}),
          ...(o.saveError !== undefined ? { saveError: o.saveError } : {}),
        };
      } catch (e) {
        const stale = had?.online !== undefined ? 'the online copy still shows the OLD snapshot' : 'it is NOT online';
        return fail(502, `the local link is saved, but ${stale}: ${(e as Error).message}`, { link: row((await pages.meta(meta.id)) ?? meta, now) });
      }
    }
    return ok({ link: row((await pages.meta(meta.id)) ?? meta, now), records: red.records.length, redactedCount: red.redactedCount, ...extra });
  } catch (e) {
    if (e instanceof PageError || e instanceof OnlineError) return fail(e.status === 404 ? 502 : e.status, e.message);
    throw e;
  }
}
