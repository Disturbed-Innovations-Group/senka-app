/**
 * The paths a shell command names, as policy.ts reads them: into Senka's own
 * storage (reachesInto), and onto a secret store (storeHits -- the decide()
 * level cases, on real folders and a junction, are in secret-fence.test.ts).
 *
 * The folders are made up, not made: pathKey answers for a path that does
 * not exist from its first existing ancestor.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { reachesInto, shellWords, storeHits } from './outside-paths.ts';
import { pathKey } from './path-key.ts';

const win = process.platform === 'win32';
const ROOT = win ? 'C:\\senka-test' : '/srv/senka-test';

function place(): { cwd: string; home: string; key: (p: string) => string } {
  const cwd = join(ROOT, 'repo-wt', 'session-1');
  const home = join(ROOT, 'home');
  return { cwd, home, key: (p) => pathKey(p, cwd, { home }) };
}

test('a command that reaches into a folder is seen wherever the folder stands: an argument, a relative word after cd, an inner shell', () => {
  const p = place();
  const senka = join(ROOT, 'senka');
  const state = join(senka, 'state');
  const hit = (cmd: string): string[] => reachesInto(cmd, state, { cwd: p.cwd, home: p.home });
  assert.deepEqual(hit(`grep -rl abc "${join(state, 'sessions')}"`), [p.key(join(state, 'sessions'))]);
  // The measured one (2026-11-21): ten minutes over every session's log.
  assert.deepEqual(hit(`cd "${senka}" && grep -rl abc state`), [p.key(state)]);
  assert.deepEqual(hit(`bash -c "ls ${join(state, 'pages').replace(/\\/g, '/')}"`), [p.key(join(state, 'pages'))]);
  assert.deepEqual(hit(`cat x > "${join(state, 'copy.txt')}"`), [p.key(join(state, 'copy.txt'))]);
  for (const cmd of ['npm test', 'git status --short', `ls "${join(senka, 'src')}"`, 'echo state', `cd "${senka}" && npm run typecheck`]) assert.deepEqual(hit(cmd), [], cmd);
});

test('shell words honour quotes, so a folder with a space is one word', () => {
  assert.deepEqual(shellWords(`cd "C:\\Program Files\\x" && echo 'a b' c`), ['cd', 'C:\\Program Files\\x', '&&', 'echo', 'a b', 'c']);
  assert.deepEqual(shellWords('--path="C:\\x y"'), ['--path=C:\\x y']);
  assert.deepEqual(shellWords('echo "a \\"quoted\\" b"'), ['echo', 'a "quoted" b']);
});

test('a store is hit only by a command that deletes, moves or overwrites it; text that only mentions it is not', () => {
  const p = place();
  const state = join(ROOT, 'senka', 'state');
  const store = join(state, 'keys.enc.json');
  const hits = (cmd: string): string[] => storeHits(cmd, { cwd: p.cwd, home: p.home, stores: [store], isStore: () => false });
  const fwd = state.replace(/\\/g, '/');
  assert.deepEqual(hits(`rm -rf ${fwd}`), [p.key(state)]);
  assert.deepEqual(hits(`cd ${fwd} && cd .. && rm -rf state`), [p.key(state)]);
  assert.deepEqual(hits(`mv ${fwd}/keys.enc.json /x/old.json`), [p.key(store)]);
  for (const cmd of [
    `ls ${fwd}`,
    `cat ${fwd}/keys.enc.json`,
    `grep -oE 'a|rm -rf ${fwd}' notes.txt`,
    `cat > plan.md <<'EOF'\nrm -rf ${fwd}\nEOF`,
    `echo "rm -rf ${fwd}"`,
    `cp ${fwd}/keys.enc.json /x/copy.json`,
  ]) {
    assert.deepEqual(hits(cmd), [], cmd);
  }
});
