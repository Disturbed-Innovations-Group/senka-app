/**
 * The key dictation uses can be typed into Settings.
 *
 * Every other key field in the panel is drawn inside a PROVIDER card, from that
 * provider's own key names. Dictation is not a provider -- the daemon
 * transcribes speech itself -- so its key name appeared on no card and the panel
 * had no field for it anywhere. Measured 2026-09-29, with the owner looking for
 * one: the launch script was the only way a key could ever arrive, and a daemon
 * started any other way had dictation permanently off with no way in from the UI.
 *
 * What is pinned here is the whole path, in the order a person walks it:
 *
 *   - the daemon SAYS which names dictation reads, and where the live key came from
 *   - a key PUT under one of those names turns dictation on with no restart
 *   - the panel takes the names from the daemon rather than spelling them itself
 *   - the group reaches a tab, and its value never enters browser storage
 *
 * The middle one is the reason the rest exist. A field that saves under a name
 * the daemon does not read reports success and changes nothing -- the exact
 * silent failure this codebase refuses everywhere else.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'node:test';

import { Daemon } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch as fetch } from './test-fixtures/owner-http.ts';
import { clearKnownSecrets, useKeyLookup } from './providers.ts';
import { TRANSCRIPTION_KEY_NAMES } from './voice.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

/** The voice block of /api/status, declared where it is read. */
interface VoiceStatus {
  readonly available: boolean;
  readonly why?: string;
  readonly keyNames?: readonly string[];
  readonly keySource?: 'store' | 'env' | null;
}

interface StatusBody {
  readonly voice: VoiceStatus;
}

interface Started {
  readonly base: string;
  readonly close: () => Promise<void>;
  readonly stateRoot: string;
}

const opened: Started[] = [];

/**
 * A real daemon, with `providers` deliberately NOT injected.
 *
 * The same reason keys-e2e.test.ts gives: every other daemon test passes
 * doubles, which skips the wiring -- and the wiring is what is under test.
 */
async function boot(): Promise<Started> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-dictation-'));
  const daemon = new Daemon({ port: 0, stateRoot, system: 'test system', token: OWNER_TEST_TOKEN });
  const { close, port } = await daemon.start();
  const s: Started = { base: `http://127.0.0.1:${String(port)}`, close, stateRoot };
  opened.push(s);
  return s;
}

async function statusOf(base: string): Promise<StatusBody> {
  return (await (await fetch(`${base}/api/status`)).json()) as StatusBody;
}

/**
 * Both names out of the environment, restored afterwards.
 *
 * Without this the test passes on this machine for the wrong reason: the vault
 * puts GOOGLE_AI_API_KEY into the daemon's process, dictation is already on, and
 * the store path -- the only thing the new field exercises -- never runs.
 */
function withoutEnvKeys(): () => void {
  const saved = TRANSCRIPTION_KEY_NAMES.map((n) => [n, process.env[n]] as const);
  for (const [n] of saved) delete process.env[n];
  return () => {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  };
}

