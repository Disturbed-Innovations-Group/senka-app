/**
 * Every read the panel makes is given up for real at its limit -- the fetch
 * aborted, so its connection goes back to the browser's pool of six.
 *
 * Measured 2026-10-14: the Senka app held all six connections to the daemon,
 * five for over 45 minutes; the open timeout only rejected a promise and left
 * the fetch running. See boundHost in web/app.js.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

type Init = { method?: string; signal?: AbortSignal; timeoutMs?: number; body?: string } | undefined;
type Host = { api: (path: string, init?: Init) => Promise<unknown>; listen?: unknown; reviewWrites?: boolean };
const { mount } = (await import('../web/app.js' as string)) as {
  mount: { boundHost: (host: Host, timeoutMs?: number) => Host };
};
const { boundHost } = mount;

/** A host whose api never answers until its signal aborts it -- what a hung daemon request looks like to fetch. */
function hangingHost(seen: Init[]): Host {
  return {
    reviewWrites: true,
    listen: 'kept',
    api: (_path, init) => {
      seen.push(init);
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    },
  };
}

test('a GET that hangs is aborted at the limit, with a message that names the path', async () => {
  const seen: Init[] = [];
  const host = boundHost(hangingHost(seen), 50);
  await assert.rejects(host.api('/api/session/abc/branch?x=1'), (e: Error & { timedOut?: boolean; cause?: unknown }) => {
    assert.match(e.message, /no answer in 0 s for \/api\/session\/abc\/branch -- .*never left this window/);
    assert.equal(e.timedOut, true);
    assert.notEqual(e.cause, undefined, 'the original abort is kept as the cause');
    return true;
  });
  assert.equal(seen[0]?.signal?.aborted, true, 'the fetch itself was aborted, not just abandoned');
});

test('an AbortError reads as a timeout too; any other failure passes through untouched', async () => {
  const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
  const aborted = boundHost({ api: async () => { throw abort; } }, 1000);
  await assert.rejects(aborted.api('/api/status'), (e: Error & { timedOut?: boolean }) => e.timedOut === true);
  const network = new TypeError('Failed to fetch');
  const down = boundHost({ api: async () => { throw network; } }, 1000);
  await assert.rejects(down.api('/api/status'), (e: unknown) => e === network);
});

test('a caller may set its own limit, and it is not passed on to fetch', async () => {
  const seen: Init[] = [];
  const host = boundHost(hangingHost(seen), 60_000);
  const t = Date.now();
  await assert.rejects(host.api('/api/session/abc', { timeoutMs: 40 }));
  assert.ok(Date.now() - t < 5_000, 'the caller limit, not the 60 s default');
  assert.equal(seen[0] !== undefined && 'timeoutMs' in seen[0], false);
});

test('a POST is never cut off -- it may be a turn or a merge the daemon is still doing', async () => {
  const seen: Init[] = [];
  let answered = false;
  const host = boundHost({ api: async (_p, init) => { seen.push(init); answered = true; return { ok: true }; } }, 10);
  await host.api('/api/session/abc/send', { method: 'POST', body: '{}' });
  assert.equal(answered, true);
  assert.equal(seen[0]?.signal, undefined);
});

test("a caller's own signal wins over the default", async () => {
  const seen: Init[] = [];
  const own = new AbortController();
  const host = boundHost({ api: async (_p, init) => { seen.push(init); return 1; } }, 10);
  await host.api('/api/status', { signal: own.signal });
  assert.equal(seen[0]?.signal, own.signal);
});

test('the rest of the host is kept as it was', () => {
  const host = boundHost(hangingHost([]));
  assert.equal(host.reviewWrites, true);
  assert.equal(host.listen, 'kept');
});

test('a new event stream closes the one before it -- one stream per page', () => {
  const streams: { id: string; closed: boolean; close(): void }[] = [];
  const host = boundHost({
    api: async () => null,
    listen: (id: string) => {
      const s = { id, closed: false, close() { this.closed = true; } };
      streams.push(s);
      return s;
    },
  } as unknown as Host) as unknown as { listen: (id: string, cb: () => void) => { closed: boolean } };
  host.listen('a', () => {});
  host.listen('b', () => {});
  host.listen('c', () => {});
  assert.deepEqual(streams.map((s) => s.closed), [true, true, false]);
});
