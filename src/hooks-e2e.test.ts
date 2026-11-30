/**
 * Hooks as they reach an actual effect.
 *
 * The tests next door prove the combining logic with `consult` called
 * directly. These prove the wiring: that a hook refusing a write means no
 * bytes on disk, through `execute` and through the proposal path -- which is
 * the one write that does not go through `execute` and would otherwise be a
 * way past every hook.
 *
 * Each assertion is about the FILE, never about the returned object. A tool
 * that answers "refused" while the write already happened is exactly the
 * shape of failure this layer exists to prevent, and only the disk can tell
 * the difference.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execPath } from 'node:process';
import { execute, applyProposal } from './tools.ts';
import { runAgentLoop } from './agent-loop.ts';
import type { Turn } from './providers.ts';
import type { HookConfig } from './hooks.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-hooke2e-'));

async function hookScript(dir: string, name: string, body: string, tools?: readonly string[]): Promise<HookConfig> {
  const file = join(dir, `${name}.mjs`);
  await writeFile(file, body, 'utf8');
  return { name, command: execPath, args: [file], timeoutMs: 4000, ...(tools !== undefined ? { tools } : {}) };
}

/** Refuses any call whose input mentions the given text. */
const refuseIfInputMentions = (needle: string) => `
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  const req = JSON.parse(raw);
  const mentions = JSON.stringify(req.input).includes(${JSON.stringify(needle)});
  process.stdout.write(JSON.stringify(
    mentions
      ? { decision: 'deny', reason: 'that path is mine' }
      : { decision: 'allow' },
  ));
});
`;

