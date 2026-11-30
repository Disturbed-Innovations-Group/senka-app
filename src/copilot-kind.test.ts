/**
 * A Copilot turn (send(..., kind 'copilot')) is routed fast and kept away from
 * the owner's lists. Measured 2026-09-28 before this: the Copilot brief was
 * classed `frontier`, took a 13-22 s supervisor gate and the slowest model,
 * and one answer wrote a (false) entry into the owner's TODO.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

/** A provider that answers once and records the tools and messages it was given. */
function recording(id: string) {
  const seen: { tools: string[]; defs: readonly ToolDefinition[]; messages: readonly Message[] }[] = [];
  const provider: Provider = {
    id,
    capabilities: ['shell', 'write', 'judgement'],
    async send(messages: readonly Message[], tools: readonly ToolDefinition[]): Promise<Turn> {
      seen.push({ tools: tools.map((t) => t.name), defs: tools, messages });
      return { text: 'ok', toolCalls: [], stop: 'end' };
    },
  };
  return { provider, seen };
}

async function daemonWith(p: Provider, todoFile: string, extra: Record<string, unknown> = {}) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-copilot-kind-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [p], system: 't', todoFile, judgeWaitMs: 0, ...extra });
  const { close } = await daemon.start();
  const store = (daemon as unknown as { store: { create: (...a: unknown[]) => Promise<string>; load: (id: string) => Promise<{ records: Record<string, unknown>[] } | null> } }).store;
  return { daemon, stateRoot, store, close };
}

/** How many pictures a provider call carried, across all its messages. */
function imagesIn(messages: readonly Message[]): number {
  return messages.reduce((n, m) => n + ((m as { images?: readonly unknown[] }).images?.length ?? 0), 0);
}

// 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('a copilot follow-up does NOT resend the earlier turn\'s picture; an ordinary turn does (control)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-copilot-img-'));
  const r = recording('claude');
  const { daemon, stateRoot, store, close } = await daemonWith(r.provider, join(dir, 'TODO.md'));
  const { store: storeImage } = await import('./images.ts');
  try {
    for (const kind of ['copilot', undefined] as const) {
      const sid = await store.create(`img-${kind ?? 'plain'}`, stateRoot, [], false, false, false);
      const img = await storeImage(stateRoot, sid, { mime: 'image/png', bytes: PNG, name: 'refine.png' });
      await daemon.send(sid, 'look at this', 'claude', 'owner', [img], undefined, kind);
      assert.equal(imagesIn(r.seen[r.seen.length - 1]?.messages ?? []), 1, `${kind ?? 'plain'}: the first turn sees its picture`);
      await daemon.send(sid, 'and now add fog', 'claude', 'owner', undefined, undefined, kind);
      const follow = r.seen[r.seen.length - 1]?.messages ?? [];
      assert.equal(imagesIn(follow), kind === 'copilot' ? 0 : 1, `${kind ?? 'plain'}: pictures on the follow-up`);
      // Left out on purpose is SAID, so the model knows a picture existed.
      const noted = follow.some((m) => /image\(s\) were attached to this earlier message; not resent/.test(m.content));
      assert.equal(noted, kind === 'copilot', `${kind ?? 'plain'}: note about the earlier picture`);
    }
  } finally {
    await close();
  }
});

