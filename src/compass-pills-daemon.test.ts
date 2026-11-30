/**
 * The two screens the owner reported on 2026-09-25, rebuilt against a real
 * daemon and a real git repository, and read through the panel's own
 * decision (`branchVerdict`) -- so what is asserted is what the pills and the
 * compass would show, not what the daemon's JSON happens to hold.
 *
 *   1. A new session in a folder holding 19 leftover files: the commit pill
 *      said "commit 19" before the session had written anything.
 *   2. A branch already merged by another session: the compass said "merge",
 *      the merge pill was grey.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

type Verdict = {
  commit: { enabled: boolean; reason: string };
  merge: { enabled: boolean; reason: string; why?: string };
  ship: { enabled: boolean; reason: string };
  next: { step: string; text: string } | null;
};
const { mount } = (await import('../web/app.js' as string)) as {
  mount: { branchVerdict: (info: unknown, ctx: { has: boolean; busy: boolean }) => Verdict };
};

test('19 leftovers are not the session\'s; its own file is; a merged branch is not offered for merge', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-cp-'));
  const g = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'init');
  g('branch', 'development');
  g('checkout', '-q', '-b', 'feat/work', 'development');
  // Scratch other sessions left behind -- the owner's measured shape.
  for (let i = 0; i < 19; i++) await writeFile(join(dir, `patch_${i}.py`), `print(${i})\n`, 'utf8');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-cp-state-'));
  let id = '';
  // What the log held at the moment the model first acted: the baseline must
  // already be there, or the model's own write could be filed as a leftover.
  let logWhenModelWrote = '';
  let step = 0;
  const writer: Provider = {
    id: 'writer',
    capabilities: [],
    async send(): Promise<Turn> {
      if (step++ === 0) {
        logWhenModelWrote = await readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8');
        await writeFile(join(dir, 'mine.txt'), 'the session wrote this\n', 'utf8');
      }
      return { text: 'done', toolCalls: [], stop: 'end' };
    },
  };

  const daemon = new Daemon({ port: 0, stateRoot, providers: [writer], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const facts = async () => (await (await fetch(`${base}/api/session/${id}/branch`)).json()) as Record<string, unknown>;
  const verdict = async () => mount.branchVerdict(await facts(), { has: true, busy: false });
  const turn = async (text: string, outcomes: number) => {
    const res = await fetch(`${base}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    assert.equal(res.status, 200);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const raw = await readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8').catch(() => '');
      if ((raw.match(/"t":"outcome"/g) ?? []).length >= outcomes) return raw;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail('the turn never finished');
  };

  try {
    id = await new Store(stateRoot).create('cp', dir, []);

    // Before any turn there is no baseline: the count is the folder's, and the
    // pill says so instead of calling it the task's.
    const fresh = await facts();
    assert.equal(fresh['dirtyBefore'], null, 'ownership not measured yet');
    const v0 = await verdict();
    assert.doesNotMatch(v0.commit.reason, /belong to this task/);
    assert.match(v0.commit.reason, /uncommitted in this folder/);

    const raw = await turn('write your file', 1);
    assert.match(logWhenModelWrote, /"t":"baseline"/, 'the baseline was on disk before the model wrote');
    assert.equal((raw.match(/"t":"baseline"/g) ?? []).length, 1);

    // Screen 1, as it should have been: one file is the session's, 19 are not.
    const after = await facts();
    assert.equal(after['dirty'], 1, JSON.stringify(after));
    assert.equal(after['dirtyBefore'], 19);
    const v1 = await verdict();
    assert.equal(v1.commit.enabled, true);
    assert.equal(v1.next?.text, 'commit the changes since the session began (1 file)');

    // The session's file committed: the 19 leftovers remain, and nothing
    // offers to commit them.
    g('add', 'mine.txt');
    g('commit', '-qm', 'mine');
    const v2 = await verdict();
    assert.equal(v2.commit.enabled, false);
    assert.match(v2.commit.reason, /19 files in this folder were already uncommitted before this session began/);
    assert.equal(v2.next?.step, 'merge', 'one commit ahead of development: merge is next, and pressable');
    assert.equal(v2.merge.enabled, true);

    // A leftover rewritten to the same size -- line counts unchanged -- is
    // still a change since the session began. Only the content hash sees it.
    await writeFile(join(dir, 'patch_1.py'), 'print(9)\n', 'utf8');
    const edited = await facts();
    assert.equal(edited['dirty'], 1, JSON.stringify(edited));
    assert.equal(edited['dirtyBefore'], 18);
    await writeFile(join(dir, 'patch_1.py'), 'print(1)\n', 'utf8');
    assert.equal((await facts())['dirty'], 0, 'and put back as it was, it is a leftover again');

    // A second turn never re-draws the line.
    const raw2 = await turn('again', 2);
    assert.equal((raw2.match(/"t":"baseline"/g) ?? []).length, 1, 'one baseline per session');

    // Screen 2: another session merged the branch. The pill goes grey, and
    // NEXT says why in the pill's own words -- never "merge".
    g('checkout', '-q', 'development');
    g('merge', '-q', '--no-ff', 'feat/work', '-m', "Merge branch 'feat/work' into development");
    g('checkout', '-q', 'feat/work');
    g('merge', '-q', '--ff-only', 'development');
    const v3 = await verdict();
    assert.equal(v3.merge.enabled, false);
    assert.notEqual(v3.next?.step, 'merge');
    assert.equal(v3.next?.text, `nothing — ${v3.merge.why}`);
    assert.match(v3.merge.reason, /feat\/work has nothing development does not already have/);
  } finally {
    await close();
  }
});
