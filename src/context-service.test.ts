import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, basename, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { ContextService, type ContextInput, type ContextResult } from './context-service.ts';
import { ContextEngine } from './context-engine.ts';
import { CACHE_BOUNDARY } from './cache-boundary.ts';
import { repoMapFor } from './repo-map.ts';
import { load, loadProjectRules, loadVaultProject, buildContext, type PlaybookPins } from './knowledge.ts';
import { buildSkillIndex } from './skills.ts';
import { git, checkoutTop, repoRoot } from './worktree.ts';
import { measureScope, scopeNotice } from './scope-guard.ts';
import { Store } from './state.ts';
import { Playbooks } from './playbooks.ts';
import { typedRepos } from './recent-repos.ts';
import { PANEL_WARNING } from './daemon.ts';
import { LateError, type WorkerRpc } from './worker-rpc.ts';
import { findDoc, recallText } from './owner-tools.ts';
import { MemoryStore } from './memory-store.ts';
import { createHash } from 'node:crypto';

async function fixture() {
  // The system temp folder, never this checkout: a nested repository appearing
  // and vanishing in the repo root broke daemon tests whose sessions work in
  // process.cwd() (browser-daemon failed whenever this file ran beside it).
  const root = await mkdtemp(join(tmpdir(), 'senka-context-test-'));
  const repo = join(root, 'repo');
  const stateRoot = join(root, 'state');
  const skillsDir = join(root, 'skills');
  const memoryDir = join(root, 'memory');
  const vault = join(root, 'vault');
  const rulesFile = join(root, 'CLAUDE.md');
  for (const dir of [repo, stateRoot, skillsDir, memoryDir, join(vault, 'Projects', 'Example', 'Decisions')]) await mkdir(dir, { recursive: true });
  assert.equal((await git(['init', '-q'], repo)).code, 0);
  await writeFile(rulesFile, '# Owner rules\nKeep the exact bytes. čćžšđ\n');
  await writeFile(join(repo, 'CLAUDE.md'), '# Repository rules\nDo not truncate me.\n');
  const skill = async (dir: string, name: string): Promise<void> => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Trigger with "ship it"\n---\n\nWhole ${name} procedure.\n`);
  };
  await skill(join(skillsDir, 'ship'), 'ship');
  await skill(join(repo, '.claude', 'skills', 'repo-skill'), 'repo-skill');
  const memoryFile = join(memoryDir, 'finding.md');
  await writeFile(memoryFile, '---\nname: finding\ndescription: deployment finding old\n---\n\nRecall body old.\n');
  await writeFile(join(vault, 'Projects', 'Example', 'Example.md'), `---\nrepo: ${repo}\n---\n# The map\n`);
  await writeFile(join(vault, 'Projects', 'Example', 'Decisions', 'One.md'), 'A decision');
  const store = new Store(stateRoot);
  await store.create('other', join(root, 'other'), []);
  const id = await store.create('current', repo, []);
  await writeFile(join(stateRoot, 'typed-repos.json'), JSON.stringify([join(root, 'typed'), repo]));
  await writeFile(join(stateRoot, 'playbooks.json'), JSON.stringify([
    { id: 'book', name: 'Example book', parent: null, brief: 'LIVE BRIEF', skills: ['ship', 'missing'], memories: ['finding'] },
  ]));
  const input: ContextInput = {
    options: {
      stateRoot, vault,
      vaultOff: { path: vault, why: 'VAULT MAP NOT LOADED: fixture disabled' },
      knowledge: { rulesFile, skillsDir, memoryDir },
      skills: { userSkillsDir: skillsDir, claudeSettingsPath: join(root, 'settings.json'), installedPluginsPath: join(root, 'installed_plugins.json') },
    },
    snap: { id, workDir: repo, playbookId: 'book', playbookPath: 'Saved book', playbookBrief: 'SAVED BRIEF' },
    text: 'ship it deployment', system: 'BASE SYSTEM', firstTurn: false,
  };
  return { root, repo, memoryFile, memoryDir, input, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

/** Independent healthy-path oracle: the pre-worker calls, in their old order. */
async function inProcess(input: ContextInput): Promise<ContextResult> {
  const options = input.options;
  const here = input.snap.movedTo?.dir ?? input.snap.workDir;
  assert.ok(options.knowledge !== undefined);
  const knowledge = await load(options.knowledge);
  const top = await checkoutTop(here) ?? here;
  const project = await loadProjectRules(top, [options.knowledge.rulesFile]);
  const vault = options.vault === null
    ? { notes: null, skipped: [options.vaultOff] }
    : await loadVaultProject(options.vault, await repoRoot(here) ?? here);
  let pins: PlaybookPins | undefined;
  if (input.snap.playbookId !== undefined) {
    const books = new Playbooks(options.stateRoot);
    await books.load();
    const live = books.resolve(input.snap.playbookId);
    const repos = [...new Set([
      ...(await new Store(options.stateRoot).list()).map((s) => s.workDir),
      ...await typedRepos(options.stateRoot),
    ].map((r) => r.trim()).filter(Boolean))];
    pins = {
      path: live?.path ?? input.snap.playbookPath ?? '', workDir: here,
      repos: repos.filter((r) => r.toLowerCase() !== here.toLowerCase()),
      ...(live?.brief === undefined ? {} : { brief: live.brief }),
      ...(live?.skills === undefined ? {} : { skills: live.skills }),
      ...(live?.memories === undefined ? {} : { memories: live.memories }),
    };
  }
  const context = buildContext({
    ...knowledge, projectRules: project.rules,
    ...(vault.notes === null ? {} : { vaultProject: vault.notes }),
    skipped: [...knowledge.skipped, ...project.skipped, ...vault.skipped],
  }, input.text, input.system, pins);
  let system = context.system;
  if (input.firstTurn) {
    const facts = await measureScope(here);
    const notice = facts === null ? null : scopeNotice(facts);
    if (notice !== null) system += `\n\n# Session start\n\n${notice}`;
  }
  return {
    system, context,
    skillIndex: options.skills === undefined ? null : await buildSkillIndex({ ...options.skills, repoRoot: top }),
    recallSet: {
      memories: knowledge.memories.map((m) => ({ name: m.name || basename(m.path, '.md'), body: m.body })),
      skills: knowledge.skills.map((s) => ({ name: s.name || basename(dirname(s.path)), body: s.body })),
    },
  };
}

test('context service: prompt, rules, warnings, selections, recall and index equal the old calls byte for byte', async () => {
  const f = await fixture();
  const service = new ContextService();
  try {
    const old = await inProcess(f.input);
    const actual = await service.prepare(f.input);
    assert.deepEqual(actual, old);
    assert.ok(Buffer.from(actual.system).equals(Buffer.from(old.system)));
    assert.match(actual.system, /LIVE BRIEF/);
    assert.deepEqual(actual.context?.loadedSkills, ['ship']);
    assert.deepEqual(actual.context?.loadedMemories, ['finding']);
    assert.match(actual.context?.warnings.join('\n') ?? '', /missing.*pinned/);
    // A second request must be selected from its OWN text, not a cached prompt.
    const next = { ...f.input, text: 'unrelated request', snap: { id: f.input.snap.id, workDir: f.repo }, firstTurn: false };
    assert.deepEqual(await service.prepare(next), await inProcess(next));
  } finally { await service.close(); await f.cleanup(); }
});

test('coding context ranks and includes the repository map below the cache boundary', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.repo, 'example.ts'), 'export function exampleSymbol() {}\n');
    assert.equal((await git(['add', '--', 'example.ts'], f.repo)).code, 0);
    assert.equal((await git(['-c', 'user.name=test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'fixture'], f.repo)).code, 0);
    const top = await checkoutTop(f.repo);
    assert.ok(top !== null);
    await repoMapFor(top, 'exampleSymbol');
    const context = await new ContextEngine(f.input.options).prepare({ ...f.input, text: 'find exampleSymbol' });
    const block = context.context?.ruleBlocks?.find((entry) => entry.kind === 'repo-map');
    assert.ok(block, (context.context?.warnings ?? []).join('\n') || 'repository map is missing');
    const boundary = context.system.indexOf(CACHE_BOUNDARY);
    assert.ok(boundary >= 0 && context.system.indexOf(block.text) > boundary);
    assert.match(block.text, /example\.ts\n  function exampleSymbol\(\)/);
    assert.equal(block.cachedPrefix, false);
  } finally {
    await f.cleanup();
  }
});

test('context service: with no knowledge and no skills there is nothing to load -- same answer, no worker', async () => {
  const f = await fixture();
  const service = new ContextService();
  try {
    const { knowledge: _k, skills: _s, ...bare } = f.input.options;
    const input = { ...f.input, options: bare, snap: { id: f.input.snap.id, workDir: f.repo }, firstTurn: true };
    const expected = await new ContextEngine(bare).prepare(input);
    assert.deepEqual(await service.prepare(input), expected);
    assert.equal(expected.system, input.system);
    // A Playbook session still gets its live brief, through the service too.
    const book = { ...f.input, options: bare, firstTurn: true };
    const withBook = await service.prepare(book);
    assert.deepEqual(withBook, await new ContextEngine(bare).prepare(book));
    assert.match(withBook.system, /LIVE BRIEF/);
  } finally { await service.close(); await f.cleanup(); }
});

test('context service: memory invalidation is ordered before the next request', async () => {
  const f = await fixture();
  const service = new ContextService();
  try {
    const first = await service.prepare(f.input);
    assert.match(first.system, /deployment finding old/);
    await writeFile(f.memoryFile, '---\nname: finding\ndescription: deployment finding NEW\n---\nNew recall body.\n');
    service.invalidate(f.memoryDir);
    const next = await service.prepare(f.input);
    assert.match(next.system, /deployment finding NEW/);
    assert.equal(next.recallSet?.memories[0]?.body, 'New recall body.\n');
  } finally { await service.close(); await f.cleanup(); }
});

test('Memory Settings clears fallback and prevents late recall of archived content', async () => {
  const f = await fixture();
  const service = new ContextService();
  const manager = new MemoryStore(f.input.options.stateRoot, () => service.invalidate(), (dir) => dir === f.memoryDir);
  const id = createHash('sha256').update('finding.md').digest('hex');
  const version = createHash('sha256').update(await readFile(f.memoryFile)).digest('hex');
  const rpc = (service as unknown as { rpc: WorkerRpc }).rpc;
  const original = rpc.request.bind(rpc);
  try {
    const old = await service.prepare(f.input);
    assert.match(old.system, /deployment finding old/);
    const found = findDoc(old.recallSet?.memories ?? [], 'finding');
    assert.ok('doc' in found);
    assert.match(recallText(found.doc), /Recall body old/);

    let finishOld!: () => void;
    rpc.request = async (_input, _until, late) => {
      finishOld = () => late?.onLate?.(old);
      throw new LateError('test worker is still building');
    };
    await service.prepare(f.input);
    await manager.access(f.memoryDir, false, id, { kind: 'archive', version });
    finishOld();
    rpc.request = async () => { throw new Error('test worker did not respond'); };
    const fallback = await service.prepare(f.input);
    assert.doesNotMatch(fallback.system, /deployment finding old/);
    assert.ok('error' in findDoc(fallback.recallSet?.memories ?? [], 'finding'));

    rpc.request = original;
    const archived = await service.prepare(f.input);
    assert.doesNotMatch(archived.system, /deployment finding old/);
    assert.ok('error' in findDoc(archived.recallSet?.memories ?? [], 'finding'));
    const record = await manager.access(f.memoryDir, true, id);
    assert.ok('entry' in record && record.entry !== undefined);
    await manager.access(f.memoryDir, true, id, { kind: 'restore', version: record.entry.version });
    const restored = await service.prepare(f.input);
    const restoredDoc = findDoc(restored.recallSet?.memories ?? [], 'finding');
    assert.ok('doc' in restoredDoc);
    assert.equal(recallText(restoredDoc.doc), recallText(found.doc));
  } finally { await service.close(); await f.cleanup(); }
});

test('context service: project rules and live Playbook are read again on the next turn', async () => {
  const f = await fixture();
  const service = new ContextService();
  try {
    await service.prepare(f.input);
    await writeFile(join(f.repo, 'CLAUDE.md'), 'EDITED REPOSITORY RULE');
    await writeFile(join(f.input.options.stateRoot, 'playbooks.json'), JSON.stringify([
      { id: 'book', name: 'Example book', parent: null, brief: 'EDITED LIVE BRIEF' },
    ]));
    const next = await service.prepare(f.input);
    assert.match(next.system, /EDITED REPOSITORY RULE/);
    assert.match(next.system, /EDITED LIVE BRIEF/);
  } finally { await service.close(); await f.cleanup(); }
});

test('a late Playbook extra leaves the fresh brief and the other source in place', async () => {
  const f = await fixture();
  const books = join(f.input.options.stateRoot, 'playbooks.json');
  const engine = new ContextEngine(f.input.options);
  const snap = f.input.snap;
  const pins = (input: ContextInput['snap'], loadFiles?: () => Promise<{ path: string; text: string }[]>) =>
    engine['playbookPinsInTime'](input, f.repo, 100, loadFiles);
  try {
    assert.equal((await pins(snap))?.brief, 'LIVE BRIEF');
    await writeFile(books, JSON.stringify([
      { id: 'book', name: 'Example', parent: null, brief: 'FRESH', knowledgeFiles: ['context.md'] },
      { id: 'other', name: 'Other', parent: null, brief: 'OTHER BRIEF' },
    ]));
    await writeFile(join(f.repo, 'context.md'), 'FILE CONTENT');
    engine['knownRepos'] = async () => { await pause(260); return ['repo late']; };
    const [lateRepo, other] = await Promise.all([
      pins(snap),
      pins({ ...snap, id: 'other-session', playbookId: 'other' }),
    ]);
    assert.equal(lateRepo?.brief, 'FRESH');
    assert.match(lateRepo?.note ?? '', /repositories.*could not be read in time/);
    assert.deepEqual(lateRepo?.knowledge, [{ path: 'context.md', text: 'FILE CONTENT' }]);
    assert.equal(other?.brief, 'OTHER BRIEF');
    assert.equal(other?.knowledge, undefined);

    engine['knownRepos'] = async () => [join(f.root, 'other')];
    const lateFile = await pins(snap, async () => { await pause(260); return [{ path: 'context.md', text: 'LATE' }]; });
    assert.equal(lateFile?.brief, 'FRESH');
    assert.match(lateFile?.note ?? '', /knowledge files.*could not be read in time/);
    assert.deepEqual(lateFile?.repos, [join(f.root, 'other')]);
    assert.equal(lateFile?.knowledge, undefined);

    await writeFile(books, 'bad json');
    const unread = await pins(snap);
    assert.equal(unread?.brief, 'SAVED BRIEF');
    assert.match(unread?.note ?? '', /could not be read/);
    await writeFile(books, '[]');
    const deleted = await pins(snap);
    assert.equal(deleted?.brief, 'SAVED BRIEF');
    assert.equal(deleted?.note, undefined);
    assert.equal(await pins({ id: snap.id, workDir: snap.workDir }), undefined);

    engine['playbooks'].load = async () => { await pause(260); };
    const lateDefinition = await pins(snap);
    assert.equal(lateDefinition?.brief, 'SAVED BRIEF');
    assert.match(lateDefinition?.note ?? '', /Playbook was not re-read in time/);
  } finally { await f.cleanup(); }
});

test('context service: a late turn keeps THIS session\'s earlier rules, said so on the panel', async () => {
  const f = await fixture();
  const service = new ContextService({ testLoaderStallMs: 300 });
  try {
    const good = await service.prepare(f.input); // Warm, and remembered as the last full build.
    const late = await service.prepare({ ...f.input, text: 'something else', firstTurn: true }, Date.now() + 50);
    assert.match(late.system, /RULES NOT LOADED fresh:.*context-worker: deadline expired.*context built \d+ s ago/);
    assert.ok(late.system.includes(good.system), 'the earlier rules and pack travel with the late turn');
    assert.match(late.system, /SESSION SCOPE NOT MEASURED/);
    assert.match(late.context?.warnings[0] ?? '', /RULES NOT LOADED fresh/);
    assert.match(late.context?.warnings[0] ?? '', PANEL_WARNING);
    assert.deepEqual(late.skillIndex, good.skillIndex);
    assert.deepEqual(late.recallSet, good.recallSet);
    const recovered = await service.prepare(f.input);
    assert.match(recovered.system, /LIVE BRIEF/);
    assert.doesNotMatch(recovered.system, /context-worker: deadline expired/);
  } finally { await service.close(); await f.cleanup(); }
});

test('context service: a first turn\'s "# Session start" is not replayed by a later fallback', async () => {
  const f = await fixture();
  const service = new ContextService({ testLoaderStallMs: 300 });
  try {
    const first = await service.prepare({ ...f.input, firstTurn: true });
    const late = await service.prepare({ ...f.input, firstTurn: false }, Date.now() + 50);
    // The kept prompt is the pack's own, from before any session-start text.
    assert.ok(first.context !== null);
    assert.ok(late.system.endsWith(first.context.system));
    assert.doesNotMatch(late.system, /# Session start|SESSION SCOPE NOT MEASURED/);
  } finally { await service.close(); await f.cleanup(); }
});

test('context service: a build that finishes after its turn gave up becomes the next turn\'s fallback', async () => {
  const f = await fixture();
  const service = new ContextService({ testLoaderStallMs: 300 });
  try {
    // Cold, and late: nothing to fall back on yet.
    const cold = await service.prepare(f.input, Date.now() + 50);
    assert.match(cold.system, /RULES NOT LOADED:/);
    // Every turn here gives up after 50 ms; only a build that finished AFTER
    // its turn can ever fill the fallback. Waits on the state, not a fixed time:
    // under the full suite the cold build took well over a second.
    let next = cold;
    for (const until = Date.now() + 15_000; Date.now() < until && !/RULES NOT LOADED fresh:/.test(next.system);) {
      await pause(250);
      next = await service.prepare(f.input, Date.now() + 50);
    }
    assert.match(next.system, /RULES NOT LOADED fresh:/);
    assert.match(next.system, /LIVE BRIEF/, 'the late build\'s rules and brief are what this turn gets');
  } finally { await service.close(); await f.cleanup(); }
});

test('context service: a turn that finds its session\'s build still running waits for it, never starts a second', async () => {
  const f = await fixture();
  const service = new ContextService({ testLoaderStallMs: 1_500 });
  const rpc = (service as unknown as { rpc: WorkerRpc }).rpc;
  try {
    await service.prepare(f.input); // Warm (1.5 s), and a fallback exists.
    const before = rpc.dispatched;
    const first = await service.prepare(f.input, Date.now() + 50); // Gives up; its build runs on.
    assert.match(first.system, /RULES NOT LOADED fresh:/);
    // Generous: under the full suite the 1.5 s build itself ran past 3 s.
    const second = await service.prepare({ ...f.input, text: 'another message' }, Date.now() + 15_000);
    assert.equal(rpc.dispatched - before, 1, 'one build for the two turns');
    // It waited for the running build and got ITS result, said to be for an earlier message.
    assert.match(second.system, /RULES NOT LOADED fresh: the build started for an earlier message finished only now/);
  } finally { await service.close(); await f.cleanup(); }
});

test('context service: a late turn with no earlier build of its own degrades by name, with the saved brief', async () => {
  const f = await fixture();
  const service = new ContextService({ testLoaderStallMs: 300 });
  try {
    await service.prepare(f.input); // Another session's build must not be borrowed.
    const other = { ...f.input, snap: { ...f.input.snap, id: 'another-session' }, firstTurn: true };
    const late = await service.prepare(other, Date.now() + 50);
    assert.match(late.system, /RULES NOT LOADED:.*context-worker: deadline expired/);
    assert.match(late.system, /SAVED BRIEF/);
    assert.match(late.system, /SESSION SCOPE NOT MEASURED/);
    assert.equal(late.skillIndex, null);
  } finally { await service.close(); await f.cleanup(); }
});

async function lagDuring(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let max = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last - 10);
    last = now;
  }, 10);
  try {
    await pause(30);
    await work();
    await pause(30); // Observe a delayed tick even when work finished synchronously.
    return Math.round(max);
  } finally { clearInterval(timer); }
}

test('context service PROOF: a 2 s synchronous loader stalls in-process but not the main thread through the worker', async (t) => {
  const f = await fixture();
  const service = new ContextService({ testLoaderStallMs: 2_000 });
  try {
    const old = new ContextEngine(f.input.options, async () => {
      const until = performance.now() + 2_000;
      while (performance.now() < until) { /* same synchronous loader stall */ }
    });
    const inProcessLag = await lagDuring(() => old.prepare(f.input));
    const workerLag = await lagDuring(() => service.prepare(f.input));
    t.diagnostic(`loader stall 2000 ms; in-process max main-thread lag ${inProcessLag} ms; worker max main-thread lag ${workerLag} ms`);
    assert.ok(inProcessLag > 1_500, `old path must fail: lag ${inProcessLag} ms`);
    assert.ok(workerLag < 500, `worker path must stay responsive: lag ${workerLag} ms`);
  } finally { await service.close(); await f.cleanup(); }
});
