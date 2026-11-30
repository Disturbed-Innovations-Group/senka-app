import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { HubError, runOnHub } from './hub-client.ts';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test('the step deadline includes startup and ends a run whose start reply arrives too late', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const started = deferred<void>();
  const startReply = deferred<Response>();
  const exitReply = deferred<Response>();
  const id = '00000000-0000-4000-8000-000000000002';
  const requests: string[] = [];

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    if (url.pathname === '/hub/run') {
      started.resolve();
      // The server has accepted the request, but its reply is delayed.
      return startReply.promise;
    }
    if (url.pathname === `/hub/run/${id}/events`) return exitReply.promise;
    if (url.pathname === `/hub/run/${id}/kill`) {
      exitReply.resolve(Response.json({ events: [{ seq: 1, type: 'exit', code: null }] }));
      return Response.json({});
    }
    if (url.pathname === `/hub/run/${id}/stdin`) {
      // A missed deadline completes normally, producing an assertion failure
      // instead of relying on the test runner's timeout to detect the bug.
      exitReply.resolve(Response.json({ events: [{ seq: 1, type: 'exit', code: 0 }] }));
      return Response.json({});
    }
    throw new Error(`Unexpected hub request: ${url.pathname}`);
  });

  const outcome = runOnHub(
    { url: 'http://hub.invalid', token: 'test-token' },
    { mode: 'plain', model: 'claude-opus-5-5', system: 's' },
    'hello',
    1_000,
  ).then(
    (value) => ({ kind: 'completed' as const, value }),
    (error: unknown) => ({ kind: 'rejected' as const, error }),
  );

  await started.promise;
  t.mock.timers.tick(1_001);
  await setImmediate();
  startReply.resolve(Response.json({ id }));
  // Allow late-start cleanup to finish even if the deadline already rejected.
  await setImmediate();

  const result = await outcome;
  assert.equal(result.kind, 'rejected', 'startup must consume the step time limit, not grant a fresh limit after the reply');
  if (result.kind === 'rejected') {
    assert.ok(result.error instanceof HubError);
    assert.equal(result.error.status, 504);
    assert.match(result.error.message, /timed out/);
  }
  assert.ok(requests.includes(`POST /hub/run/${id}/kill`), 'the late-created run must be ended on the hub');
  assert.ok(!requests.includes(`POST /hub/run/${id}/stdin`), 'an expired step must not send its prompt');
});
