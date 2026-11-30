/**
 * Named agents: a sub-task handed to a worker chosen for the JOB.
 *
 * The invariant worth guarding is that an agent is a job DESCRIPTION, never a
 * permission. Its tool list can only narrow what a delegate already gets, and
 * its instructions come after the delegate rules rather than before them --
 * otherwise a markdown file would be a way to grant a sub-task a shell, or to
 * talk its way out of the rules every sub-task is bound by.
 *
 * The loader runs against files written HERE rather than against the ones on
 * this machine, because the failures worth testing are the malformed ones, and
 * a real directory of working agents cannot produce them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load, find, catalogue, narrowTools, DELEGATE_TOOLS, DELEGATE_WRITE_TOOLS } from './agents.ts';

const root = () => mkdtemp(join(tmpdir(), 'senka-agents-'));

const agentFile = (front: Record<string, string>, body: string): string =>
  `---\n${Object.entries(front).map(([k, v]) => `${k}: ${v}`).join('\n')}\n---\n\n${body}\n`;

test('an agent loads its name, description, instructions, model and tools', async () => {
  const dir = await root();
  await writeFile(
    join(dir, 'reviewer.md'),
    agentFile(
      {
        name: 'reviewer',
        description: 'Reads a diff and names what would fail.',
        model: 'anthropic',
        tools: 'Read, Grep, Glob',
      },
      '# Reviewer\n\nRead the diff. Name what breaks.',
    ),
    'utf8',
  );

  const { agents, skipped } = await load(dir);
  assert.deepEqual(skipped, []);
  assert.equal(agents.length, 1);

  const a = agents[0]!;
  assert.equal(a.name, 'reviewer');
  assert.match(a.description, /names what would fail/);
  assert.match(a.instructions, /Name what breaks/);
  assert.ok(!a.instructions.includes('description:'), 'the frontmatter is not in the instructions');
  assert.equal(a.model, 'anthropic');
  assert.deepEqual([...(a.tools ?? [])].sort(), ['done', 'glob', 'grep', 'read']);
});

test('an absent directory is no agents, not an error', async () => {
  // Most machines have none. A daemon that refuses to start without a
  // directory nobody made is a daemon nobody runs.
  assert.deepEqual(await load(join(await root(), 'nothing-here')), { agents: [], skipped: [] });
});

test('a broken agent is SKIPPED BY NAME, and the good ones still load', async () => {
  // Unlike a hook, a broken agent cannot let anything through -- the worst
  // case is a sub-task nobody can hand out. So one typo must not cost all of
  // them, and the one that failed has to be findable: an agent that silently
  // does not exist is one the person keeps asking for, and the model answers
  // that there is no such agent, which reads as the model being wrong.
  const dir = await root();
  await writeFile(join(dir, 'good.md'), agentFile({ name: 'good', description: 'Works.' }, 'Do the thing.'), 'utf8');
  await writeFile(join(dir, 'no-desc.md'), agentFile({ name: 'no-desc' }, 'Body but no description.'), 'utf8');
  await writeFile(join(dir, 'no-body.md'), agentFile({ name: 'no-body', description: 'Has one.' }, ''), 'utf8');

  const { agents, skipped } = await load(dir);
  assert.deepEqual(agents.map((a) => a.name), ['good']);
  assert.equal(skipped.length, 2);
  assert.ok(skipped.some((s) => s.path.includes('no-desc') && /description/.test(s.why)));
  assert.ok(skipped.some((s) => s.path.includes('no-body') && /instructions/.test(s.why)));
});

test('two agents with the same name: the second is skipped, not silently preferred', async () => {
  const dir = await root();
  await writeFile(join(dir, 'a.md'), agentFile({ name: 'twin', description: 'First.' }, 'One.'), 'utf8');
  await writeFile(join(dir, 'b.md'), agentFile({ name: 'twin', description: 'Second.' }, 'Two.'), 'utf8');

  const { agents, skipped } = await load(dir);
  assert.equal(agents.length, 1);
  assert.match(agents[0]!.description, /First/);
  assert.ok(skipped.some((s) => /second agent named "twin"/.test(s.why)));
});

test('a directory holding AGENT.md counts, and a plain folder does not complain', async () => {
  const dir = await root();
  await mkdir(join(dir, 'nested'));
  await writeFile(join(dir, 'nested', 'AGENT.md'), agentFile({ name: 'nested', description: 'In a folder.' }, 'Go.'), 'utf8');
  await mkdir(join(dir, 'not-an-agent'));

  const { agents, skipped } = await load(dir);
  assert.deepEqual(agents.map((a) => a.name), ['nested']);
  assert.deepEqual(skipped, [], 'a folder that is not an agent is not a complaint');
});

test('the filename names the agent when the frontmatter does not', async () => {
  const dir = await root();
  await writeFile(join(dir, 'from-filename.md'), agentFile({ description: 'No name line.' }, 'Body.'), 'utf8');

  const { agents } = await load(dir);
  assert.equal(agents[0]?.name, 'from-filename');
});

// ------------------------------------------------------------- tool ceiling

test('a tool list can only NARROW what a delegate already has', async () => {
  // The whole safety argument. A file asking for `bash` would otherwise be a
  // way to hand a sub-task a shell by writing markdown -- the mistake
  // `allowWrite` was found to have made in delegate.ts, where one sentence of
  // intent quietly granted far more than it said.
  for (const line of ['bash', 'bash, read', 'Bash Execute submit_merge delegate', 'shell, exec']) {
    const got = narrowTools(line);
    assert.ok(!got.has('bash'), `"${line}" did not yield bash`);
    assert.ok(!got.has('submit_merge'), `"${line}" did not yield submit_merge`);
    assert.ok(!got.has('delegate'), `"${line}" did not yield delegate`);
    for (const t of got) {
      assert.ok(DELEGATE_WRITE_TOOLS.has(t), `${t} is within the delegate set`);
    }
  }
});

test('a list naming only unknown tools falls back to reading, not to nothing', async () => {
  // The owner's existing files name another tool's vocabulary. A list that
  // narrows to nothing would be an agent that cannot even call `done`, so it
  // runs to its step limit and reports as exhausted -- which reads as a broken
  // agent rather than as a vocabulary mismatch.
  assert.deepEqual(narrowTools('Task, NotebookEdit, SlashCommand'), DELEGATE_TOOLS);
  assert.deepEqual(narrowTools(''), DELEGATE_TOOLS);
});

test('`*` means the delegate set, never more', async () => {
  const all = narrowTools('*');
  assert.deepEqual(all, DELEGATE_WRITE_TOOLS);
  assert.ok(!all.has('bash'));
  assert.ok(!all.has('submit_merge'));
});

test('another tool vocabulary is mapped where the meaning is unambiguous', async () => {
  // The owner's agents say `Read`, `Grep`, `WebFetch`. Refusing those would
  // mean none of the agents they already have would load.
  const got = narrowTools('Read, WebFetch, Ls');
  assert.ok(got.has('read'));
  assert.ok(got.has('fetch'));
  assert.ok(got.has('list'));
});

test('`done` is always included when a list was given', async () => {
  // It is how a turn ends. An agent without it runs to its step limit.
  assert.ok(narrowTools('Read').has('done'));
  assert.ok(narrowTools('Grep, Glob').has('done'));
});

// --------------------------------------------------------------- choosing

test('an agent is found by exact name, case, or a unique prefix', async () => {
  const agents = [
    { name: 'silent-failure-hunter', description: 'd', instructions: 'i', path: 'p' },
    { name: 'code-reviewer', description: 'd', instructions: 'i', path: 'p' },
  ];

  assert.equal(find(agents, 'code-reviewer')?.name, 'code-reviewer');
  assert.equal(find(agents, 'Code-Reviewer')?.name, 'code-reviewer');
  assert.equal(find(agents, 'silent')?.name, 'silent-failure-hunter');
});

test('an ambiguous or unknown name finds NOTHING rather than guessing', async () => {
  // A model asking for "reviewer" and silently getting "code-simplifier"
  // produces work nobody asked for, and the substitution is invisible in the
  // report that comes back.
  const agents = [
    { name: 'code-reviewer', description: 'd', instructions: 'i', path: 'p' },
    { name: 'code-simplifier', description: 'd', instructions: 'i', path: 'p' },
  ];

  assert.equal(find(agents, 'code-'), null, 'a prefix matching two is not a match');
  assert.equal(find(agents, 'reviewer'), null, 'a suffix is not a prefix');
  assert.equal(find(agents, 'nonexistent'), null);
  assert.equal(find(agents, ''), null);
});

test('the catalogue carries names and descriptions, never the instructions', async () => {
  // Instructions run to thousands of words. Sending all of them on every call
  // to advertise agents that will not be used is the waste the tool-list
  // filtering already measured at ~24,000 tokens a call.
  const long = 'x'.repeat(5000);
  const text = catalogue([{ name: 'a', description: 'Short line.', instructions: long, path: 'p' }]);

  assert.match(text, /a -- Short line\./);
  assert.ok(!text.includes(long), 'the instructions are not in the catalogue');
  assert.equal(catalogue([]), '', 'no agents is no catalogue at all');
});
