import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { CLAUDE_SIGNED_OUT, LocalSignIns, claudeVerdict, readPrompt } from './local-signin.ts';
import type { ToolSpec } from './accounts.ts';

const spec = (id: string): ToolSpec => ({ id, label: id, funding: 'account', bin: 'x', canSignIn: true, canSignOut: true });

// Printed by codex-cli 0.177.1 `codex login --device-auth` (code replaced), 2026-12-24.
const CODEX_SAID = '\x1b[0mFollow these steps\n1. Open this link\n   \x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\n\n2. Enter this one-time code \x1b[90m(expires in 15 minutes)\x1b[0m\n   \x1b[94mAB12-CD34E\x1b[0m\n';
const CLAUDE_SAID = 'Opening browser to sign in…\nIf the browser didn\'t open, visit:\nhttps://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz\nPaste code here if prompted > ';

function fake(): { child: ChildProcess; stdin: string[]; env: NodeJS.ProcessEnv[]; start: (s: ToolSpec, a: readonly string[], e: NodeJS.ProcessEnv) => ChildProcess } {
  const child = new EventEmitter() as ChildProcess & EventEmitter;
  const stdin: string[] = [];
  const env: NodeJS.ProcessEnv[] = [];
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), stdin: Object.assign(new PassThrough(), { write: (s: string) => (stdin.push(s), true) }), kill: () => true });
  return { child, stdin, env, start: (_s, _a, e) => (env.push(e), child) };
}

test('reads only the vendor link and the device code', () => {
  assert.deepEqual(readPrompt('codex', CODEX_SAID), { link: 'https://auth.openai.com/codex/device', code: 'AB12-CD34E' });
  assert.equal(readPrompt('claude-code', CLAUDE_SAID)?.link, 'https://claude.ai/oauth/authorize?code=true&client_id=abc&state=xyz');
  assert.equal(readPrompt('claude-code', 'visit https://evil.example/oauth/authorize'), null);
  assert.equal(readPrompt('gemini', CODEX_SAID), null);
});

test('codex: code shown, done when the CLI exits 0, without the team server variables', async () => {
  const f = fake();
  process.env['SENKA_HUB_TOKEN'] = 'team-token';
  const s = new LocalSignIns(f.start);
  const started = s.start(spec('codex'));
  f.child.stdout!.emit('data', Buffer.from(CODEX_SAID));
  assert.deepEqual(await started, { ok: true, link: 'https://auth.openai.com/codex/device', code: 'AB12-CD34E', needsCode: false });
  assert.equal(f.env[0]!['SENKA_HUB_TOKEN'], undefined);
  delete process.env['SENKA_HUB_TOKEN'];
  assert.equal(s.state('codex').state, 'waiting');
  f.child.emit('close', 0);
  assert.equal(s.state('codex').state, 'done');
});

test('claude: the pasted code goes to the CLI stdin only; a failed exit is failed', async () => {
  const f = fake();
  const s = new LocalSignIns(f.start);
  const started = s.start(spec('claude-code'));
  f.child.stderr!.emit('data', Buffer.from(CLAUDE_SAID));
  assert.equal((await started).needsCode, true);
  assert.equal(s.code('claude-code', 'two words').ok, false);
  assert.equal(s.code('claude-code', ' abc#def ').ok, true);
  assert.deepEqual(f.stdin, ['abc#def\n']);
  f.child.emit('close', 1);
  assert.equal(s.state('claude-code').state, 'failed');
  assert.equal(s.code('claude-code', 'abc').ok, false);
});

test('a tool without an in-app sign-in is refused', async () => {
  assert.equal((await new LocalSignIns(fake().start).start(spec('gemini'))).ok, false);
});

test('claude auth status: signed out is a verdict the picker turns into "connect"; a hang is not', () => {
  // Printed by Claude Code 2.1.357 `claude auth status` with an empty CLAUDE_CONFIG_DIR, 2026-12-24.
  const out = { stdout: '{"loggedIn": false, "authMethod": "none"}', stderr: '', code: 1, timedOut: false };
  assert.deepEqual(claudeVerdict(out), { ok: false, why: CLAUDE_SIGNED_OUT });
  assert.match(CLAUDE_SIGNED_OUT, /not signed in/);
  assert.match(CLAUDE_SIGNED_OUT, /on this computer/);
  assert.equal(claudeVerdict({ stdout: '{"loggedIn": true, "authMethod": "claude.ai"}', stderr: '', code: 0, timedOut: false }).ok, true);
  assert.equal(claudeVerdict({ stdout: '', stderr: '', code: null, timedOut: true }).transient, true);
  assert.equal(claudeVerdict({ stdout: 'update available', stderr: '', code: 0, timedOut: false }).transient, true);
});
