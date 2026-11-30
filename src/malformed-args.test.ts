/**
 * A tool call whose arguments did not arrive as meant is told what actually
 * went wrong.
 *
 * Both shapes are the ones measured on 2026-09-26 in the session logs:
 *   - Kimi: arguments cut off mid-string at 7-17k characters (a step text
 *     repeating "Kraj." until the output limit). The provider stored them as
 *     `__parse_error`, and `plan` answered "steps must be a list" -- five
 *     times, each retry longer.
 *   - Claude: `steps: {steps: [...]}`, the list nested once more, refused as
 *     "not a list" although every step in it was well formed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { parse, PlanError } from './plan.ts';
import { runAgentLoop, malformedArgsMessage } from './agent-loop.ts';
import type { Provider, Turn, Message } from './providers.ts';

const good = [
  { id: 'a', text: 'read the code', state: 'done' },
  { id: 'b', text: 'write the fix', state: 'running' },
];

test('plan: the list nested once more (Claude, 2026-09-26) is taken as the list', () => {
  const p = parse({ steps: good });
  assert.deepEqual(p.steps.map((s) => s.id), ['a', 'b']);
});

test('plan: a list sent as a JSON string is taken as the list', () => {
  const p = parse(JSON.stringify(good));
  assert.equal(p.steps.length, 2);
});

test('plan: anything else is still refused, and says what arrived', () => {
  // Control for the unwrap: it must not start guessing.
  assert.throws(() => parse({ steps: good, extra: 1 }), /an object with keys "steps", "extra"/);
  assert.throws(() => parse({ items: good }), /an object with keys "items"/);
  assert.throws(() => parse('Kraj. Kraj.'), /a string \(11 characters\) that is not a JSON array: /);
  // The Kimi shape one level down: a cut-off array names WHY, not only "a string".
  assert.throws(() => parse('[{"text":"Kraj. Kraj.'), /not a JSON array: Unterminated string/);
  assert.throws(() => parse('{"steps":[]}'), PlanError);
  assert.throws(() => parse(undefined), /no `steps` field/);
});

function scripted(turns: readonly Turn[], seen: Message[][]): Provider {
  let i = 0;
  return {
    id: 'scripted',
    capabilities: ['shell', 'write'],
    async send(messages): Promise<Turn> {
      seen.push([...messages]);
      return turns[Math.min(i++, turns.length - 1)]!;
    },
  };
}

test('loop: cut-off arguments are reported as cut off, for plan and for any other tool', async () => {
  const cut = '{"steps":[{"text": "Istražiti playbooks. ' + 'Kraj. '.repeat(1200);
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted(
      [
        {
          text: '',
          stop: 'tools',
          toolCalls: [
            { id: 'p1', name: 'plan', input: { __parse_error: cut } },
            { id: 'b1', name: 'bash', input: { __parse_error: '{"command": "echo hi' } },
          ],
        },
        { text: 'Gotovo.', stop: 'end', toolCalls: [] },
      ],
      seen,
    ),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    maxSteps: 5,
  });

  assert.equal(out.status, 'done');
  const results = seen[1]!.filter((m) => m.role === 'tool');
  const planResult = results.find((m) => m.toolCallId === 'p1')!.content;
  const bashResult = results.find((m) => m.toolCallId === 'b1')!.content;

  assert.doesNotMatch(planResult, /must be a list/, 'the old, wrong diagnosis is gone');
  assert.match(planResult, /not valid JSON/);
  assert.match(planResult, /cut off at the output limit/, 'a long call is named as cut off');
  assert.match(planResult, /Kraj\. Kraj\./, 'the model is shown its own repetition');
  assert.match(bashResult, /arguments of this bash call were not valid JSON/);
  assert.match(bashResult, /Nothing was run/);
  assert.doesNotMatch(bashResult, /cut off/, 'a short broken call is not blamed on the limit');
});

test('malformedArgsMessage: valid JSON that is not an object is named as such, never as cut off', () => {
  const m = malformedArgsMessage('plan', '[1,2]');
  assert.match(m, /were valid JSON but a list/);
  assert.doesNotMatch(m, /not valid JSON/);
  const long = malformedArgsMessage('plan', JSON.stringify(Array(3000).fill('x')));
  assert.doesNotMatch(long, /cut off/, 'a long but whole list is not blamed on the limit');
  assert.match(malformedArgsMessage('plan', 'null'), /valid JSON but null/);
});

test('loop: a call whose input is null is answered, not crashed on', async () => {
  const seen: Message[][] = [];
  const out = await runAgentLoop({
    provider: scripted(
      [
        { text: '', stop: 'tools', toolCalls: [{ id: 'n1', name: 'read', input: null as unknown as Record<string, unknown> }] },
        { text: 'Gotovo.', stop: 'end', toolCalls: [] },
      ],
      seen,
    ),
    ctx: { workDir: tmpdir(), scope: [] },
    system: 's',
    task: 'do it',
    maxSteps: 5,
  });
  assert.equal(out.status, 'done');
  assert.ok(seen[1]!.some((m) => m.role === 'tool' && m.toolCallId === 'n1'), 'the call got a result');
});
