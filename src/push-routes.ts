/**
 * The Web Push routes: `/api/push/key`, `/subscribe`, `/unsubscribe`, `/test`.
 *
 * Moved out of daemon.ts on 2026-10-02 unchanged, after profile-routes.ts set
 * the pattern: the daemon passes in what these read, and they can reach
 * nothing more. The public key is public by definition; subscribing,
 * unsubscribing and the test are credential routes.
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { authorise, isOwner, type Person } from './auth.ts';
import type { Push } from './push.ts';

export interface PushRouteDeps {
  readonly push: Push;
  /** The shared access token, or '' when none is set. */
  readonly token: string;
  readonly people: readonly Person[];
  readonly body: (req: IncomingMessage) => Promise<Record<string, unknown>>;
  readonly json: (res: ServerResponse, status: number, value: unknown) => undefined;
}

/** Answers the request when it is a push route; false leaves it to the caller. */
export async function pushRoute(path: string, req: IncomingMessage, res: ServerResponse, d: PushRouteDeps): Promise<boolean> {
  if (path.startsWith('/api/push/') && req.method === 'POST') {
    // The owner's phone, and only it: a token must be PRESENTED -- even on
    // loopback, where workers run -- and it must be the owner's: the shared
    // token, or a person marked `"owner": true` in people.json. A colleague's
    // token is refused (they would otherwise get every session's title).
    const presented = /^Bearer\s+\S/i.test(String(req.headers['authorization'] ?? ''));
    const strict = authorise(
      { token: d.token, people: d.people, trustLocal: false },
      { headers: req.headers as Record<string, string | string[] | undefined>, remoteAddress: req.socket.remoteAddress ?? '' },
    );
    if (!presented || !strict.ok) {
      d.json(res, 403, { ok: false, error: 'notifications need the access token of this Senka' });
      return true;
    }
    if (!isOwner(strict.who, d.people)) {
      d.json(res, 403, {
        ok: false,
        error: `"${strict.who}" is not marked as the owner. On the Senka machine run: node --experimental-strip-types src/daemon.ts owner "${strict.who}"`,
      });
      return true;
    }
  }
  if (path === '/api/push/key' && req.method === 'GET') {
    try {
      // With the last send's result, so the phone can say notifications are
      // failing instead of the owner discovering it the next night.
      d.json(res, 200, { key: (await d.push.vapid()).publicKey, status: await d.push.status(), prefs: await d.push.prefs() });
    } catch (e) {
      d.json(res, 500, { error: (e as Error).message });
    }
    return true;
  }
  if (path === '/api/push/subscribe' && req.method === 'POST') {
    const r = await d.push.subscribe(await d.body(req));
    d.json(res, r.ok ? 200 : 400, r);
    return true;
  }
  if (path === '/api/push/unsubscribe' && req.method === 'POST') {
    const b = await d.body(req);
    await d.push.unsubscribe(typeof b['endpoint'] === 'string' ? b['endpoint'] : '');
    d.json(res, 200, { ok: true });
    return true;
  }
  if (path === '/api/push/prefs' && req.method === 'POST') {
    d.json(res, 200, { ok: true, prefs: await d.push.setPrefs(await d.body(req)) });
    return true;
  }
  if (path === '/api/push/test' && req.method === 'POST') {
    // Answers with what actually happened per device, so "I pressed test and
    // nothing came" can be told apart from "it was never sent".
    const r = await d.push.send({ title: 'Senka', body: 'Notifications are on.', url: '/', tag: 'test' });
    const error =
      r.sent > 0 ? undefined : r.failed.length > 0 ? r.failed.join('; ') : r.removed > 0 ? 'the push service said this phone is no longer subscribed' : 'no phone is subscribed';
    d.json(res, r.sent > 0 ? 200 : 502, { ok: r.sent > 0, ...r, ...(error !== undefined ? { error } : {}) });
    return true;
  }
  return false;
}
