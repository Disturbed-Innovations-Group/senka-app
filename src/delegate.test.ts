/**
 * A worker handing one sub-task to another worker.
 *
 * The value is context: forty files are read somewhere else, and four sentences
 * come back. The danger is the same mechanism unbounded -- a model that enjoys
 * delegating builds a tree that bills exponentially and finishes never. Most of
 * these cases are about the bound, not the feature.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { delegate } from './delegate.ts';
import { runAgentLoop } from './agent-loop.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

const ctx = (workDir: string) => ({ workDir, scope: [] });

/** Records the tool list it was offered, then finishes. */
function watcher(seen: { tools: readonly ToolDefinition[] }): Provider {
  return {
    id: 'watcher',
    capabilities: ['shell', 'write'],
    async send(_m, tools): Promise<Turn> {
      seen.tools = tools;
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'looked' } }], stop: 'tools' };
    },
  };
}

test('a read delegate distinguishes model rejection before its first answer', async () => {
  const provider: Provider = {
    id: 'rejected-model',
    capabilities: ['shell', 'write'],
    async send() {
      throw new ProviderFailure({ kind: 'fatal', message: 'invalid model selection' }, 'invalid model selection');
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'senka-model-refused-'));
  const result = await delegate({ provider, ctx: ctx(dir), system: 's', task: 'look at something' });
  assert.equal(result.ok, false);
  assert.equal(result.startupModelRefused, true);
});

test('a delegate is offered only read-only tools', async () => {
  // It answers a question. Writing, merging and shell belong to the caller,
  // who is the one who will claim the work is done.
  const seen = { tools: [] as readonly ToolDefinition[] };
  const dir = await mkdtemp(join(tmpdir(), 'senka-del-'));

  await delegate({ provider: watcher(seen), ctx: ctx(dir), system: 's', task: 'look at something' });

  const names = seen.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['done', 'fetch', 'glob', 'grep', 'list', 'read', 'read_many', 'view_media']);
  for (const forbidden of ['write', 'edit', 'bash', 'submit_merge', 'delegate']) {
    assert.ok(!names.includes(forbidden), `${forbidden} must not be offered`);
  }
});

test('allowWrite grants writing files, and NOT a shell', async () => {
  // The flag exists for one internal task: summarising a finished turn into a
  // memory file. Its first version granted every tool except `delegate` and
  // `submit_merge`, which included `bash` -- arbitrary command execution, in a
  // sub-agent nobody is watching, behind a flag whose comment said "write".
  const seen = { tools: [] as readonly ToolDefinition[] };
  const dir = await mkdtemp(join(tmpdir(), 'senka-delw-'));

  await delegate({
    provider: watcher(seen),
    ctx: ctx(dir),
    system: 's',
    task: 'write a note',
    allowWrite: true,
  });

  const names = seen.tools.map((t) => t.name).sort();
  assert.ok(names.includes('write'), 'it can write the file it exists to write');
  for (const forbidden of ['bash', 'edit', 'submit_merge', 'delegate']) {
    assert.ok(!names.includes(forbidden), `${forbidden} must still be withheld`);
  }
});

test('allowEdit (the merge fixer) also grants edit and is told to change files -- still no shell', async () => {
  // Measured 2026-11-18 (jobs 0c24d2b7, 56cf3b95): the merge queue's fixer had
  // only `write`, which must re-emit a whole file, while the red code sat in
  // daemon.ts (10,895 lines) and agent-loop.ts (3,468). Both rounds changed
  // nothing and the job ended "the model did not change any file".
  const seen = { tools: [] as readonly ToolDefinition[], system: '' };
  const provider: Provider = {
    id: 'watcher',
    capabilities: ['shell', 'write'],
    async send(_m, tools, system): Promise<Turn> {
      seen.tools = tools;
      seen.system = system ?? '';
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'fixed' } }], stop: 'tools' };
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'senka-dele-'));

  await delegate({ provider, ctx: ctx(dir), system: 's', task: 'make the checks pass', allowEdit: true });

  const names = seen.tools.map((t) => t.name);
  assert.ok(names.includes('edit'), 'a fix to a big file needs edit');
  assert.ok(names.includes('write'));
  for (const forbidden of ['bash', 'submit_merge', 'delegate']) {
    assert.ok(!names.includes(forbidden), `${forbidden} must still be withheld`);
  }
  assert.doesNotMatch(seen.system, /answering ONE focused question/, 'a fixer is not told it only answers a question');
  assert.match(seen.system, /change/i);
});

