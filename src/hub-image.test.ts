/**
 * Dockerfile.hub keeps the hub image free of secrets and runs only the hub.
 * The file is read the way Docker reads it: comments dropped, `\` line
 * continuations joined, CRLF tolerated (a Windows checkout).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const raw = readFileSync(new URL('../Dockerfile.hub', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const code = raw.replace(/^[ \t]*#.*$/gm, '').replace(/\\\n/g, ' ');

test('hub reads its people file from the mounted /data volume', () => {
  assert.match(code, /^ENV [^\n]*HUB_CONFIG=\/data\/hub\.json/m);
});

test('/data exists and is owned by the unprivileged user', () => {
  assert.match(code, /mkdir -p \/data && chown node:node \/data/);
});

test('nothing secret is copied into the image', () => {
  assert.doesNotMatch(code, /^COPY (state|config|\.env)/m);
});

test('the image does not run as root', () => {
  assert.match(code, /^USER node$/m);
});

test('the image runs only the hub', () => {
  assert.match(code, /^CMD \["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "src\/hub\.ts", "serve"\]$/m);
});