afterEach(async () => {
  for (const s of opened.splice(0)) {
    await s.close();
    await rm(s.stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  // Module-level state the daemon installs at boot. Left behind it would leak a
  // temp store into whatever test file runs next in this process.
  useKeyLookup(null);
  clearKnownSecrets();
});

describe('the key dictation uses', () => {
  it('is NAMED by the daemon, so the panel never has to spell it', async () => {
    const { base } = await boot();
    const s = await statusOf(base);

    assert.deepEqual(
      s.voice.keyNames,
      [...TRANSCRIPTION_KEY_NAMES],
      'status must carry the names voice.ts actually reads, in its order',
    );
    // `keySource` must be PRESENT even when it is null: an absent field and a
    // null one look the same to `??`, and the panel would print "from your
    // environment" for a daemon too old to answer.
    assert.ok('keySource' in s.voice, 'status must say where the live key came from');
  });

  it('turns dictation on when it is typed in, with no restart', async (t) => {
    const restore = withoutEnvKeys();
    try {
      const { base } = await boot();

      // The precondition, asserted rather than assumed: a test that starts in
      // the state it means to prove proves nothing.
      // NB: top-level `available` is the list of provider ids, not a boolean --
      // the voice flag lives under `voice`.
      const before = await statusOf(base);
      assert.equal(before.voice.available, false);
      assert.equal(before.voice.keySource ?? null, null);
      assert.match(before.voice.why ?? '', /GOOGLE_AI_API_KEY/);

      const put = await fetch(`${base}/api/keys`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: TRANSCRIPTION_KEY_NAMES[0], value: 'dictation-typed-key-abc' }),
      });
      const saved = (await put.json()) as { ok?: boolean; error?: string };
      if (saved.ok !== true) {
        // A vacuous pass reads exactly like a proven one. The runner must report
        // the third state: not passed, not failed, NOT RUN.
        t.skip(`DPAPI unavailable (${String(saved.error)}) -- nothing was asserted`);
        return;
      }

      const after = await statusOf(base);
      // The whole point: no restart happened between these two reads.
      assert.equal(after.voice.available, true, 'dictation must be on the moment the key is stored');
      assert.equal(after.voice.keySource, 'store');
      assert.equal(after.voice.why, undefined, 'an available dictation has no reason to give');
    } finally {
      restore();
    }
  });

  it('goes off again when the typed key is removed', async (t) => {
    const restore = withoutEnvKeys();
    try {
      const { base } = await boot();
      const put = await fetch(`${base}/api/keys`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: TRANSCRIPTION_KEY_NAMES[0], value: 'dictation-remove-me-123' }),
      });
      if (((await put.json()) as { ok?: boolean }).ok !== true) {
        t.skip('DPAPI unavailable -- nothing was asserted');
        return;
      }
      assert.equal((await statusOf(base)).voice.available, true);

      const del = await fetch(`${base}/api/keys?name=${encodeURIComponent(TRANSCRIPTION_KEY_NAMES[0])}`, {
        method: 'DELETE',
      });
      assert.equal(((await del.json()) as { ok?: boolean }).ok, true);

      const after = await statusOf(base);
      assert.equal(after.voice.available, false, 'a removed key must take dictation back off');
      assert.equal(after.voice.keySource ?? null, null);
      assert.match(after.voice.why ?? '', /GOOGLE_AI_API_KEY/);
    } finally {
      restore();
    }
  });

  it('is never echoed back by the route that stores it', async (t) => {
    const restore = withoutEnvKeys();
    try {
      const { base } = await boot();
      const marker = 'dictation-never-echo-this-xyz';
      const put = await fetch(`${base}/api/keys`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: TRANSCRIPTION_KEY_NAMES[0], value: marker }),
      });
      const raw = await put.text();
      if (!raw.includes('"ok":true')) {
        t.skip('DPAPI unavailable -- nothing was asserted');
        return;
      }
      assert.equal(raw.includes(marker), false, 'the PUT reply must not carry the value');

      // And status, which the new panel section reads on every save, must not
      // carry it either -- that body is the one this feature added a reader for.
      const status = await (await fetch(`${base}/api/status`)).text();
      assert.equal(status.includes(marker), false);
      assert.equal(status.includes(marker.slice(-4)), false);
    } finally {
      restore();
    }
  });
});

describe('the Dictation section of the panel', () => {
  it('exists as a group the daemon owns', async () => {
    const mod = (await import(pathToFileURL(join(WEB, 'settings.js')).href)) as {
      SCHEMA: { id: string; items: { key: string; type: string }[] }[];
      defaults: () => Record<string, unknown>;
      isDaemonOwned: (item: { type: string }) => boolean;
    };

    const group = mod.SCHEMA.find((g) => g.id === 'dictation');
    assert.ok(group !== undefined, 'the schema must carry a dictation group');
    const item = group.items.find((i) => i.type === 'dictation');
    assert.ok(item !== undefined, 'the group must carry the dictation control');

    // BY MECHANISM, not by convention: a key routed through `save()` would be
    // written into localStorage, which is the one thing a key must never touch.
    assert.equal(mod.isDaemonOwned(item), true, 'the dictation control is daemon-owned');
    assert.equal(item.key in mod.defaults(), false, 'its value must not be in the browser defaults');
  });

  it('takes the key name from the daemon rather than spelling it', async () => {
    const src = await readFile(join(WEB, 'settings.js'), 'utf8');
    const ui = await readFile(join(WEB, 'settings-ui.js'), 'utf8');

    // The same rule the provider cards live under. A name spelled in the panel
    // drifts from the name the daemon reads, and the save then reports success
    // while changing nothing. Scan CODE, not prose: a comment recounting the old
    // UI (which did spell names) is documentation, not a key the panel can send.
    const codeOnly = (s: string): string =>
      s.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ');
    const srcCode = codeOnly(src);
    const uiCode = codeOnly(ui);
    for (const forbidden of ['GOOGLE_AI', 'GEMINI_API']) {
      assert.ok(!srcCode.includes(forbidden), `key names come from the daemon, not settings.js (${forbidden})`);
      assert.ok(!uiCode.includes(forbidden), `key names come from the daemon, not settings-ui.js (${forbidden})`);
    }

    // And it reads the ones the daemon sends.
    assert.match(ui, /status\?\.voice\?\.keyNames/, 'the section reads the names out of status');
    // Write-only on screen, cleared whatever the outcome -- the same two
    // properties settings.test.ts pins for the provider key field.
    assert.match(ui, /aria-label', 'API key for dictation'/, 'the dictation field is labelled');
    assert.match(ui, /function dictationSection/, 'the section is built by its own function');
  });
});
