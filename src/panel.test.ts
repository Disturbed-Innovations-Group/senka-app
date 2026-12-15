/**
 * What the panel needs from the daemon: a full provider list (not just the live
 * ones), a way to prefer a model, a way to stop a running turn, and voice.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { resolveKeyName, availability, KNOWN_PROVIDERS, type Provider, type Turn } from './providers.ts';
import { transcriptionKeyName } from './voice.ts';

const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${Math.random().toString(36).slice(2, 8)}`, name, input }],
  stop: 'tools',
});

function named(id: string, turns: readonly Turn[] = []): Provider {
  let i = 0;
  return {
    id,
    label: id.toUpperCase(),
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      return turns[i++] ?? { text: `answered by ${id}`, toolCalls: [], stop: 'end' };
    },
  };
}

/**
 * A provider whose step lasts until the turn is stopped. One that answered the same call
 * every 120 ms was ended by the loop's repeat guard after five, before a busy computer
 * read the status (2026-12-14: no running turn found in 3 of 4 proofs).
 */
function busyUntilStopped(onStep: () => void): Provider {
  return {
    id: 'slow',
    capabilities: ['shell', 'write'],
    async send(_messages, _tools, _system, signal): Promise<Turn> {
      onStep();
      if (signal?.aborted !== true) await new Promise<void>((r) => signal!.addEventListener('abort', () => r(), { once: true }));
      return call('list', { path: '.' });
    },
  };
}

async function boot(providers: readonly Provider[]) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-panel-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers, system: 'test' });
  const { port, close } = await daemon.start();
  return { daemon, base: `http://127.0.0.1:${port}`, close };
}

const post = async <T>(url: string, body: unknown): Promise<T> =>
  (await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json())) as T;

const get = async <T>(url: string): Promise<T> => (await fetch(url).then((r) => r.json())) as T;

interface StatusJson {
  readonly available: readonly string[];
  readonly all: readonly { id: string; label: string; model: string; state: string; why: string; keyNames: string[] }[];
  readonly voice: { available: boolean };
}

test('Claude, GPT and Gemini run on subscriptions: no key names at all', () => {
  // Owner's rule, 2026-09-24: only DeepSeek (and Kimi's subscription key) are
  // reached with a key. Claude, GPT and Gemini (Google AI Pro, through agy) go
  // through their CLIs.
  for (const id of ['claude', 'gpt', 'gemini']) {
    const cfg = KNOWN_PROVIDERS.find((p) => p.id === id);
    assert.ok(cfg !== undefined);
    assert.equal(cfg.wire, 'cli', `${id} is a subscription CLI`);
    assert.deepEqual(cfg.keyEnv, [], `${id} has no key to look for`);
  }
});

test('a key sitting in the environment does not make a keyless vendor spend it', () => {
  // The old ANTROPHIC / OPEN_AI / GOOGLE_AI_API_KEY entries may still be in a
  // shell or the vault. Present is not permission.
  const gemini = KNOWN_PROVIDERS.find((p) => p.id === 'gemini');
  assert.ok(gemini !== undefined);
  const saved = process.env['GOOGLE_AI_API_KEY'];
  try {
    process.env['GOOGLE_AI_API_KEY'] = 'present';
    assert.equal(resolveKeyName(gemini), null, 'Gemini does not even look for one');
    // An override in Settings that puts Gemini back on its key dialect is refused.
    const rekeyed = { ...gemini, wire: 'gemini' as const, baseUrl: 'https://generativelanguage.googleapis.com/v1beta', keyEnv: ['GOOGLE_AI_API_KEY'] };
    const a = availability(rekeyed);
    assert.equal(a.ok, false, 'and the key is still not used');
    if (!a.ok) assert.match(a.why, /off its subscription CLI/);
  } finally {
    if (saved === undefined) delete process.env['GOOGLE_AI_API_KEY']; else process.env['GOOGLE_AI_API_KEY'] = saved;
  }
});

