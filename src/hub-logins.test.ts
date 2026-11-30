/**
 * The hub's subscription logins, read without renewing them (hub-logins.ts),
 * and the hub saying in its log when it refuses an expired Senka Cloud sign-in
 * (hub-auth.ts) -- measured 2026-10-26: refused several times, logged never.
 */

import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { HubAuth } from './hub-auth.ts';
import { claudeLogin, codexLogin, deadLogin, hubLogins } from './hub-logins.ts';

const homes: string[] = [];
after(() => {
  for (const h of homes) rmSync(h, { recursive: true, force: true });
});

function home(files: Record<string, string>): string {
  const h = mkdtempSync(join(tmpdir(), 'senka-hub-logins-'));
  homes.push(h);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(h, rel, '..'), { recursive: true });
    writeFileSync(join(h, rel), text);
  }
  return h;
}

const SECRET = 'sk-ant-oat01-NEVER-PRINT-ME';
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (expMs: number) => `${b64({ alg: 'RS256' })}.${b64({ exp: Math.floor(expMs / 1000) })}.c2ln`;
const NOW = Date.parse('2026-10-26T18:00:00Z');

test('a valid claude login: its expiry and that a refresh token is held, never the token', () => {
  const h = home({ '.claude/.credentials.json': JSON.stringify({ claudeAiOauth: { accessToken: SECRET, refreshToken: `${SECRET}-r`, expiresAt: Date.parse('2026-10-26T22:12:22Z') } }) });
  const l = claudeLogin(h, NOW);
  assert.equal(l.validUntil, '2026-10-26T22:12:22.000Z');
  assert.equal(l.refreshToken, true);
  assert.equal(l.stale, false);
  assert.ok(l.lastWritten !== null);
  assert.doesNotMatch(JSON.stringify(hubLogins(h, NOW)), /NEVER-PRINT-ME/, 'no token value leaves the reader');
});

test('a login past its expiry is stale -- an early warning, not a failure', () => {
  const h = home({ '.codex/auth.json': JSON.stringify({ last_refresh: '2026-10-15T00:00:00Z', tokens: { access_token: jwt(NOW - 60_000), refresh_token: 'r' } }) });
  const l = codexLogin(h, NOW);
  assert.equal(l.stale, true);
  assert.equal(l.refreshToken, true);
  assert.equal(l.validUntil, new Date(Math.floor((NOW - 60_000) / 1000) * 1000).toISOString());
});

test('a dead login is only the certain case: expired AND no refresh token', () => {
  const dead = home({ '.claude/.credentials.json': JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: NOW - 60_000 } }) });
  assert.match(String(deadLogin('claude', dead, NOW)), /Claude login expired at .* no refresh token; sign in to claude on the hub again/);
  assert.doesNotMatch(String(deadLogin('claude', dead, NOW)), /NEVER-PRINT-ME/);
  const renewable = home({ '.codex/auth.json': JSON.stringify({ tokens: { access_token: jwt(NOW - 60_000), refresh_token: 'r' } }) });
  assert.equal(deadLogin('codex', renewable, NOW), null, 'expired with a refresh token: the run renews it');
  assert.equal(deadLogin('claude', home({}), NOW), null, 'no file: unknown, not dead');
  const noExpiry = home({ '.claude/.credentials.json': JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: 0 } }) });
  assert.equal(deadLogin('claude', noExpiry, NOW), null, 'expiresAt 0 (a working login, measured): no expiry, not dead');
  assert.equal(claudeLogin(noExpiry, NOW).validUntil, null);
  const fresh = home({ '.claude/.credentials.json': JSON.stringify({ claudeAiOauth: { accessToken: SECRET, expiresAt: NOW + 60_000 } }) });
  assert.equal(deadLogin('claude', fresh, NOW), null);
});

test('a missing or unreadable login file is unknown, never a throw', () => {
  const empty = home({});
  assert.match(String(claudeLogin(empty, NOW).unknown), /no login file \(ENOENT\)/);
  const broken = home({ '.codex/auth.json': `{"tokens": "${SECRET}` });
  const l = codexLogin(broken, NOW);
  assert.equal(l.unknown, 'the login file is not readable JSON');
  assert.doesNotMatch(JSON.stringify(l), /NEVER-PRINT-ME/, 'a parse error that could quote the file is not passed on');
  const odd = codexLogin(home({ '.codex/auth.json': JSON.stringify({ tokens: { access_token: 'not-a-jwt' } }) }), NOW);
  assert.equal(odd.validUntil, null, 'no expiry readable: said as null, not guessed');
  assert.equal(odd.stale, false);
  assert.equal(odd.refreshToken, false);
});

test('the hub logs a refused expired sign-in once per token, not once per poll', async () => {
  const lines: string[] = [];
  const auth = new HubAuth({ cloud: { url: 'http://127.0.0.1:9', key: 'k', team: '11111111-2222-3333-4444-555555555555' }, fetch: (async () => Response.json({})) as typeof fetch, log: (l) => lines.push(l) });
  const expired = jwt(Date.now() - 60_000);
  for (let i = 0; i < 5; i++) assert.equal((await auth.identify(expired)).ok, false);
  assert.equal(lines.filter((l) => /hub-auth: refused an expired Senka Cloud sign-in \(expired /.test(l)).length, 1, lines.join('\n'));
  assert.doesNotMatch(lines.join('\n'), new RegExp(expired.split('.')[1]!), 'the token itself is never logged');
});
