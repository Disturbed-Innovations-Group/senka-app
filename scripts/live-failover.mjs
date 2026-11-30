/**
 * Live failover proof.
 *
 * Boots a daemon with ONE deliberately broken provider ahead of ONE real one,
 * then asks for a real change on disk. The broken provider must fail, the real
 * one must finish the work, and the file must exist afterwards.
 *
 * The broken provider is given a genuinely invalid key rather than a stub that
 * throws: a stub would prove the test's own mock works, not that a real HTTP
 * 401 from a real vendor is classified and routed around.
 *
 * Run through secrets.ps1 so the working key is passed by reference:
 *   ./scripts/secrets.ps1 run -Keys DEEPSEEK_API_KEY -- \
 *     node --experimental-strip-types scripts/live-failover.mjs
 */

import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from '../src/daemon.ts';
import { createProvider } from '../src/providers.ts';

const work = await mkdtemp(join(tmpdir(), 'fable-failover-'));

// Deliberately broken: a real endpoint, a real request, a real 401.
process.env['BROKEN_KEY'] = 'sk-' + 'this-key-is-not-valid-on-purpose';

const broken = createProvider({
  id: 'broken-first',
  wire: 'openai-compat',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-v4-pro',
  keyEnv: ['BROKEN_KEY'],
  maxTokens: 2000,
  capabilities: ['shell', 'repo', 'write'],
});

const working = createProvider({
  id: 'deepseek',
  wire: 'openai-compat',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-v4-pro',
  keyEnv: ['DEEPSEEK_API_KEY'],
  maxTokens: 8000,
  capabilities: ['shell', 'repo', 'write'],
});

const stateRoot = await mkdtemp(join(tmpdir(), 'fable-failover-state-'));
const daemon = new Daemon({
  port: 0,
  stateRoot,
  providers: [broken, working],
  system: [
    'You are a worker inside Senka. The system, not you, holds authority.',
    'You request tools; the daemon decides whether to run them and reports the result.',
    'When the task is complete, call done with a report of what changed.',
  ].join('\n'),
});

const { port, close } = await daemon.start();
const base = `http://127.0.0.1:${port}`;

const post = async (path, body) => {
  const r = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.json();
};

console.log('providers before:', JSON.stringify(daemon.providerStatus()));

const { id } = await post('/api/session', { title: 'failover', workDir: work, scope: [] });
await post(`/api/session/${id}/send`, {
  text: 'Create a file named failover.txt containing exactly: the fallback finished this. Then call done.',
});

const snap = await fetch(`${base}/api/session/${id}`).then((r) => r.json());
const outcome = snap.records.find((r) => r.t === 'outcome');
const failed = snap.records.filter((r) => r.t === 'provider' && r.event === 'failed');

let fileText = null;
try {
  fileText = await readFile(join(work, 'failover.txt'), 'utf8');
} catch {
  fileText = null;
}

console.log('providers after :', JSON.stringify(daemon.providerStatus()));
console.log('skipped         :', JSON.stringify(failed.map((f) => f.detail.slice(0, 80))));
console.log('finished by     :', outcome?.provider, '/', outcome?.status);
console.log('file on disk    :', JSON.stringify(fileText));

await close();

// Exit code IS the verdict. A green run that did not produce the file would
// otherwise read as success.
const ok =
  fileText !== null &&
  outcome?.provider === 'deepseek' &&
  outcome?.status === 'done' &&
  failed.length > 0;

console.log(ok ? '\nFAILOVER PROVEN' : '\nFAILOVER NOT PROVEN');
process.exit(ok ? 0 : 1);
