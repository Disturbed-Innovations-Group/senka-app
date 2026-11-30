/**
 * A mid-run fold carries the branch as it is NOW (agent-loop.ts, compact.ts
 * `preface`): the folded summary starts with a fresh `branchFacts()` answer,
 * and that callback is asked once per fold -- never for a step that did not
 * fold, where it would only cost git calls.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, type LoopEvent } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';

test('every fold puts a fresh branch measurement first in its summary, once per fold', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-fold-bf-'));
  const turns: Turn[] = [];
  // Different files, so the stall check's read counter is not what ends it.
  for (let i = 0; i < 24; i++) {
    await writeFile(join(dir, `f${i}.txt`), `${'x'.repeat(600)} ${i}\n`, 'utf8');
    turns.push({ text: '', toolCalls: [{ id: `r${i}`, name: 'read', input: { path: `f${i}.txt` } }], stop: 'tools' });
  }
  turns.push({ text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'read them all' } }], stop: 'tools' });
  let i = 0;
  const provider: Provider = {
    id: 'fake',
    capabilities: ['shell'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t === undefined) throw new Error('script exhausted');
      return t;
    },
  };

  let asked = 0;
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({
    provider,
    system: 'test',
    task: 'read everything',
    ctx: { workDir: dir, scope: [] },
    historyBudgetBytes: 6_000,
    branchFacts: async () => {
      asked++;
      return `BRANCH STATE FROM SENKA: measurement ${asked}`;
    },
    onEvent: (e) => events.push(e),
  });

  assert.equal(out.status, 'done', out.report);
  const folds = events.filter((e) => e.toolName === 'context' && /^folded /.test(e.detail)).length;
  assert.ok(folds >= 1, 'the budget forced at least one fold');
  assert.equal(asked, folds, 'one measurement per fold, none between');
  const summary = out.messages.find((m) => m.role === 'user' && m.content.includes('[Earlier in this session, folded'));
  assert.equal(summary?.content.split('\n')[0], `BRANCH STATE FROM SENKA: measurement ${asked}`, 'the latest measurement leads the summary');
});
