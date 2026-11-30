/**
 * The typed-key feature, end to end, through a real running daemon.
 *
 * The unit tests prove the store encrypts and the seam resolves. Neither proves
 * the thing the operator actually wants: paste a key, and the model becomes
 * usable WITHOUT a restart. That is a property of the daemon's wiring -- routes,
 * router rebuild, status reporting -- and only a live HTTP call can show it.
 *
 * The key-storage tests deliberately leave `providers` unset. Other daemon tests
 * injects doubles, which bypasses `buildProviders()` entirely -- and
 * `buildProviders()` is exactly what is under test here.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { Daemon } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch as fetch } from './test-fixtures/owner-http.ts';
import { clearKnownSecrets, ProviderFailure, useKeyLookup, useKnownSecrets, type Provider } from './providers.ts';

interface Started {
  readonly base: string;
  readonly close: () => Promise<void>;
  readonly stateRoot: string;
}

/**
 * One provider as the status endpoint reports it. Declared rather than inferred
 * because `res.json()` is `unknown`, and casting each call site separately is how
 * a test starts asserting against a shape the endpoint no longer returns.
 */
interface StatusEntry {
  readonly id: string;
  readonly label: string;
  readonly model: string;
  readonly state: 'ready' | 'cooling' | 'no-key';
  readonly why: string;
  readonly keySource: 'store' | 'env' | null;
  readonly custom: boolean;
}

interface StatusBody {
  readonly all: readonly StatusEntry[];
  readonly available: readonly string[];
  readonly problems: readonly { where: string; why: string }[];
}

/** A JSON body, typed at the one place it is read. */
async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

async function getJson<T>(url: string): Promise<T> {
  return await jsonOf<T>(await fetch(url));
}

const opened: Started[] = [];

async function boot(providers?: readonly Provider[]): Promise<Started> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-e2e-'));
  const daemon = new Daemon({ port: 0, stateRoot, system: 'test system', token: OWNER_TEST_TOKEN, ...(providers ? { providers } : {}) });
  const { close, port } = await daemon.start();
  const s: Started = { base: `http://127.0.0.1:${String(port)}`, close, stateRoot };
  opened.push(s);
  return s;
}