test('the merge resolver hands its model edit, not write alone', async () => {
  const src = await (await import('node:fs/promises')).readFile(join(import.meta.dirname, 'daemon.ts'), 'utf8');
  const block = src.slice(src.indexOf('edit: async (dir, task, signal, avoid) => {'));
  assert.match(block.slice(0, 1500), /allowEdit: true/);
});

test('the write list is an ALLOW-list, so a new tool is not inherited', async () => {
  // A deny-list ("everything except these two") hands every tool added later
  // to a delegate by default and in silence. Named permissions mean a new
  // capability has to be argued for.
  const src = await (await import('node:fs/promises')).readFile(
    join(import.meta.dirname, 'delegate.ts'),
    'utf8',
  );
  assert.match(src, /const READ_AND_WRITE = new Set\(\[\.\.\.READ_ONLY, 'write'\]\)/);
  assert.ok(
    !/t\.name !== 'delegate' && t\.name !== 'submit_merge'/.test(src),
    'the deny-list form is gone',
  );
});

test('a delegate CANNOT delegate', async () => {
  // Enforced by the tool list, not by a sentence in a prompt: the sub-loop is
  // run without a delegateTo callback, so the tool does not exist for it.
  const seen = { tools: [] as readonly ToolDefinition[] };
  const dir = await mkdtemp(join(tmpdir(), 'senka-del2-'));

  await delegate({ provider: watcher(seen), ctx: ctx(dir), system: 's', task: 'x' });
  assert.ok(!seen.tools.some((t) => t.name === 'delegate'));
});

test('the caller IS offered delegate, but only when it can run one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-del3-'));
  const withIt = { tools: [] as readonly ToolDefinition[] };
  const withoutIt = { tools: [] as readonly ToolDefinition[] };

  await runAgentLoop({
    provider: watcher(withIt),
    ctx: ctx(dir),
    system: 's',
    task: 't',
    delegateTo: async () => ({ report: 'ok' }),
  });
  await runAgentLoop({ provider: watcher(withoutIt), ctx: ctx(dir), system: 's', task: 't' });

  assert.ok(withIt.tools.some((t) => t.name === 'delegate'), 'offered when runnable');
  assert.ok(!withoutIt.tools.some((t) => t.name === 'delegate'), 'absent when not');
});

test('only the REPORT comes back, not what the delegate read', async () => {
  // The entire point. If the sub-task's reading arrived in the caller's
  // context, delegating would cost more than doing it directly.
  const dir = await mkdtemp(join(tmpdir(), 'senka-del4-'));
  await writeFile(join(dir, 'big.ts'), 'SECRET_BULK_CONTENT '.repeat(500), 'utf8');

  let callerSaw = '';
  const caller: Provider = {
    id: 'caller',
    capabilities: [],
    async send(messages): Promise<Turn> {
      callerSaw = messages.map((m) => m.content).join('\n');
      if (messages.some((m) => m.role === 'tool')) {
        return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'finished' } }], stop: 'tools' };
      }
      return {
        text: '',
        toolCalls: [{ id: 'g', name: 'delegate', input: { task: 'read big.ts and count the words' } }],
        stop: 'tools',
      };
    },
  };

  const out = await runAgentLoop({
    provider: caller,
    ctx: ctx(dir),
    system: 's',
    task: 'count the words',
    replyLang: 'sr',
    delegateTo: async (task) => {
      assert.match(task, /REPLY LANGUAGE: Serbian/);
      return { report: 'It has 1000 words.' };
    },
  });

  assert.equal(out.status, 'done');
  assert.match(callerSaw, /It has 1000 words\./, 'the report arrived');
  assert.ok(!callerSaw.includes('SECRET_BULK_CONTENT'), "the delegate's reading did not");
});

