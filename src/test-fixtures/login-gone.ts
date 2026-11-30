/**
 * The hub's Claude login as it failed on 2026-11-24/25, and a hub that says it
 * (the wire of hub-client.ts, no process): shared by the tests of that outage.
 */

/** The CLI's exact words, copied from the session records of 2026-11-25. */
export const LOGIN_GONE_SAID =
  'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs';

/** What `claude -p --output-format stream-json` printed with it. */
export const GONE_STDOUT = JSON.stringify({ type: 'result', is_error: true, result: LOGIN_GONE_SAID, subtype: 'success' });

/** A step with no tools that answered `text` on `model`. */
export function answeredStdout(model: string, text = 'OK'): string {
  const answer = { text, tool_calls: [] };
  return [
    { type: 'system', subtype: 'init', tools: ['StructuredOutput'], apiKeySource: 'none', model },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'StructuredOutput', input: answer }] } },
    { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: answer, usage: { input_tokens: 10, output_tokens: 1 }, modelUsage: { [model]: {} } },
  ]
    .map((e) => JSON.stringify(e))
    .join('\n');
}

export const FAKE_HUB_HOST = 'hub-login-gone.test';
/** What this hub's /health names its process (hub-signin.ts sameHub). */
export const FAKE_HUB_INSTANCE = 'fake-hub-instance';

/**
 * Runs `run` with this computer pointed at a hub whose every Claude run prints
 * `stdout()` and exits. `runs` counts the runs the hub was asked to start.
 */
export async function onFakeHub<T>(
  t: { mock: { method: (o: object, m: 'fetch', f: typeof fetch) => unknown } },
  stdout: () => string,
  run: (hub: { runs: () => number }) => Promise<T>,
  /** What GET /hub/logins answers (hub.ts); `{}` when absent. */
  logins?: () => unknown,
): Promise<T> {
  const base = `http://${FAKE_HUB_HOST}`;
  const id = '22222222-2222-4222-8222-222222222222';
  const realFetch = globalThis.fetch;
  const names = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN'] as const;
  const saved = names.map((n) => process.env[n]);
  process.env['SENKA_HUB_URL'] = base;
  process.env['SENKA_HUB_TOKEN'] = 'test-owner';
  let sent = false;
  let runs = 0;
  t.mock.method(globalThis, 'fetch', (async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(`${base}/`)) return realFetch(input, init);
    const path = new URL(url).pathname;
    if (path === '/hub/run') {
      sent = false;
      runs++;
      return Response.json({ id });
    }
    if (path === `/hub/run/${id}/events`) {
      if (sent) return Response.json({ events: [], exited: true });
      sent = true;
      const out = stdout();
      return Response.json({ events: [{ seq: 1, type: 'stdout', data: `${out}\n` }, { seq: 2, type: 'exit', code: out.includes('"is_error":true') ? 1 : 0 }], exited: true });
    }
    if (path === '/hub/logins') return Response.json(logins?.() ?? {});
    if (path === '/health') return Response.json({ ok: true, service: 'senka-hub', instance: FAKE_HUB_INSTANCE });
    return Response.json({ ok: true });
  }) satisfies typeof fetch);
  try {
    return await run({ runs: () => runs });
  } finally {
    for (const [i, n] of names.entries()) {
      if (saved[i] === undefined) delete process.env[n];
      else process.env[n] = saved[i];
    }
  }
}