test('a copilot turn reads only the Stvorio room\'s skills and never create_skill; an ordinary turn keeps the whole library', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-copilot-skills-'));
  const skillsDir = join(dir, 'skills');
  const kitDir = join(dir, 'kit');
  const skill = async (root: string, name: string, description: string): Promise<void> => {
    await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`, 'utf8');
  };
  await skill(skillsDir, 'ship-it', 'Promote the integration branch to production');
  await skill(skillsDir, 'seedance-prompt', 'Write a Seedance 2.0 video prompt');
  await mkdir(kitDir, { recursive: true });
  const r = recording('claude');
  const { daemon, stateRoot, store, close } = await daemonWith(r.provider, join(dir, 'TODO.md'), {
    skills: { userSkillsDir: skillsDir, claudeSettingsPath: join(dir, 'no-settings.json'), installedPluginsPath: join(dir, 'no-plugins.json') },
    roomKitDir: kitDir,
  });
  try {
    const sid = await store.create('copilot', stateRoot, [], false, false, false);
    // An empty room: no skill tool at all, not an empty catalogue -- and never the owner's.
    await daemon.send(sid, 'write a seedance prompt for a wolf', 'claude', 'owner', undefined, undefined, 'copilot');
    assert.ok(!(r.seen[r.seen.length - 1]?.tools ?? []).includes('skill'), 'no skill tool without a room skill');

    // No bridge in this daemon: the generic room, prefix `copilot-`.
    await skill(kitDir, 'copilot-video', 'Video models and how to prompt them');
    await daemon.send(sid, 'write a seedance prompt for a wolf', 'claude', 'owner', undefined, undefined, 'copilot');
    const call = r.seen[r.seen.length - 1];
    const tool = call?.defs.find((t) => t.name === 'skill');
    assert.ok(tool !== undefined, `skill offered: ${(call?.tools ?? []).join(',')}`);
    assert.match(tool.description ?? '', /copilot-video — Video models and how to prompt them/);
    assert.doesNotMatch(tool.description ?? '', /ship-it|seedance-prompt/, 'the owner\'s library is not in the catalogue');
    assert.ok(!(call?.tools ?? []).includes('create_skill'), 'never create_skill on a Copilot turn');

    // Control: the same text as an ordinary owner turn sees the whole library and may write to it.
    const sid2 = await store.create('plain', stateRoot, [], false, false, false);
    await daemon.send(sid2, 'write a seedance prompt for a wolf', 'claude', 'owner');
    const plain = r.seen[r.seen.length - 1];
    const whole = plain?.defs.find((t) => t.name === 'skill');
    assert.match(whole?.description ?? '', /seedance-prompt/);
    assert.match(whole?.description ?? '', /ship-it/);
    assert.ok((plain?.tools ?? []).includes('create_skill'), 'an ordinary owner turn may write a skill');
  } finally {
    await close();
  }
});

test('a copilot turn whose claim names a person who is not the owner gets no owner-only MCP tools; without the field nothing changes (plan 3.5/3.2)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-copilot-actor-'));
  const r = recording('claude');
  // A stub registry: one owner-only server (like the app's own), one shared.
  const tool = (server: string, name: string): { server: string; bareName: string; name: string; description: string; parameters: Record<string, unknown> } => ({
    server,
    bareName: name,
    name: `mcp__${server}__${name}`,
    description: `${server}'s ${name}`,
    parameters: { type: 'object', properties: {} },
  });
  const registry = {
    tools: [tool('app', 'list_assets'), tool('shared', 'ping')],
    connected: ['app', 'shared'],
    failed: [],
    call: () => Promise.reject(new Error('not called in this test')),
    retryFailed: () => Promise.resolve(),
    visibleTo(owner: boolean) {
      if (owner) return this;
      return { ...this, tools: this.tools.filter((t) => t.server !== 'app') };
    },
    close: () => Promise.resolve(),
  };
  const { daemon, stateRoot, store, close } = await daemonWith(r.provider, join(dir, 'TODO.md'), {
    mcpRoster: { registryFor: () => Promise.resolve(registry), close: () => Promise.resolve() },
  });
  try {
    const sid = await store.create('copilot', stateRoot, [], false, false, false);
    await daemon.send(sid, 'hi', 'claude', 'owner', undefined, undefined, 'copilot', undefined, undefined, { actorUserId: 'someone-else' });
    const offered = r.seen[r.seen.length - 1]?.tools ?? [];
    assert.ok(offered.length > 0, 'the worker was offered tools');
    assert.ok(!offered.includes('mcp__app__list_assets'), `owner-only MCP offered: ${offered.join(',')}`);
    assert.ok(offered.includes('mcp__shared__ping'), `a shared server is not the owner's to hide: ${offered.join(',')}`);

    // Without the field (today, always): the owner's whole registry, as before.
    await daemon.send(sid, 'hi again', 'claude', 'owner', undefined, undefined, 'copilot');
    const plain = r.seen[r.seen.length - 1]?.tools ?? [];
    assert.ok(plain.includes('mcp__app__list_assets'), `owner-only MCP withheld with no actor: ${plain.join(',')}`);
  } finally {
    await close();
  }
});

