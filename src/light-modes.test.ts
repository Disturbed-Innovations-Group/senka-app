import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from './policy.ts';
import { LIGHT_TOOLS, debatePair, reviewerOf, runDebate, isLightMode } from './light-modes.ts';
import type { Provider } from './providers.ts';

const ctx = (mode: 'research' | 'review') => ({ workDir: process.cwd(), scope: [], onlyTools: LIGHT_TOOLS[mode] });

test('review may read and search files, and the gate refuses every write, shell, merge and MCP call', () => {
  for (const tool of ['read', 'grep', 'glob']) {
    assert.notEqual(decide({ tool, input: { path: 'package.json', pattern: 'x' } }, ctx('review')).kind, 'deny', tool);
  }
  for (const tool of ['write', 'edit', 'bash', 'powershell', 'remove', 'submit_merge', 'delegate', 'bg_start', 'mcp__senka__senka_start']) {
    const v = decide({ tool, input: { path: 'x.txt', content: 'x', command: 'echo x' } }, ctx('review'));
    assert.equal(v.kind, 'deny', tool);
  }
});

test('research reads no file; review publishes nothing', () => {
  assert.equal(decide({ tool: 'read', input: { path: 'package.json' } }, ctx('research')).kind, 'deny');
  assert.equal(decide({ tool: 'publish_page', input: { title: 'x', markdown: 'x' } }, ctx('review')).kind, 'deny');
});

test('the debate pair and the reviewer are never one model twice, and never the writer when another exists', () => {
  const ps = [{ id: 'claude' }, { id: 'gpt' }, { id: 'kimi' }];
  assert.deepEqual(debatePair(ps, 'gpt')?.map((p) => p.id), ['gpt', 'claude']);
  assert.equal(debatePair([{ id: 'claude' }]), null);
  assert.equal(reviewerOf(ps, 'claude')?.id, 'gpt');
  assert.equal(reviewerOf(ps, 'claude', 'claude')?.id, 'gpt', 'the writer cannot review itself even when picked');
  assert.equal(reviewerOf(ps, 'claude', 'kimi')?.id, 'kimi');
  assert.equal(reviewerOf([{ id: 'claude' }], 'claude'), undefined, 'no reviewer rather than the writer reviewing itself');
  assert.ok(isLightMode('chat') && !isLightMode('scatter'));
});

test('a debate runs A, B, A and a conclusion, each with the other side in its prompt and no tools', async () => {
  const seen: { id: string; prompt: string; tools: number }[] = [];
  const fake = (id: string): Provider => ({
    id,
    capabilities: [],
    send: async (messages, tools) => {
      const last = messages[messages.length - 1];
      seen.push({ id, prompt: String(last?.content ?? ''), tools: tools.length });
      return { text: `${id} says ${seen.length}`, toolCalls: [], stop: 'end' } as never;
    },
  });
  const r = await runDebate({ a: fake('claude'), b: fake('gpt'), question: 'tabs or spaces?' });
  assert.deepEqual(seen.map((s) => s.id), ['claude', 'gpt', 'claude', 'gpt']);
  assert.ok(seen.every((s) => s.tools === 0));
  assert.match(seen[1]!.prompt, /claude says 1/);
  assert.match(seen[2]!.prompt, /gpt says 2/);
  assert.equal(r.conclusion, 'gpt says 4');
  assert.deepEqual(r.turns.map((t) => t.label), ['opening', 'reply', 'rebuttal', 'conclusion']);
});

test('Stop ends a running Verify check: the process tree is killed and the run says it was stopped', async () => {
  const { mkdtemp, writeFile, rm, access } = await import('node:fs/promises');
  const { join, delimiter } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { runProof } = await import('./proof.ts');
  const dir = await mkdtemp(join(tmpdir(), 'verify-stop-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'x', scripts: { proof: 'node check.mjs' } }));
    await writeFile(join(dir, 'check.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync('running', ''); setTimeout(() => {}, 60000);");
    // Windows finds this npm.cmd on PATH first: the real npm took 66-149 s to start on a busy computer (2026-12-14).
    await writeFile(join(dir, 'npm.cmd'), '@node check.mjs\r\n');
    const stop = new AbortController();
    // Stopped once the check RUNS, not after a guess: 1.5 s was over before it started on a busy computer (2026-12-14).
    let t0 = 0;
    const poll = setInterval(() => {
      access(join(dir, 'running')).then(() => {
        clearInterval(poll);
        t0 ||= Date.now();
        stop.abort();
      }, () => undefined);
    }, 100);
    const r = await runProof({ workDir: dir, signal: stop.signal, timeoutMs: 120_000, env: { PATH: `${dir}${delimiter}${process.env['PATH'] ?? ''}` } }).finally(() => clearInterval(poll));
    assert.equal(r.kind, 'fail');
    assert.match(r.kind === 'fail' ? r.output : '', /STOPPED by the person/);
    assert.ok(Date.now() - t0 < 30_000, 'it did not wait for the check to finish');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

test('a model that calls write anyway in Review is refused by the loop, and no file appears', async () => {
  const { mkdtemp, rm, access } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { runAgentLoop } = await import('./agent-loop.ts');
  const dir = await mkdtemp(join(tmpdir(), 'review-write-'));
  const target = join(dir, 'pisao.txt');
  const results: string[] = [];
  let calls = 0;
  const pushy: Provider = {
    id: 'claude',
    capabilities: [],
    send: async (_m, tools) => {
      calls++;
      assert.ok(!tools.some((t) => ['write', 'edit', 'bash'].includes(t.name)), 'never offered');
      return (calls === 1
        ? { text: '', toolCalls: [{ id: 'w1', name: 'write', input: { path: target, content: 'zdravo' } }], stop: 'tools' }
        : { text: 'Ne mogu da pišem u Review modu.', toolCalls: [], stop: 'end' }) as never;
    },
  };
  try {
    await runAgentLoop({
      provider: pushy,
      ctx: { workDir: dir, scope: [], planOnly: true, onlyTools: LIGHT_TOOLS.review },
      system: 'review',
      task: 'napravi fajl',
      fullAnswer: true,
      maxSteps: 4,
      onEvent: (e) => { if (e.type === 'result') results.push(String(e.detail)); },
    });
    assert.match(results.join('\n'), /Refused by policy: write is not offered in this mode/);
    await assert.rejects(access(target), 'the file was never written');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
