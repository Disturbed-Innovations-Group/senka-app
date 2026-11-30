/**
 * Key-funded calls on the hub (hub.ts /hub/proxy, providers.ts keyViaHub,
 * voice.ts dictation): a computer with no Kimi / DeepSeek / Google key of its
 * own sends the call to the team hub, which adds ITS key and calls the vendor.
 * The vendor is stood in for by intercepting fetch for the vendors' addresses
 * only, in this one process where both the computer and the hub run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken } from './auth.ts';
import { addPerson, proxyTarget, startHub } from './hub.ts';
import { KNOWN_PROVIDERS, availability, createProvider, keyViaHub } from './providers.ts';
import { transcribe, voiceUnavailableWhy } from './voice.ts';

const VENDORS = ['https://api.kimi.com/', 'https://api.deepseek.com/', 'https://generativelanguage.googleapis.com/'];

/** This machine's own keys stay out of the test hub: it has only what the test gives it. */
function withoutKeys(e: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...e };
  for (const n of ['KIMI_CODING_API_KEY', 'DEEPSEEK_API_KEY', 'GOOGLE_AI_API_KEY', 'GEMINI_API_KEY']) delete out[n];
  return out;
}

async function withHub(hubEnv: NodeJS.ProcessEnv, fn: (base: string, seen: { url: string; auth: string | null; body: string }[]) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'senka-hub-proxy-'));
  const config = join(dir, 'hub.json');
  addPerson(config, 'korisnik', hashToken('tok-a'), true);
  const hub = await startHub({ port: 0, host: '127.0.0.1', configFile: config, env: { ...withoutKeys(process.env), ...hubEnv }, log: () => undefined });
  const base = `http://127.0.0.1:${hub.port}`;
  const seen: { url: string; auth: string | null; body: string }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!VENDORS.some((v) => url.startsWith(v))) return realFetch(input, init);
    seen.push({ url, auth: new Headers(init?.headers).get('authorization'), body: String(init?.body ?? '') });
    if (String(init?.body ?? '').includes('"echo"')) return new Response(`bad request from ${new Headers(init?.headers).get('authorization')}`, { status: 400 });
    const reply = url.includes('generativelanguage')
      ? { candidates: [{ content: { parts: [{ audioTranscription: { text: 'zdravo' } }] } }] }
      : { choices: [{ message: { content: 'from the vendor' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const names = ['SENKA_HUB_URL', 'SENKA_HUB_TOKEN', 'KIMI_CODING_API_KEY', 'DEEPSEEK_API_KEY', 'GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  process.env['SENKA_HUB_URL'] = base;
  process.env['SENKA_HUB_TOKEN'] = 'tok-a';
  try {
    await fn(base, seen);
  } finally {
    globalThis.fetch = realFetch;
    for (const n of names) {
      if (saved[n] === undefined) delete process.env[n];
      else process.env[n] = saved[n];
    }
    await hub.close();
  }
}

test('a computer with no Kimi key sends the call to the hub, which calls Kimi with the hub\'s key', async () => {
  await withHub({ KIMI_CODING_API_KEY: 'hub-kimi-key' }, async (base, seen) => {
    const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'kimi')!;
    assert.equal(keyViaHub(cfg)?.url, base, 'no key here, a hub: the hub makes the call');
    assert.deepEqual(availability(cfg), { ok: true }, 'Kimi is offered without a key on this computer');
    const turn = await createProvider(cfg, { model: 'k3' }).send([{ role: 'user', content: 'hi' }], [], 'sys');
    assert.equal(turn.text, 'from the vendor');
    // After the call the hub also reads Kimi's /usages (hub-budget.ts): only the chat call is counted here.
    const chat = seen.filter((x) => x.url.endsWith('/chat/completions'));
    assert.equal(chat.length, 1);
    assert.equal(chat[0]!.url, 'https://api.kimi.com/coding/v1/chat/completions', 'the hub\'s own address for Kimi');
    assert.equal(chat[0]!.auth, 'Bearer hub-kimi-key', 'the hub\'s key, never the computer\'s token');
    assert.equal((JSON.parse(chat[0]!.body) as { model: string }).model, 'k3');
  });
});

test('dictation with no Google key on this computer is transcribed by the hub with its key', async () => {
  await withHub({ GOOGLE_AI_API_KEY: 'hub-google-key' }, async (_base, seen) => {
    assert.equal(voiceUnavailableWhy(), null, 'the microphone is offered');
    const r = await transcribe(Buffer.from('fake audio'), 'audio/webm;codecs=opus');
    assert.equal(r.text, 'zdravo');
    assert.match(seen[0]!.url, /models\/gemini-3\.5-transcribe:generateContent\?key=hub-google-key$/);
  });
});

test('the hub refuses what it does not forward, and says when it has no key', async () => {
  await withHub({}, async (base) => {
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer tok-a', 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const noKey = await post('/hub/proxy/deepseek/chat/completions', { model: 'deepseek-v4-pro' });
    assert.equal(noKey.status, 503);
    assert.match(((await noKey.json()) as { error: string }).error, /DEEPSEEK_API_KEY/);
    assert.equal((await post('/hub/proxy/openai/chat/completions', { model: 'x' })).status, 404, 'only key-funded providers');
    assert.equal((await post('/hub/proxy/kimi/files', {})).status, 404, 'only the chat path');
    const stranger = await fetch(`${base}/hub/proxy/kimi/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer wrong' }, body: '{}' });
    assert.equal(stranger.status, 403);
  });
});

test('proxyTarget: fixed addresses, the key from the hub\'s environment', () => {
  const k = proxyTarget('kimi', '/chat/completions', 'POST', { KIMI_CODING_API_KEY: 'k' });
  assert.ok(typeof k === 'object');
  assert.equal(k.url('k'), 'https://api.kimi.com/coding/v1/chat/completions');
  assert.deepEqual(k.headers('k'), { authorization: 'Bearer k' });
  assert.equal(typeof proxyTarget('kimi', '/../evil', 'POST', {}), 'string');
  assert.equal(typeof proxyTarget('dictation', '/x', 'POST', {}), 'string');
  const d = proxyTarget('dictation', '', 'POST', {});
  assert.ok(typeof d === 'object' && d.key === null && d.model === 'gemini-3.5-transcribe');
});

test("a vendor error that echoes the hub's key reaches the computer with the key blanked", async () => {
  await withHub({ KIMI_CODING_API_KEY: 'hub-kimi-secret' }, async (base) => {
    const r = await fetch(`${base}/hub/proxy/kimi/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer tok-a', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'echo' }) });
    assert.equal(r.status, 400, "the vendor's status, not a 200");
    const text = await r.text();
    assert.equal(text.includes('hub-kimi-secret'), false);
    assert.match(text, /\[redacted\]/);
  });
});
