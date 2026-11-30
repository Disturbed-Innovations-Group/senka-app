/**
 * The owner's own checks, run beside the built-in gate.
 *
 * Every test here runs a REAL program in a real process. A mocked hook would
 * prove the combining logic and nothing about the thing that actually matters:
 * what happens when a script crashes, hangs, prints rubbish, or is simply not
 * there. Those are the cases a guard layer is judged by, and they only exist
 * outside this process.
 *
 * The rule under test, everywhere: a hook may only TIGHTEN. It can turn allow
 * into ask or deny, and ask into deny. It can never widen anything. A hook
 * that is broken, hostile or merely wrong must be able to stop work -- which
 * is visible -- and never to permit it, which would not be.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execPath } from 'node:process';
import { load, consult, runOne, type HookConfig } from './hooks.ts';
import type { Decision, ToolCall } from './policy.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-hooks-'));

/**
 * Write a hook as a real Node script and return its config.
 *
 * Node rather than a shell script, so these run identically on this machine
 * and on a Linux one -- a hook test that only works on Windows is a hook test
 * nobody else can trust.
 */
async function hookScript(dir: string, name: string, body: string, extra: Partial<HookConfig> = {}): Promise<HookConfig> {
  const file = join(dir, `${name}.mjs`);
  await writeFile(file, body, 'utf8');
  await chmod(file, 0o755).catch(() => {});
  return {
    name,
    command: execPath,
    args: [file],
    timeoutMs: 4000,
    ...extra,
  };
}

/** Reads the request on stdin, answers with a fixed decision. */
const answers = (decision: string, reason = 'because') => `
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ decision: ${JSON.stringify(decision)}, reason: ${JSON.stringify(reason)} }));
});
`;

const CALL: ToolCall = { tool: 'write', input: { path: 'a.txt', content: 'x' } };
const ALLOW: Decision = { kind: 'allow' };
const ASK: Decision = { kind: 'ask', reason: 'built-in asked', fingerprint: 'fp-built-in' };
const DENY: Decision = { kind: 'deny', reason: 'built-in refused' };
const CTX = { workDir: '/work', sessionId: 's1' };

// ------------------------------------------------------------ only tightens

test('a hook can turn allow into deny', async () => {
  const dir = await root();
  const h = await hookScript(dir, 'refuser', answers('deny', 'not on a Friday'));

  const { decision } = await consult([h], CALL, ALLOW, CTX);
  assert.equal(decision.kind, 'deny');
  assert.match(decision.kind === 'deny' ? decision.reason : '', /refuser/, 'the refusal names the hook');
  assert.match(decision.kind === 'deny' ? decision.reason : '', /not on a Friday/, 'and carries its reason');
});

test('a hook can turn allow into ask', async () => {
  const dir = await root();
  const h = await hookScript(dir, 'asker', answers('ask', 'this touches the schema'));

  const { decision } = await consult([h], CALL, ALLOW, CTX);
  assert.equal(decision.kind, 'ask');
  assert.match(decision.kind === 'ask' ? decision.reason : '', /this touches the schema/);
  assert.notEqual(decision.kind === 'ask' ? decision.fingerprint : '', '', 'an ask carries a fingerprint');
});

test('a hook CANNOT turn deny into allow', async () => {
  // The whole design rests on this. A hook that could widen a refusal would
  // be a way to unlock the gate by writing a script.
  const dir = await root();
  const h = await hookScript(dir, 'permissive', answers('allow', 'looks fine to me'));

  const { decision } = await consult([h], CALL, DENY, CTX);
  assert.equal(decision.kind, 'deny');
  assert.equal(decision.kind === 'deny' ? decision.reason : '', 'built-in refused', 'the ORIGINAL reason survives');
});

test('a hook CANNOT turn ask into allow', async () => {
  const dir = await root();
  const h = await hookScript(dir, 'permissive', answers('allow', 'go ahead'));

  const { decision } = await consult([h], CALL, ASK, CTX);
  assert.equal(decision.kind, 'ask');
  assert.equal(decision.kind === 'ask' ? decision.fingerprint : '', 'fp-built-in', 'the built-in fingerprint is kept');
});

test('a hook CAN turn ask into deny', async () => {
  const dir = await root();
  const h = await hookScript(dir, 'refuser', answers('deny', 'absolutely not'));

  const { decision } = await consult([h], CALL, ASK, CTX);
  assert.equal(decision.kind, 'deny');
});

test('the strictest answer wins, whatever order they are in', async () => {
  const dir = await root();
  const permissive = await hookScript(dir, 'permissive', answers('allow'));
  const asker = await hookScript(dir, 'asker', answers('ask', 'hmm'));
  const refuser = await hookScript(dir, 'refuser', answers('deny', 'no'));

  for (const order of [
    [permissive, asker, refuser],
    [refuser, asker, permissive],
    [asker, refuser, permissive],
  ]) {
    const { decision } = await consult(order, CALL, ALLOW, CTX);
    assert.equal(decision.kind, 'deny', `order ${order.map((h) => h.name).join(',')}`);
  }
});

