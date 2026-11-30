/**
 * The profile routes: `/api/whoami`, `/api/profile`, `/api/profile/avatar`.
 *
 * Moved out of daemon.ts on 2026-09-26 unchanged -- the first cut of a file
 * that had grown to 5,800 lines with one 1,800-line request handler. These
 * three share one store and nothing else, which makes them the cleanest seam:
 * the daemon passes in what they read, and the routes cannot reach anything
 * more.
 *
 * Every route keys on `actor`, which the daemon derived from the token; a name
 * in the body or the query is ignored.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { acceptable as imageAcceptable } from './images.ts';
import { readAvatarDataUri, storeAvatarBytes, AVATAR_MAX_BYTES, NAME_MAX, ROLE_MAX, type Profiles } from './profiles.ts';
import { REPLY_LANG_OPTIONS, defaultReplyLang, parseReplyLang, replyLangFor, replyLangKey } from './reply-lang.ts';
import type { Person } from './auth.ts';

export interface ProfileRouteDeps {
  readonly profiles: Profiles;
  readonly stateRoot: string;
  /** The people list, for the owner's default reply language. */
  readonly people: readonly Person[];
  /** True when people are configured, i.e. names mean something. */
  readonly named: boolean;
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

/** Answers the request when it is a profile route; false leaves it to the caller. */
export async function profileRoute(
  path: string,
  req: IncomingMessage,
  res: ServerResponse,
  actor: string,
  d: ProfileRouteDeps,
): Promise<boolean> {
  if (path === '/api/whoami') {
    // Still thin about IDENTITY: the name comes from the token and nowhere
    // else, and this remains the only place that decides it.
    //
    // What it now also carries is the PRESENTATION -- display name, role,
    // picture. They ride along because the page asks this once per open and
    // would otherwise need a second round trip to draw a chip it is already
    // drawing.
    //
    // The picture is a `data:` URI rather than a URL. Measured 2026-09-21:
    // the editor webview's CSP is `img-src ${webview.cspSource} data:`, so an
    // image element pointing at this daemon is refused there while working in
    // Electron and the browser -- broken on exactly the surface nobody tested.
    await d.profiles.load();
    const mine = d.profiles.get(actor);
    const avatar = mine.avatarId === undefined ? null : await readAvatarDataUri(d.stateRoot, mine.avatarId);

    d.json(res, 200, {
      name: actor,
      named: d.named,
      displayName: mine.displayName ?? null,
      role: mine.role ?? null,
      avatar,
      // So the panel can say why a saved picture is not showing, rather than
      // quietly drawing an identicon and leaving the person to guess.
      profileProblem: d.profiles.reason(),
    });
    return true;
  }

  /**
   * One person's own profile.
   *
   * A name in the body or the query is IGNORED -- not rejected, ignored --
   * because rejecting it would imply that sending one is a meaningful thing to
   * attempt.
   *
   * NOT in CREDENTIAL_ROUTES, on purpose. Those refuse the loopback exemption
   * because a worker on this machine must not reach a key. A profile is the
   * opposite case: the owner IS the loopback caller -- that is precisely why
   * the chip reads "owner" -- and demanding a token here would lock them out
   * of the one screen this feature exists to give them.
   */
  if (path === '/api/profile') {
    if (req.method === 'GET') {
      await d.profiles.load();
      const mine = d.profiles.get(actor);
      d.json(res, 200, {
        name: actor,
        displayName: mine.displayName ?? '',
        role: mine.role ?? '',
        hasAvatar: mine.avatarId !== undefined,
        avatar: mine.avatarId === undefined ? null : await readAvatarDataUri(d.stateRoot, mine.avatarId),
        limits: { displayName: NAME_MAX, role: ROLE_MAX, avatarBytes: AVATAR_MAX_BYTES },
        problem: d.profiles.reason(),
      });
      return true;
    }

    if (req.method === 'PUT') {
      const b = await d.body(req);
      // Trimming and truncation happen in the store, and what it KEPT comes
      // back -- reporting what was sent would make a silently shortened role
      // read as a save that did not happen.
      const saved = await d.profiles.setText(actor, b['displayName'], b['role']);
      d.json(res, 200, { ok: true, displayName: saved.displayName ?? '', role: saved.role ?? '' });
      return true;
    }

    d.json(res, 405, { ok: false, error: 'GET or PUT' });
    return true;
  }

  /**
   * The language Senka answers this person in (reply-lang.ts).
   *
   * Its own route rather than a field on PUT /api/profile: that one rewrites
   * the name and role from the body, so a language-only save through it would
   * clear them. Keyed on `actor` like every route here (the owner's two names
   * share the 'owner' slot) -- nobody sets another
   * person's language.
   */
  if (path === '/api/profile/language') {
    // The owner's two names share one slot (reply-lang.ts replyLangKey).
    const key = replyLangKey(actor, d.people);
    if (req.method === 'GET') {
      await d.profiles.load();
      const stored = d.profiles.get(key).replyLang;
      d.json(res, 200, {
        lang: replyLangFor(actor, d.people, () => stored),
        // Picked by the person, or their default -- so a test can tell the
        // owner's default from a saved choice.
        chosen: stored !== undefined,
        default: defaultReplyLang(),
        options: REPLY_LANG_OPTIONS,
        problem: d.profiles.reason(),
      });
      return true;
    }
    if (req.method === 'PUT') {
      const b = await d.body(req);
      if (parseReplyLang(b['lang']) === undefined) {
        d.json(res, 400, { ok: false, error: `${JSON.stringify(b['lang'] ?? null)} is not a reply language Senka knows` });
        return true;
      }
      // A failed write throws out of here like every other store write in
      // this file -- the daemon's request handler reports it as a 500.
      const saved = await d.profiles.setReplyLang(key, b['lang']);
      d.json(res, 200, { ok: true, lang: saved.replyLang ?? defaultReplyLang() });
      return true;
    }
    d.json(res, 405, { ok: false, error: 'GET or PUT' });
    return true;
  }

  if (path === '/api/profile/avatar') {
    if (req.method === 'DELETE') {
      await d.profiles.clearAvatar(actor);
      d.json(res, 200, { ok: true, avatar: null });
      return true;
    }

    if (req.method !== 'PUT') {
      d.json(res, 405, { ok: false, error: 'PUT or DELETE' });
      return true;
    }

    const mime = (req.headers['content-type'] ?? '').split(';')[0]?.trim() ?? '';
    if (!imageAcceptable(mime)) {
      d.json(res, 415, { ok: false, error: `${mime === '' ? 'that' : mime} is not an image this daemon stores` });
      return true;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      // Refused WHILE it arrives, like the session-image route. The client
      // downscales before sending, so anything this large means that step was
      // bypassed -- holding it in memory first would reward the bug.
      if (size > AVATAR_MAX_BYTES) {
        d.json(res, 413, { ok: false, error: `an avatar must be under ${Math.round(AVATAR_MAX_BYTES / 1024)} KB` });
        return true;
      }
      chunks.push(c as Buffer);
    }

    try {
      const id = await storeAvatarBytes(d.stateRoot, mime, Buffer.concat(chunks));
      // Storing the id is also what deletes the picture it replaces.
      await d.profiles.setAvatar(actor, id);
      d.json(res, 200, { ok: true, avatar: await readAvatarDataUri(d.stateRoot, id) });
    } catch (e) {
      d.json(res, 400, { ok: false, error: (e as Error).message });
    }
    return true;
  }

  return false;
}
