/**
 * Prompt caching is a PREFIX match, so the property worth proving is byte
 * equality: two turns that pick different memories must still send the same
 * bytes up to the boundary, and the wire must mark exactly that half.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContext, type Doc, type KnowledgeSet } from './knowledge.ts';
import { CACHE_BOUNDARY, flatSystem, splitSystem } from './cache-boundary.ts';
import { anthropicSystem, toOpenAI, withMessageBreakpoint } from './providers.ts';

const doc = (name: string, description: string, body = ''): Doc => ({ name, description, body, path: `${name}.md`, bytes: body.length });

const K: KnowledgeSet = {
  rules: 'RULE ONE: production needs ship it.\n'.repeat(200),
  memories: [
    doc('merge-orchestrator', 'merge orchestrator lock exit codes queue'),
    doc('imagekit-thumbnails', 'imagekit thumbnail avatar transform cold cache'),
  ],
  skills: [doc('preview', 'preview server refresh vite', 'Run the preview procedure.')],
  skipped: [],
};

test('two requests that pick different memories share the stable half byte for byte', () => {
  const a = buildContext(K, 'merge orchestrator lock', 'BASE');
  const b = buildContext(K, 'imagekit thumbnail avatar', 'BASE');
  assert.notEqual(a.system, b.system, 'the requests really did pick different context');
  const sa = splitSystem(a.system);
  const sb = splitSystem(b.system);
  assert.equal(sa.stable, sb.stable);
  assert.match(sa.stable, /RULE ONE/);
  assert.match(sa.stable, /Skills readable with `recall`/, 'the skill index is session-stable and sits above the boundary');
  assert.match(sa.volatile, /merge-orchestrator/);
  assert.match(sb.volatile, /imagekit-thumbnails/);
  assert.doesNotMatch(sa.stable, /merge-orchestrator|imagekit-thumbnails/, 'no scored memory leaks into the cached half');
});

test('what the daemon appends for one turn lands after the boundary, not inside the cached half', () => {
  const pack = buildContext(K, 'merge', 'BASE');
  const withPlan = `${pack.system}\n\nPLAN MODE IS ON.`;
  assert.equal(splitSystem(withPlan).stable, splitSystem(pack.system).stable);
  assert.match(splitSystem(withPlan).volatile, /PLAN MODE IS ON\.$/);
});

test('the marker never reaches a model as text', () => {
  const pack = buildContext(K, 'merge', 'BASE');
  assert.ok(pack.system.includes(CACHE_BOUNDARY));
  assert.ok(!flatSystem(pack.system).includes(CACHE_BOUNDARY));
  assert.ok(!flatSystem(`${pack.system}\n\n${CACHE_BOUNDARY}\n\nagain`).includes(CACHE_BOUNDARY), 'every occurrence, not just the first');
  const wire = JSON.stringify(toOpenAI([{ role: 'user', content: 'hi' }], pack.system));
  assert.ok(!wire.includes('senka:cache-boundary'));
  assert.ok(!JSON.stringify(anthropicSystem(pack.system)).includes('senka:cache-boundary'));
});

test('a prompt with no marker is all stable and caches whole', () => {
  assert.deepEqual(splitSystem('fixed'), { stable: 'fixed', volatile: '' });
  assert.deepEqual(anthropicSystem('fixed'), [{ type: 'text', text: 'fixed', cache_control: { type: 'ephemeral' } }]);
});

test('anthropic system: only the stable half carries cache_control', () => {
  const blocks = anthropicSystem(buildContext(K, 'merge', 'BASE').system) as { text: string; cache_control?: unknown }[];
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0]?.cache_control, { type: 'ephemeral' });
  assert.equal(blocks[1]?.cache_control, undefined);
  assert.match(blocks[1]?.text ?? '', /merge-orchestrator/);
});

test('the last user message is marked so the next tool-loop step reads the transcript from cache', () => {
  const str = withMessageBreakpoint([{ role: 'user', content: 'do it' }]) as { content: { cache_control?: unknown; text?: string }[] }[];
  assert.deepEqual(str[0]?.content, [{ type: 'text', text: 'do it', cache_control: { type: 'ephemeral' } }]);

  const input = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file text' }] },
  ];
  const out = withMessageBreakpoint(input) as { content: Record<string, unknown>[] }[];
  assert.deepEqual(out[2]?.content[0]?.['cache_control'], { type: 'ephemeral' });
  assert.equal((input[2]?.content as Record<string, unknown>[])[0]?.['cache_control'], undefined, 'the caller\'s array is not mutated');
  assert.equal(out[0]?.content, 'go', 'earlier messages are untouched');
});

test('no breakpoint where the API would refuse one', () => {
  const thinkingLast = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 's' }] }];
  assert.equal(withMessageBreakpoint(thinkingLast), thinkingLast, 'an assistant turn is left alone');
  const empty = [{ role: 'user', content: '' }];
  assert.equal(withMessageBreakpoint(empty), empty, 'an empty message has no block to mark');
  assert.deepEqual(withMessageBreakpoint([]), []);
});