afterEach(async () => {
  for (const s of opened.splice(0)) {
    await s.close();
    await rm(s.stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  // Module-level state installed by the daemon at boot. Left in place it would
  // leak a temp store into whatever test file runs next in this process.
  useKeyLookup(null);
  clearKnownSecrets();
});

describe('keys over HTTP', () => {
  it('returning from recovery checks the exact worker, rejecting a changed location and an unconfirmed reply', async (t) => {
    const original = process.env['DEEPSEEK_API_KEY'];
    process.env['DEEPSEEK_API_KEY'] = 'recovery-test-fictional';
    t.after(() => { if (original === undefined) delete process.env['DEEPSEEK_API_KEY']; else process.env['DEEPSEEK_API_KEY'] = original; });
    let reply: string | ProviderFailure = 'unexpected answer';
    let calls = 0;
    const worker: Provider = { id: 'deepseek', capabilities: [], async send(_messages, tools) {
      assert.equal(tools.length, 0);
      calls++;
      if (reply instanceof ProviderFailure) throw reply;
      return { stop: 'end', text: reply, toolCalls: [] };
    } };
    const { base } = await boot([worker]);
    const check = (place: string) => fetch(`${base}/api/providers/deepseek/verify`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'deepseek-v4-pro', place }),
    });
    assert.equal((await check('wrong-computer')).status, 409);
    assert.equal(calls, 0);
    assert.equal((await check('local')).status, 409);
    reply = new ProviderFailure({ kind: 'auth', reason: 'payment required' }, 'payment required');
    assert.equal((await check('local')).status, 409);
    const status = async () => (await getJson<StatusBody>(`${base}/api/status`)).all.find((p) => p.id === 'deepseek');
    assert.equal((await status())?.why, 'payment required');
    reply = 'OK';
    assert.equal((await check('local')).status, 200);
    assert.equal((await status())?.state, 'ready');
    assert.equal(calls, 3);
  });

  it('a saved key makes its provider READY without a restart', async (t) => {
    // Taken out of the environment for this test, as the delete test below
    // does: the live Senka daemon runs with DEEPSEEK_API_KEY set, so a merge
    // proof it ran saw the key already "ready" and skipped -- the test ran
    // nowhere in exactly the proof that gates main (2026-10-10).
    const origM = process.env['DEEPSEEK_API_KEY'];
    delete process.env['DEEPSEEK_API_KEY'];
    t.after(() => {
      if (origM !== undefined) process.env['DEEPSEEK_API_KEY'] = origM;
    });
    const { base } = await boot();

    // DeepSeek: since 2026-09-24 the one vendor a key is FOR (Claude and GPT
    // run on subscriptions, Gemini not at all), so it is the provider this
    // path exists to serve.
    const before = await getJson<StatusBody>(`${base}/api/status`);
    const dsBefore = before.all.find((p) => p.id === 'deepseek');
    assert.ok(dsBefore !== undefined, 'deepseek must be in the effective registry');
    // The precondition. If the machine running this already has the key in its
    // environment there is nothing to prove, so the test says so rather than
    // passing for the wrong reason.
    if (dsBefore.state === 'ready') {
      assert.equal(dsBefore.keySource, 'env');
      t.skip('a deepseek key is already in the environment -- the store path was not exercised');
      return;
    }
    assert.equal(dsBefore.state, 'no-key');
    assert.equal(dsBefore.keySource, null);

    const put = await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DEEPSEEK_API_KEY', value: 'e2e-typed-key-value-abc' }),
    });
    const saved = await jsonOf<{ ok?: boolean; error?: string }>(put);
    if (saved.ok !== true) {
      t.skip(`DPAPI unavailable (${String(saved.error)}) -- nothing was asserted`);
      return;
    }

    const after = await getJson<StatusBody>(`${base}/api/status`);
    const dsAfter = after.all.find((p) => p.id === 'deepseek');
    assert.ok(dsAfter !== undefined, 'deepseek must still be listed after the save');
    // The whole point: no restart happened between these two calls.
    assert.equal(dsAfter.state, 'ready');
    assert.equal(dsAfter.keySource, 'store');
    assert.equal(after.available.includes('deepseek'), true);
  });

  it('GET /api/keys returns names and dates, and NO value', async (t) => {
    const { base } = await boot();
    const marker = 'e2e-never-echo-this-value-xyz';
    const put = await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DEEPSEEK_API_KEY', value: marker }),
    });
    if ((await jsonOf<{ ok?: boolean }>(put)).ok !== true) {
      // A vacuous pass would read exactly like a proven one. The runner must
      // report the third state: not passed, not failed, NOT RUN.
      t.skip('DPAPI unavailable -- nothing was asserted');
      return;
    }

    // The raw body, not the parsed shape: a value could hide in any field, and a
    // last-4 would be a substring rather than a whole match.
    const raw = await (await fetch(`${base}/api/keys`)).text();
    assert.equal(raw.includes(marker), false);
    assert.equal(raw.includes(marker.slice(-4)), false);
    const body = JSON.parse(raw);
    assert.equal(
      body.keys.some((k: { name: string }) => k.name === 'DEEPSEEK_API_KEY'),
      true,
    );
    assert.match(body.keys[0].setAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  it('the PUT response does not echo the value either', async () => {
    const { base } = await boot();
    const marker = 'e2e-put-response-marker-987';
    const res = await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'KIMI_CODING_API_KEY', value: marker }),
    });
    const raw = await res.text();
    assert.equal(raw.includes(marker), false);
  });

  it('the value is not readable from the state directory in the clear', async (t) => {
    const { base, stateRoot } = await boot();
    const marker = 'e2e-on-disk-marker-4242';
    const put = await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'OPENAI_API_KEY', value: marker }),
    });
    if ((await jsonOf<{ ok?: boolean }>(put)).ok !== true) {
      // A vacuous pass would read exactly like a proven one. The runner must
      // report the third state: not passed, not failed, NOT RUN.
      t.skip('DPAPI unavailable -- nothing was asserted');
      return;
    }

    const onDisk = await readFile(join(stateRoot, 'keys.enc.json'), 'utf8');
    assert.equal(onDisk.includes(marker), false);
  });

  it('a blank value is refused with a reason, not stored', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'SOME_KEY', value: '' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await jsonOf<{ ok?: boolean }>(res)).ok, false);
  });

  it('deleting a key takes it back out of use, live', async (t) => {
    // DeepSeek: a vendor that may use a key. (This used Gemini until Gemini
    // moved to the AI Pro plan through agy, 2026-09-24 -- after which the test
    // skipped itself every run, a pass that proved nothing.)
    const origM = process.env['DEEPSEEK_API_KEY'];
    delete process.env['DEEPSEEK_API_KEY'];
    const { base } = await boot();
    const put = await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DEEPSEEK_API_KEY', value: 'e2e-delete-me-123' }),
    });
    if ((await jsonOf<{ ok?: boolean }>(put)).ok !== true) {
      // A vacuous pass would read exactly like a proven one. The runner must
      // report the third state: not passed, not failed, NOT RUN.
      t.skip('DPAPI unavailable -- nothing was asserted');
      return;
    }

    const mid = await getJson<StatusBody>(`${base}/api/status`);
    const midDs = mid.all.find((p) => p.id === 'deepseek');
    assert.ok(midDs !== undefined, 'deepseek must be listed');
    // Only meaningful when the store is what made it ready; an environment key
    // would still be there after the delete, correctly.
    if (midDs.keySource !== 'store') {
      t.skip('a deepseek key is present in the environment -- the store case was not exercised');
      return;
    }

    const del = await fetch(`${base}/api/keys?name=DEEPSEEK_API_KEY`, { method: 'DELETE' });
    assert.equal((await jsonOf<{ removed?: boolean }>(del)).removed, true);

    const after = await getJson<StatusBody>(`${base}/api/status`);
    assert.equal(after.all.find((p) => p.id === 'deepseek')?.state, 'no-key');
    if (origM) process.env['DEEPSEEK_API_KEY'] = origM;
  });

  it('an unsupported method is refused rather than treated as a read', async () => {
    const { base } = await boot();
    const res = await fetch(`${base}/api/keys`, { method: 'POST' });
    assert.equal(res.status, 405);
  });

  it('a malformed body is a 400 that does not quote the body back', async () => {
    const { base } = await boot();
    // JSON.parse's own message quotes the offending input, and this route's
    // input is an API key -- so a 500 carrying a SyntaxError would echo part of
    // a secret back to whoever sent it.
    const marker = 'sk-' + 'leaked-through-a-parse-error-999';
    const res = await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: `{"name":"X","value":"${marker}"`,
    });
    assert.equal(res.status, 400);
    const raw = await res.text();
    assert.equal(raw.includes(marker), false);
    assert.equal(raw.includes('SyntaxError'), false);
  });
});

