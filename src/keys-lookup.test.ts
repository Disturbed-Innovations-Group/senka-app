/**
 * The seam between the credential store and everything that needs a key.
 *
 * Four properties are asserted here, and each one is a way the feature could be
 * silently false rather than visibly broken:
 *
 *   1. a key that exists ONLY in the store makes a provider ready
 *   2. the store wins over a stale environment value, and says which won
 *   3. a stored value is scrubbed from a log line even when its shape is
 *      unfamiliar to the redaction patterns
 *   4. a worker asking to read the store file is DENIED by policy
 *
 * `useKeyLookup` is fed a plain Map rather than a real KeyStore: this file tests
 * the seam, not the codec. keys.test.ts tests the codec against real DPAPI.
 */

import { strict as assert } from 'node:assert';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  lookupKey,
  redact,
  resolveKeyName,
  resolveKeySource,
  useKeyLookup,
  useKnownSecrets,
  clearKnownSecrets,
  type ProviderConfig,
} from './providers.ts';
import { decide, type PolicyContext } from './policy.ts';

const cfg: ProviderConfig = {
  id: 'gemini',
  label: 'Gemini',
  wire: 'gemini',
  baseUrl: 'https://example.invalid',
  model: 'test-model',
  keyEnv: ['GOOGLE_AI_API_KEY', 'GEMINI_API_KEY'],
  maxTokens: 100,
  capabilities: [],
};

afterEach(() => {
  // Module-level state: left installed, it would leak into every later test in
  // the same process and make failures depend on file order.
  useKeyLookup(null);
  clearKnownSecrets();
  delete process.env['GOOGLE_AI_API_KEY'];
  delete process.env['GEMINI_API_KEY'];
});

describe('key lookup', () => {
  beforeEach(() => {
    delete process.env['GOOGLE_AI_API_KEY'];
    delete process.env['GEMINI_API_KEY'];
  });
  it('with nothing installed, behaves exactly as before the seam existed', () => {
    process.env['GEMINI_API_KEY'] = 'from-env';
    assert.equal(lookupKey('GEMINI_API_KEY'), 'from-env');
    assert.equal(resolveKeyName(cfg), 'GEMINI_API_KEY');
    assert.equal(resolveKeySource(cfg), 'env');
  });

  it('a key held ONLY in the store makes the provider ready', () => {
    // The point of the whole feature: no environment variable, no launch script,
    // no restart -- the operator typed it and it works.
    const store = new Map([['GOOGLE_AI_API_KEY', 'typed-in-the-ui']]);
    useKeyLookup((n) => store.get(n) ?? null);

    assert.equal(process.env['GOOGLE_AI_API_KEY'], undefined);
    assert.equal(resolveKeyName(cfg), 'GOOGLE_AI_API_KEY');
    assert.equal(resolveKeySource(cfg), 'store');
    assert.equal(lookupKey('GOOGLE_AI_API_KEY'), 'typed-in-the-ui');
  });

  it('the store WINS over a stale environment value, and reports which', () => {
    process.env['GOOGLE_AI_API_KEY'] = 'stale-from-launch-script';
    const store = new Map([['GOOGLE_AI_API_KEY', 'just-typed']]);
    useKeyLookup((n) => store.get(n) ?? null);

    // The newer, explicit intent wins. Reporting the source is what keeps that
    // from being a silent surprise when the environment holds something else.
    assert.equal(lookupKey('GOOGLE_AI_API_KEY'), 'just-typed');
    assert.equal(resolveKeySource(cfg), 'store');
  });

  it('falls back to the environment when the store has no such name', () => {
    process.env['GEMINI_API_KEY'] = 'env-only';
    useKeyLookup(() => null);
    assert.equal(lookupKey('GEMINI_API_KEY'), 'env-only');
    assert.equal(resolveKeySource(cfg), 'env');
  });

  it('treats an EMPTY stored value as absent, not as a key', () => {
    process.env['GEMINI_API_KEY'] = 'real-value';
    const store = new Map([['GEMINI_API_KEY', '']]);
    useKeyLookup((n) => store.get(n) ?? null);
    // An empty string winning would make the provider report ready and then fail
    // on first use with an auth error -- indistinguishable from a revoked key.
    assert.equal(lookupKey('GEMINI_API_KEY'), 'real-value');
  });

  it('no key anywhere means not ready, and no source', () => {
    useKeyLookup(() => null);
    assert.equal(resolveKeyName(cfg), null);
    assert.equal(resolveKeySource(cfg), null);
  });
});

