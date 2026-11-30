/**
 * Auto-approval, and the line it must never cross.
 *
 * The owner asked for this on 2026-09-19: "ne moram 50 puta da kliknem na svako
 * odobrenje nešto što ne čitam". Measured before building it -- every prompt
 * they were answering was destruction, and nearly all of it was the recoverable
 * kind, approved every single time. A prompt that is always answered the same
 * way is not a safeguard; it trains a reflex, and the reflex then swallows the
 * rare prompt that matters.
 *
 * So recoverable destruction stops asking. Irreversible destruction does not,
 * and that is the whole point of these tests: the flag must be provably unable
 * to reach it. The owner's own rule, written after losing 41 assets:
 *
 *   "Loš deploy se popravlja sledećim deployom. Obrisan podatak — ničim."
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, type PolicyContext } from './policy.ts';

const WORK = process.cwd();
const auto: PolicyContext = { workDir: WORK, scope: [], autoApprove: true };
const manual: PolicyContext = { workDir: WORK, scope: [] };

const bash = (command: string) => ({ tool: 'bash', input: { command } });

/** Recoverable: git still holds the content, or the reflog does. */
const RECOVERABLE = [
  'git reset --hard HEAD~1',
  'git clean -fd',
  'git checkout .',
  'git restore .',
  'git stash',
];

/** Files: the owner's own to delete since 2026-11-23 -- no question, flag or not. */
const FILE_DELETES = ['rm -rf build', 'Remove-Item -Recurse -Force dist'];

/** Irreversible: nothing brings this back. */
const IRREVERSIBLE = [
  'psql -c "DROP TABLE assets"',
  'psql -c "DELETE FROM generation_jobs WHERE id = 1"',
  'psql -c "TRUNCATE credit_ledger"',
];

test('without the flag, a database delete asks; git and file deletes run (2026-11-23)', async () => {
  for (const cmd of [...RECOVERABLE, ...FILE_DELETES]) assert.equal(decide(bash(cmd), manual).kind, 'allow', cmd);
  for (const cmd of IRREVERSIBLE) assert.equal(decide(bash(cmd), manual).kind, 'ask', cmd);
});

test('with the flag, recoverable destruction runs without asking', async () => {
  for (const cmd of RECOVERABLE) {
    assert.equal(decide(bash(cmd), auto).kind, 'allow', cmd);
  }
});

test('with the flag, irreversible destruction STILL asks', async () => {
  // The line. If this ever goes green as 'allow', the flag has quietly become
  // the thing the owner's 2026-09-06 rule exists to prevent.
  for (const cmd of IRREVERSIBLE) {
    const d = decide(bash(cmd), auto);
    assert.equal(d.kind, 'ask', cmd);
  }
});

test('a command that is BOTH is judged by its worst part', async () => {
  // One string, two verdicts available. The irreversible half must win, or a
  // recoverable prefix becomes a way to smuggle a delete past the gate.
  const d = decide(bash('git reset --hard && psql -c "DELETE FROM assets"'), auto);
  assert.equal(d.kind, 'ask');
  assert.match(d.kind === 'ask' ? d.reason : '', /DELETE FROM/);
});

test('the flag never widens a DENY', async () => {
  // Deny is not askable and not approvable. Auto-approval operates only on the
  // ask class; these must be refused exactly as before.
  for (const cmd of [
    'git add -A',
    'git commit -am "x"',
    'git push --force origin main',
    'cat .env.local',
  ]) {
    assert.equal(decide(bash(cmd), auto).kind, 'deny', cmd);
  }
});

test('a deny hiding behind auto-approved destruction is still caught', async () => {
  // Measured concern while wiring this: if the ask ran first, an auto-approved
  // reset would return 'allow' before the staging rule was ever reached.
  const d = decide(bash('git reset --hard && git add -A'), auto);
  assert.equal(d.kind, 'deny', 'the broad staging is still refused');
});

test('the flag does not touch the scope or secret boundaries', async () => {
  const scoped: PolicyContext = { workDir: WORK, scope: ['src'], autoApprove: true };
  assert.equal(decide({ tool: 'write', input: { path: 'docs/x.md' } }, scoped).kind, 'deny');
  assert.equal(decide({ tool: 'read', input: { path: '.env.local' } }, scoped).kind, 'deny');
});

test('MCP tools follow the same split, not a looser one', async () => {
  // An MCP server offering execute_sql is the same destructive power in someone
  // else's process. It must not become the easy path around this.
  const sql = (q: string) => ({ tool: 'mcp__db__execute_sql', input: { query: q } });

  assert.equal(decide(sql('DELETE FROM assets WHERE id = 1'), auto).kind, 'ask', 'still asks');
  assert.equal(decide(sql('DROP TABLE x'), auto).kind, 'ask');
  assert.equal(decide(sql('SELECT * FROM assets'), auto).kind, 'allow', 'ordinary work is not obstructed');
});

test('a granted approval still works alongside the flag', async () => {
  // The fingerprint path is unchanged: an explicit yes to an irreversible call
  // lets that exact call through, and a different target asks again.
  const call = bash('psql -c "DROP TABLE assets"');
  const asked = decide(call, auto);
  assert.equal(asked.kind, 'ask');

  const fp = asked.kind === 'ask' ? asked.fingerprint : '';
  const approved: PolicyContext = { ...auto, approved: new Set([fp]) };

  assert.equal(decide(call, approved).kind, 'allow', 'this exact call is approved');
  assert.equal(decide(bash('psql -c "DROP TABLE users"'), approved).kind, 'ask', 'a different target asks again');
});

test('a session defaults to auto-approve, and can turn it off', async () => {
  // End to end through the real store, because the default lives in the route
  // and the replay, not in the policy module these other cases exercise.
  const { Store } = await import('./state.ts');
  const { mkdtemp } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-auto-')));

  const on = await store.create('a', WORK, [], false, true);
  const off = await store.create('b', WORK, [], false, false);

  assert.equal((await store.load(on))?.autoApprove, true);
  assert.equal((await store.load(off))?.autoApprove, false);
});

test('a session recorded before this field existed does not gain it', async () => {
  // Replay must not hand auto-approval to an old session by accident.
  const { Store } = await import('./state.ts');
  const { mkdtemp, writeFile, mkdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const root = await mkdtemp(join(tmpdir(), 'senka-old-'));
  await mkdir(join(root, 'sessions'), { recursive: true });
  await writeFile(
    join(root, 'sessions', 'old.jsonl'),
    JSON.stringify({ t: 'session', at: '2026-09-18T00:00:00Z', id: 'old', title: 'x', workDir: WORK, scope: [] }) + '\n',
    'utf8',
  );

  assert.equal((await new Store(root).load('old'))?.autoApprove, false, 'absent means off');
});

test('ordinary work is untouched by either setting', async () => {
  for (const ctx of [auto, manual]) {
    assert.equal(decide(bash('npm test'), ctx).kind, 'allow');
    assert.equal(decide(bash('git commit -m "x" src/a.ts'), ctx).kind, 'allow');
    assert.equal(decide({ tool: 'write', input: { path: 'src/a.ts', content: 'x' } }, ctx).kind, 'allow');
  }
});
