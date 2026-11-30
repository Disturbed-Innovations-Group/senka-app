/**
 * Write delegates and `adopt`, against REAL temporary git repositories -- the
 * behaviours that matter (a branch on the right base, a cherry-pick that
 * conflicts, an abort that restores the tree) are git's own, and a double of
 * git would only restate my assumptions about it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  DelegateBranches,
  runWriteDelegate,
  writeDelegateAsReport,
  adoptBranch,
  adoptText,
  limiter,
  type WriteDelegateResult,
} from './write-delegate.ts';
import { runAgentLoop } from './agent-loop.ts';
import { decide, type PolicyContext } from './policy.ts';
import type { Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

function git(args: readonly string[], cwd: string): Promise<{ code: number; text: string }> {
  return new Promise((done) => {
    const c = spawn('git', [...args], { cwd, windowsHide: true });
    let text = '';
    c.stdout.on('data', (d: Buffer) => (text += d.toString()));
    c.stderr.on('data', (d: Buffer) => (text += d.toString()));
    c.on('error', (e) => done({ code: -1, text: e.message }));
    c.on('close', (code) => done({ code: code ?? -1, text: text.trim() }));
  });
}

/** A repo on `main` with one commit, then a feature branch with one more -- the caller's own branch. */
async function repo(): Promise<{ root: string; dir: string; parent: string; mainSha: string; featSha: string }> {
  const root = await mkdtemp(join(tmpdir(), 'senka-wdel-'));
  const dir = join(root, 'repo');
  const parent = join(root, 'delegates');
  await mkdir(dir, { recursive: true });
  await git(['init', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await git(['config', 'commit.gpgsign', 'false'], dir);
  // This machine's system git converts to CRLF on checkout; the assertions read bytes.
  await git(['config', 'core.autocrlf', 'false'], dir);
  await writeFile(join(dir, 'a.txt'), 'one\n', 'utf8');
  await git(['add', 'a.txt'], dir);
  await git(['commit', '-m', 'first'], dir);
  const mainSha = (await git(['rev-parse', 'HEAD'], dir)).text;
  await git(['checkout', '-b', 'feat/caller'], dir);
  await writeFile(join(dir, 'caller.txt'), 'caller work\n', 'utf8');
  await git(['add', 'caller.txt'], dir);
  await git(['commit', '-m', 'caller commit'], dir);
  const featSha = (await git(['rev-parse', 'HEAD'], dir)).text;
  return { root, dir, parent, mainSha, featSha };
}

const ctxOf = (workDir: string, extra: Partial<PolicyContext> = {}): PolicyContext => ({ workDir, scope: [], commitGate: false, ...extra });

/** A delegate model: writes the given files through the `write` tool, one per step, then finishes. */
function writer(files: Record<string, string>, opts: { delayMs?: number; inflight?: { now: number; max: number } } = {}): Provider {
  const queue = Object.entries(files);
  return {
    id: 'stub-writer',
    capabilities: ['write'],
    async send(messages): Promise<Turn> {
      if (opts.inflight !== undefined) {
        opts.inflight.now++;
        opts.inflight.max = Math.max(opts.inflight.max, opts.inflight.now);
      }
      try {
        if (opts.delayMs !== undefined) await new Promise((r) => setTimeout(r, opts.delayMs));
        const answered = messages.filter((m) => m.role === 'tool').length;
        const next = queue[answered];
        if (next !== undefined) {
          return { text: '', toolCalls: [{ id: `w${answered}`, name: 'write', input: { path: next[0], content: next[1] } }], stop: 'tools' };
        }
        return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: `wrote ${queue.map((q) => q[0]).join(', ')}` } }], stop: 'tools' };
      } finally {
        if (opts.inflight !== undefined) opts.inflight.now--;
      }
    },
  };
}

async function runOne(
  r: Awaited<ReturnType<typeof repo>>,
  registry: DelegateBranches,
  provider: Provider,
  sessionId = 's1',
  extra: Partial<PolicyContext> = {},
): Promise<WriteDelegateResult> {
  return runWriteDelegate({
    sessionId,
    registry,
    parentCtx: ctxOf(r.dir, extra),
    provider,
    system: 's',
    task: 'add a file',
    worktreeParent: r.parent,
  });
}

