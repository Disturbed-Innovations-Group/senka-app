/**
 * Consensus (Ask all until 2026-12-19), end to end through the daemon (owner,
 * 2026-11-01): every worker gets the whole conversation, a worker that cannot
 * go on asks and the answer reaches THAT worker, a failed worker is named with
 * its reason, and the judge's report carries every worker's full result.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { ProviderFailure, type Message, type Provider, type Turn } from './providers.ts';

const text = (m: readonly Message[]): string => m.map((x) => (typeof x.content === 'string' ? x.content : '')).join('\n');
const done = (input: Record<string, unknown>): Turn => ({ text: '', toolCalls: [{ id: `d${Math.random()}`, name: 'done', input }], stop: 'tools' });

test('consensus: full history, a named question answered to its asker, an explicit failure, a judge report with every result', async () => {
  const seen: Record<string, string[]> = { kimi: [], claude: [], sup: [] };
  let workersOn = false;

  // Asks first; once answered, gives a full plan.
  const kimi: Provider = {
    id: 'kimi',
    capabilities: [],
    async send(messages): Promise<Turn> {
      seen['kimi']!.push(text(messages));
      if (!workersOn) return done({ report: 'ok' });
      if (!text(messages).includes('BUDGET-IS-100')) {
        return { text: '', toolCalls: [{ id: 'q1', name: 'ask_owner', input: { kind: 'ambiguous-intent', problem: 'Budget unknown.', question: 'What is the budget' } }], stop: 'tools' };
      }
      return done({ report: 'KIMI-RESULT with budget 100' });
    },
  };
  // Answers with a lead-in report and the plan in the plan argument.
  const claude: Provider = {
    id: 'claude',
    capabilities: [],
    async send(messages): Promise<Turn> {
      seen['claude']!.push(text(messages));
      return done({ report: 'I made a plan.', plan: 'CLAUDE-PLAN step 1, step 2' });
    },
  };
  // Its search service is down.
  const perplexity: Provider = {
    id: 'perplexity',
    capabilities: [],
    async send(): Promise<Turn> {
      if (!workersOn) return done({ report: 'ok' });
      throw new ProviderFailure({ kind: 'transient', status: 503, reason: 'search service unavailable' }, 'search service unavailable');
    },
  };
  const sup: Provider = {
    id: 'sup',
    capabilities: [],
    async send(messages): Promise<Turn> {
      seen['sup']!.push(text(messages));
      return done({ report: 'SUMMARY merged\nCONCLUSION mine' });
    },
  };

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-askall-'));
  const work = await mkdtemp(join(tmpdir(), 'senka-askall-w-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [claude, kimi, perplexity, sup], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const { id } = (await (await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', workDir: work, scope: [] }) })).json()) as { id: string };
    await daemon.send(id, 'ORIGINAL-TASK: research the market', 'claude');
    workersOn = true;

    const run = await daemon.fanout(id, 'go back to the original task and answer', 'consensus', ['kimi', 'claude', 'perplexity']);

    // 1. Every worker saw the earlier message, not only the newest one.
    assert.match(seen['kimi']!.at(-1)!, /ORIGINAL-TASK/);
    assert.match(seen['claude']!.at(-1)!, /ORIGINAL-TASK/);
    // The plan argument is part of the result, not lost behind "I made a plan".
    const c = run.results.find((r) => r.provider === 'claude');
    assert.ok(c?.ok === true && /CLAUDE-PLAN/.test(c.report));
    // The failure is explicit, with its reason.
    const p = run.results.find((r) => r.provider === 'perplexity');
    assert.ok(p?.ok === false && /search service unavailable/.test(p.why));

    // 2. The question is shown by name, and the run waits: no comparison yet.
    const records = async (): Promise<readonly Record<string, unknown>[]> =>
      ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Record<string, unknown>[] }).records;
    const q = (await records()).find((r) => r['provider'] === 'consensus (questions)');
    assert.match(String(q?.['text']), /kimi asks:\*\*[\s\S]*What is the budget\?/);
    assert.doesNotMatch(String(q?.['text']), /senka:ask/, 'the panel marks are not in the card');
    assert.equal(seen['sup']!.length, 0, 'nothing compared while a worker waits on a question');

    // The answer goes to kimi, resumed from its own conversation; claude is not asked the question again.
    const claudeCalls = seen['claude']!.length;
    await daemon.send(id, 'Kimi: BUDGET-IS-100');
    assert.match(seen['kimi']!.at(-1)!, /What is the budget/, 'kimi is told its own question');
    assert.match(seen['kimi']!.at(-1)!, /ORIGINAL-TASK/, 'and still has the whole conversation');
    // Once nobody is left asking, round two: claude reads kimi's answer, unnamed, and challenges it.
    assert.equal(seen['claude']!.length, claudeCalls + 1);
    assert.match(seen['claude']!.at(-1)!, /ROUND 2 -- CHALLENGE[\s\S]*--- ANSWER A ---\nKIMI-RESULT with budget 100/);
    assert.doesNotMatch(seen['claude']!.at(-1)!, /The person answered the question/);
    assert.doesNotMatch(seen['claude']!.at(-1)!, /--- kimi ---/, 'the other answer carries no name');

    // 3. The supervisor read every result and the failure, and its report carries all of them in full.
    const deadline = Date.now() + 8000;
    let report = '';
    while (report === '' && Date.now() < deadline) {
      report = String((await records()).find((r) => r['provider'] === 'sup (judge)')?.['text'] ?? '');
      if (report === '') await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(seen['sup']!.at(-1)!, /ORIGINAL-TASK/, 'the supervisor has the conversation too');
    assert.match(seen['sup']!.at(-1)!, /--- kimi ---[\s\S]*KIMI-RESULT/);
    assert.match(seen['sup']!.at(-1)!, /--- claude ---[\s\S]*CLAUDE-PLAN/);
    assert.match(seen['sup']!.at(-1)!, /perplexity \(.*search service unavailable/);
    assert.match(report, /SUMMARY merged/);
    assert.match(report, /### kimi -- done\n\nKIMI-RESULT/);
    assert.match(report, /### claude -- done\n\nI made a plan\.\n\nCLAUDE-PLAN/);
    assert.match(report, /2 of 3 answers, 2 rounds; no answer from perplexity; judged by sup, which did not answer/);
    assert.match(report, /### perplexity -- failed\n\n\(.*search service unavailable/);
  } finally {
    await close();
  }
});
