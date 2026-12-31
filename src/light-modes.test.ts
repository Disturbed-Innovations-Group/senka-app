import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide } from './policy.ts';
import { historyAnswer, lightSystem, chatLevel, chatSource, chatOrder, chatMismatch, chatDecisions, LIGHT_TOOLS, reviewerOf, isLightMode } from './light-modes.ts';
import type { Provider } from './providers.ts';

test('chat keeps the profile language with and without search and on a second model', () => {
  for (const web of [false, true, 'result'] as const) {
    const system = lightSystem('chat', { lang: 'Serbian latinica', web });
    assert.match(system, /Answer in Serbian latinica/);
    assert.doesNotMatch(system, /language over the default/);
  }
});

test('session sources come from the cited message, never an invented or repeated reference', () => {
  const source = { id: 'original', title: 'Kuća', at: '2026-12-01T01:01:01Z', quote: 'Kupatilo bez zida', kind: 'user' };
  const report = historyAnswer('Da [S1] [S1] [S5]', { sources: [source], incomplete: false }, true);
  assert.equal(report.split('original').length, 2);
  assert.doesNotMatch(report, /S5/);
  assert.match(report, /Kupatilo bez zida/);
  assert.match(historyAnswer('Ne znam.', { sources: [], incomplete: true }, true), /Nisam uspela/);
});

test('the exact option and its later correction survive a long chat', () => {
  const restored = chatDecisions([
    { role: 'assistant', content: 'A. boja B. promeni samo naslov' },
    { role: 'user', human: true, content: 'uzmi B' },
    ...Array.from({ length: 70 }, () => ({ role: 'assistant' as const, content: 'x'.repeat(1800) })),
    { role: 'user', human: true, content: 'ipak samo na telefonu' },
  ]);
  assert.match(restored[0]!.content, /B\. promeni samo naslov.*uzmi B.*ipak samo na telefonu/s);
});

test('chat prioritizes risk and context over length, ranks verified options and checks explicit results', () => {
  assert.equal(chatLevel('Ukratko, dokaži minimum.'), 'hard');
  assert.equal(chatLevel('A zašto?', 'Dva zavisna posla'), 'hard');
  assert.equal(chatLevel('Prevedi ' + 'hello '.repeat(200)), 'light');
  assert.equal(chatLevel('Uporedi dve ponude'), 'standard');
  assert.equal(chatSource('Šta je u ovom projektu?'), 'project');
  assert.equal(chatSource('Kurs danas?'), 'public');
  assert.equal(chatMismatch('Koliko je 15% od 240? Odgovori samo brojem.', '35'), true);
  assert.equal(chatMismatch('Koliko je 15% od 240? Odgovori samo brojem.', '36'), false);
  const pool = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const ranked = chatOrder(pool, 'light', { light: [{ provider: 'a', firstMs: 30, timeoutMs: 60 }, { provider: 'c', firstMs: 10, timeoutMs: 50 }] });
  assert.deepEqual(ranked.map(x => x.worker.id), ['c', 'a']);
  assert.deepEqual(chatOrder(pool, 'hard', {}).map(x => x.worker.id), ['a', 'b', 'c']);
});

const ctx = (mode: 'chat' | 'research' | 'review') => ({ workDir: process.cwd(), scope: [], onlyTools: LIGHT_TOOLS[mode] });

test('review may read and search files, and the gate refuses every write, shell, merge and MCP call', () => {
  for (const tool of ['read', 'grep', 'glob']) {
    assert.notEqual(decide({ tool, input: { path: 'package.json', pattern: 'x' } }, ctx('review')).kind, 'deny', tool);
  }
  for (const tool of ['write', 'edit', 'bash', 'powershell', 'remove', 'submit_merge', 'delegate', 'bg_start', 'mcp__senka__senka_start']) {
    const v = decide({ tool, input: { path: 'x.txt', content: 'x', command: 'echo x' } }, ctx('review'));
    assert.equal(v.kind, 'deny', tool);
  }
});

test('chat can search the public web without approval and nothing else', () => {
  assert.deepEqual([...LIGHT_TOOLS.chat], ['web_search']);
  assert.equal(decide({ tool: 'web_search', input: { query: 'kurs' } }, ctx('chat')).kind, 'allow');
  for (const tool of ['fetch', 'research', 'read', 'write', 'edit', 'remove', 'bash', 'bg_start', 'submit_merge', 'delegate']) {
    assert.equal(decide({ tool, input: {} }, ctx('chat')).kind, 'deny', tool);
  }
});

test('research reads no file; review publishes nothing', () => {
  assert.equal(decide({ tool: 'read', input: { path: 'package.json' } }, ctx('research')).kind, 'deny');
  assert.equal(decide({ tool: 'publish_page', input: { title: 'x', markdown: 'x' } }, ctx('review')).kind, 'deny');
});

test('the reviewer is never the writer when another model exists', () => {
  const ps = [{ id: 'claude' }, { id: 'gpt' }, { id: 'kimi' }];
  assert.equal(reviewerOf(ps, 'claude')?.id, 'gpt');
  assert.equal(reviewerOf(ps, 'claude', 'claude')?.id, 'gpt', 'the writer cannot review itself even when picked');
  assert.equal(reviewerOf(ps, 'claude', 'kimi')?.id, 'kimi');
  assert.equal(reviewerOf([{ id: 'claude' }], 'claude'), undefined, 'no reviewer rather than the writer reviewing itself');
  assert.ok(isLightMode('chat') && !isLightMode('scatter'));
  assert.ok(!isLightMode('debate'), 'Debate is gone: the route hands that old name to Consensus');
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
