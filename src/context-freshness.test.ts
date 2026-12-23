import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { ContextEngine, FRESHNESS_RECHECK_MS } from './context-engine.ts';
import { load, knowledgeSignature, type KnowledgePaths } from './knowledge.ts';
import { readRecallDoc } from './owner-tools.ts';
import type { ContextInput } from './context-service.ts';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), 'senka-freshness-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const memoryDir = join(root, 'memory');
  const skillsDir = join(root, 'skills');
  const rulesFile = join(root, 'rules.md');
  const repo = join(root, 'repo');
  for (const dir of [memoryDir, skillsDir, repo]) await mkdir(dir);
  await writeFile(rulesFile, 'Original rules');
  const memory = join(memoryDir, 'finding.md');
  await writeFile(memory, doc('finding', 'original'));
  const input: ContextInput = {
    options: { stateRoot: join(root, 'state'), knowledge: { memoryDir, skillsDir, rulesFile }, vault: null, vaultOff: { path: root, why: 'off' } },
    snap: { id: 'fixture', workDir: repo }, text: 'finding', system: 'BASE', firstTurn: false,
  };
  let time = 0;
  let loads = 0;
  const hooks = {
    now: () => time,
    load: async (paths: KnowledgePaths) => { loads++; return load(paths); },
  };
  return { input, memory, memoryDir, skillsDir, rulesFile, hooks, loads: () => loads, advance: () => { time += FRESHNESS_RECHECK_MS; } };
}
const doc = (name: string, body: string) => `---\nname: ${name}\ndescription: finding\n---\n${body}`;

test('knowledge freshness: descriptions wait for the interval, recall reads the latest body', async (t) => {
  const f = await fixture(t);
  const engine = new ContextEngine(f.input.options, undefined, f.hooks);
  await engine.prepare(f.input);
  await writeFile(f.memory, doc('finding', 'edited externally with a longer body').replace('description: finding', 'description: revised catalogue'));
  const cached = await engine.prepare(f.input);
  assert.doesNotMatch(cached.system, /revised catalogue/);
  assert.match(await readRecallDoc(cached.recallSet!.memories[0]!), /edited externally with a longer body/);
  f.advance();
  assert.match((await engine.prepare(f.input)).system, /revised catalogue/);
  assert.equal(f.loads(), 2);
});

test('knowledge freshness: memory additions and deletions', async (t) => {
  const f = await fixture(t);
  const engine = new ContextEngine(f.input.options, undefined, f.hooks);
  await engine.prepare(f.input);
  await writeFile(join(f.memoryDir, 'added.md'), doc('added', 'new'));
  f.advance();
  assert.deepEqual((await engine.prepare(f.input)).recallSet?.memories.map((m) => m.name).sort(), ['added', 'finding']);
  await rm(f.memory);
  f.advance();
  assert.deepEqual((await engine.prepare(f.input)).recallSet?.memories.map((m) => m.name), ['added']);
});

test('knowledge freshness: rules edit and disappearance', async (t) => {
  const f = await fixture(t);
  const engine = new ContextEngine(f.input.options, undefined, f.hooks);
  await engine.prepare(f.input);
  await writeFile(f.rulesFile, 'Updated global standing rules');
  f.advance();
  assert.match((await engine.prepare(f.input)).system, /Updated global standing rules/);
  await rm(f.rulesFile);
  f.advance();
  assert.doesNotMatch((await engine.prepare(f.input)).system, /Updated global standing rules/);
});

