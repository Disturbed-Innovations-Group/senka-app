/**
 * A known blocker stops the run at once (owner's plan, 2026-11-23, item 1): no retry,
 * no trip back to an open plan. Narrow: a passing answer that only QUOTES a refusal is work.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { runAgentLoop, type LoopEvent } from './agent-loop.ts';
import { BLOCKER_PREFIX, knownBlocker } from './known-blocker.ts';
import type { McpRegistry } from './mcp.ts';
import type { Provider, Turn } from './providers.ts';

const NO_PRICE = 'edit_video has no server price before it runs, so it cannot run under a Senka budget.';

test('knownBlocker: only answers that say they are final', () => {
  assert.equal(knownBlocker(`MCP error: ${NO_PRICE}`, true), `MCP error: ${NO_PRICE}`);
  assert.equal(knownBlocker('{"ok":false,"code":"no_price"}', true), '{"ok":false,"code":"no_price"}');
  assert.equal(knownBlocker(`grep hit: ${NO_PRICE}`, false), null, 'a passing call that quotes the refusal is not one');
  assert.equal(knownBlocker('App Copilot finished.\n\nBLOCKED: no frame tool', false), 'no frame tool', 'a room that stopped on one');
  assert.equal(knownBlocker('ERROR: BLOCKED: withdrawn', true), 'withdrawn');
  assert.equal(knownBlocker('App Copilot failed: BLOCKED: no budget', true), 'no budget');
  assert.equal(knownBlocker('  "14:10 ok: BLOCKED: x",', false), null, 'a log line quoting one is not one');
  assert.equal(knownBlocker('budget_required: approve a new budget', true), null, 'a retryable refusal is not final');
  assert.equal(knownBlocker('timeout after 30000ms', true), null);
});

function scripted(turns: readonly Turn[]): Provider & { sent: number } {
  const p = {
    id: 'scripted',
    capabilities: ['shell', 'write'] as const,
    sent: 0,
    async send(): Promise<Turn> {
      return turns[Math.min(p.sent++, turns.length - 1)]!;
    },
  };
  return p as unknown as Provider & { sent: number };
}
const call = (id: string, name: string, input: Record<string, unknown>): Turn => ({ text: '', toolCalls: [{ id, name, input }], stop: 'tools' });

function registry(answer: (name: string) => Promise<{ text: string; images: [] }>): McpRegistry {
  const tool = (bareName: string) => ({ name: `mcp__app__${bareName}`, server: 'app', bareName, description: bareName, parameters: { type: 'object', properties: {} } });
  const reg: McpRegistry = {
    tools: [tool('edit_video'), tool('list_canvas')],
    connected: ['app'],
    failed: [],
    call: (name) => answer(name),
    retryFailed: async () => {},
    visibleTo: () => reg,
    close: async () => {},
  };
  return reg;
}

const planned = call('p1', 'plan', { steps: [{ text: 'iseci snimak', state: 'running' }, { text: 'napravi probu', state: 'pending' }] });

test('a known blocker ends the run at once, with the open steps kept and the reason said', async () => {
  const events: LoopEvent[] = [];
  const provider = scripted([planned, call('c1', 'mcp__app__edit_video', { operation: 'trim' }), call('c2', 'mcp__app__edit_video', { operation: 'trim' })]);
  const started = Date.now();
  const out = await runAgentLoop({
    provider,
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'iseci snimak',
    maxSteps: 20,
    replyLang: 'sr',
    mcp: registry(async () => { throw new Error(NO_PRICE); }),
    onEvent: (e) => events.push(e),
  });
  const ms = Date.now() - started;
  assert.equal(out.status, 'done');
  assert.equal(provider.sent, 2, 'no step after the blocker: no retry, no trip back to the plan');
  assert.deepEqual(out.openSteps, ['iseci snimak', 'napravi probu'], 'the plan stays open for later');
  assert.match(out.report, /^Stala sam odmah: edit_video .*Razlog: .*has no server price/);
  assert.equal(events.filter((e) => /sent back to the plan/.test(e.detail)).length, 0);
  assert.ok(events.some((e) => e.type === 'error' && /stopped on a known blocker from mcp__app__edit_video/.test(e.detail)));
  console.log(`known blocker: stopped after ${provider.sent} model steps, ${ms} ms, report: ${out.report}`);
});

test('a Copilot room says its blocker in the form the sending session stops on', async () => {
  const out = await runAgentLoop({
    provider: scripted([call('c1', 'mcp__app__edit_video', { operation: 'trim' })]),
    ctx: { workDir: tmpdir(), scope: [], copilot: true },
    system: 's',
    task: 'iseci',
    maxSteps: 20,
    mcp: registry(async () => { throw new Error(NO_PRICE); }),
  });
  assert.ok(out.report.startsWith(BLOCKER_PREFIX), out.report);
  assert.notEqual(knownBlocker(`App Copilot finished in session x.\n\n${out.report}`, false), null);
});

test('normal flow is unchanged: an answer that is not a blocker goes on to the next step', async () => {
  const provider = scripted([
    call('c1', 'mcp__app__list_canvas', {}),
    call('c2', 'plan', { steps: [{ text: 'pogledaj', state: 'done' }] }),
    { text: 'Gotovo.', toolCalls: [], stop: 'end' },
  ]);
  const out = await runAgentLoop({
    provider,
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'pogledaj kanvas',
    maxSteps: 20,
    // Quotes the refusal in a passing answer: still work, not a stop.
    mcp: registry(async () => ({ text: `notes: ${NO_PRICE}`, images: [] })),
  });
  assert.equal(out.status, 'done');
  assert.equal(provider.sent, 3, 'every step ran');
  assert.equal(out.report, 'Gotovo.');
  console.log(`normal flow: ${provider.sent} model steps, report: ${out.report}`);
});
