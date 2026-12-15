/**
 * Pages online: a published page copied to the team's Netlify site through
 * the Senka Cloud pages gateway (cloud/supabase/functions/pages-gateway), so
 * its link works while this Senka is switched off.
 *
 * This Senka never holds the Netlify token. It sends the page, signed in as
 * the owner's cloud account, for the team picked in Settings -> Team; the
 * gateway stores it, deploys the site, and answers with the link.
 *
 * What does NOT travel: the live shared data. Locally a page's viewers change
 * its data through `window.senkaPage` (src/pages.ts); online there is no
 * daemon behind the page, so the online copy carries a READ-ONLY snapshot of
 * the data taken at publish time, and `set`/`merge` reject with a message
 * that says so -- a page that calls them shows that error instead of failing
 * with "senkaPage is not defined".
 */

import { CloudError } from './cloud.ts';
import { LIGHTBOX, withLightbox } from './page-lightbox.ts';

/** The part of Cloud this module uses (a fake in the tests). */
export interface OnlineCloud {
  invoke<T = unknown>(fn: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  status(): Record<string, unknown>;
}

export class OnlineError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'OnlineError';
    this.status = status;
  }
}

export interface OnlinePublished {
  readonly slug: string;
  readonly url: string;
  readonly version: number;
  /** True once the site serves this version. False: stored in the cloud, deploy pending -- see `deployError`. */
  readonly live: boolean;
  readonly deployError?: string;
}

export interface OnlineRecord {
  readonly slug: string;
  readonly url: string;
  readonly version: number;
  /** The local version that was sent. */
  readonly localVersion: number;
  /** The team it went to: a later list of ANOTHER team says nothing about it. */
  readonly team?: string;
  readonly at: string;
  readonly live: boolean;
}

/** The gateway waits up to ~9 s for Netlify before it answers; the request gets more than that. */
const PUBLISH_TIMEOUT_MS = 45_000;
const SYNC_TIMEOUT_MS = 40_000;

/**
 * The read-only stand-in for `window.senkaPage`, placed first in <head> of the
 * online copy. JSON-encoded with `<` escaped, so the data cannot close the
 * script element.
 */
export function onlineClient(data: Readonly<Record<string, unknown>>, modelPage?: { id: string; quota: string }, parentOrigin?: string): string {
  const snap = JSON.stringify(data).replace(/</g, '\\u003c');
  const metadata = modelPage === undefined ? '' : `\n  var modelPage = ${JSON.stringify(modelPage)};`;
  const ask = parentOrigin === undefined ? `function () { return Promise.reject(new Error('Open this page in the Senka app to use its model.')); }` : `function (input) {
      if (parent === window || !input || typeof input.text !== 'string') return Promise.reject(new Error('Open this page in the Senka app.'));
      return new Promise(function (resolve, reject) {
        var channel = new MessageChannel();
        var timeout = setTimeout(function () { channel.port1.close(); reject(new Error('Senka did not answer.')); }, 40000);
        channel.port1.onmessage = function (event) {
          clearTimeout(timeout);
          channel.port1.close();
          if (event.data && typeof event.data.text === 'string') resolve(event.data.text);
          else reject(new Error(event.data && event.data.error || 'Model request refused.'));
        };
        parent.postMessage({ kind: 'senka.page.ask-model.v1', id: modelPage.id, text: input.text }, ${JSON.stringify(parentOrigin)}, [channel.port2]);
      });
    }`;
  return `<script>
(function () {
  var data = ${snap};${metadata}
  var ro = function () { return Promise.reject(new Error('This is the online copy of the page: its shared data is read-only here. Open the Senka link to change it.')); };
  window.senkaPage = {
    id: null,
    online: true,
    get: function () { return Promise.resolve(data); },
    set: ro,
    merge: ro,
    askModel: ${ask},
    onChange: function (cb) { try { cb(data); } catch (e) { console.error('senkaPage.onChange', e); } }
  };
})();
</script>`;
}

/** The page as it goes online: the read-only client first in <head>, the image viewer at the end of <body>. */
export function onlineHtml(html: string, data: Readonly<Record<string, unknown>>, modelPage?: { id: string; quota: string }, parentOrigin?: string): string {
  const script = onlineClient(data, modelPage, parentOrigin);
  const withScript = ((): string => {
    const head = /<head(\s[^>]*)?>/i.exec(html);
    if (head !== null) return html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length);
    const root = /<html(\s[^>]*)?>/i.exec(html);
    if (root !== null) return html.slice(0, root.index + root[0].length) + script + html.slice(root.index + root[0].length);
    return script + html;
  })();
  return withLightbox(withScript);
}

