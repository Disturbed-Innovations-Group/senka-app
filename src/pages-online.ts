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
import { withLightbox } from './page-lightbox.ts';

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
export function onlineClient(data: Readonly<Record<string, unknown>>): string {
  const snap = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<script>
(function () {
  var data = ${snap};
  var ro = function () { return Promise.reject(new Error('This is the online copy of the page: its shared data is read-only here. Open the Senka link to change it.')); };
  window.senkaPage = {
    id: null,
    online: true,
    get: function () { return Promise.resolve(data); },
    set: ro,
    merge: ro,
    onChange: function (cb) { try { cb(data); } catch (e) { console.error('senkaPage.onChange', e); } }
  };
})();
</script>`;
}

/** The page as it goes online: the read-only client first in <head>, the image viewer at the end of <body>. */
export function onlineHtml(html: string, data: Readonly<Record<string, unknown>>): string {
  const script = onlineClient(data);
  const withScript = ((): string => {
    const head = /<head(\s[^>]*)?>/i.exec(html);
    if (head !== null) return html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length);
    const root = /<html(\s[^>]*)?>/i.exec(html);
    if (root !== null) return html.slice(0, root.index + root[0].length) + script + html.slice(root.index + root[0].length);
    return script + html;
  })();
  return withLightbox(withScript);
}

export class OnlinePages {
  private readonly cloud: OnlineCloud;

  constructor(cloud: OnlineCloud) {
    this.cloud = cloud;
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

  async publish(input: {
    readonly title: string;
    readonly html: string;
    readonly slug?: string;
    readonly model?: string;
    readonly byName?: string;
    readonly localId?: string;
  }): Promise<OnlinePublished> {
    const r = await this.call<Record<string, unknown>>(
      'publish',
      {
        title: input.title,
        html: input.html,
        ...(input.slug !== undefined ? { slug: input.slug } : {}),
        model: input.model ?? '',
        byName: input.byName ?? '',
        localId: input.localId ?? '',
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
