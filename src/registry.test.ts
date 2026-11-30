/**
 * The provider overlay, and the ways a config file edited by a human goes wrong.
 *
 * The behaviour under test is not "does the merge work" but "does a typo cost
 * the operator their providers". Every rejection case here is a thing a form
 * will actually submit, and the assertion is always that the rest still loads
 * and the reason is reported rather than swallowed.
 */

import { strict as assert } from 'node:assert';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { KNOWN_PROVIDERS, type ProviderConfig } from './providers.ts';
import { Registry, mergeRegistry, validateOverlay, type ProviderOverlay } from './registry.ts';

function ok(raw: unknown): ProviderOverlay {
  const v = validateOverlay(raw, 0);
  assert.equal('why' in v, false, `expected valid, got: ${JSON.stringify(v)}`);
  return v as ProviderOverlay;
}

function why(raw: unknown): string {
  const v = validateOverlay(raw, 0);
  assert.equal('why' in v, true, 'expected a rejection');
  return (v as { why: string }).why;
}

describe('validateOverlay', () => {
  it('accepts a minimal override of an existing provider', () => {
    const v = ok({ id: 'gpt', model: 'gpt-5.3' });
    assert.equal(v.id, 'gpt');
    assert.equal(v.model, 'gpt-5.3');
    // Nothing invented: a one-field override must not materialise the rest.
    assert.equal(v.baseUrl, undefined);
  });

  it('REJECTS wire "cli" and says why, naming the wires that exist', () => {
    // The measured reason: a vendor CLI runs its own tools, so it would execute
    // shell commands and file writes without passing Senka's policy gate, while
    // appearing in the UI as just another interchangeable provider.
    const msg = why({ id: 'codex-sub', wire: 'cli', baseUrl: 'https://x.test', model: 'm', keyEnv: ['K'] });
    assert.match(msg, /not one this build speaks/);
    assert.match(msg, /anthropic, openai-compat, gemini/);
    assert.match(msg, /bypass the policy gate/);
  });

  it('rejects an unknown wire generally', () => {
    assert.match(why({ id: 'x', wire: 'grpc' }), /not one this build speaks/);
  });

  it('rejects a non-https baseUrl -- a key must not travel in the clear', () => {
    assert.match(why({ id: 'x', baseUrl: 'http://api.test/v1' }), /must be https/);
    assert.match(why({ id: 'x', baseUrl: 'not a url' }), /is not a URL/);
  });

  it('rejects an id that would need escaping somewhere', () => {
    assert.match(why({ id: 'My Provider' }), /lowercase letters, digits and dashes/);
    assert.match(why({ id: '' }), /id is required/);
    assert.match(why({}), /id is required/);
    assert.match(why('gpt'), /not an object/);
  });

  it('rejects an EMPTY keyEnv -- it could never become ready', () => {
    assert.match(why({ id: 'x', keyEnv: [] }), /cannot be empty/);
    assert.match(why({ id: 'x', keyEnv: ['GOOD', ''] }), /list of non-empty strings/);
    assert.match(why({ id: 'x', keyEnv: 'NOT_A_LIST' }), /list of non-empty strings/);
  });

  it('rejects nonsense numbers and fields', () => {
    assert.match(why({ id: 'x', maxTokens: 0 }), /positive whole number/);
    assert.match(why({ id: 'x', maxTokens: 1.5 }), /positive whole number/);
    assert.match(why({ id: 'x', maxTokens: '8000' }), /positive whole number/);
    assert.match(why({ id: 'x', tokenField: 'max_output' }), /max_tokens or max_completion_tokens/);
    assert.match(why({ id: 'x', enabled: 'no' }), /must be true or false/);
  });

  it('trims, so a stray space in a form field is not a different provider', () => {
    assert.equal(ok({ id: '  gpt  ' }).id, 'gpt');
    assert.equal(ok({ id: 'gpt', label: '  GPT  ' }).label, 'GPT');
  });
});

