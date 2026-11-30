import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runOnHub } from './hub-client.ts';

/** Promise.withResolvers without needing the es2024 lib. */
function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('Stop while the hub start reply is pending still ends the remote run', { timeout: 10_000 }, async (t) => {
  const started = deferred<void>();
  const startReply = deferred<Response>();
  const exitReply = deferred<Response>();
  const id = '00000000-0000-4000-8000-000000000001';
  const requests: string[] = [];
  const stop = new AbortController();

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/hub/run') {
      started.resolve();
      return startReply.promise;
    }
    if (url.pathname === `/hub/run/${id}/events`) return exitReply.promise;
    if (url.pathname === `/hub/run/${id}/kill`) {
      exitReply.resolve(Response.json({ events: [{ seq: 1, type: 'exit', code: null }] }));
      return Response.json({});
    }
    if (url.pathname === `/hub/run/${id}/stdin`) {
      // A missed Stop must fail as a normal completion, without waiting for a timeout.
      exitReply.resolve(Response.json({ events: [{ seq: 1, type: 'exit', code: 0 }] }));
      return Response.json({});
    }
    throw new Error(`Unexpected hub request: ${url.pathname}`);
  });

  const outcome = runOnHub(
    { url: 'http://hub.invalid', token: 'test-token' },
    { mode: 'plain', model: 'claude-opus-5-5', system: 's' },
    'hello',
    5_000,
    stop.signal,
  ).then(
    (value) => ({ kind: 'completed' as const, value }),
    (error: unknown) => ({ kind: 'rejected' as const, error }),
  );

  await started.promise;
  stop.abort();
  startReply.resolve(Response.json({ id }));

  const result = await outcome;
  assert.equal(result.kind, 'rejected', 'Stop during startup must not turn into a successful completion');
  if (result.kind === 'rejected') {
    assert.ok(result.error instanceof Error);
    assert.match(result.error.message, /stopped by you/);
  }
  assert.ok(requests.includes(`POST /hub/run/${id}/kill`), 'the run created during Stop must also be ended on the hub');
  assert.ok(!requests.includes(`POST /hub/run/${id}/stdin`), 'the prompt must not be sent to a stopped run');
});