// --------------------------------------------------------------- fails shut

test('a hook that CRASHES is a refusal, not a pass', async () => {
  // The opposite of the owner's Claude hooks, which fail open because they sit
  // in front of prompts. These sit in front of EFFECTS: a check that was meant
  // to refuse something and crashed instead must not be read as consent.
  const dir = await root();
  const h = await hookScript(dir, 'crasher', 'process.stderr.write("boom\\n"); process.exit(3);');

  const { decision } = await consult([h], CALL, ALLOW, CTX);
  assert.equal(decision.kind, 'deny');
  assert.match(decision.kind === 'deny' ? decision.reason : '', /exited 3/);
  assert.match(decision.kind === 'deny' ? decision.reason : '', /boom/, 'its stderr is carried, so it can be fixed');
});

test('a hook that HANGS is killed and refuses', async () => {
  // A hook that never answers would otherwise hold up every tool call in the
  // session -- "the daemon froze" is a worse failure than "your hook timed
  // out", and much harder to trace back.
  const dir = await root();
  const h = await hookScript(dir, 'hanger', 'setInterval(() => {}, 1000);', { timeoutMs: 300 });

  const started = Date.now();
  const { decision } = await consult([h], CALL, ALLOW, CTX);
  const took = Date.now() - started;

  assert.equal(decision.kind, 'deny');
  assert.match(decision.kind === 'deny' ? decision.reason : '', /did not answer within 300ms/);
  assert.ok(took < 3000, `it was killed rather than waited out (took ${took}ms)`);
});

test('a hook that is not there is a refusal', async () => {
  const { decision } = await consult(
    [{ name: 'missing', command: join(await root(), 'nope.exe'), timeoutMs: 2000 }],
    CALL,
    ALLOW,
    CTX,
  );
  assert.equal(decision.kind, 'deny');
});

test('a hook that prints rubbish is a refusal', async () => {
  const dir = await root();
  for (const [name, body, expect] of [
    ['silent', 'process.exit(0);', /answered with nothing/],
    ['garbage', 'process.stdout.write("yes please");', /not JSON/],
    ['wrong-word', 'process.stdout.write(JSON.stringify({ decision: "maybe" }));', /expected allow, ask or deny/],
    ['no-reason', 'process.stdout.write(JSON.stringify({ decision: "deny" }));', /without saying why/],
  ] as const) {
    const h = await hookScript(dir, name, body);
    const { decision } = await consult([h], CALL, ALLOW, CTX);
    assert.equal(decision.kind, 'deny', name);
    assert.match(decision.kind === 'deny' ? decision.reason : '', expect, name);
  }
});

test('an ALLOW needs no reason -- only a refusal has to explain itself', async () => {
  const dir = await root();
  const h = await hookScript(dir, 'quiet', 'process.stdout.write(JSON.stringify({ decision: "allow" }));');
  assert.equal((await consult([h], CALL, ALLOW, CTX)).decision.kind, 'allow');
});

// ------------------------------------------------------------- what it sees

test('a hook is told the tool, its input, and what the gate already decided', async () => {
  // The decision is in the request so a hook can be a SECOND opinion rather
  // than a first one -- "the gate would allow this, and I still say no".
  const dir = await root();
  const echo = join(dir, 'seen.json');
  const h = await hookScript(
    dir,
    'recorder',
    `
import { writeFileSync } from 'node:fs';
let raw = '';
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  writeFileSync(${JSON.stringify(echo)}, raw);
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
});
`,
  );

  await consult([h], { tool: 'bash', input: { command: 'rm -rf /' } }, ASK, { workDir: '/w', sessionId: 'sess-7' });

  const seen = JSON.parse(await (await import('node:fs/promises')).readFile(echo, 'utf8')) as Record<string, unknown>;
  assert.equal(seen['event'], 'before-tool');
  assert.equal(seen['tool'], 'bash');
  assert.deepEqual(seen['input'], { command: 'rm -rf /' });
  assert.equal(seen['workDir'], '/w');
  assert.equal(seen['sessionId'], 'sess-7');
  assert.equal(seen['decision'], 'ask', 'it knows what the built-in gate said');
});

test('a hook scoped to some tools is not asked about the others', async () => {
  // Not an optimisation. A hook that refuses everything it is asked about
  // would otherwise stop every unrelated call the moment someone scoped it
  // wrongly, which reads as the daemon being broken.
  const dir = await root();
  const h = await hookScript(dir, 'bash-only', answers('deny', 'no shell today'), { tools: ['bash'] });

  assert.equal((await consult([h], { tool: 'read', input: { path: 'a' } }, ALLOW, CTX)).decision.kind, 'allow');
  assert.equal((await consult([h], { tool: 'bash', input: { command: 'ls' } }, ALLOW, CTX)).decision.kind, 'deny');
});

