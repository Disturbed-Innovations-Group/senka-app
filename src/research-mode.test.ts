/**
 * Research mode's clock and its three levels (owner, 2026-12-19).
 *
 * The model is not trusted with the time: a fake one here searches for ever,
 * and the test measures that the run is CUT at the limit and still hands over
 * what it found -- said to be partial. The rest is the shape around the
 * model: what it is told when the time for searching is over, the one
 * send-back when an answer misses its plan or the count the person asked for,
 * and the record of every search kept beside the answer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIGHT_TOOLS, lightSystem } from './light-modes.ts';
import { askedCount, listSizes, runResearch, RESEARCH_LIMIT_MS, RESEARCH_WRITE_MS } from './research-mode.ts';
import type { LoopOptions } from './agent-loop.ts';
import type { Message, Provider, Turn } from './providers.ts';

const text = (m: readonly Message[]): string => m.map((x) => (typeof x.content === 'string' ? x.content : '')).join('\n');
const call = (name: string, input: Record<string, unknown>): Turn => ({ text: '', toolCalls: [{ id: `c${Math.random()}`, name, input }], stop: 'tools' });

/** A web that answers every search with its own query, and counts them. */
function web(): { readonly searched: string[]; readonly tools: NonNullable<LoopOptions['webResearch']> } {
  const searched: string[] = [];
  return {
    searched,
    tools: {
      search: async (query) => {
        searched.push(query);
        return { answer: `FOUND for ${query}`, sources: [{ title: `Source of ${query}`, url: `https://example.com/${searched.length}` }], grounded: true, queries: [query] };
      },
      research: async (question) => ({ report: `REPORT for ${question}`, sources: [], subQueries: [question], failed: [], truncated: false }),
    },
  };
}

async function loop(provider: Provider, more: Partial<LoopOptions> = {}): Promise<LoopOptions> {
  const workDir = await mkdtemp(join(tmpdir(), 'senka-research-'));
  return {
    provider,
    ctx: { workDir, scope: [], planOnly: true, onlyTools: LIGHT_TOOLS.research },
    system: lightSystem('research'),
    task: 'how do small teams ship a desktop app?',
    fullAnswer: true,
    ...more,
  };
}

test('the limits are the owner\'s: told to write at 12 minutes, cut off at 15', () => {
  assert.equal(RESEARCH_LIMIT_MS, 15 * 60_000);
  assert.equal(RESEARCH_WRITE_MS, 12 * 60_000);
  assert.ok(RESEARCH_WRITE_MS < RESEARCH_LIMIT_MS, 'the time to write is inside the limit');
});