function unpackSnapshot(html: string): { readonly html: string; readonly data: Record<string, unknown>; readonly modelPage?: { id: string; quota: string } } {
  const anchor = /<head(\s[^>]*)?>/i.exec(html) ?? /<html(\s[^>]*)?>/i.exec(html);
  const start = anchor === null ? 0 : anchor.index + anchor[0].length;
  const marker = '<script>\n(function () {\n  var data = ';
  const end = html.indexOf(';\n', start + marker.length);
  if (!html.startsWith(marker, start) || end === -1) throw new OnlineError('This page does not have a readable Senka snapshot.', 422);
  const data: unknown = JSON.parse(html.slice(start + marker.length, end));
  if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new OnlineError('The page snapshot has invalid data.', 422);
  const snapshot = data as Record<string, unknown>;
  const markerMatch = /^  var modelPage = \{"id":"([a-z0-9][a-z0-9-]{0,63})","quota":"([a-f0-9]{64})"\};\n/.exec(html.slice(end + 2));
  const modelPage = markerMatch === null ? undefined : { id: markerMatch[1]!, quota: markerMatch[2]! };
  const current = onlineClient(snapshot, modelPage);
  const previous = current.replace(/  askModel: [^\n]+\n/, '');
  const injected = html.startsWith(current, start) ? current : previous;
  if (!html.startsWith(injected, start)) throw new OnlineError('This page uses an unsupported Senka snapshot.', 422);
  const content = html.slice(0, start) + html.slice(start + injected.length);
  return { html: content.replace(LIGHTBOX, ''), data: snapshot, ...(modelPage === undefined ? {} : { modelPage }) };
}

export class OnlinePages {
  private readonly cloud: OnlineCloud;
  private readonly fetchPage: typeof fetch;

  constructor(cloud: OnlineCloud, fetchPage: typeof fetch = fetch) {
    this.cloud = cloud;
    this.fetchPage = fetchPage;
  }

  /** The team pages go to, or the reason there is none. */
  team(): string {
    const s = this.cloud.status();
    if (s['configured'] !== true) throw new OnlineError('Senka Cloud is not set up on this Senka (Settings -> Team)', 409);
    if (s['signedIn'] !== true) throw new OnlineError('sign in to Senka Cloud first (Settings -> Team)', 409);
    const team = s['teamId'];
    if (typeof team !== 'string' || team === '') throw new OnlineError('pick a team in Settings -> Team first; online pages belong to a team', 409);
    return team;
  }

  private async call<T>(route: string, body: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    const team = this.team();
    try {
      return await this.cloud.invoke<T>(`pages-gateway/${route}`, { ...body, team }, timeoutMs);
    } catch (e) {
      if (e instanceof CloudError) {
        // 404 from the functions host with no route of ours: the gateway is not deployed there.
        // 503, not 404: a 404 means "no such page" to callers (it makes a new link).
        if (/requested function was not found|Function not found/i.test(e.message)) {
          throw new OnlineError('the pages gateway is not deployed on this Senka Cloud yet', 503);
        }
        throw new OnlineError(e.message, e.status === 0 ? 503 : e.status);
      }
      throw e;
    }
  }

  /** An older gateway would take a conversation link as an ordinary page: no end date, listed to the whole team. */
  async requireChatShare(): Promise<void> {
    if ((await this.status())['chatShare'] !== true) {
      throw new OnlineError('the team web host does not support public conversation links yet (the pages gateway needs an update)', 503);
    }
  }

  async publish(input: {
    readonly title: string;
    readonly html: string;
    readonly slug?: string;
    readonly model?: string;
    readonly byName?: string;
    readonly localId?: string;
    /** A public conversation link: opaque slug, never cached, may end by itself. */
    readonly kind?: 'chat-share';
    readonly expiresAt?: string | null;
  }): Promise<OnlinePublished> {
    if (input.kind !== undefined) await this.requireChatShare();
    const r = await this.call<Record<string, unknown>>(
      'publish',
      {
        title: input.title,
        html: input.html,
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        model: input.model ?? '',
        byName: input.byName ?? '',
        localId: input.localId ?? '',
        ...(input.kind !== undefined ? { kind: input.kind, expiresAt: input.expiresAt ?? null } : {}),
      },
      PUBLISH_TIMEOUT_MS,
    );
    if (typeof r?.['slug'] !== 'string' || typeof r['url'] !== 'string' || typeof r['version'] !== 'number') {
      throw new OnlineError('the pages gateway answered without the page link', 502);
    }
    return {
      slug: r['slug'],
      url: r['url'],
      version: r['version'],
      live: r['live'] === true,
      ...(typeof r['deployError'] === 'string' ? { deployError: r['deployError'] } : {}),
    };
  }