test('a write delegate gets its own worktree and branch, based on the CALLER\'s HEAD, and comes back committed', async () => {
  const r = await repo();
  const registry = new DelegateBranches();
  const out = await runOne(r, registry, writer({ 'b.txt': 'from the delegate\n' }));

  assert.equal(out.ok, true, out.error);
  assert.equal(out.branch, 'delegate/s1/1');
  assert.equal(out.base, r.featSha, 'based on the caller branch tip, not main');
  assert.notEqual(out.base, r.mainSha);
  assert.ok(out.worktree !== undefined && existsSync(out.worktree));
  // Its first parent is the caller's HEAD commit.
  assert.equal((await git(['rev-parse', `${out.branch}~1`], r.dir)).text, r.featSha);
  assert.equal(out.commits.length, 1, 'the loose file was committed on its behalf');
  assert.equal(out.committedBy, 'senka');
  assert.match(out.commits[0]?.subject ?? '', /^delegate 1: add a file/);
  assert.match(out.diffstat, /b\.txt/);
  assert.equal(out.proof, 'unavailable', 'no proof command in this repo, and that is said, not passed');
  assert.deepEqual(out.uncommitted, []);
  // The caller's own tree is untouched.
  assert.equal(existsSync(join(r.dir, 'b.txt')), false);
  assert.equal((await git(['status', '--porcelain'], r.dir)).text, '');
  assert.equal(registry.get('s1', 'delegate/s1/1')?.dir, out.worktree);
});

test('a write delegate cannot write a secret store, not even in the caller\'s folder', async () => {
  // Other folders are open since 2026-11-23 (owner); secrets are the one fence left.
  const r = await repo();
  const outside = join(r.dir, '.env.local');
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
      return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: outside, content: 'x' } }], stop: 'tools' };
    },
  };
  const out = await runOne(r, new DelegateBranches(), escaper);
  assert.match(refusal, /secret store/);
  assert.equal(existsSync(outside), false);
  assert.equal(out.worktreeRemoved, true, 'it changed nothing, so its worktree was removed');

  // The same fence, at the policy seam.
  const wt = join(r.parent, 's1-9');
  assert.equal(decide({ tool: 'write', input: { path: outside, content: 'x' } }, ctxOf(wt)).kind, 'deny');
  assert.equal(decide({ tool: 'write', input: { path: 'inside.txt', content: 'x' } }, ctxOf(wt)).kind, 'allow');
});

test('a write delegate is offered write, edit, bash -- and never delegate, submit_merge, ask_owner or adopt', async () => {
  const r = await repo();
  const seen: { tools: readonly ToolDefinition[] } = { tools: [] };
  const watcher: Provider = {
    id: 'watcher',
    capabilities: [],
    async send(_m, tools): Promise<Turn> {
      seen.tools = tools;
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'x' } }], stop: 'tools' };
    },
  };
  await runOne(r, new DelegateBranches(), watcher);
  const names = seen.tools.map((t) => t.name);
  for (const want of ['write', 'edit', 'bash', 'read', 'done']) assert.ok(names.includes(want), `${want} offered`);
  for (const forbidden of ['delegate', 'submit_merge', 'ask_owner', 'adopt', 'rename_session']) {
    assert.ok(!names.includes(forbidden), `${forbidden} must not be offered`);
  }
});

test('an untouched write delegate leaves nothing behind', async () => {
  const r = await repo();
  const idle: Provider = {
    id: 'idle',
    capabilities: [],
    async send(): Promise<Turn> {
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'nothing to do' } }], stop: 'tools' };
    },
  };
  const out = await runOne(r, new DelegateBranches(), idle);
  assert.equal(out.ok, true);
  assert.equal(out.worktreeRemoved, true);
  assert.equal(existsSync(out.worktree ?? ''), false);
  assert.equal((await git(['branch', '--list', 'delegate/*'], r.dir)).text, '', 'the empty branch went too');
});

test('a FAILING proof is said, and the work is left uncommitted rather than committed', async () => {
  const r = await repo();
  // A repository whose proof always fails.
  await writeFile(join(r.dir, 'package.json'), JSON.stringify({ name: 'p', scripts: { test: 'node -e "process.exit(3)"' } }), 'utf8');
  await git(['add', 'package.json'], r.dir);
  await git(['commit', '-m', 'proof'], r.dir);

  const out = await runOne(r, new DelegateBranches(), writer({ 'b.txt': 'x\n' }));
  assert.equal(out.ok, true, out.error);
  assert.equal(out.proof, 'fail');
  assert.match(out.proofDetail ?? '', /exited/);
  assert.equal(out.commits.length, 0, 'nothing committed on its behalf over a failed proof');
  assert.deepEqual(out.uncommitted, ['b.txt']);
  assert.ok(out.notes.some((n) => /proof FAILED/.test(n)));
  assert.ok(existsSync(join(out.worktree ?? '', 'b.txt')), 'the work is still there, never removed');
});