test('a delegate that runs out of steps is reported as incomplete', async () => {
  // Handing its last words back as if they were an answer is the silent
  // failure this project exists against, one level down.
  const dir = await mkdtemp(join(tmpdir(), 'senka-del5-'));
  const endless: Provider = {
    id: 'endless',
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: 'l', name: 'list', input: { path: '.' } }], stop: 'tools' };
    },
  };

  const r = await delegate({ provider: endless, ctx: ctx(dir), system: 's', task: 'x', maxSteps: 3 });
  assert.match(r.report, /ended as "exhausted"/);
  assert.match(r.report, /may be incomplete/);
});

test("a delegate's provider failure does not kill the caller's turn", async () => {
  // A sub-task's vendor being rate limited is a fact to report, not a reason
  // for the whole turn to die.
  const dir = await mkdtemp(join(tmpdir(), 'senka-del6-'));
  const broken: Provider = {
    id: 'broken',
    capabilities: [],
    async send(): Promise<Turn> {
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'slow down');
    },
  };

  const r = await delegate({ provider: broken, ctx: ctx(dir), system: 's', task: 'x' });
  assert.match(r.report, /could not run/);
  assert.equal(r.ok, false);
  assert.equal(r.startupModelRefused, undefined);
  assert.match(r.report, /rate_limit/);
});

test('a delegate inherits the scope and cannot widen it', async () => {
  // Not a way to get a fresh, laxer sandbox: the caller's context is passed
  // through unchanged, and the gate sees the same rules.
  const root = await mkdtemp(join(tmpdir(), 'senka-del7-'));
  await writeFile(join(root, 'outside.txt'), 'do not read me', 'utf8');

  let refusal = '';
  const escaper: Provider = {
    id: 'escaper',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        refusal = last.content;
        return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'blocked' } }], stop: 'tools' };
      }
      return {
        text: '',
        // A WRITE outside the caller's declared scope: since 2026-11-23 the
        // session folder is no fence, so the scope is what a delegate inherits.
        toolCalls: [{ id: 'r', name: 'write', input: { path: join(root, 'src', 'other.ts'), content: 'x' } }],
        stop: 'tools',
      };
    },
  };

  await delegate({ provider: escaper, ctx: { workDir: root, scope: ['src/feature'] }, system: 's', task: 'x' });
  assert.ok(refusal !== '' && !/^wrote /.test(refusal), `the write was refused: ${refusal}`);
  await assert.rejects(readFile(join(root, 'src', 'other.ts'), 'utf8'), 'nothing was written');
});

test('an empty sub-task is refused rather than run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-del8-'));
  let ran = false;

  const caller: Provider = {
    id: 'caller',
    capabilities: [],
    async send(messages): Promise<Turn> {
      if (messages.some((m) => m.role === 'tool')) {
        return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'done' } }], stop: 'tools' };
      }
      return { text: '', toolCalls: [{ id: 'e', name: 'delegate', input: { task: '   ' } }], stop: 'tools' };
    },
  };

  await runAgentLoop({
    provider: caller,
    ctx: ctx(dir),
    system: 's',
    task: 't',
    delegateTo: async () => {
      ran = true;
      return { report: 'should not happen' };
    },
  });

  assert.equal(ran, false, 'no sub-task was started');
});

test("the delegate's system prompt tells it to answer, not to narrate", async () => {
  // Checked at the seam: a model asked to look at something often reports on
  // its search instead of its finding.
  const dir = await mkdtemp(join(tmpdir(), 'senka-del9-'));
  let seen = '';
  const reader: Provider = {
    id: 'r',
    capabilities: [],
    async send(_m, _t, system): Promise<Turn> {
      seen = system;
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'x' } }], stop: 'tools' };
    },
  };

  await delegate({ provider: reader, ctx: ctx(dir), system: 'BASE RULES', task: 'x' });
  assert.match(seen, /BASE RULES/, 'the session rules still apply');
  assert.match(seen, /call done with the ANSWER/);
});
