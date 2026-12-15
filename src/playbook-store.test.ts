import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listStore, storeEntry, installFromStore } from './playbook-store.ts';
import { NAME_MAX, BRIEF_MAX, formAndFormat, loadPlaybooks, playbooksFile, type Playbook } from './playbooks.ts';
import { isExcluded } from './public-copy.ts';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';

test('public catalog entries validate as ordinary Playbooks and contain no private addresses', () => {
  const entries = listStore();
  assert.ok(entries.length >= 4 && entries.length <= 6);
  assert.equal(new Set(entries.map((e) => e.id)).size, entries.length);
  assert.equal(isExcluded('src/store-catalog.ts'), false);
  assert.doesNotMatch(JSON.stringify(entries), /[a-z]:[\\/]|\/(?:home|Users|root)\b|https?:\/\/|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i);
  for (const entry of entries) {
    assert.ok(entry.description && entry.version);
    assert.ok(entry.name.length <= NAME_MAX && entry.brief.length <= BRIEF_MAX);
    const p = installFromStore(entry.id, []);
    assert.equal(formAndFormat({ parameters: p.parameters }, p, []).ok, true);
    assert.deepEqual(p.installedFrom, { id: entry.id, version: entry.version });
    assert.equal(p.workDir, undefined);
    assert.equal(p.brief, entry.brief);
  }
  assert.equal(storeEntry('missing'), undefined);
  assert.throws(() => installFromStore('missing', []), /no such store entry/);
});

test('install picks fresh ids and available names without mutating existing drafts or catalog', () => {
  const first = installFromStore('bug-triage', []);
  const second = installFromStore('bug-triage', [first]);
  const third = installFromStore('bug-triage', [first, second]);
  assert.equal(new Set([first.id, second.id, third.id]).size, 3);
  assert.equal(second.name, first.name + ' (2)');
  assert.equal(third.name, first.name + ' (3)');
  assert.equal(storeEntry('bug-triage')?.name, first.name);
});

test('store routes save copies concurrently, retain provenance on edit, and never start sessions or models', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-store-'));
  let turns = 0;
  const provider: Provider = { id: 'alpha', capabilities: ['shell', 'write'], async send() { turns++; throw new Error('installation must not run'); } };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, body = {}) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const sessions = async () => ((await (await fetch(base + '/api/status')).json()) as { sessions: unknown[] }).sessions;
  try {
    const before = await sessions();
    const list = await fetch(base + '/api/playbooks/store');
    assert.equal(list.status, 200);
    assert.deepEqual(await list.json(), { entries: listStore() });
    assert.equal((await post('/api/playbooks/store/missing/install')).status, 404);
    const responses = await Promise.all([post('/api/playbooks/store/bug-triage/install'), post('/api/playbooks/store/bug-triage/install')]);
    for (const response of responses) assert.equal(response.status, 200);
    const saved = await loadPlaybooks(stateRoot);
    assert.equal(saved.problem, null);
    assert.equal(saved.list.length, 2);
    assert.equal(new Set(saved.list.map((p) => p.id)).size, 2);
    assert.deepEqual(saved.list.map((p) => p.name).sort(), ['Bug triage', 'Bug triage (2)']);
    const first = saved.list[0] as Playbook;
    assert.deepEqual(first.installedFrom, { id: 'bug-triage', version: '1.0.0' });
    assert.equal((await post('/api/playbooks/' + first.id, { name: 'My triage' })).status, 200);
    assert.deepEqual((await loadPlaybooks(stateRoot)).list[0]?.installedFrom, first.installedFrom);
    assert.deepEqual(await sessions(), before);
    assert.equal(turns, 0);
    const file = playbooksFile(stateRoot);
    await writeFile(file, 'broken json', 'utf8');
    assert.equal((await post('/api/playbooks/store/bug-triage/install')).status, 409);
    assert.equal(await readFile(file, 'utf8'), 'broken json');
  } finally {
    await close();
    await rm(stateRoot, { recursive: true, force: true });
  }
});

test('old records and malformed provenance remain backward compatible on load', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-store-load-'));
  try {
    await writeFile(playbooksFile(root), JSON.stringify([
      { id: 'old', name: 'Old', parent: null },
      { id: 'bad', name: 'Bad provenance', parent: null, installedFrom: { id: 42, version: '1' } },
      { id: 'good', name: 'Good', parent: null, installedFrom: { id: ' bug-triage ', version: ' 1.0.0 ', extra: 'dropped' } },
    ]));
    const loaded = await loadPlaybooks(root);
    assert.equal(loaded.problem, null);
    assert.equal(loaded.list.length, 3);
    assert.equal(loaded.list[0]?.installedFrom, undefined);
    assert.equal(loaded.list[1]?.installedFrom, undefined);
    assert.deepEqual(loaded.list[2]?.installedFrom, { id: 'bug-triage', version: '1.0.0' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