test('status lists EVERY provider, with a reason for the unusable ones', async () => {
  // A name missing from the UI reads as "unsupported", when the truth is almost
  // always "no key under that name" -- which the owner can fix in a minute.
  // The environment is SEALED here, not read. This machine's shell exports
  // SENKA_REAL_CLI=1, and with it the gemini row says "available but not loaded"
  // instead of the reason this test is about -- so the test was measuring the
  // machine it ran on rather than the code. Same pattern as tiers.test.ts.
  const saved = { real: process.env['SENKA_REAL_CLI'], fake: process.env['SENKA_FAKE_CLI_JS'] };
  delete process.env['SENKA_REAL_CLI'];
  delete process.env['SENKA_FAKE_CLI_JS'];
  const { base, close } = await boot([named('kimi')]);
  try {
    const s = await get<StatusJson>(`${base}/api/status`);
    assert.ok(s.all.length >= 5, `expected every known provider, got ${s.all.length}`);

    const gemini = s.all.find((p) => p.id === 'gemini');
    assert.ok(gemini !== undefined, 'gemini is listed even though it cannot be used here');
    // No real CLI is reachable with SENKA_REAL_CLI cleared above, so it is off, and says why.
    assert.notEqual(gemini.state, 'ready');
    assert.match(gemini.why, /subscription CLIs are off|not installed/, 'and the owner is told why, in his terms');

    for (const p of s.all) {
      assert.ok(p.label !== '', `${p.id} has a human-facing label`);
      if (p.state !== 'ready') assert.notEqual(p.why, '', `${p.id} is not ready and says why`);
    }
  } finally {
    await close();
    if (saved.real !== undefined) process.env['SENKA_REAL_CLI'] = saved.real;
    if (saved.fake !== undefined) process.env['SENKA_FAKE_CLI_JS'] = saved.fake;
  }
});

test('a preferred model is used when it is available', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([named('alpha'), named('beta')]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go', prefer: 'beta' });

    const snap = await get<{ records: Record<string, unknown>[] }>(`${base}/api/session/${id}`);
    const outcome = snap.records.find((r) => r['t'] === 'outcome');
    assert.equal(outcome?.['provider'], 'beta');
  } finally {
    await close();
  }
});

test('preference is a preference, not a pin -- an empty one still routes', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([named('alpha')]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go', prefer: '' });
    const snap = await get<{ records: Record<string, unknown>[] }>(`${base}/api/session/${id}`);
    assert.equal(snap.records.find((r) => r['t'] === 'outcome')?.['provider'], 'alpha');
  } finally {
    await close();
  }
});

test('stopping a session that is not running says so rather than pretending', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([named('alpha')]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    const r = await post<{ wasRunning: boolean }>(`${base}/api/session/${id}/stop`, {});
    assert.equal(r.wasRunning, false);
  } finally {
    await close();
  }
});

test('a stop between steps ends the turn as stopped, keeping what was written', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-panel-'));

  // Slow AND endless. Slow because a local loop with a fast tool runs its whole
  // step budget in under the time it takes to send the stop -- the first version
  // of this test failed for that reason, not because cancelling was broken.
  // The stop is sent once the turn has REALLY started -- signalled from the
  // first step, not guessed with a 60 ms timer. Under the full suite the timer
  // fired before the turn began, and the daemon rightly said nothing was
  // running (TODO: panel.test pada nasumično, 2026-09-21).
  let turnStarted: () => void = () => {};
  const started = new Promise<void>((r) => { turnStarted = r; });
  const endless: Provider = {
    id: 'endless',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      turnStarted();
      await new Promise((r) => setTimeout(r, 40));
      return call('list', { path: '.' });
    },
  };

  const daemon = new Daemon({ port: 0, stateRoot, providers: [endless], system: 'test' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    // Ask it to stop shortly after the turn begins.
    const running = post(`${base}/api/session/${id}/send`, { text: 'go' });
    await started;
    const stopped = await post<{ wasRunning: boolean }>(`${base}/api/session/${id}/stop`, {});
    await running;

    assert.equal(stopped.wasRunning, true, 'the daemon knew a turn was in flight');

    const snap = await get<{ records: Record<string, unknown>[] }>(`${base}/api/session/${id}`);
    const outcome = snap.records.find((r) => r['t'] === 'outcome');
    assert.equal(outcome?.['status'], 'stopped');
    assert.match(String(outcome?.['report']), /Stopped by you/);
  } finally {
    await close();
  }
});

