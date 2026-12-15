/**
 * A Playbook written to disk is what the next read returns.
 *
 * Measured 2026-09-26: `Playbooks.load()` returned early once it had loaded,
 * so every route that saved and then re-loaded got the OLD list. The first
 * Playbook reached disk while the panel kept saying "No playbooks yet", and
 * the second create saved `[...stale, new]` -- erasing the first.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Playbooks, savePlaybooks, loadPlaybooks, playbooksFile } from './playbooks.ts';

const make = (id: string, name: string) => ({ id, name, parent: null, updatedAt: new Date().toISOString() });

test('a save is seen by the next load, and two creates keep both', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-playbooks-'));
  try {
    const pb = new Playbooks(root);
    await pb.load();
    assert.equal(pb.all().length, 0);

    // The route's own sequence: load, save [...all(), new], load.
    await savePlaybooks(root, [...pb.all(), make('a', 'First')]);
    await pb.load();
    assert.deepEqual(pb.all().map((p) => p.name), ['First'], 'the first create is visible at once');

    await savePlaybooks(root, [...pb.all(), make('b', 'Second')]);
    await pb.load();
    assert.deepEqual(pb.all().map((p) => p.name), ['First', 'Second'], 'and the second does not erase it');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a file that cannot be read is a problem, never an empty list', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-playbooks-'));
  try {
    // A missing file: no Playbooks yet, and no problem.
    assert.deepEqual(await loadPlaybooks(root), { list: [], problem: null });

    // A path that exists but cannot be read as a file (EISDIR stands in for
    // EBUSY/EPERM on Windows): a problem, so no route writes over it.
    const { mkdir } = await import('node:fs/promises');
    await mkdir(playbooksFile(root), { recursive: true });
    const r = await loadPlaybooks(root);
    assert.equal(r.list.length, 0);
    assert.match(String(r.problem), /cannot read/, 'said, not swallowed');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('invalid form and result settings report a problem and remain on disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-playbooks-'));
  try {
    const file = playbooksFile(root);
    for (const field of ['parameters', 'result']) {
      const contents = JSON.stringify([
        { ...make('bad', 'Hand edited'), [field]: false },
        { ...make('child', 'Inherited'), parent: 'bad' },
        make('good', 'Independent'),
      ]);
      await writeFile(file, contents, 'utf8');
      const loaded = await loadPlaybooks(root);
      assert.equal(loaded.list.length, 3);
      assert.match(String(loaded.problem), new RegExp(`Hand edited.*${field}`));
      const playbooks = new Playbooks(root);
      await playbooks.load();
      assert.equal(playbooks.resolve('child')?.settingsProblem, loaded.problem);
      assert.equal(playbooks.resolve('good')?.settingsProblem, undefined);
      assert.equal(await readFile(file, 'utf8'), contents);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('the daemon refuses to save over an unreadable file and runs changes one at a time', async () => {
  // The routes live in playbook-routes.ts since 2026-10-02; the lock they take
  // is the daemon's, handed in as `lock`. Both halves are checked: a route
  // that awaits `d.lock()` proves nothing if the daemon passes a no-op.
  const daemon = await readFile(join(process.cwd(), 'src', 'daemon.ts'), 'utf8');
  assert.match(daemon, /playbookRoute\([^)]*\{[^}]*lock: \(\) => this\.playbookTurn\(\)/s, 'the daemon hands its Playbook turn to the routes');
  const src = await readFile(join(process.cwd(), 'src', 'playbook-routes.ts'), 'utf8');
  const post = src.slice(src.indexOf("path === '/api/playbooks' && req.method === 'POST'"), src.indexOf("path.startsWith('/api/playbooks/')"));
  const one = src.slice(src.indexOf("path.startsWith('/api/playbooks/')"));
  for (const [what, body] of [['create', post], ['change/delete', one]] as const) {
    assert.match(body, /await d\.lock\(\)/, `${what} waits its turn`);
    assert.match(body, /finally \{\s*release\(\);/, `${what} always gives the turn back`);
    const refuse = body.indexOf('d.playbooks.reason()');
    const save = body.indexOf('savePlaybooks(');
    assert.ok(refuse !== -1 && refuse < save, `${what} checks the file was readable before saving`);
  }
});

test('playbookSha: same resolved Playbook, same hash; a changed brief, a different one', async () => {
  const { resolvePlaybook, playbookSha } = await import('./playbooks.ts');
  const list = [{ id: 'a', name: 'To-do', parent: null, brief: 'review', skills: ['todo-review'] }];
  const one = playbookSha(resolvePlaybook(list, 'a')!);
  assert.equal(playbookSha(resolvePlaybook(structuredClone(list), 'a')!), one);
  assert.notEqual(playbookSha(resolvePlaybook([{ ...list[0]!, brief: 'review and fix' }], 'a')!), one);
});