for (const nested of [false, true]) test(`knowledge freshness: ${nested ? 'container' : 'plain'} skill edits, additions and deletions`, async (t) => {
  const f = await fixture(t);
  const dir = nested ? join(f.skillsDir, 'synced', 'account', 'skill') : join(f.skillsDir, 'skill');
  await mkdir(dir, { recursive: true });
  const file = join(dir, 'SKILL.md');
  await writeFile(file, doc('skill', 'old skill'));
  const engine = new ContextEngine(f.input.options, undefined, f.hooks);
  await engine.prepare(f.input);
  await writeFile(file, doc('skill', 'externally updated skill'));
  f.advance();
  assert.match(await readRecallDoc((await engine.prepare(f.input)).recallSet!.skills[0]!), /externally updated skill/);
  await rm(file);
  f.advance();
  assert.deepEqual((await engine.prepare(f.input)).recallSet?.skills, []);
  await writeFile(file, doc('skill', 'restored'));
  f.advance();
  assert.match(await readRecallDoc((await engine.prepare(f.input)).recallSet!.skills[0]!), /restored/);
});

test('knowledge freshness: unchanged inputs and ignored files never reload', async (t) => {
  const f = await fixture(t);
  const engine = new ContextEngine(f.input.options, undefined, f.hooks);
  await engine.prepare(f.input);
  await writeFile(join(f.memoryDir, 'MEMORY.md'), 'ignored index');
  await writeFile(join(f.memoryDir, 'other.txt'), 'ignored text');
  for (let i = 0; i < 3; i++) { f.advance(); await engine.prepare(f.input); }
  assert.equal(f.loads(), 1);
  engine.invalidate(f.memoryDir);
  await engine.prepare(f.input);
  assert.equal(f.loads(), 2);
});

for (const late of [false, true]) test(`knowledge freshness: ${late ? 'late' : 'throwing'} checks keep the cached set and retry`, async (t) => {
  const f = await fixture(t);
  let fail = false;
  let signature = await knowledgeSignature(f.input.options.knowledge!);
  const logs: string[] = [];
  t.mock.method(console, 'error', (line: string) => logs.push(line));
  const engine = new ContextEngine(f.input.options, undefined, {
    ...f.hooks, deadlineMs: 10,
    signature: async () => {
      if (fail) {
        if (late) await pause(50);
        throw new Error('fixture stat failed');
      }
      return signature;
    },
  });
  const first = await engine.prepare(f.input);
  fail = true;
  await writeFile(f.memory, doc('finding', 'changed outside daemon'));
  f.advance();
  assert.deepEqual((await engine.prepare(f.input)).recallSet, first.recallSet);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, late ? /within 10 ms/ : /fixture stat failed/);
  assert.equal(f.loads(), 1);
  fail = false;
  signature = await knowledgeSignature(f.input.options.knowledge!);
  // One walk per folder at a time: let the late one finish before the retry.
  if (late) await pause(80);
  f.advance();
  assert.match(await readRecallDoc((await engine.prepare(f.input)).recallSet!.memories[0]!), /changed outside daemon/);
  assert.equal(f.loads(), 2);
});

test('knowledge freshness: a dangling link in a synced skills folder is part of the signature, not a check that always fails', async (t) => {
  const f = await fixture(t);
  const account = join(f.skillsDir, 'synced', 'account');
  await mkdir(join(account, 'real'), { recursive: true });
  await writeFile(join(account, 'real', 'SKILL.md'), doc('real', 'body'));
  await symlink(join(f.skillsDir, 'nowhere'), join(account, 'dangling'), 'junction');
  // Before: the strict walk threw on the dangling entry, so every check failed
  // and the cache was served forever. Now it is classified the way load() does.
  const before = await knowledgeSignature(f.input.options.knowledge!);
  await writeFile(join(account, 'real', 'SKILL.md'), doc('real', 'edited'));
  assert.notEqual(await knowledgeSignature(f.input.options.knowledge!), before);
});

test('knowledge freshness: a load that skipped something is reloaded next check, even with an equal signature', async (t) => {
  const f = await fixture(t);
  let skip = true;
  const engine = new ContextEngine(f.input.options, undefined, {
    ...f.hooks,
    signature: async () => 'same',
    load: async (paths) => {
      const r = await f.hooks.load(paths);
      // A rules file held by antivirus for a moment: stat worked, read did not.
      return skip ? { ...r, rules: '', skipped: [...r.skipped, { path: paths.rulesFile, why: 'RULES NOT LOADED: EBUSY' }] } : r;
    },
  });
  assert.doesNotMatch((await engine.prepare(f.input)).system, /Original rules/);
  skip = false;
  f.advance();
  assert.match((await engine.prepare(f.input)).system, /Original rules/);
  assert.equal(f.loads(), 2);
});