describe('mergeRegistry', () => {
  it('a one-field override keeps everything else from the built-in', () => {
    const { providers } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'gemini', model: 'gemini-3.5-flash' }]);
    const g = providers.find((p) => p.id === 'gemini') as ProviderConfig;
    assert.equal(g.model, 'gemini-3.5-flash');
    assert.equal(g.wire, 'cli');
    assert.equal(g.cli, 'agy');
    assert.deepEqual(g.keyEnv, []);
  });

  it('an override that does NOT mention a field keeps the built-in one', () => {
    // The trap this guards: a harmless-looking label change that silently
    // drops a field the provider needs. For GPT that field is now its route:
    // the subscription CLI. Losing it would send GPT back to a per-token key.
    const { providers } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'gpt', label: 'My GPT' }]);
    const gpt = providers.find((p) => p.id === 'gpt') as ProviderConfig;
    assert.equal(gpt.label, 'My GPT');
    assert.equal(gpt.wire, 'cli');
    assert.equal(gpt.cli, 'codex');
  });

  it('adds a wholly new provider when every required field is present', () => {
    const { providers, problems } = mergeRegistry(KNOWN_PROVIDERS, [
      {
        id: 'mistral',
        label: 'Mistral Large',
        wire: 'openai-compat',
        baseUrl: 'https://api.mistral.ai/v1',
        model: 'mistral-large-latest',
        keyEnv: ['MISTRAL_API_KEY'],
      },
    ]);
    assert.deepEqual(problems, []);
    const m = providers.find((p) => p.id === 'mistral') as ProviderConfig;
    assert.equal(m.baseUrl, 'https://api.mistral.ai/v1');
    // An ADDED provider counts as the operator's, same as a changed built-in.
    // Caught by a failing e2e assertion: without it the panel would show their
    // own entry as built in, and "which did I add" is the first thing asked.
    assert.equal(mergeRegistry(KNOWN_PROVIDERS, [
      {
        id: 'mistral',
        wire: 'openai-compat',
        baseUrl: 'https://api.mistral.ai/v1',
        model: 'm',
        keyEnv: ['K'],
      },
    ]).overridden.includes('mistral'), true);
    // No capabilities by default: handing an unproven endpoint the work reserved
    // for measured providers is how a hard task lands on a weak model.
    assert.deepEqual(m.capabilities, []);
    assert.equal(providers.length, KNOWN_PROVIDERS.length + 1);
  });

  it('refuses a NEW provider that is missing required fields, and names them', () => {
    const { providers, problems } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'halfdone', label: 'Half' }]);
    assert.equal(problems.length, 1);
    assert.match(problems[0]?.why ?? '', /needs wire, baseUrl, model, keyEnv/);
    assert.match(problems[0]?.why ?? '', /no built-in "halfdone"/);
    // The built-ins survive: one bad entry must not cost every provider.
    assert.equal(providers.length, KNOWN_PROVIDERS.length);
  });

  it('enabled:false retires a built-in', () => {
    const { providers, overridden } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'deepseek', enabled: false }]);
    assert.equal(
      providers.some((p) => p.id === 'deepseek'),
      false,
    );
    assert.equal(providers.length, KNOWN_PROVIDERS.length - 1);
    assert.deepEqual(overridden, ['deepseek']);
  });

  it('a retired built-in is still described, with its real label, so it can be switched back on', () => {
    // Out of `providers` so nothing routes to it -- but the panel drew only
    // `providers`, and one press of Off left no way back (measured 2026-09-24).
    const { retired } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'deepseek', enabled: false }]);
    const d = KNOWN_PROVIDERS.find((p) => p.id === 'deepseek') as ProviderConfig;
    assert.deepEqual(retired, [{ id: 'deepseek', label: d.label, model: d.model, keyEnv: d.keyEnv }]);
    assert.notEqual(d.label, 'deepseek', 'the label is the human one, not the id');

    // Nothing retired, nothing listed.
    assert.deepEqual(mergeRegistry(KNOWN_PROVIDERS, []).retired, []);
  });

  it('retiring something that never existed is not an error', () => {
    const { problems, providers } = mergeRegistry(KNOWN_PROVIDERS, [{ id: 'never-was', enabled: false }]);
    assert.deepEqual(problems, []);
    assert.equal(providers.length, KNOWN_PROVIDERS.length);
  });

  it('with no overlay at all, the effective set IS the built-in set', () => {
    const { providers, problems, overridden } = mergeRegistry(KNOWN_PROVIDERS, []);
    assert.deepEqual(problems, []);
    assert.deepEqual(overridden, []);
    assert.deepEqual(
      providers.map((p) => p.id),
      KNOWN_PROVIDERS.map((p) => p.id),
    );
  });
});

