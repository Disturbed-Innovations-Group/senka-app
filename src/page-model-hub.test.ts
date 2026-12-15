/**
 * The hub's half of a page that asks a model (hub.ts /hub/page-model): a
 * signed-in team member only, on their own share, one short call with no
 * tools, counted before it starts. Kimi is stood in for by intercepting fetch.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken } from './auth.ts';
import { addPerson, startHub } from './hub.ts';

const CLOUD = 'http://127.0.0.1:59996';
const TEAM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MEMBER = '00000000-0000-4000-8000-00000000000d';

function jwt(sub: string): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b({ alg: 'HS256' })}.${b({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
}

test('a page question is answered once, for a team member only, with the key kept on the hub', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'senka-page-model-hub-'));
  const config = join(dir, 'hub.json');
  writeFileSync(config, JSON.stringify({ cloud: { url: CLOUD, key: 'anon-key', team: TEAM } }));
  addPerson(config, 'owner', hashToken('tok-owner'), true);
  const cloudFetch = (async (url: string) => {
    if (url === `${CLOUD}/auth/v1/user`) return Response.json({ id: MEMBER });
    if (url === `${CLOUD}/rest/v1/rpc/my_hub_policy`) {
      return Response.json([{ team_id: TEAM, user_id: MEMBER, role: 'member', server_access: 'seats', seats: [], models: null, version: 1, budget_week_pct: null, budget_5h_pct: null, reserve_pct: null }]);
    }
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const realFetch = globalThis.fetch;
  const asked: Record<string, unknown>[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith('https://api.kimi.com/')) return realFetch(input, init);
    if (url.endsWith('/chat/completions')) asked.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return Response.json({ choices: [{ message: { content: 'answer hub-kimi-key' } }] });
  }) as typeof fetch;
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, env: { ...process.env, KIMI_CODING_API_KEY: 'hub-kimi-key' }, log: () => undefined, cloudFetch });
  const ask = (token: string, body: object) =>
    realFetch(`http://127.0.0.1:${hub.port}/hub/page-model`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const question = { page: 'a'.repeat(64), request: 'request-number-one', text: 'What is this?' };
  try {
    assert.equal((await ask('tok-owner', question)).status, 403, 'a hub token is not a team sign-in');
    assert.equal((await ask(jwt(MEMBER), { ...question, tools: [] })).status, 400, 'a page cannot bring tools');
    const first = await ask(jwt(MEMBER), question);
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { text: 'answer [redacted]' });
    assert.equal((await ask(jwt(MEMBER), question)).status, 429, 'the same request is never paid for twice');
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!['tools'], undefined);
  } finally {
    globalThis.fetch = realFetch;
    await hub.close();
  }
});
