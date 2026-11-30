// The one check: is a subtask's work whole in its task's branch (owner, 2026-11-29).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { subtaskWorkIn } from './subtask-held.ts';

const run = promisify(execFile);

test('subtask work counts as held only when git shows it: as is, a patch copy, a -x pick or a Subtask-commit line', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'senka-held-'));
  const g = async (...a: string[]) => (await run('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a])).stdout.trim();
  const commit = async (file: string, text: string, msg = file): Promise<string> => {
    await writeFile(join(repo, file), text);
    await g('add', file);
    await g('commit', '-qm', msg);
    return g('rev-parse', 'HEAD');
  };
  await g('init', '-q', '-b', 'main');
  const base = await commit('a.txt', 'base\n');
  await g('checkout', '-q', '-b', 'sub');
  const s1 = await commit('one.txt', '1\n');
  const s2 = await commit('two.txt', '2\n');
  const s3 = await commit('three.txt', '3\n');
  await g('checkout', '-q', '-b', 'task', base);

  assert.deepEqual(await subtaskWorkIn(repo, 'task', 'sub', base), { tip: s3, complete: false, missing: [s1, s2, s3] }, 'nothing brought in');
  await g('cherry-pick', s1); // a patch copy, no line
  await commit('two.txt', '2, reworked\n', 'two reworked'); // reworked, not named
  assert.deepEqual((await subtaskWorkIn(repo, 'task', 'sub', base))?.missing, [s2, s3], 'a reworked commit that does not name it is missing');
  await commit('two.txt', '2, reworked again\n', `again\n\nSubtask-commit: ${s2.slice(0, 7)}`);
  await commit('three.txt', '3, reworked\n', `three\n\n(cherry picked from commit ${s3})`);
  assert.deepEqual(await subtaskWorkIn(repo, 'task', 'sub', base), { tip: s3, complete: true, missing: [] });
  assert.equal(await subtaskWorkIn(repo, 'task', base, base), null, 'no own commits: nothing to say');
  await assert.rejects(subtaskWorkIn(repo, 'no-such-branch', 'sub', base), /git cherry failed/, 'a failed read is never an answer');
});
