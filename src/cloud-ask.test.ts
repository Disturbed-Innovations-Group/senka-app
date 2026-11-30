/**
 * The cloud `ask` job without a network: models are fakes that record what
 * they were handed. The property that matters most is the first test -- no
 * model in the container is ever handed a tool.
 */

import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { ASK_SYSTEM, runAsk } from './cloud-ask.ts';
import { COMPARE_SYSTEM } from './compare.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

interface Seen {
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
  readonly system: string;
}

function model(id: string, answer: (seen: Seen) => Promise<string> | string, seen: Seen[] = []): Provider & { seen: Seen[] } {
  return {
    id,
    capabilities: [],
    seen,
    async send(messages, tools, system, signal): Promise<Turn> {
      const s = { messages, tools, system };
      seen.push(s);
      const text = await Promise.race([
        Promise.resolve(answer(s)),
        new Promise<string>((_, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))),
      ]);
      return { text, toolCalls: [], stop: 'end', model: `${id}-model`, usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
}

describe('runAsk', () => {
  it('hands no model a tool -- not the answerers, not the comparer', async () => {
    const a = model('alpha', () => 'Yes.');
    const b = model('beta', () => 'No.');
    const r = await runAsk({ question: 'Is it safe?', providers: [a, b] });
    for (const s of [...a.seen, ...b.seen]) assert.deepEqual(s.tools, [], 'a tool was offered');
    assert.equal(r.answered, 2);
    assert.equal(a.seen.length + b.seen.length, 3, 'two answers and one comparison');
  });

  it('answerers get the answer prompt; the comparer gets ONLY the comparison prompt, with every answer named', async () => {
    const a = model('alpha', () => 'The migration is safe.');
    const b = model('beta', (s) => (s.system === COMPARE_SYSTEM ? 'AGREED -- nothing' : 'It drops a column.'));
    const r = await runAsk({ question: 'Is this migration safe?', providers: [a, b] });
    assert.equal(a.seen[0]?.system, ASK_SYSTEM);
    const cmp = [...a.seen, ...b.seen].find((s) => s.system === COMPARE_SYSTEM);
    assert.ok(cmp, 'a comparison call was made');
    assert.match(cmp.messages[0]!.content, /--- alpha ---\nThe migration is safe\./);
    assert.match(cmp.messages[0]!.content, /--- beta ---\nIt drops a column\./);
    // Both answered, so the comparer marked its own work: said, not hidden.
    assert.equal(r.comparison.conflicted, true);
    assert.equal(r.comparison.ok, true);
  });

  it('a third model that did not answer compares, unconflicted', async () => {
    const r = await runAsk({
      question: 'q',
      providers: [model('alpha', () => 'A'), model('beta', () => 'B'), model('judge', (s) => (s.system === COMPARE_SYSTEM ? 'AGREED -- x' : ''))],
    });
    // judge "answered" empty -> counted as no answer, so it is free to compare
    assert.equal(r.comparison.by, 'judge');
    assert.equal(r.comparison.conflicted, false);
  });

  it('a model that fails or times out is a named row with its reason; the others still count', async () => {
    const r = await runAsk({
      question: 'q',
      timeoutMs: 50,
      providers: [model('alpha', () => 'A'), model('slow', () => new Promise<string>(() => {})), model('broken', () => Promise.reject(new Error('HTTP 429 quota')))],
    });
    const by = Object.fromEntries(r.answers.map((a) => [a.provider, a]));
    assert.equal(by['alpha']?.ok, true);
    assert.equal(by['slow']?.ok, false);
    assert.match(by['slow']?.why ?? '', /no answer in/);
    assert.match(by['broken']?.why ?? '', /429 quota/);
    assert.equal(r.answered, 1);
    assert.match(r.comparison.text, /Only alpha answered.*Missing: slow, broken/);
  });

  it('nobody answering is a failed result with a reason, not a throw', async () => {
    const r = await runAsk({ question: 'q', providers: [model('a', () => Promise.reject(new Error('down')))] });
    assert.equal(r.answered, 0);
    assert.equal(r.comparison.ok, false);
  });

  it('a failed comparison keeps the answers and says so', async () => {
    const a = model('alpha', (s) => (s.system === COMPARE_SYSTEM ? Promise.reject(new Error('compare broke')) : 'A'));
    const b = model('beta', () => 'B');
    const r = await runAsk({ question: 'q', providers: [a, b] });
    assert.equal(r.answered, 2);
    assert.equal(r.comparison.ok, false);
    assert.match(r.comparison.text, /comparison failed.*answers above are complete/);
  });

  it('a stop signal ends every call', async () => {
    const ctl = new AbortController();
    const p = runAsk({ question: 'q', providers: [model('a', () => new Promise<string>(() => {}))], signal: ctl.signal, timeoutMs: 60_000 });
    ctl.abort();
    const r = await p;
    assert.equal(r.answers[0]?.why, 'stopped');
  });

  it('a model whose call just FAILED is never picked to compare', async () => {
    const down = model('down', () => Promise.reject(new Error('HTTP 503')));
    const r = await runAsk({ question: 'q', providers: [model('alpha', () => 'A'), model('beta', () => 'B'), down] });
    assert.notEqual(r.comparison.by, 'down');
    assert.equal(down.seen.length, 1, 'asked once for an answer, never again to compare');
    assert.equal(r.degraded, true, 'one of three missing is a partial result');
  });

  it('a cut-off answer keeps its text but is not compared as whole', async () => {
    const cut: Provider = {
      id: 'cut',
      capabilities: [],
      async send(): Promise<Turn> {
        return { text: 'The main risk is', toolCalls: [], stop: 'length' };
      },
    };
    const r = await runAsk({ question: 'q', providers: [model('alpha', () => 'A'), cut] });
    const row = r.answers.find((a) => a.provider === 'cut');
    assert.equal(row?.ok, false);
    assert.equal(row?.text, 'The main risk is');
    assert.match(row?.why ?? '', /cut off/);
    assert.equal(r.answered, 1);
  });

  it('a full, compared result is not degraded', async () => {
    const r = await runAsk({ question: 'q', providers: [model('alpha', () => 'A'), model('beta', (s) => (s.system === COMPARE_SYSTEM ? 'AGREED' : 'B'))] });
    assert.equal(r.degraded, false);
  });

  it('a signal already aborted before the call ends it at once', async () => {
    const ctl = new AbortController();
    ctl.abort();
    const started = Date.now();
    const r = await runAsk({ question: 'q', providers: [model('a', () => new Promise<string>(() => {}))], signal: ctl.signal, timeoutMs: 60_000 });
    assert.equal(r.answers[0]?.why, 'stopped');
    assert.ok(Date.now() - started < 1000);
  });

  it('reports every paid call -- both answers AND the comparison -- with the model that answered', async () => {
    const r = await runAsk({ question: 'q', providers: [model('alpha', () => 'A'), model('beta', (s) => (s.system === COMPARE_SYSTEM ? 'AGREED' : 'B'))] });
    assert.equal(r.usage.length, 3, 'two answers + one comparison');
    const by = r.usage.map((u) => u.provider);
    assert.ok(by.includes('alpha') && by.includes('beta'));
    // The comparer's call is the third row, and it is the provider that compared.
    assert.equal(by[2], r.comparison.by);
    assert.ok(r.usage.every((u) => u.model.endsWith('-model') && u.inputTokens === 100 && u.outputTokens === 10));
  });

  it('a vendor that sent zero counts is UNREPORTED, not free', async () => {
    const noCounts: Provider = {
      id: 'nocount',
      capabilities: [],
      async send(): Promise<Turn> {
        return { text: 'An answer.', toolCalls: [], stop: 'end', usage: { inputTokens: 0, outputTokens: 0 } };
      },
    };
    const r = await runAsk({ question: 'q', providers: [noCounts] });
    assert.deepEqual(r.usage, []);
    assert.equal(r.unreportedCalls, 1);
  });

  it('a failed call reports no usage (nothing came back to count)', async () => {
    const r = await runAsk({ question: 'q', providers: [model('alpha', () => 'A'), model('down', () => Promise.reject(new Error('503')))] });
    assert.deepEqual(r.usage.map((u) => u.provider), ['alpha']);
  });

  it('refuses an empty question', async () => {
    await assert.rejects(runAsk({ question: '  ', providers: [model('a', () => 'x')] }), /empty/);
  });
});
