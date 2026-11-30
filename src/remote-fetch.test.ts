/**
 * The background production fetch: once per repository (not per worktree, not
 * per daemon process), and never allowed to open a sign-in window.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchProductionQuietly, FAIL_MS, type FetchGit } from './remote-fetch.ts';

/** Worktrees a1,a2 share repo A's .git; b1 is repo B. Counts fetches, answers with `code`. */
function fake(code: number) {
  const a = mkdtempSync(join(tmpdir(), 'rf-a-'));
  const b = mkdtempSync(join(tmpdir(), 'rf-b-'));
  const common: Record<string, string> = { a1: a, a2: a, b1: b };
  const fetches: (readonly string[])[] = [];
  const git: FetchGit = async (args, cwd) => {
    if (args[0] === 'rev-parse') return { code: 0, text: common[cwd] ?? '' };
    fetches.push(args);
    await new Promise((r) => setTimeout(r, 20));
    return { code, text: code === 0 ? '' : 'fatal: could not read Username' };
  };
  return { git, fetches };
}

test('two worktrees of one repository at the same moment: one fetch; another repository: its own', async () => {
  const { git, fetches } = fake(0);
  const got = await Promise.all([fetchProductionQuietly(git, 'a1', 'main'), fetchProductionQuietly(git, 'a2', 'main')]);
  assert.deepEqual(got, [true, true]);
  assert.equal(fetches.length, 1);
  // A second daemon process has no shared memory: the stamp in .git answers it.
  assert.equal(await fetchProductionQuietly(git, 'a2', 'main'), true);
  assert.equal(fetches.length, 1, 'a later ask inside the window reads the stamp, not GitHub');
  await fetchProductionQuietly(git, 'b1', 'main');
  assert.equal(fetches.length, 2, 'a different repository is its own question');
});

test('the background fetch can never open a sign-in window, and a failed one is quiet and not retried', async () => {
  const { git, fetches } = fake(128);
  let t = 1_000_000;
  const now = () => t;
  assert.equal(await fetchProductionQuietly(git, 'a1', 'main', now), false, 'no sign-in is "not verified", not a throw');
  assert.ok(fetches[0]?.join(' ').includes('credential.interactive=never'));
  t += FAIL_MS - 1;
  assert.equal(await fetchProductionQuietly(git, 'a2', 'main', now), false);
  assert.equal(fetches.length, 1, 'a failure is not asked again inside its window');
  t += 2;
  await fetchProductionQuietly(git, 'a2', 'main', now);
  assert.equal(fetches.length, 2, 'after the window it is asked again (a new sign-in is picked up)');
});