describe('redaction of stored values', () => {
  it('scrubs a stored key whose SHAPE no pattern recognises', () => {
    // A bare hex string: not sk-, not AIza, not a query parameter. Before the
    // literal-value list, this went into logs untouched.
    const odd = 'deadbeefcafe0123456789abcdef';
    useKnownSecrets([odd]);
    const line = `request failed with token ${odd} at 12:01`;
    const out = redact(line);
    assert.equal(out.includes(odd), false);
    assert.match(out, /REDACTED/);
  });

  it('still scrubs by shape when nothing is registered', () => {
    clearKnownSecrets();
    assert.match(redact('key AIzaSyAAAAAAAAAAAAAAAAAAAAAAAAA'), /REDACTED/);
    assert.match(redact('https://x.test/v1?key=abc123def456'), /REDACTED/);
  });

  it('ignores a value too short to be a credential', () => {
    // Scrubbing a short string would corrupt ordinary prose containing it while
    // protecting something too weak to matter.
    useKnownSecrets(['abc']);
    assert.equal(redact('abc def'), 'abc def');
  });

  it('scrubs the LONGER of two overlapping values whole', () => {
    useKnownSecrets(['secretvalue', 'secretvalue-extended']);
    const out = redact('here is secretvalue-extended done');
    // Shortest-first would leave "-extended" dangling after REDACTED.
    assert.equal(out.includes('extended'), false);
  });

  it('scrubs every occurrence, not just the first', () => {
    useKnownSecrets(['repeated-secret-xyz']);
    const out = redact('a repeated-secret-xyz b repeated-secret-xyz c');
    assert.equal(out.includes('repeated-secret-xyz'), false);
  });

  it('keeps scrubbing a value that has since been DELETED from the store', () => {
    // A key deleted while a request holding it is still in flight: the refresh
    // re-registers the store's remaining values, and a replacing list would
    // drop the deleted one just before its error gets formatted. A bare-hex key
    // matches no shape pattern, so it would reach the log in the clear.
    useKnownSecrets(['abandoned-key-0123456789abcdef']);
    useKnownSecrets(['some-other-key-that-remains']);
    const out = redact('failed with abandoned-key-0123456789abcdef');
    assert.equal(out.includes('abandoned-key-0123456789abcdef'), false);
  });

  it('an EMPTY list does not clear -- deleting the last key must not unprotect it', () => {
    // Deleting the only stored key sends exactly `[]` to this function. If that
    // cleared the set, the one key most likely to be held by an in-flight
    // request would stop being redacted at the very moment it was removed.
    useKnownSecrets(['last-remaining-key-0123456789']);
    useKnownSecrets([]);
    assert.equal(redact('boom last-remaining-key-0123456789').includes('last-remaining-key-0123456789'), false);
  });

  it('clearKnownSecrets() is the only thing that forgets, and it is for tests', () => {
    useKnownSecrets(['clearable-secret-value-42']);
    clearKnownSecrets();
    assert.equal(redact('clearable-secret-value-42').includes('clearable-secret-value-42'), true);
  });
});

describe('policy denies the store to workers', () => {
  // Only workDir and scope are required by PolicyContext. An empty scope means
  // "no declared scope", which is the permissive case -- so a deny below comes
  // from the secret rule alone and not from a scope restriction.
  const ctx: PolicyContext = { workDir: process.cwd(), scope: [] };

  function verdict(path: string): string {
    // `decide` is pure and synchronous; only its kind matters here.
    return decide({ tool: 'read', input: { path } }, ctx).kind;
  }

  it('denies a read of state/keys.enc.json', () => {
    assert.equal(verdict('state/keys.enc.json'), 'deny');
  });

  it('denies a sibling keys file written beside it', () => {
    // `keys*` rather than the exact name: a rotation file or backup must be
    // covered the day it appears, not the day it leaks.
    assert.equal(verdict('state/keys.enc.json.bak'), 'deny');
    assert.equal(verdict('state/keys-rotated.json'), 'deny');
  });

  it('still denies the pre-existing secret stores', () => {
    // Proving the addition did not displace what was already guarded.
    assert.equal(verdict('.env.local'), 'deny');
    assert.equal(verdict('vault.dpapi.json'), 'deny');
  });

  it('does NOT deny an ordinary file that merely contains the word keys', () => {
    // A false positive here would block real work: `src/keys.ts` is source code
    // a worker may legitimately read, and only the STORE is secret.
    assert.notEqual(verdict('src/keys.ts'), 'deny');
    assert.notEqual(verdict('docs/keys-explained.md'), 'deny');
  });
});