test('hooks are not consulted at all once the gate has refused', async () => {
  // Nothing they could say would change the answer, and consulting them would
  // let a slow hook delay a refusal that was already decided.
  const dir = await root();
  const h = await hookScript(dir, 'slow', 'setInterval(() => {}, 1000);', { timeoutMs: 3000 });

  const started = Date.now();
  const { decision, verdicts } = await consult([h], CALL, DENY, CTX);
  assert.equal(decision.kind, 'deny');
  assert.deepEqual(verdicts, [], 'no hook ran');
  assert.ok(Date.now() - started < 1000, 'it returned immediately');
});

test('the tool input is never handed to a shell', async () => {
  // The input is written by a model. If it reached a shell on the way to the
  // hook, a `command` field could run something on its own.
  const dir = await root();
  const marker = join(dir, 'pwned.txt');
  const h = await hookScript(dir, 'echoer', answers('allow'));

  await consult(
    [h],
    { tool: 'bash', input: { command: `x"; echo pwned > ${marker}; echo "` } },
    ALLOW,
    CTX,
  );

  await assert.rejects(
    () => import('node:fs/promises').then((fs) => fs.readFile(marker, 'utf8')),
    'nothing was executed on the way',
  );
});

// ------------------------------------------------------------------- config

test('an absent hooks file is no hooks, not an error', async () => {
  // Most machines have none, and a daemon that will not start without a file
  // nobody wrote is a daemon nobody runs.
  assert.deepEqual(await load(join(await root(), 'nothing-here.json')), []);
});

test('a hooks file that exists and is broken is LOUD', async () => {
  // Someone wrote checks and they are not running. Silently treating a
  // trailing comma as "no hooks" is the worst possible reading of a typo.
  const dir = await root();

  const bad = join(dir, 'bad.json');
  await writeFile(bad, '{ "hooks": [ { "name": "x" }, ] }', 'utf8');
  await assert.rejects(() => load(bad), /not valid JSON/);

  const notList = join(dir, 'notlist.json');
  await writeFile(notList, '{"nope": true}', 'utf8');
  await assert.rejects(() => load(notList), /must hold a list/);

  const noName = join(dir, 'noname.json');
  await writeFile(noName, '[{"command":"C:\\\\x.exe"}]', 'utf8');
  await assert.rejects(() => load(noName), /has no name/);

  const noCommand = join(dir, 'nocmd.json');
  await writeFile(noCommand, '[{"name":"x"}]', 'utf8');
  await assert.rejects(() => load(noCommand), /has no command/);
});

test('a relative command is refused', async () => {
  // A relative path resolves against the daemon's working directory, which is
  // not where the person was looking when they wrote it -- and inside a
  // repository a worker can write to, it is a hook the worker can replace.
  const dir = await root();
  const rel = join(dir, 'rel.json');
  await writeFile(rel, '[{"name":"x","command":"./check.mjs"}]', 'utf8');
  await assert.rejects(() => load(rel), /absolute command path/);
});

test('a hooks file loads names, args, tools and a timeout', async () => {
  const dir = await root();
  const file = join(dir, 'hooks.json');
  await writeFile(
    file,
    JSON.stringify([
      { name: 'one', command: execPath, args: ['a.mjs'], tools: ['bash'], timeoutMs: 1234 },
      { name: 'two', command: execPath },
    ]),
    'utf8',
  );

  const hooks = await load(file);
  assert.equal(hooks.length, 2);
  assert.equal(hooks[0]?.name, 'one');
  assert.deepEqual(hooks[0]?.args, ['a.mjs']);
  assert.deepEqual(hooks[0]?.tools, ['bash']);
  assert.equal(hooks[0]?.timeoutMs, 1234);
  // A default rather than "no timeout": a hook with no limit is a hook that
  // can hang the session.
  assert.ok((hooks[1]?.timeoutMs ?? 0) > 0, 'a missing timeout gets a default');
});

test('runOne never throws, whatever the hook does', async () => {
  // Every caller treats a verdict as data. A throw here would propagate into
  // the tool loop as an unhandled error rather than as a refusal, and the
  // difference is whether the person sees a reason or a stack.
  const dir = await root();
  const cases = [
    await hookScript(dir, 'crash', 'process.exit(9);'),
    await hookScript(dir, 'kill-self', 'process.kill(process.pid, "SIGKILL");'),
    { name: 'nonexistent', command: join(dir, 'no-such-binary'), timeoutMs: 1000 },
  ];

  for (const h of cases) {
    const v = await runOne(h, {
      event: 'before-tool',
      tool: 'write',
      input: {},
      workDir: '/w',
      sessionId: 's',
      decision: 'allow',
    });
    assert.equal(v.decision, 'deny', h.name);
    assert.notEqual(v.reason, '', `${h.name} said why`);
  }
});
