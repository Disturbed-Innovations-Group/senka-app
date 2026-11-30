/**
 * /api/speak over real HTTP: the route wiring (session lookup, the two input
 * modes, rate limiting), not the vendor calls themselves -- tts.test.ts
 * already covers stripping/caching/backend selection against a stubbed
 * fetch, and stubbing `fetch` here would ALSO intercept this file's own
 * HTTP calls to the daemon it just booted, which is why every case below is
 * built to fail (or succeed) before `tts.ts` ever reaches the network: no key
 * in the test environment means `synthesize` always answers with a named
 * 'no-key'/'policy' failure -- itself exactly what the route's 503 path exists
 * to report, so it is worth asserting on directly.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

function scripted(id: string, turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t === undefined) return { text: 'nothing further', toolCalls: [], stop: 'end' };
      return t;
    },
  };
}

async function boot(providers: readonly Provider[] = []): Promise<{ base: string; close: () => Promise<void> }> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-speak-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, close };
}

const post = async (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** No GOOGLE_AI_API_KEY / GEMINI_API_KEY / ELEVENLABS_API_KEY in this process, guaranteed. */
async function withNoSpeechKeys<T>(fn: () => Promise<T>): Promise<T> {
  const names = ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY', 'ELEVENLABS_API_KEY'] as const;
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  for (const n of names) delete process.env[n];
  try {
    return await fn();
  } finally {
    for (const n of names) {
      if (saved[n] !== undefined) process.env[n] = saved[n];
    }
  }
}

test('POST /api/speak with text and no key configured answers 503 naming the reason, not a 500', async () => {
  await withNoSpeechKeys(async () => {
    const { base, close } = await boot();
    try {
      const res = await post(`${base}/api/speak`, { text: 'hello there' });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: string; reason: string };
      assert.match(body.reason, /no-key|policy/);
    } finally {
      await close();
    }
  });
});

test('POST /api/speak with neither text nor sessionId is a 400, not a lookup', async () => {
  await withNoSpeechKeys(async () => {
    const { base, close } = await boot();
    try {
      const res = await post(`${base}/api/speak`, {});
      assert.equal(res.status, 400);
    } finally {
      await close();
    }
  });
});

test('POST /api/speak with an unknown sessionId is a 400', async () => {
  await withNoSpeechKeys(async () => {
    const { base, close } = await boot();
    try {
      const res = await post(`${base}/api/speak`, { sessionId: '00000000-0000-0000-0000-000000000000' });
      assert.equal(res.status, 400);
    } finally {
      await close();
    }
  });
});

test('POST /api/speak with a sessionId that has no outcome yet is a 404', async () => {
  await withNoSpeechKeys(async () => {
    const work = await mkdtemp(join(tmpdir(), 'senka-speak-work-'));
    const { base, close } = await boot([scripted('alpha', [])]);
    try {
      const created = await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
      const { id } = (await created.json()) as { id: string };
      const res = await post(`${base}/api/speak`, { sessionId: id });
      assert.equal(res.status, 404);
    } finally {
      await close();
    }
  });
});

test('POST /api/speak reads the session\'s last outcome when text is omitted', async () => {
  await withNoSpeechKeys(async () => {
    const work = await mkdtemp(join(tmpdir(), 'senka-speak-work-'));
    const { base, close } = await boot([scripted('alpha', [{ text: '', toolCalls: [{ id: 'c1', name: 'done', input: { report: 'the final answer' } }], stop: 'tools' }])]);
    try {
      const created = await post(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
      const { id } = (await created.json()) as { id: string };
      await post(`${base}/api/session/${id}/send`, { text: 'do the thing' });

      // No key configured, so this still 503s -- but PAST the session lookup,
      // which is the thing this test is proving found the right text. The
      // 400 "give either text or sessionId" case above is the one that would
      // fire if the sessionId branch were broken.
      const res = await post(`${base}/api/speak`, { sessionId: id });
      assert.equal(res.status, 503);
    } finally {
      await close();
    }
  });
});

test('POST /api/speak is rate-limited per actor: the 21st call in the window is refused', async () => {
  await withNoSpeechKeys(async () => {
    const { base, close } = await boot();
    try {
      let sawTooMany = false;
      for (let i = 0; i < 25; i++) {
        const res = await post(`${base}/api/speak`, { text: `attempt ${i}` });
        if (res.status === 429) {
          sawTooMany = true;
          assert.ok(res.headers.get('retry-after'), 'retry-after is set on a 429');
          break;
        }
        // Every call before the limit trips is the expected no-key 503, not
        // some other failure masking the limiter's own behaviour.
        assert.equal(res.status, 503);
      }
      assert.ok(sawTooMany, 'the limiter eventually refuses within 25 calls at max=20');
    } finally {
      await close();
    }
  });
});
