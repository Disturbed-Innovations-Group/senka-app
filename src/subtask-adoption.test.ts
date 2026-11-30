// A subtask shows its task's delivery once the task holds all of its work, and only until new work comes (owner, 2026-11-29).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';
import { Store, type Record_ } from './state.ts';

const run = promisify(execFile);
const now = (): string => new Date().toISOString();

test('picking a subtask\'s work into its task records the adoption, and new work ends the inherited delivery', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-adopt-state-'));
  const repo = await mkdtemp(join(tmpdir(), 'senka-adopt-repo-'));
  const g = (...a: string[]) => run('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  await g('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'a.txt'), 'base\n');
  await g('add', 'a.txt');
  await g('commit', '-qm', 'base');
  const base = (await g('rev-parse', 'HEAD')).stdout.trim();

  const store = new Store(stateRoot);
  const parent = await store.create('Task', repo, []);
  const child = await store.create('Sub', repo, [], false, false, false, undefined, undefined, undefined, parent);
  const sub = `wip/session-${child.slice(0, 8)}`;
  const commitOn = async (branch: string, file: string): Promise<string> => {
    await g('checkout', '-q', branch);
    await writeFile(join(repo, file), `${file}\n`);
    await g('add', file);
    await g('commit', '-qm', file);
    const sha = (await g('rev-parse', 'HEAD')).stdout.trim();
    await g('checkout', '-q', 'task');
    return sha;
  };
  await g('branch', sub, base);
  await g('checkout', '-q', '-b', 'task');
  const c1 = await commitOn(sub, 'one.txt');

  await store.append(parent, { t: 'split', at: now(), children: [child], titles: ['1/1 Sub'], base, homeDir: repo, homeBranch: 'task' });
  await store.append(parent, { t: 'branch-state', at: now(), state: 'in-development', text: 'In development.', partial: false });
  await store.append(child, { t: 'branch-state', at: now(), state: 'committed', text: 'Committed.', partial: false });

  const provider: Provider = { id: 'alpha', capabilities: ['shell'], async send() { return { text: 'ok', toolCalls: [], stop: 'end' }; } };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  // Not started: its branch watcher would measure the same repository meanwhile and race the records this test writes.
  const d = daemon as unknown as { parentOf: Map<string, string>; measureAdoption(id: string): Promise<void> };
  const shown = async (): Promise<{ state?: string; inheritedFrom?: string }> => (await store.list()).find((r) => r.id === child)?.delivery ?? {};
  const adoptions = async (): Promise<Record_[]> => ((await store.load(child))?.records ?? []).filter((r) => r.t === 'adopted');
  {
    d.parentOf.set(child, parent);

    await d.measureAdoption(child);
    assert.equal((await adoptions()).length, 0, 'work the task does not hold is not recorded as adopted');
    assert.equal((await shown()).state, 'committed');

    await g('cherry-pick', '-x', c1); // a picked copy, by hand, like a task bringing a subtask's later work in
    await d.measureAdoption(child);
    const [first] = await adoptions();
    assert.equal(first?.t === 'adopted' && first.complete && first.into === 'task' && first.tip === c1, true, 'the pick is recorded with the subtask tip it covers');
    assert.deepEqual(await shown(), { ...((await store.list()).find((r) => r.id === parent)?.delivery), inheritedFrom: parent });
    await d.measureAdoption(child);
    assert.equal((await adoptions()).length, 1, 'measuring again writes nothing new');

    await store.append(child, { t: 'user', at: now(), text: 'more work' });
    assert.equal((await shown()).state, 'committed', 'new work ends the inherited delivery; only its own record counts');
    const c2 = await commitOn(sub, 'two.txt');
    await d.measureAdoption(child);
    assert.equal((await shown()).state, 'committed', 'the new commit is not in the task yet');

    await g('merge', '-q', '--no-ff', '-m', 'take sub', sub); // the commit itself, not a copy
    await d.measureAdoption(child);
    const last = (await adoptions()).at(-1);
    assert.equal(last?.t === 'adopted' && last.complete && last.tip === c2, true);
    assert.equal((await shown()).inheritedFrom, parent, 'adopted again after the new work came in');

    await store.append(child, { t: 'branch-state', at: now(), state: 'live', text: 'Live.', partial: false });
    assert.equal((await shown()).state, 'live', 'its own state further along than the task wins');
  }
});

