/** A fold must not excuse re-reading results that the worker can still see. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, type LoopEvent } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';

test('control: repeated reads whose previous result survives every fold still end at read 12', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-stall-fold-retained-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const contents = `STILL_VISIBLE_READ_RESULT ${'x'.repeat(600)}\n`;
  await writeFile(join(dir, 'app.txt'), contents, 'utf8');

  const events: LoopEvent[] = [];
  let readsRequested = 0;
  let retainedAfterFold = 0;
  const provider: Provider = {
    id: 'fake',
    capabilities: ['shell'],
    async send(messages): Promise<Turn> {
      if (readsRequested > 0) {
        // Assert against what the provider actually receives, not merely the
        // compactor's configured window: the preceding result is still here.
        const previous = messages.find((m) => m.role === 'tool' && m.toolCallId === `read-${readsRequested - 1}`);
        assert.equal(previous?.content, contents, 'the last read remains visible verbatim');
        if (events.some((e) => e.toolName === 'context' && /^folded /.test(e.detail))) retainedAfterFold++;
      }
      if (readsRequested === 20) {
        return { text: '', toolCalls: [{ id: 'done', name: 'done', input: { report: 'finished' } }], stop: 'tools' };
      }
      const i = readsRequested++;
      return {
        text: '',
        // Alternate equivalent paths so the consecutive identical-call guard
        // cannot supply a false positive for this stall-check assertion.
        toolCalls: [{ id: `read-${i}`, name: 'read', input: { path: i % 2 === 0 ? 'app.txt' : './app.txt' } }],
        stop: 'tools',
      };
    },
  };

  const out = await runAgentLoop({
    provider,
    system: 'test',
    task: 'inspect the file',
    ctx: { workDir: dir, scope: [] },
    // Once enough messages exist to fold, their retained tail alone exceeds
    // this budget. Later folds must not forgive reads still in that tail.
    historyBudgetBytes: 1_000,
    onEvent: (e) => events.push(e),
  });

  assert.ok(retainedAfterFold >= 2, 'several actual folds retained the immediately preceding read');
  assert.equal(out.status, 'failed', 'folding unrelated older messages must not let unchanged, still-visible reads continue to done');
  assert.match(out.report, /app\.txt was read 12 times/);
  assert.equal(readsRequested, 12, 'the original read limit still applies');
});