test('a model that searches for ever is CUT at the limit, and what it found comes back as a partial result', async () => {
  let n = 0;
  let sawClock = false;
  const endless: Provider = {
    id: 'searcher',
    capabilities: [],
    async send(messages): Promise<Turn> {
      if (/RESEARCH CLOCK/.test(text(messages))) sawClock = true;
      await new Promise((r) => setTimeout(r, 40));
      // Never answers: only the clock ends this.
      return call('web_search', { query: `question ${++n}` });
    },
  };
  const w = web();
  const events: string[] = [];
  const started = Date.now();

  const r = await runResearch(await loop(endless, { webResearch: w.tools, onEvent: (e) => events.push(`${e.type}:${e.toolName ?? ''}:${e.detail}`) }), { limitMs: 1200, writeMs: 500 });
  const took = Date.now() - started;

  // It really ended at the limit -- not at the model's pleasure, and not long after.
  assert.ok(took >= 1200, `not before the limit (${took} ms)`);
  assert.ok(took < 1200 + 4000, `and promptly after it (${took} ms)`);
  assert.equal(r.partial, true);
  assert.equal(r.status, 'stopped');
  assert.equal(r.plan, undefined, 'no plan is invented for a run that wrote none');

  // What it had found is handed over, in the sources' own words, and called partial.
  assert.match(r.report, /The research was cut off at its \d+-minute limit\./);
  assert.match(r.report, /PARTIAL result/);
  assert.match(r.report, /### 1\. question 1\n\nFOUND for question 1/);
  assert.match(r.report, /Source of question 1: https:\/\/example\.com\/1/);
  assert.match(r.evidence, /recorded by Senka/);
  assert.match(r.evidence, /1\. search: question 1 -- ok/);

  // From the write mark on the web refused, and the model was told why.
  assert.equal(sawClock, true, 'the model was told the time for searching is over');
  assert.ok(r.notes.some((x) => !x.ok && /research time is up/.test(x.found)), 'a search after the mark was refused');
  assert.ok(w.searched.length < n, 'the refused searches never reached the web');
  assert.ok(events.some((e) => /research clock: the time for searching is over/.test(e)), 'and the panel says whose message it was');
});

test('told that the time is over, a model that listens writes its three levels from what it has', async () => {
  let n = 0;
  const listens: Provider = {
    id: 'listener',
    capabilities: [],
    async send(messages): Promise<Turn> {
      await new Promise((r) => setTimeout(r, 30));
      if (/RESEARCH CLOCK/.test(text(messages))) {
        return call('done', { report: '## Conclusion\nShip with an installer.\n\n## Reasoning\nBecause [1].', plan: '1. Build\n2. Sign\n3. Publish', evidence: 'could not verify pricing' });
      }
      return call('web_search', { query: `angle ${++n}` });
    },
  };
  const w = web();

  const r = await runResearch(await loop(listens, { webResearch: w.tools }), { limitMs: 20_000, writeMs: 250 });

  assert.equal(r.status, 'done');
  assert.equal(r.partial, false);
  assert.match(r.report, /## Conclusion\nShip with an installer\./);
  assert.match(r.report, /## Reasoning/);
  assert.equal(r.plan, '1. Build\n2. Sign\n3. Publish', 'the detailed plan is its own level');
  // The model's own words about what it could not verify, then Senka's record of what was read.
  assert.match(r.evidence, /could not verify pricing[\s\S]*What was searched and read \(recorded by Senka, \d+\):\n1\. search: angle 1 -- ok/);
  assert.ok(r.ms < 20_000);
});

test('a finished answer with no detailed plan is sent back once, and the plan it then gives is kept', async () => {
  const asked: string[] = [];
  const forgetful: Provider = {
    id: 'forgetful',
    capabilities: [],
    async send(messages): Promise<Turn> {
      const last = messages[messages.length - 1];
      asked.push(typeof last?.content === 'string' ? last.content : '');
      return /not complete yet/.test(text(messages))
        ? call('done', { report: 'Conclusion and reasoning.', plan: '1. First\n2. Second' })
        : call('done', { report: 'Conclusion and reasoning.' });
    },
  };

  const r = await runResearch(await loop(forgetful));

  assert.equal(r.status, 'done');
  assert.equal(r.plan, '1. First\n2. Second');
  assert.equal(asked.length, 2, 'sent back once');
  assert.match(asked[1]!, /DETAILED PLAN is missing/);
});

test('asked for five and given three: sent back once, and what was counted is said, never passed over', async () => {
  let dones = 0;
  const short: Provider = {
    id: 'short',
    capabilities: [],
    async send(): Promise<Turn> {
      dones++;
      return call('done', { report: 'Conclusion.\n\n1. One\n2. Two\n3. Three', plan: 'Phase A, then phase B.' });
    },
  };

  const r = await runResearch(await loop(short, { task: 'daj mi 5 ideja za lansiranje' }));

  assert.equal(dones, 2, 'one send-back, not a loop');
  assert.equal(r.status, 'done');
  assert.match(r.report, /Senka's note:\*\* 5 items were asked for, and the answer has no numbered list of exactly 5 \(counted: 3\)/);
  assert.match(r.evidence, /Items asked for: 5\. Numbered lists in the answer: 3\./);
});

test('the count the person asked for is read from the question, and numbered lists are counted per level', () => {
  assert.equal(askedCount('daj mi 20 ideja za video'), 20);
  assert.equal(askedCount('Treba mi 15 konkretnih primera iz prakse'), 15);
  assert.equal(askedCount('give me 10 options'), 10);
  assert.equal(askedCount('top 7 really good ideas'), 7);
  assert.equal(askedCount('koliko košta Unreal licenca u 2026?'), null);
  assert.equal(askedCount('uporedi 3 temeljna pristupa'), null, 'a number before another word is not a count of items');
  assert.equal(askedCount('1 ideja'), null, 'one thing is not a list');

  assert.deepEqual(listSizes('1. a\n2. b\n3. c'), [3]);
  assert.deepEqual(listSizes('### 1. A\ntext\n### 2. B\n\n1. x\n2. y\n3. z\n4. w').sort(), [2, 4], 'headings and a list are counted apart');
  assert.deepEqual(listSizes('1. a\n   1. sub\n   2. sub\n2. b\n3. c').sort(), [2, 3], 'a nested list does not break the one around it');
  assert.deepEqual(listSizes('**1. Bold**\n**2. Bold**'), [2]);
  assert.deepEqual(listSizes('no list here, only 2026. godina'), []);
});