describe('Registry file', () => {
  it('a missing file is NO overlay, not a problem', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-reg-none-'));
    const r = new Registry(dir);
    await r.load();
    const eff = r.effective();
    assert.deepEqual(eff.problems, []);
    assert.equal(eff.providers.length, KNOWN_PROVIDERS.length);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('invalid JSON is REPORTED and the built-ins still load', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-reg-bad-'));
    // A trailing comma: the single most common hand-edit mistake.
    await writeFile(join(dir, 'providers.json'), '[{"id":"gpt",}]', 'utf8');
    const r = new Registry(dir);
    await r.load();
    const eff = r.effective();
    assert.equal(eff.problems.length, 1);
    assert.match(eff.problems[0]?.why ?? '', /not valid JSON/);
    // The daemon must still have providers. A boot crash over a config typo is
    // the failure this whole validator exists to prevent.
    assert.equal(eff.providers.length, KNOWN_PROVIDERS.length);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('a file that is not a list is reported, not crashed on', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-reg-obj-'));
    await writeFile(join(dir, 'providers.json'), '{"gpt":{}}', 'utf8');
    const r = new Registry(dir);
    await r.load();
    assert.match(r.effective().problems[0]?.why ?? '', /expected a list/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('ONE bad entry is skipped while the good ones apply', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-reg-mixed-'));
    await writeFile(
      join(dir, 'providers.json'),
      JSON.stringify([
        { id: 'gemini', model: 'gemini-3.5-flash' },
        { id: 'broken', wire: 'cli', baseUrl: 'https://x.test', model: 'm', keyEnv: ['K'] },
      ]),
      'utf8',
    );
    const r = new Registry(dir);
    await r.load();
    const eff = r.effective();
    assert.equal(eff.problems.length, 1);
    assert.match(eff.problems[0]?.why ?? '', /not one this build speaks/);
    assert.equal(eff.providers.find((p) => p.id === 'gemini')?.model, 'gemini-3.5-flash');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('replace() refuses the WHOLE save when any entry is bad', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-reg-save-'));
    const r = new Registry(dir);
    await r.load();

    const problems = await r.replace([{ id: 'gemini', model: 'ok-model' }, { id: 'bad', wire: 'cli' }]);
    assert.equal(problems.length, 1);
    // Nothing was written: a file this daemon would reject on the next boot is a
    // silent failure wearing a success message.
    await assert.rejects(() => import(`file://${join(dir, 'providers.json')}`));
    assert.equal(r.effective().providers.find((p) => p.id === 'gemini')?.model, 'gemini-3.8-flash-medium');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('replace() rejects the same id listed twice', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-reg-dup-'));
    const r = new Registry(dir);
    const problems = await r.replace([{ id: 'gpt', label: 'A' }, { id: 'gpt', label: 'B' }]);
    assert.match(problems[0]?.why ?? '', /listed twice/);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('replace() writes, and a fresh Registry reads it back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'senka-reg-rt-'));
    const w = new Registry(dir);
    const problems = await w.replace([{ id: 'kimi', label: 'Kimi renamed', maxTokens: 12000 }]);
    assert.deepEqual(problems, []);

    const r = new Registry(dir);
    await r.load();
    const k = r.effective().providers.find((p) => p.id === 'kimi') as ProviderConfig;
    assert.equal(k.label, 'Kimi renamed');
    assert.equal(k.maxTokens, 12000);
    // Untouched fields still come from the built-in.
    assert.equal(k.baseUrl, 'https://api.kimi.com/coding/v1');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});