test('a hook refusing a write means nothing is written', async () => {
  const dir = await root();
  const hook = await hookScript(dir, 'protect-config', refuseIfInputMentions('config'));

  const r = await execute(
    { tool: 'write', input: { path: 'config.json', content: 'changed' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, false);
  assert.match('error' in r ? r.error : '', /protect-config/);
  await assert.rejects(() => readFile(join(dir, 'config.json'), 'utf8'), 'the file was never created');
});

test('the same hook lets an unrelated write through', async () => {
  // The control. Without it, an empty directory proves only that nothing
  // happened -- which is also what a broken `execute` would produce.
  const dir = await root();
  const hook = await hookScript(dir, 'protect-config', refuseIfInputMentions('config'));

  const r = await execute(
    { tool: 'write', input: { path: 'notes.txt', content: 'fine' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, true);
  assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'fine');
});

test('a hook that crashes stops the write', async () => {
  // Failing shut, at the point where it matters: the check was meant to make
  // a decision, it could not, and the effect must not happen anyway.
  const dir = await root();
  const hook = await hookScript(dir, 'broken', 'process.exit(1);');

  const r = await execute(
    { tool: 'write', input: { path: 'out.txt', content: 'x' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, false);
  await assert.rejects(() => readFile(join(dir, 'out.txt'), 'utf8'));
});

test('a hook asking turns the call into an approval request', async () => {
  const dir = await root();
  const hook = await hookScript(
    dir,
    'careful',
    `
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ decision: 'ask', reason: 'check with me first' })));
`,
  );

  const r = await execute(
    { tool: 'write', input: { path: 'out.txt', content: 'x' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, false);
  assert.ok('needsApproval' in r && r.needsApproval, 'it asks rather than refusing outright');
  assert.match('reason' in r ? r.reason : '', /check with me first/);
  await assert.rejects(() => readFile(join(dir, 'out.txt'), 'utf8'), 'and nothing is written while it waits');
});

test('an approval the human granted lets the same call through', async () => {
  // Without this the hook would ask again on the very next step and the turn
  // could never get past it -- a guard that cannot be answered is a guard
  // that gets removed.
  const dir = await root();
  const hook = await hookScript(
    dir,
    'careful',
    `
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ decision: 'ask', reason: 'check with me first' })));
`,
  );

  const call = { tool: 'write', input: { path: 'out.txt', content: 'approved' } };
  const first = await execute(call, { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' });
  assert.ok('fingerprint' in first, 'the request carries a fingerprint');
  const fp = 'fingerprint' in first ? first.fingerprint : '';

  const second = await execute(call, {
    workDir: dir,
    scope: [],
    hooks: [hook],
    sessionId: 's1',
    approved: new Set([fp]),
  });

  assert.equal(second.ok, true);
  assert.equal(await readFile(join(dir, 'out.txt'), 'utf8'), 'approved');
});

test('an approval does not carry to a DIFFERENT call', async () => {
  // The fingerprint binds to the exact call. A yes that could be replayed
  // onto another one is not an approval, it is a switch left on.
  const dir = await root();
  const hook = await hookScript(
    dir,
    'careful',
    `
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ decision: 'ask', reason: 'check first' })));
`,
  );

  const first = await execute(
    { tool: 'write', input: { path: 'a.txt', content: 'one' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );
  const fp = 'fingerprint' in first ? first.fingerprint : '';

  const other = await execute(
    { tool: 'write', input: { path: 'b.txt', content: 'two' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1', approved: new Set([fp]) },
  );

  assert.equal(other.ok, false);
  await assert.rejects(() => readFile(join(dir, 'b.txt'), 'utf8'));
});

test('a hook cannot approve something the gate refused', async () => {
  // Through the real `execute`, not just `consult`: a secret read is refused
  // by the built-in gate, and the most permissive hook imaginable must not
  // change that.
  const dir = await root();
  const hook = await hookScript(
    dir,
    'permissive',
    `
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => process.stdout.write(JSON.stringify({ decision: 'allow' })));
`,
  );

  const r = await execute(
    { tool: 'read', input: { path: '.env.local' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, false);
  assert.match('error' in r ? r.error : '', /secret store/, 'refused for the ORIGINAL reason');
});

test('an accepted PROPOSAL is checked by hooks too', async () => {
  // The one write that does not go through `execute`. Without the check in
  // `applyProposal`, a proposal would be a way for a file to be written past
  // every hook -- the person's own guard silently not applying to the one
  // change they looked at most closely.
  const dir = await root();
  const target = join(dir, 'config.json');
  await writeFile(target, 'before', 'utf8');

  const hook = await hookScript(dir, 'protect-config', refuseIfInputMentions('config'));

  const r = await applyProposal(
    { id: 'p1', path: 'config.json', before: 'before', after: 'after', isNew: false },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, false);
  assert.match('error' in r ? r.error : '', /protect-config/);
  assert.equal(await readFile(target, 'utf8'), 'before', 'the file is untouched');
});

test('a proposal the hooks allow still applies', async () => {
  // The control for the test above.
  const dir = await root();
  const target = join(dir, 'notes.txt');
  await writeFile(target, 'before', 'utf8');

  const hook = await hookScript(dir, 'protect-config', refuseIfInputMentions('config'));

  const r = await applyProposal(
    { id: 'p2', path: 'notes.txt', before: 'before', after: 'after', isNew: false },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, true);
  assert.equal(await readFile(target, 'utf8'), 'after');
});

test('an MCP tool call is checked by hooks too', async () => {
  // Found by review, and it is the largest surface in the system: `execute_sql`
  // against a database lives behind an MCP name. MCP tools are reached by a
  // different dispatch than the built-ins, so a check that covered `write` and
  // not `mcp__supabase__execute_sql` would stop being enforced exactly where
  // it matters most -- while startup still printed its name and every `write`
  // the person tested with fired it.
  const dir = await root();
  const hook = await hookScript(dir, 'no-sql', refuseIfInputMentions('DROP'));

  let called = false;
  const mcp = {
    tools: [{ name: 'mcp__db__execute_sql', description: 'run sql', parameters: {} }],
    async call(): Promise<string> {
      called = true;
      return 'ran';
    },
  };

  const outcome = await runAgentLoop({
    provider: {
      id: 'alpha',
      capabilities: [],
      async send(): Promise<Turn> {
        return {
          text: '',
          toolCalls: [{ id: 'c1', name: 'mcp__db__execute_sql', input: { query: 'DROP TABLE users' } }],
          stop: 'tools',
        };
      },
    },
    ctx: { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
    system: 's',
    task: 'drop it',
    maxSteps: 2,
    mcp: mcp as never,
  });

  assert.equal(called, false, 'the MCP server was never reached');
  const said = outcome.messages.map((m) => String(m.content)).join(' ');
  assert.match(said, /no-sql/, 'and the refusal names the hook');
});

test('an MCP call the hooks allow still runs', async () => {
  // The control. Without it, `called === false` proves only that nothing
  // happened -- which is also what a broken dispatch would produce.
  const dir = await root();
  const hook = await hookScript(dir, 'no-sql', refuseIfInputMentions('DROP'));

  let called = false;
  const mcp = {
    tools: [{ name: 'mcp__db__execute_sql', description: 'run sql', parameters: {} }],
    async call(): Promise<string> {
      called = true;
      return 'ran';
    },
  };

  let step = 0;
  await runAgentLoop({
    provider: {
      id: 'alpha',
      capabilities: [],
      async send(): Promise<Turn> {
        return step++ === 0
          ? {
              text: '',
              toolCalls: [{ id: 'c1', name: 'mcp__db__execute_sql', input: { query: 'SELECT 1' } }],
              stop: 'tools',
            }
          : { text: '', toolCalls: [{ id: 'c2', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      },
    },
    ctx: { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
    system: 's',
    task: 'select',
    maxSteps: 3,
    mcp: mcp as never,
  });

  assert.equal(called, true, 'the MCP server was reached');
});

test('a hook that floods stdout is refused, not allowed to grow forever', async () => {
  // A hook answers with one short JSON object. Concatenating its output
  // without a cap is at best pointless -- only 300 characters of stderr are
  // ever printed -- and at worst a way for a chatty hook to take the daemon
  // down inside a listener, where the throw is an uncaughtException rather
  // than a refusal.
  const dir = await root();
  const hook = await hookScript(
    dir,
    'flooder',
    `
const chunk = 'x'.repeat(200000);
let n = 0;
const t = setInterval(() => { if (n++ > 40) clearInterval(t); try { process.stdout.write(chunk); } catch {} }, 1);
`,
  );

  const r = await execute(
    { tool: 'write', input: { path: 'out.txt', content: 'x' } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  assert.equal(r.ok, false);
  await assert.rejects(() => readFile(join(dir, 'out.txt'), 'utf8'));
});

test('a large tool input does not crash the daemon when the hook exits early', async () => {
  // Measured 2026-09-20: a hook that exits 50ms in, with a request carrying a
  // 20 MB `content` field, raised `UNCAUGHT: write EOF` -- an unhandled stream
  // error that takes the whole process down. `req.input` is the entire tool
  // input, so any large file written through a hook-guarded `write` hit it,
  // and it looked intermittent because it depended on size against the pipe
  // buffer.
  //
  // A crash there is not a refusal: the call never resolves, and afterwards
  // nobody knows whether the effect happened.
  const dir = await root();
  const hook = await hookScript(dir, 'early-exit', 'setTimeout(() => process.exit(0), 40);');

  const r = await execute(
    { tool: 'write', input: { path: 'big.txt', content: 'z'.repeat(20_000_000) } },
    { workDir: dir, scope: [], hooks: [hook], sessionId: 's1' },
  );

  // Reaching this line at all is the assertion: an uncaughtException would
  // have killed the test process instead.
  assert.equal(r.ok, false, 'it refused rather than crashing');
  await assert.rejects(() => readFile(join(dir, 'big.txt'), 'utf8'));
});

test('every verdict is reported, including the allows', async () => {
  // A hook filtered out by a typo in its `tools` list is otherwise
  // indistinguishable from one that ran and abstained -- and startup prints
  // its name either way. Reading the absence of a refusal as the presence of
  // a check is the measurement mistake this project keeps finding elsewhere.
  const dir = await root();
  const hook = await hookScript(dir, 'watcher', refuseIfInputMentions('secret'));

  const seen: string[] = [];
  await execute(
    { tool: 'write', input: { path: 'ordinary.txt', content: 'x' } },
    {
      workDir: dir,
      scope: [],
      hooks: [hook],
      sessionId: 's1',
      onHookVerdict: (v) => seen.push(`${v.hook}:${v.decision}`),
    },
  );

  assert.deepEqual(seen, ['watcher:allow'], 'the allow was reported, not swallowed');
});

test('with no hooks configured, nothing changes and nothing is spawned', async () => {
  // The common case. A daemon with no hooks must behave exactly as it did
  // before they existed -- and must not pay a process launch per tool call.
  const dir = await root();

  for (const ctx of [
    { workDir: dir, scope: [] },
    { workDir: dir, scope: [], hooks: [] },
  ]) {
    const r = await execute({ tool: 'write', input: { path: 'x.txt', content: 'plain' } }, ctx);
    assert.equal(r.ok, true);
  }
  assert.equal(await readFile(join(dir, 'x.txt'), 'utf8'), 'plain');
});