test('a STOPPED write delegate gets no proof and no commit in its name; its work is left as it is', async () => {
  const r = await repo();
  let stop = false;
  const base = writer({ 'half.txt': 'half\n' });
  const stopping: Provider = {
    ...base,
    async send(m, t, s, sig) {
      const turn = await base.send(m, t, s, sig);
      if (turn.toolCalls[0]?.name === 'write') stop = true; // Stop pressed while it works
      return turn;
    },
  };
  const out = await runWriteDelegate({
    sessionId: 's1',
    registry: new DelegateBranches(),
    parentCtx: ctxOf(r.dir),
    provider: stopping,
    system: 's',
    task: 'x',
    worktreeParent: r.parent,
    shouldStop: () => stop,
  });
  assert.equal(out.ok, false);
  assert.match(out.error ?? '', /stopped by you/);
  assert.equal(out.branch, 'delegate/s1/1', 'the branch is still named');
  assert.equal((await git(['rev-list', '--count', `${r.featSha}..delegate/s1/1`], r.dir)).text, '0', 'nothing committed');
});

test('plan mode starts no write delegate and makes no worktree', async () => {
  const r = await repo();
  const out = await runOne(r, new DelegateBranches(), writer({ 'b.txt': 'x' }), 's1', { planOnly: true });
  assert.equal(out.ok, false);
  assert.match(out.error ?? '', /plan mode/);
  assert.equal(existsSync(r.parent), false);
});

test('policy: adopt and write delegates are write-class -- refused in plan mode, allowed otherwise', () => {
  const plan = ctxOf('C:/x', { planOnly: true });
  const normal = ctxOf('C:/x');
  assert.equal(decide({ tool: 'adopt', input: { branch: 'delegate/s/1' } }, plan).kind, 'deny');
  assert.equal(decide({ tool: 'delegate', input: { task: 't', mode: 'write' } }, plan).kind, 'deny');
  assert.equal(decide({ tool: 'adopt', input: { branch: 'delegate/s/1' } }, normal).kind, 'allow');
  assert.equal(decide({ tool: 'delegate', input: { task: 't', mode: 'write' } }, normal).kind, 'allow');
  // An unresolved folder refuses them like any other change.
  assert.equal(decide({ tool: 'adopt', input: { branch: 'b' } }, ctxOf('C:/x', { workRootError: 'gone' })).kind, 'deny');
});

test('adopt cherry-picks the delegate\'s commits into the caller\'s branch and removes its worktree', async () => {
  const r = await repo();
  const registry = new DelegateBranches();
  const out = await runOne(r, registry, writer({ 'b.txt': 'from the delegate\n' }));
  assert.equal(out.ok, true, out.error);

  const a = await adoptBranch({ sessionId: 's1', registry, branch: out.branch ?? '', workDir: r.dir });
  assert.equal(a.ok, true, a.error);
  assert.equal(a.adopted.length, 1);
  assert.equal(await readFile(join(r.dir, 'b.txt'), 'utf8'), 'from the delegate\n');
  assert.equal((await git(['rev-parse', '--abbrev-ref', 'HEAD'], r.dir)).text, 'feat/caller');
  assert.equal((await git(['rev-parse', 'HEAD~1'], r.dir)).text, r.featSha, 'on top of the caller, not merged');
  assert.match((await git(['log', '-1', '--format=%B'], r.dir)).text, /cherry picked from commit/);
  assert.equal((await git(['rev-list', '--merges', '--count', 'HEAD'], r.dir)).text, '0', 'no merge commit');
  // git answers the long form of a path %TEMP% may give in 8.3 form.
  assert.equal(a.files?.length, 1);
  assert.ok(a.files?.[0]?.endsWith(join('repo', 'b.txt')), String(a.files));
  assert.equal(existsSync(out.worktree ?? ''), false, 'adopted worktree removed');
  assert.match(adoptText(a), /"ok": true/);
});