test('status names which sessions are mid-turn, so several can be watched at once', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-panel-'));

  let steps = 0;
  let signalBoth: () => void = () => {};
  const bothStarted = new Promise<void>((resolve) => { signalBoth = resolve; });
  const slow = busyUntilStopped(() => { if (++steps === 2) signalBoth(); });

  const daemon = new Daemon({ port: 0, stateRoot, providers: [slow], system: 'test' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const a = await post<{ id: string }>(`${base}/api/session`, { title: 'A', workDir: work, scope: [] });
    const b = await post<{ id: string }>(`${base}/api/session`, { title: 'B', workDir: work, scope: [] });

    // Two turns in flight at once: the daemon serialises PER SESSION, not
    // globally, which is what makes working on several things possible at all.
    const both = Promise.all([
      post(`${base}/api/session/${a.id}/send`, { text: 'go' }),
      post(`${base}/api/session/${b.id}/send`, { text: 'go' }),
    ]);
    await bothStarted;

    const mid = await get<{ running: string[] }>(`${base}/api/status`);
    assert.equal(mid.running.length, 2, `both should be running, got ${JSON.stringify(mid.running)}`);
    assert.ok(mid.running.includes(a.id) && mid.running.includes(b.id));

    await post(`${base}/api/session/${a.id}/stop`, {});
    await post(`${base}/api/session/${b.id}/stop`, {});
    await both;

    const after = await get<{ running: string[] }>(`${base}/api/status`);
    assert.equal(after.running.length, 0, 'finished turns are no longer listed');
  } finally {
    await close();
  }
});