test('knowledge freshness: a failed memory-folder reload drops the old memories instead of serving them', async (t) => {
  const f = await fixture(t);
  let broken = false;
  const engine = new ContextEngine(f.input.options, undefined, {
    ...f.hooks,
    load: async (paths) => {
      const r = await f.hooks.load(paths);
      return broken ? { ...r, memories: [], skipped: [...r.skipped, { path: f.memoryDir, why: 'unreadable' }] } : r;
    },
  });
  await engine.prepare(f.input);
  await writeFile(f.memory, doc('finding', 'touched'));
  broken = true;
  f.advance();
  await engine.prepare(f.input); // The failed reload.
  // Within the same interval: no stale memories from the cache, a fresh try.
  assert.deepEqual((await engine.prepare(f.input)).recallSet?.memories, []);
  assert.equal(f.loads(), 3);
});

test('knowledge freshness: a memory with no name in its frontmatter is not a failed read -- the set stays cached', async (t) => {
  const f = await fixture(t);
  // Measured 2026-10-02: five memories with `name: ""` in the owner's folder of
  // 359 made every check drop the cache and reread the whole folder each turn.
  await writeFile(join(f.memoryDir, 'unnamed.md'), '---\nname: ""\n---\nbody');
  const engine = new ContextEngine(f.input.options, undefined, f.hooks);
  await engine.prepare(f.input);
  for (let i = 0; i < 3; i++) { f.advance(); await engine.prepare(f.input); }
  assert.equal(f.loads(), 1);
  assert.deepEqual((await engine.prepare(f.input)).recallSet?.memories.map((m) => m.name), ['finding']);
});

test('knowledge freshness: a synced skill folder with no SKILL.md is a content skip too -- no reload loop', async (t) => {
  const f = await fixture(t);
  // A claude.ai sync container: account group, one real skill, one folder without SKILL.md.
  const account = join(f.skillsDir, 'synced', 'account');
  await mkdir(join(account, 'real'), { recursive: true });
  await mkdir(join(account, 'empty'), { recursive: true });
  await writeFile(join(account, 'real', 'SKILL.md'), doc('real', 'body'));
  const engine = new ContextEngine(f.input.options, undefined, f.hooks);
  await engine.prepare(f.input);
  for (let i = 0; i < 3; i++) { f.advance(); await engine.prepare(f.input); }
  assert.equal(f.loads(), 1);
});

test('knowledge freshness: an invalidate during the check wins over an equal signature', async (t) => {
  const f = await fixture(t);
  let engine!: ContextEngine;
  let invalidateNow = false;
  engine = new ContextEngine(f.input.options, undefined, {
    ...f.hooks,
    signature: async () => {
      if (invalidateNow) engine.invalidate(f.memoryDir);
      return 'same';
    },
  });
  await engine.prepare(f.input);
  invalidateNow = true;
  f.advance();
  await engine.prepare(f.input);
  assert.equal(f.loads(), 2, 'the set invalidated mid-check is not served again');
});

test('knowledge freshness: invalidate during reload prevents cache replacement', async (t) => {
  const f = await fixture(t);
  let invalidate = false;
  const engine = new ContextEngine(f.input.options, undefined, {
    ...f.hooks,
    load: async (paths) => {
      const result = await f.hooks.load(paths);
      if (invalidate) engine.invalidate(f.memoryDir);
      return result;
    },
  });
  await engine.prepare(f.input);
  await writeFile(f.memory, doc('finding', 'changed'));
  f.advance();
  invalidate = true;
  await engine.prepare(f.input);
  invalidate = false;
  await engine.prepare(f.input);
  assert.equal(f.loads(), 3);
});