test('adopt on a conflict aborts cleanly: the caller\'s branch is exactly as it was', async () => {
  const r = await repo();
  const registry = new DelegateBranches();
  const out = await runOne(r, registry, writer({ 'a.txt': 'delegate version\n' }));
  assert.equal(out.commits.length, 1);

  // The caller changes the same line meanwhile.
  await writeFile(join(r.dir, 'a.txt'), 'caller version\n', 'utf8');
  await git(['add', 'a.txt'], r.dir);
  await git(['commit', '-m', 'caller edits a'], r.dir);
  const head = (await git(['rev-parse', 'HEAD'], r.dir)).text;

  const a = await adoptBranch({ sessionId: 's1', registry, branch: out.branch ?? '', workDir: r.dir });
  assert.equal(a.ok, false);
  assert.deepEqual(a.conflicts, ['a.txt']);
  assert.match(a.error ?? '', /aborted/);
  assert.equal((await git(['rev-parse', 'HEAD'], r.dir)).text, head, 'HEAD unchanged');
  assert.equal((await git(['status', '--porcelain'], r.dir)).text, '', 'no half state');
  assert.notEqual((await git(['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'], r.dir)).code, 0, 'no cherry-pick in progress');
  assert.equal(await readFile(join(r.dir, 'a.txt'), 'utf8'), 'caller version\n');
  assert.ok(existsSync(out.worktree ?? ''), 'the un-adopted worktree is kept, not force-removed');
});

test('adopt refuses a branch this session\'s delegates did not make', async () => {
  const r = await repo();
  const registry = new DelegateBranches();
  // Another session's delegate branch, real in git.
  const other = await runOne(r, registry, writer({ 'c.txt': 'other\n' }), 'other');
  assert.equal(other.branch, 'delegate/other/1');
  // And a hand-made branch that merely LOOKS like one of ours.
  await git(['branch', 'delegate/s1/7', r.featSha], r.dir);

  for (const branch of ['delegate/other/1', 'delegate/s1/7', 'feat/caller', 'main']) {
    const a = await adoptBranch({ sessionId: 's1', registry, branch, workDir: r.dir });
    assert.equal(a.ok, false, branch);
    assert.match(a.error ?? '', /not made by this session's write delegates/, branch);
  }
  assert.equal(existsSync(join(r.dir, 'c.txt')), false);
});

test('adopt refuses to land on the integration branch', async () => {
  const r = await repo();
  const registry = new DelegateBranches();
  const out = await runOne(r, registry, writer({ 'b.txt': 'x\n' }));
  await git(['checkout', '-b', 'development'], r.dir);
  const a = await adoptBranch({ sessionId: 's1', registry, branch: out.branch ?? '', workDir: r.dir });
  assert.equal(a.ok, false);
  assert.match(a.error ?? '', /only receives merges/);
});

test('several delegate calls in ONE step run concurrently, capped, and their results keep call order', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-par-'));
  const caller = (n: number): Provider => ({
    id: 'caller',
    capabilities: [],
    async send(messages): Promise<Turn> {
      if (messages.some((m) => m.role === 'tool')) return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
      return {
        text: '',
        toolCalls: Array.from({ length: n }, (_, i) => ({ id: `d${i}`, name: 'delegate', input: { task: `part ${i}`, mode: 'write' } })),
        stop: 'tools',
      };
    },
  });
  const run = async (cap: number): Promise<{ ms: number; max: number; order: string[] }> => {
    let now = 0;
    let max = 0;
    const order: string[] = [];
    const t0 = Date.now();
    await runAgentLoop({
      provider: caller(2),
      ctx: { workDir: dir, scope: [] },
      system: 's',
      task: 't',
      delegateParallel: cap,
      adopt: async () => ({ ok: true, text: 'x' }),
      delegateTo: async (task) => {
        now++;
        max = Math.max(max, now);
        await new Promise((r) => setTimeout(r, task === 'part 0' ? 500 : 250));
        now--;
        return { report: `report of ${task}` };
      },
      onEvent: (e) => {
        if (e.type === 'result' && e.detail.startsWith('report of')) order.push(e.detail);
      },
    });
    return { ms: Date.now() - t0, max, order };
  };

  const par = await run(4);
  assert.equal(par.max, 2, 'both ran at once');
  assert.ok(par.ms < 700, `parallel took ${par.ms}ms (sequential would be >= 750)`);
  // part 0 finishes LAST but is reported first: the order is the calls' order.
  assert.deepEqual(par.order, ['report of part 0', 'report of part 1']);

  const seq = await run(1);
  assert.equal(seq.max, 1, 'a cap of 1 is sequential');
  assert.ok(seq.ms >= 740, `sequential took ${seq.ms}ms`);
});