test('a copilot turn measures neither git nor the merge route before it runs; an ordinary turn does both (control)', async () => {
  // Measured 2026-10-15: of a Copilot turn's 3.3 s preparation, 1.8 s was the
  // git read for the compass and 1.2 s the merge route -- an app chat answer
  // changes no repository and merges nothing.
  const dir = await mkdtemp(join(tmpdir(), 'senka-copilot-prep-'));
  const repo = join(dir, 'repo');
  await mkdir(repo, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  git('init', '-q');
  await writeFile(join(repo, 'a.txt'), 'one\n', 'utf8');
  git('add', 'a.txt');
  git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'init');
  // Already loose before any turn: the git read records it as the session's baseline.
  await writeFile(join(repo, 'a.txt'), 'one\ntwo\n', 'utf8');
  const r = recording('claude');
  const { daemon, store, close } = await daemonWith(r.provider, join(dir, 'TODO.md'));
  let routes = 0;
  (daemon as unknown as { mqRouteFor: (...a: unknown[]) => Promise<null> }).mqRouteFor = async () => {
    routes++;
    return null;
  };
  try {
    const sid = await store.create('copilot', repo, [], false, false, false);
    await daemon.send(sid, 'make it brighter', 'claude', 'owner', undefined, undefined, 'copilot');
    const records = (await store.load(sid))?.records ?? [];
    assert.ok(records.some((x) => x['t'] === 'outcome'), 'the turn answered');
    assert.ok(!records.some((x) => x['t'] === 'baseline'), 'no git read: no baseline was taken');
    assert.equal(routes, 0, 'no merge route was measured');

    // Control: the same folder, an ordinary turn.
    const sid2 = await store.create('plain', repo, [], false, false, false);
    await daemon.send(sid2, 'make it brighter', 'claude', 'owner');
    const plain = (await store.load(sid2))?.records ?? [];
    assert.ok(plain.some((x) => x['t'] === 'baseline'), 'an ordinary turn reads git and records its baseline');
    assert.equal(routes, 1, 'an ordinary turn measures its merge route');
  } finally {
    await close();
  }
});

test('a copilot turn is class light, unsupervised, and offered no TODO / journal tool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-copilot-todo-'));
  const todoFile = join(dir, 'TODO.md');
  await writeFile(todoFile, '# TODO\n', 'utf8');
  const r = recording('claude');
  const { daemon, stateRoot, store, close } = await daemonWith(r.provider, todoFile);
  try {
    const sid = await store.create('copilot', stateRoot, [], false, false, false);
    // A brief long and demanding enough that the keywords alone would class it high.
    const brief = 'Refactor the architecture across the whole system, a frontier-grade migration plan. '.repeat(20);
    await daemon.send(sid, brief, 'claude', 'owner', undefined, undefined, 'copilot');
    const route = (await store.load(sid))?.records.find((x) => x['t'] === 'route');
    assert.equal(route?.['klass'], 'light');
    assert.equal(route?.['supervised'], false);
    const offered = r.seen[0]?.tools ?? [];
    assert.ok(offered.length > 0, 'the worker was offered tools');
    assert.ok(!offered.includes('todo'), `todo offered: ${offered.join(',')}`);
    assert.ok(!offered.includes('journal'), `journal offered: ${offered.join(',')}`);
    assert.equal(await readFile(todoFile, 'utf8'), '# TODO\n');

    // Control: the SAME text as an ordinary turn is classed higher and gets the TODO tool.
    const sid2 = await store.create('plain', stateRoot, [], false, false, false);
    await daemon.send(sid2, brief, 'claude', 'owner');
    const plain = (await store.load(sid2))?.records.find((x) => x['t'] === 'route');
    assert.notEqual(plain?.['klass'], 'light');
    assert.ok((r.seen[r.seen.length - 1]?.tools ?? []).includes('todo'), 'an ordinary turn keeps the TODO tool');
  } finally {
    await close();
  }
});
