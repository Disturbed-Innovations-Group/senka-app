/**
 * A provider that is not ready says WHY in the status chips and the pickers.
 *
 * Measured 2026-10-16: agy stopped listing gemini-3.1-pro, the sign-in check
 * failed with "lists no Gemini model", and the panel said "gemini · no key" --
 * about a subscription CLI that has no key to be missing. The real reason was
 * on the daemon's answer (`p.why`) and the panel threw it away. "no key"
 * stays only where it is true: API-key providers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');

function lift(src: string, name: string): string {
  const head = src.indexOf(`function ${name}(`);
  assert.notEqual(head, -1, `${name}() is gone`);
  let depth = 0;
  for (let i = head; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(head, i + 1);
  }
  throw new Error(`${name}() has unbalanced braces`);
}

type P = { id?: string; state: string; why?: unknown; keyNames?: string[]; check?: { kind: string } };

for (const file of ['app.js', 'settings-ui.js']) {
  test(`${file}: a CLI provider shows its own reason, an API-key provider "no key"`, async () => {
    const src = await readFile(join(WEB, file), 'utf8');
    const providerWhy = new Function(`${lift(src, 'providerWhy')}; return providerWhy;`)() as (p: P, max?: number) => string;
    const cli = { state: 'no-key', keyNames: [], check: { kind: 'fresh' } };
    assert.equal(providerWhy({ ...cli, why: 'agy is not signed in' }), 'agy is not signed in');
    assert.equal(providerWhy({ ...cli, why: '' }), 'no key', 'an empty reason falls back, never a blank');
    assert.equal(providerWhy({ ...cli, why: undefined }), 'no key', 'never "undefined" on screen');
    assert.equal(providerWhy({ state: 'no-key', keyNames: ['KIMI_API_KEY'], why: 'no key: KIMI_API_KEY is not set' }), 'no key');
    assert.equal(providerWhy({ state: 'cooling', keyNames: ['KIMI_API_KEY'], why: 'rate limited' }), 'rate limited');
    const long = providerWhy({ ...cli, why: 'x'.repeat(300) });
    assert.equal(long.length, 80, 'a long reason is cut for the label; the full one is in the title');
    assert.ok(long.endsWith('…'));
    // Every place that used to say "no key" for every non-ready provider now asks providerWhy.
    assert.doesNotMatch(src, /p\.state === 'cooling' \? p\.why : 'no key'/);
    assert.doesNotMatch(src, /\$\{p\.label\} \(no key\)/);
  });
}

test('System offers the recovery for the account and computer that rejected the work', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const recover = new Function(`${lift(src, 'providerRecovery')}; return providerRecovery;`)() as
    (p: P & { recoveryPlace?: string }) => { account: string; label: string } | null;
  const action = (id: string, why: string, recoveryPlace = 'local') => recover({ id, why, recoveryPlace, state: 'cooling' });
  assert.equal(action('gpt', 'Not logged in')?.account, 'codex');
  assert.equal(action('gemini', 'Please sign in with your Google account')?.account, 'gemini');
  assert.equal(action('claude', 'HTTP 500')?.account, 'retry');
  assert.equal(action('kimi', 'auth failed')?.account, 'key');
  assert.equal(action('deepseek', 'payment required')?.label, 'Add funds');
  assert.equal(action('kimi', 'subscription expired')?.label, 'Renew subscription');
  assert.equal(action('claude', 'auth failed', 'hub.test')?.account, 'hub');
  assert.equal(action('claude', 'the team server refused your Senka Cloud sign-in')?.account, 'cloud');
  for (const why of ['rate limited', 'sign-in check pending', 'CLI too old', 'team access revoked']) assert.equal(action('gpt', why), null);
});

test('a successful Cloud request only confirms recovery for the original account', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  const flow = { id: 'senka-cloud', action: { account: 'cloud' }, cloudUser: '', confirmed: false };
  const host = { api: async (path: string) => {
    assert.equal(path, '/api/cloud');
    return { ok: true, cloud: { signedIn: true, userId: 'owner' }, teams: [] };
  } };
  const verify = new Function('host', 'recoveries', 'redrawRecovery', 'refreshStatus',
    `return async ${lift(src, 'verifyRecovery')}`)(host, new Map([[flow.id, flow]]), () => {}, async () => {}) as (f: typeof flow) => Promise<void>;
  await assert.rejects(verify(flow), /identify the original team account/);
  assert.equal(flow.confirmed, false);
  flow.cloudUser = 'other';
  await assert.rejects(verify(flow), /Sign in with the original team account/);
  assert.equal(flow.confirmed, false);
  flow.cloudUser = 'owner';
  await verify(flow);
  assert.equal(flow.confirmed, true);
});

test('the composer drops a provider pick that became unavailable', async () => {
  const src = await readFile(join(WEB, 'app.js'), 'utf8');
  assert.match(src, /const kept = \(s\.all \?\? \[\]\)\.find\(\(p\) => p\.id === keep\)/);
  assert.match(
    src,
    /modelSel\.value = kept\?\.state === 'ready' \? keep : ''/,
    'a cooling or signed-out worker cannot remain silently selected for the next send',
  );
});