test('a second message on the SAME session joins the running turn -- never a second turn beside it', async () => {
  // Per-session serialisation is the guarantee the worktree isolation rests on:
  // two turns in one working directory would interleave writes. Since
  // 2026-10-11 the second message is not refused either (owner: adding a
  // sentence meant pressing Stop first): it is queued OPENLY -- answered as
  // queued, stored, shown -- and handed to the running turn between steps.
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-panel-'));
  let signalStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => { signalStarted = resolve; });
  const slow = busyUntilStopped(() => signalStarted());
  const daemon = new Daemon({ port: 0, stateRoot, providers: [slow], system: 'test' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 't', workDir: work, scope: [] });
    const first = post(`${base}/api/session/${id}/send`, { text: 'go' });
    await started;

    const second = await fetch(`${base}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'again' }),
    });
    assert.equal(second.status, 200, 'accepted');
    assert.deepEqual(await second.json(), { ok: true, queued: true }, 'and said to be queued, not silently');
    const mid = await get<{ running: string[] }>(`${base}/api/status`);
    assert.deepEqual(mid.running.filter((r) => r === id), [id], 'still the one turn');
    const snap = await get<{ records: Record<string, unknown>[] }>(`${base}/api/session/${id}`);
    assert.ok(snap.records.some((r) => r['t'] === 'user' && r['text'] === 'again' && r['midTurn'] === true), 'stored as joining the turn');

    await post(`${base}/api/session/${id}/stop`, {});
    await first;
    // Had no step taken it before Stop, it runs as a turn of its own: stop
    // that too, so the test leaves nothing running.
    for (const t0 = Date.now(); Date.now() - t0 < 5000; ) {
      const now = await get<{ running: string[] }>(`${base}/api/status`);
      if (!now.running.includes(id)) break;
      await post(`${base}/api/session/${id}/stop`, {});
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    await close();
  }
});

test('deleting a session removes the transcript and nothing else', async () => {
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([named('alpha')]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, { title: 'doomed', workDir: work, scope: [] });
    await post(`${base}/api/session/${id}/send`, { text: 'go' });

    const before = await get<StatusJson & { sessions: { id: string }[] }>(`${base}/api/status`);
    assert.ok(before.sessions.some((s) => s.id === id));

    const res = await fetch(`${base}/api/session/${id}`, { method: 'DELETE' });
    assert.equal(res.status, 200);

    const after = await get<StatusJson & { sessions: { id: string }[] }>(`${base}/api/status`);
    assert.ok(!after.sessions.some((s) => s.id === id), 'the session is gone from the list');
    assert.equal((await fetch(`${base}/api/session/${id}`)).status, 404, 'and from the store');
  } finally {
    await close();
  }
});

test('deleting a session that does not exist answers 404, not 200', async () => {
  const { base, close } = await boot([named('alpha')]);
  try {
    const res = await fetch(`${base}/api/session/does-not-exist`, { method: 'DELETE' });
    assert.equal(res.status, 404);
  } finally {
    await close();
  }
});

test('deleting drops any proposal that session was holding', async () => {
  // A held diff that outlives its session can never be reviewed or applied: the
  // apply path re-reads the session to get its workDir and scope.
  const work = await mkdtemp(join(tmpdir(), 'senka-work-'));
  const { base, close } = await boot([named('alpha', [call('write', { path: 'held.txt', content: 'x' })])]);
  try {
    const { id } = await post<{ id: string }>(`${base}/api/session`, {
      title: 't',
      workDir: work,
      scope: [],
      reviewWrites: true,
    });
    await post(`${base}/api/session/${id}/send`, { text: 'write it' });
    assert.equal((await get<{ proposals: unknown[] }>(`${base}/api/proposals`)).proposals.length, 1);

    await fetch(`${base}/api/session/${id}`, { method: 'DELETE' });
    assert.equal((await get<{ proposals: unknown[] }>(`${base}/api/proposals`)).proposals.length, 0);
  } finally {
    await close();
  }
});

test('voice availability is reported, so the client can hide a button that would fail', async () => {
  const { base, close } = await boot([named('alpha')]);
  try {
    const s = await get<StatusJson>(`${base}/api/status`);
    assert.equal(typeof s.voice.available, 'boolean');
    // Whichever it is, it must match what the transcriber itself can see.
    assert.equal(s.voice.available, transcriptionKeyName() !== null);
  } finally {
    await close();
  }
});

test('transcription without a key returns 503, not a crash', async () => {
  const { base, close } = await boot([named('alpha')]);
  const saved = { a: process.env['GOOGLE_AI_API_KEY'], b: process.env['GEMINI_API_KEY'] };
  try {
    delete process.env['GOOGLE_AI_API_KEY'];
    delete process.env['GEMINI_API_KEY'];

    const res = await fetch(`${base}/api/transcribe`, {
      method: 'POST',
      headers: { 'content-type': 'audio/webm' },
      body: new Uint8Array([1, 2, 3]),
    });
    assert.equal(res.status, 503);
    const body = (await res.json()) as { reason: string; error: string };
    // 503 for "voice is not set up" vs 422 for "say that again": the client shows
    // a different message for each. Between 2026-09-24 and 2026-09-26 the reason
    // here was the key RULE; dictation is allowed a key again, so with no key
    // present the honest answer is "no-key" and it must NAME the variables to
    // set -- otherwise the operator is sent to fix a rule that no longer applies.
    assert.equal(body.reason, 'no-key');
    assert.match(body.error, /GOOGLE_AI_API_KEY/);

    // And STATUS says so too, in the same words. The panel hides the microphone
    // on `available: false`, so without a reason here the operator sees nothing
    // at all and the cause stays in a log file.
    const s = await get<{ voice: { available: boolean; why?: string } }>(`${base}/api/status`);
    assert.equal(s.voice.available, false);
    assert.match(s.voice.why ?? '', /GOOGLE_AI_API_KEY/);
  } finally {
    if (saved.a !== undefined) process.env['GOOGLE_AI_API_KEY'] = saved.a;
    if (saved.b !== undefined) process.env['GEMINI_API_KEY'] = saved.b;
    await close();
  }
});

test('the client files are served, and nothing else is', async () => {
  const { base, close } = await boot([named('alpha')]);
  try {
    for (const [path, type] of [['/', 'text/html'], ['/app.js', 'javascript'], ['/app.css', 'text/css']]) {
      const r = await fetch(`${base}${path}`);
      assert.equal(r.status, 200, path);
      assert.match(r.headers.get('content-type') ?? '', new RegExp(type as string));
    }
    // An explicit allow-list, so a path-traversal attempt is a plain 404 rather
    // than a file read on a server that runs shell commands.
    for (const path of ['/../package.json', '/src/daemon.ts', '/app.js/../../package.json']) {
      assert.equal((await fetch(`${base}${path}`)).status, 404, path);
    }
  } finally {
    await close();
  }
});
