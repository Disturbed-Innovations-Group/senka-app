/**
 * Kimi's pictures on Windows: they ride to the Kimi CLI as files it opens
 * with its own ReadMediaFile, held to the exact paths Senka wrote by a
 * PreToolUse hook (kimi-gate.mjs) -- agy's view_file pattern. Windows-only
 * (scripts/windows-only-tests.txt): the gate admits drive paths only, and off
 * Windows a picture keeps the step a plain API call (withKimiCli).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KNOWN_PROVIDERS, createProvider } from './providers.ts';
import { KIMI_GATE_REFUSAL, KIMI_GATE_SCRIPT, gateConfig } from './kimi-live.ts';
import { withLive } from './test-fixtures/kimi-live-harness.ts';

const kimi = KNOWN_PROVIDERS.find((p) => p.id === 'kimi')!;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

test('a conversation with a picture stays in the Kimi CLI: the file is written, named in the conversation, ReadMediaFile admitted and the gate hook configured', async () => {
  let answer = '';
  const seen = await withLive([{ messages: [[]], text: 'it is red' }], async () => {
    const p = createProvider(kimi);
    const t = await p.send(
      [{ role: 'user', content: 'what colour is this?', images: [{ mime: 'image/png', base64: PNG }] }],
      [{ name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }],
      'SENKA-SYSTEM-PROMPT',
    );
    answer = t.text;
  });
  assert.equal(answer, 'it is red', 'the answer came from the CLI, not a plain API call');
  assert.equal(seen.starts.length, 1);
  const s = seen.starts[0]!;
  assert.match(s.agent, /tools:\n  - mcp__senka__\*\n  - ReadMediaFile\n/);
  assert.match(s.agent, /\[user\] \[attached: image 1 at [^\]]*media-1\.png -- open each with your ReadMediaFile tool/);
  assert.doesNotMatch(s.agent, /cannot see images/);
  assert.match(s.config ?? '', /event = "PreToolUse"/);
  assert.match(s.config ?? '', /kimi-gate\.mjs/);
});

test('the gate: ReadMediaFile on the listed file only; anything else is refused with the words parseKimi knows', () => {
  assert.ok(readFileSync(KIMI_GATE_SCRIPT, 'utf8').includes(KIMI_GATE_REFUSAL), 'the same refusal in both files');
  const d = realpathSync.native(mkdtempSync(join(tmpdir(), 'kimi-gate-')));
  const listed = join(d, 'media-1.png');
  writeFileSync(listed, 'png');
  writeFileSync(join(d, 'other.png'), 'png');
  const list = join(d, 'media.json');
  writeFileSync(list, JSON.stringify([listed]));
  const run = (payload: unknown) => spawnSync(process.execPath, [KIMI_GATE_SCRIPT, list], { input: JSON.stringify(payload), encoding: 'utf8' });
  assert.equal(run({ tool_name: 'ReadMediaFile', tool_input: { path: listed } }).status, 0);
  assert.equal(run({ tool_name: 'ReadMediaFile', tool_input: { path: listed, region: { x: 0, y: 0, width: 1, height: 1 } } }).status, 0);
  const other = run({ tool_name: 'ReadMediaFile', tool_input: { path: join(d, 'other.png') } });
  assert.equal(other.status, 2);
  assert.equal(other.stderr, KIMI_GATE_REFUSAL);
  assert.equal(run({ tool_name: 'Bash', tool_input: { command: 'dir' } }).status, 2);
  assert.equal(run({ tool_name: 'ReadMediaFile', tool_input: { path: listed, extra: 'x' } }).status, 2);
  assert.equal(spawnSync(process.execPath, [KIMI_GATE_SCRIPT, list], { input: 'not json', encoding: 'utf8' }).status, 2);
  assert.match(gateConfig(list, 'node'), /matcher = "\^\(\?!mcp__senka__\)"/);
});