test('a task that does not hold all of a subtask\'s work after the split gets a notice on the subtask and its ship it is held until it does', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-held-state-'));
  const repo = await mkdtemp(join(tmpdir(), 'senka-held-repo-'));
  const g = (...a: string[]) => run('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  await g('init', '-q', '-b', 'main');
  await writeFile(join(repo, 'a.txt'), 'base\n');
  await g('add', 'a.txt');
  await g('commit', '-qm', 'base');
  const base = (await g('rev-parse', 'HEAD')).stdout.trim();

  const store = new Store(stateRoot);
  const parent = await store.create('Task', repo, []);
  const child = await store.create('Sub', repo, [], false, false, false, undefined, undefined, undefined, parent);
  const sub = `wip/session-${child.slice(0, 8)}`;
  await g('checkout', '-q', '-b', sub);
  for (const f of ['one.txt', 'two.txt']) {
    await writeFile(join(repo, f), `${f}\n`);
    await g('add', f);
    await g('commit', '-qm', f);
  }
  const [c1, c2] = (await g('rev-list', '--reverse', `${base}..${sub}`)).stdout.trim().split('\n');
  await g('checkout', '-q', '-b', 'task', base);
  await g('cherry-pick', c1!); // the first one as it is; the second not yet
  await store.append(parent, { t: 'split', at: now(), children: [child], titles: ['1/1 Sub'], base, homeDir: repo, homeBranch: 'task' });
  await store.append(parent, { t: 'split-done', at: now() });

  const provider: Provider = { id: 'alpha', capabilities: ['shell'], async send() { return { text: 'ok', toolCalls: [], stop: 'end' }; } };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const d = daemon as unknown as {
    parentOf: Map<string, string>;
    measureSubtasksOf(id: string): Promise<void>;
    rootOf(dir: string): Promise<string | null>;
    shipHeldBy(root: string, affected: ReadonlySet<string>): Promise<string | null>;
    shipThroughMerges(sessionId: string, snap: unknown, root: string, branches: readonly string[], plan: unknown): Promise<{ ok: boolean; error?: string }>;
  };
  d.parentOf.set(child, parent);
  const root = (await d.rootOf(repo))!;
  const records = async (): Promise<readonly Record_[]> => (await store.load(child))?.records ?? [];
  const row = (branch: string) => ({ branch, merge: c1, tip: c1, subject: 'm', at: now(), carries: [] });
  const plan = { integration: 'development', production: 'main', waiting: [row('task'), row('other')] };

  // Not whole: a notice on the subtask, ship it of this task held, of another task not.
  await d.measureSubtasksOf(parent);
  const held = (await records()).filter((r) => r.t === 'adopted');
  assert.equal(held.length === 1 && held[0]?.t === 'adopted' && !held[0].complete && held[0].missing?.join() === c2, true, 'the missing commit is recorded');
  assert.equal((await records()).filter((r) => r.t === 'notice' && r.source === 'subtask-held').length, 1, 'one notice on the subtask');
  const refused = await d.shipThroughMerges(parent, await store.load(parent), root, ['task'], plan);
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /ship it held -- task does not hold 1 commit/);
  assert.match(refused.error ?? '', /nothing was shipped/);
  assert.equal(await d.shipHeldBy(root, new Set(['other'])), null, 'another task\'s branch is not held');
  assert.notEqual(await d.shipHeldBy(root, new Set(['task', 'other'])), null, 'ticking everything is held while it holds this task');
  assert.equal((await g('branch', '--list', 'ship/*')).stdout.trim(), '', 'no ship ref was made');
  await d.measureSubtasksOf(parent);
  assert.equal((await records()).filter((r) => r.t === 'notice').length, 1, 'measuring again repeats no notice');

  // The task merges the subtask in: ship it measures again and is no longer held, with no other trigger.
  await g('merge', '-q', '--no-ff', '-m', 'take sub', sub);
  assert.equal(await d.shipHeldBy(root, new Set(['task'])), null, 'ship it of the task is no longer held after the merge');
  const last = (await records()).filter((r) => r.t === 'adopted').at(-1);
  assert.equal(last?.t === 'adopted' && last.complete, true, 'the merge is recorded as the whole work adopted');
});