describe('providers over HTTP', () => {
  it('lists the built-ins with no overlay, and names the wires', async () => {
    const { base } = await boot();
    const body = await getJson<{ entries: unknown[]; wires: string[]; effective: StatusEntry[] }>(`${base}/api/providers`);
    assert.deepEqual(body.entries, []);
    assert.deepEqual(body.wires, ['anthropic', 'openai-compat', 'gemini']);
    assert.equal(
      body.effective.some((p) => p.id === 'claude'),
      true,
    );
  });

  it('a runtime-added provider appears in status, with no code change', async () => {
    const { base } = await boot();
    const put = await fetch(`${base}/api/providers`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        entries: [
          {
            id: 'mistral',
            label: 'Mistral Large',
            wire: 'openai-compat',
            baseUrl: 'https://api.mistral.ai/v1',
            model: 'mistral-large-latest',
            keyEnv: ['MISTRAL_API_KEY'],
          },
        ],
      }),
    });
    assert.equal((await jsonOf<{ ok?: boolean }>(put)).ok, true);

    const status = await getJson<StatusBody>(`${base}/api/status`);
    const m = status.all.find((p) => p.id === 'mistral');
    assert.ok(m !== undefined, 'the new provider must be in the effective registry');
    assert.equal(m.model, 'mistral-large-latest');
    assert.equal(m.custom, true);
    // Listed, and NOT usable: only DeepSeek and Kimi may be reached with a key
    // (owner's rule, 2026-09-24), and the row says so in those words.
    assert.equal(m.state, 'no-key');
    assert.match(m.why, /not called with an API key/);
  });

  it('REJECTS wire "cli" over HTTP, and writes nothing', async () => {
    const { base, stateRoot } = await boot();
    const res = await fetch(`${base}/api/providers`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        entries: [{ id: 'codex-sub', wire: 'cli', baseUrl: 'https://x.test', model: 'm', keyEnv: ['K'] }],
      }),
    });
    assert.equal(res.status, 400);
    const body = await jsonOf<{ error?: string; problems: { why: string }[] }>(res);
    assert.match(body.problems[0]?.why ?? '', /bypass the policy gate/);
    // The panel's client shows only `error` on a non-2xx. Without it the owner
    // read "/api/providers -> 400" and never learned which field was wrong.
    assert.match(body.error ?? '', /bypass the policy gate/);

    // Refusing the save must also mean refusing the write.
    await assert.rejects(() => readFile(join(stateRoot, 'providers.json'), 'utf8'));
  });

  it('retiring a built-in removes it from the effective set, live', async () => {
    const { base } = await boot();
    const put = await fetch(`${base}/api/providers`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [{ id: 'deepseek', enabled: false }] }),
    });
    assert.equal((await jsonOf<{ ok?: boolean }>(put)).ok, true);

    const status = await getJson<StatusBody>(`${base}/api/status`);
    assert.equal(
      status.all.some((p) => p.id === 'deepseek'),
      false,
    );

    // ...but the panel still gets it, by its real name, so it can be switched
    // back on. A fresh GET, as a newly opened panel would make.
    const panel = await getJson<{ retired: { id: string; label: string; keyNames: string[] }[] }>(
      `${base}/api/providers`,
    );
    assert.deepEqual(
      panel.retired.map((r) => [r.id, r.label, r.keyNames]),
      [['deepseek', 'DeepSeek v4 Pro', ['DEEPSEEK_API_KEY']]],
    );
  });

  it('a daemon RESTARTED over the same state directory keeps the overlay', async () => {
    const first = await boot();
    await fetch(`${first.base}/api/providers`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ entries: [{ id: 'kimi', label: 'Kimi renamed' }] }),
    });
    await first.close();

    // Same stateRoot, new daemon: proves the overlay is on disk and read at boot,
    // not merely held in the first instance's memory.
    const daemon = new Daemon({ port: 0, stateRoot: first.stateRoot, system: 'test system', token: OWNER_TEST_TOKEN });
    const { close, port } = await daemon.start();
    try {
      const status = await getJson<StatusBody>(`http://127.0.0.1:${String(port)}/api/status`);
      assert.equal(status.all.find((p) => p.id === 'kimi')?.label, 'Kimi renamed');
    } finally {
      await close();
    }
  });

  it('a corrupt providers.json is REPORTED in status and costs no built-ins', async () => {
    const { base, stateRoot } = await boot();
    const { writeFile } = await import('node:fs/promises');
    await writeFile(join(stateRoot, 'providers.json'), '[{"id":"gpt",}]', 'utf8');

    // Force a re-read the way a save would.
    await fetch(`${base}/api/keys`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'IGNORED_FOR_THIS_TEST', value: 'x'.repeat(12) }),
    });

    const status = await getJson<StatusBody>(`${base}/api/status`);
    assert.equal(status.problems.length >= 1, true);
    assert.match(status.problems[0]?.why ?? '', /not valid JSON/);
    // The daemon is still serving and still knows its built-in providers.
    assert.equal(
      status.all.some((p) => p.id === 'claude'),
      true,
    );
  });
});