test('two REAL write delegates run in parallel through the loop, then both are adopted', async () => {
  const r = await repo();
  const registry = new DelegateBranches();
  const inflight = { now: 0, max: 0 };
  let adopted = '';
  const caller: Provider = {
    id: 'caller',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const results = messages.filter((m) => m.role === 'tool');
      if (results.length === 0) {
        return {
          text: '',
          toolCalls: [
            { id: 'd1', name: 'delegate', input: { task: 'write one.txt', mode: 'write' } },
            { id: 'd2', name: 'delegate', input: { task: 'write two.txt', mode: 'write' } },
          ],
          stop: 'tools',
        };
      }
      if (results.length === 2) {
        const branches = results.map((m) => (JSON.parse(m.content) as { branch: string }).branch);
        return {
          text: '',
          toolCalls: branches.map((b, i) => ({ id: `a${i}`, name: 'adopt', input: { branch: b } })),
          stop: 'tools',
        };
      }
      adopted = results.slice(2).map((m) => m.content).join('\n');
      return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'both adopted' } }], stop: 'tools' };
    },
  };
  const out = await runAgentLoop({
    provider: caller,
    ctx: ctxOf(r.dir),
    system: 's',
    task: 't',
    adopt: async (branch, ctx) => {
      const a = await adoptBranch({ sessionId: 's1', registry, branch, workDir: ctx.workDir });
      return { ok: a.ok, text: adoptText(a), ...(a.files !== undefined ? { paths: a.files } : {}) };
    },
    delegateTo: async (task, ctx, _agent, mode) => {
      assert.equal(mode, 'write');
      const file = task.includes('one') ? 'one.txt' : 'two.txt';
      const d = await writeDelegateAsReport({
        sessionId: 's1',
        registry,
        parentCtx: ctx,
        // Longer than one `git worktree add` on this machine (~3 s measured):
        // worktree CREATION is serialised per repository, the model calls are not.
        provider: writer({ [file]: `${file}\n` }, { delayMs: 5000, inflight }),
        system: 's',
        task,
        worktreeParent: r.parent,
      });
      return { report: d.report };
    },
  });
  assert.equal(out.status, 'done');
  assert.ok(inflight.max >= 2, `the two delegates' models were asked at the same time (max in flight ${inflight.max})`);
  assert.match(adopted, /"ok": true[\s\S]*"ok": true/);
  assert.equal(await readFile(join(r.dir, 'one.txt'), 'utf8'), 'one.txt\n');
  assert.equal(await readFile(join(r.dir, 'two.txt'), 'utf8'), 'two.txt\n');
});

test('write mode is offered only when adopt is, and refused without it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-wmode-'));
  const seen: { tools: readonly ToolDefinition[] } = { tools: [] };
  let refusal = '';
  const p: Provider = {
    id: 'p',
    capabilities: [],
    async send(messages, tools): Promise<Turn> {
      seen.tools = tools;
      const last = messages[messages.length - 1];
      if (last?.role === 'tool') {
        refusal = last.content;
        return { text: '', toolCalls: [{ id: 'f', name: 'done', input: { report: 'x' } }], stop: 'tools' };
      }
      return { text: '', toolCalls: [{ id: 'd', name: 'delegate', input: { task: 't', mode: 'write' } }], stop: 'tools' };
    },
  };
  let ran = false;
  await runAgentLoop({ provider: p, ctx: { workDir: dir, scope: [] }, system: 's', task: 't', delegateTo: async () => ((ran = true), { report: 'r' }) });
  const del = seen.tools.find((t) => t.name === 'delegate');
  assert.ok(del !== undefined);
  assert.ok(!JSON.stringify(del.parameters).includes('"write"'), 'no write mode in the schema');
  assert.ok(!seen.tools.some((t) => t.name === 'adopt'));
  assert.match(refusal, /write delegates are not available/);
  assert.equal(ran, false);

  // In plan mode, even with adopt supplied, the loop's gate refuses before any delegate runs.
  await runAgentLoop({
    provider: p,
    ctx: { workDir: dir, scope: [], planOnly: true },
    system: 's',
    task: 't',
    adopt: async () => ({ ok: true, text: 'x' }),
    delegateTo: async () => ((ran = true), { report: 'r' }),
  });
  assert.match(refusal, /Refused by policy: plan mode/);
  assert.equal(ran, false);
});

test('the limiter never runs more than its cap, even with late arrivals', async () => {
  const run = limiter(2);
  let now = 0;
  let max = 0;
  const job = (ms: number) => run(async () => {
    now++;
    max = Math.max(max, now);
    await new Promise((r) => setTimeout(r, ms));
    now--;
  });
  const first = [job(30), job(30), job(30)];
  await new Promise((r) => setTimeout(r, 10));
  await Promise.all([...first, job(10), job(10)]);
  assert.equal(max, 2);
});