  async list(): Promise<readonly Record<string, unknown>[]> {
    const r = await this.call<Record<string, unknown>>('list', {});
    if (!Array.isArray(r?.['pages'])) throw new OnlineError('the pages gateway answered without a list', 502);
    return r['pages'] as Record<string, unknown>[];
  }

  /** A live team page read back from its own address: the HTML and data under our client, and the model mark when its version has one. */
  async liveSource(slug: string) {
    const page = (await this.list()).find((item) => item['slug'] === slug);
    if (page === undefined || typeof page['title'] !== 'string' || typeof page['url'] !== 'string' || page['live'] === false) {
      throw new OnlineError('There is no live page with that name on this team.', 404);
    }
    const url = URL.parse(page['url']);
    if (url?.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.pathname !== `/p/${slug}/`) {
      throw new OnlineError('The team page address is invalid.', 502);
    }
    try {
      const response = await this.fetchPage(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
      if (!response.ok || response.body === null) throw new OnlineError('The team page could not be downloaded.', 502);
      const reader = response.body.getReader();
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const parts: string[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 3 * 1024 * 1024) throw new OnlineError('The team page is too large to open with its model.', 413);
          parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
      } finally {
        await reader.cancel();
      }
      const unpacked = unpackSnapshot(parts.join(''));
      return {
        title: page['title'], html: unpacked.html, data: unpacked.data,
        ...(typeof page['version'] === 'number' && typeof page['local_id'] === 'string' && page['local_id'] === unpacked.modelPage?.id
          ? { model: { page: page['local_id'], quota: unpacked.modelPage.quota, version: page['version'] } } : {}),
      };
    } catch (error) {
      if (error instanceof OnlineError) throw error;
      console.error('Team page snapshot could not be read:', slug, (error as Error).name);
      const timeout = (error as Error).name === 'TimeoutError';
      throw new OnlineError(timeout ? 'The team page download timed out.' : 'The team page snapshot could not be read.', timeout ? 504 : 502);
    }
  }

  async unpublish(slug: string): Promise<{ readonly offline: boolean; readonly deployError?: string }> {
    const r = await this.call<Record<string, unknown>>('unpublish', { slug }, PUBLISH_TIMEOUT_MS);
    return { offline: r?.['offline'] === true, ...(typeof r?.['deployError'] === 'string' ? { deployError: r['deployError'] } : {}) };
  }

  async status(sync = false): Promise<Record<string, unknown>> {
    return this.call<Record<string, unknown>>(sync ? 'sync' : 'status', {}, sync ? SYNC_TIMEOUT_MS : undefined);
  }

  private healTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * A publish answered `live: false` (the deploy outlasted the gateway's wait,
   * or queued behind another run). Nothing on the server retries on its own,
   * so while this Senka runs it asks the gateway to finish -- at 30 s, 90 s and
   * 4 min, stopping as soon as the site is current -- and then calls `after`
   * so the caller can refresh what it shows. One schedule at a time.
   */
  healLater(after: () => Promise<void>, delays: readonly number[] = [30_000, 90_000, 240_000]): void {
    if (this.healTimer !== null) return;
    const step = (i: number): void => {
      if (i >= delays.length) {
        this.healTimer = null;
        console.error('pages online: the site is still behind after 3 sync attempts; the Pages panel shows why and has "Sync now"');
        return;
      }
      this.healTimer = setTimeout(() => {
        void (async () => {
          let current = false;
          try {
            current = (await this.status(true))['current'] === true;
          } catch (e) {
            console.error(`pages online: sync attempt ${i + 1} failed: ${(e as Error).message}`);
          }
          try {
            await after();
          } catch (e) {
            console.error(`pages online: refreshing the local pages after a sync failed: ${(e as Error).message}`);
          }
          if (current) this.healTimer = null;
          else step(i + 1);
        })();
      }, delays[i]);
      this.healTimer.unref?.();
    };
    step(0);
  }
}
