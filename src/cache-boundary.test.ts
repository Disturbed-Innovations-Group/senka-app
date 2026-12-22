/**
 * Prompt caching is a PREFIX match, so the property worth proving is byte
 * equality: two turns that pick different memories must still send the same
 * bytes up to the boundary, and the wire must mark exactly that half.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContext, type Doc, type KnowledgeSet } from './knowledge.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CACHE_BOUNDARY, beforeBoundary, flatSystem, splitSystem } from './cache-boundary.ts';
import { anthropicSystem, toOpenAI, withMessageBreakpoint, type Provider, type Turn } from './providers.ts';
import { runAgentLoop, skillCatalogueWords, withSupervisorDirection } from './agent-loop.ts';
import { replyLanguageInstruction } from './reply-lang.ts';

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

test('beforeBoundary puts session-wide text in the stable half, and appends where there is no marker', () => {
  const s = beforeBoundary(`RULES\n\n${CACHE_BOUNDARY}\n\nPICKED`, 'IDENTITY');
  assert.deepEqual(splitSystem(s), { stable: 'RULES\n\nIDENTITY', volatile: 'PICKED' });
  assert.equal(beforeBoundary('RULES', 'IDENTITY'), 'RULES\n\nIDENTITY');
  assert.equal(beforeBoundary('RULES', ''), 'RULES');
});

test('a rewritten Obsidian map leaves the stable half byte for byte the same', () => {
  const vault = (state: string) => ({ ...K, vaultProject: { name: 'Senka', mapPath: 'Senka.md', map: `Trenutno stanje: ${state}`, decisions: [], incidents: [] } });
  const a = splitSystem(buildContext(vault('jutro'), 'merge', 'BASE').system);
  const b = splitSystem(buildContext(vault('posle podne'), 'merge', 'BASE').system);
  assert.equal(a.stable, b.stable, 'the map is rewritten by every journal entry');
  assert.match(b.volatile, /posle podne/);
});

test('the loop sends identity, folder and answer shape in the stable half, a direction behind it', async () => {
  let seen = '';
  const provider: Provider = {
    id: 'fake',
    capabilities: [],
    async send(_m, _t, system): Promise<Turn> {
      seen = system;
      return { text: 'gotovo', toolCalls: [], stop: 'end' };
    },
  };
  const dir = await mkdtemp(join(tmpdir(), 'senka-boundary-loop-'));
  try {
    await runAgentLoop({ provider, ctx: { workDir: dir, scope: [] }, system: `RULES\n\n${CACHE_BOUNDARY}\n\nPICKED-MEMORY`, task: 'hi', replyLang: 'sr', gate: { direction: Promise.resolve('DO IT THIS WAY') } });
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  const { stable, volatile } = splitSystem(seen);
  assert.match(stable, /^RULES/);
  assert.match(stable, /You are fake/);
  assert.match(stable, /This session's folder:/);
  assert.ok(stable.endsWith(replyLanguageInstruction('sr')), 'the language line closes the stable half');
  assert.match(volatile, /^PICKED-MEMORY/);
  assert.doesNotMatch(stable, /PICKED-MEMORY|DO IT THIS WAY/);
});

test('a direction stays behind the boundary even when the prompt had no marker', () => {
  const { stable, volatile } = splitSystem(withSupervisorDirection('RULES', 'DO IT THIS WAY'));
  assert.equal(stable, 'RULES');
  assert.match(volatile, /^SUPERVISOR DIRECTION[\s\S]*DO IT THIS WAY$/);
  assert.equal(splitSystem(withSupervisorDirection(`RULES\n\n${CACHE_BOUNDARY}\n\nM`, 'D')).volatile, 'M\n\nSUPERVISOR DIRECTION (from a stronger model that will review your work when you call done):\nD');
});

test('the skill catalogue is picked by the session\'s first message, so the tool list does not change with each message', () => {
  const history = [{ role: 'user' as const, content: 'prva poruka', human: true as const }, { role: 'assistant' as const, content: 'ok' }];
  assert.equal(skillCatalogueWords(history, 'druga poruka'), 'prva poruka');
  assert.equal(skillCatalogueWords([], 'prva poruka'), 'prva poruka');
  assert.equal(skillCatalogueWords(undefined, 'x'), 'x');
  const first = 'BRANCH STATE FROM SENKA (measured 11:12:20): folder C:/w on wip/x.\nThis branch holds no commit development does not have.\n\nprva poruka';
  assert.equal(skillCatalogueWords([], first), 'prva poruka', 'the first message counts by its stored words, without the branch block');
  const unmarked = [
    { role: 'user' as const, content: 'prva poruka' },
    { role: 'assistant' as const, content: 'ok' },
    { role: 'user' as const, content: 'druga poruka' },
  ];
  assert.equal(skillCatalogueWords(unmarked, 'druga poruka'), 'prva poruka', 'a history without human marks keeps to its first user message');
  const noted = [{ role: 'user' as const, content: 'beleška demona' }, { role: 'user' as const, content: 'prva poruka', human: true as const }];
  assert.equal(skillCatalogueWords(noted, 'druga poruka'), 'prva poruka', 'a person\'s message wins over a daemon note before it');
});
