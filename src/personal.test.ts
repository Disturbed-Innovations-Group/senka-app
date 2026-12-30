/**
 * Tags and bookmarks are each person's own (owner, 2026-11-13): two people on
 * one Senka, each sees only what they made, and nothing of it reaches the
 * shared session log or the rail rows everyone is served.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { invite } from './people.ts';
import { PersonalStore, bookmarkUrl, normalTags } from './personal.ts';

/** A request as if from another machine: a Host that is not local, so loopback alone is not the owner (auth.ts). */
function call(port: number, token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      { host: '127.0.0.1', port, method, path, headers: { host: 'senka.example', authorization: `Bearer ${token}`, ...(data ? { 'content-type': 'application/json' } : {}) } },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text || '{}') }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

test('two people on one Senka: A tags and bookmarks, B sees none of it, and the shared rows carry nothing', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-personal-'));
  const OWNER = 'shared-token-value-0123456789';
  const sid = await new Store(stateRoot).create('Topaz refund', process.cwd(), []);
  // Invited before start: the daemon reads its people once, when it starts.
  const ana = await invite(stateRoot, 'Ana');
  const daemon = new Daemon({ port: 0, stateRoot, system: 't', providers: [], token: OWNER });
  const { close, port } = await daemon.start();
  try {

    assert.equal((await call(port, OWNER, 'POST', '/api/me/tags', { session: sid, tags: [' Topaz ', '#Refund', 'topaz', 'two words'] })).status, 200);
    assert.equal((await call(port, OWNER, 'POST', '/api/me/bookmarks', { url: '/p/abc', label: 'Plan' })).status, 200);

    const a = (await call(port, OWNER, 'GET', '/api/me/personal')).json;
    assert.deepEqual((a['tags'] as Record<string, string[]>)[sid], ['topaz', 'refund', 'two-words'], 'trimmed, lower case, once each');
    assert.deepEqual((a['bookmarks'] as { url: string }[]).map((b) => b.url), ['/p/abc']);

    const b = (await call(port, ana, 'GET', '/api/me/personal')).json;
    assert.deepEqual(b['tags'], {}, 'B sees none of A\'s tags');
    assert.deepEqual(b['bookmarks'], [], 'B sees none of A\'s bookmarks');

    // B organises her own session her own way, not A's (TODO -901); A's stays as it was.
    assert.equal((await call(port, ana, 'POST', '/api/me/tags', { session: sid, tags: ['mine'] })).status, 404);
    const hers = String((await call(port, ana, 'POST', '/api/session', { title: 'Hers' })).json['id']);
    assert.equal((await call(port, ana, 'POST', '/api/me/tags', { session: hers, tags: ['mine'] })).status, 200);
    assert.deepEqual((await call(port, OWNER, 'GET', '/api/me/personal')).json['tags'], { [sid]: ['topaz', 'refund', 'two-words'] });
    assert.deepEqual((await call(port, ana, 'GET', '/api/me/personal')).json['tags'], { [hers]: ['mine'] });

    // Nothing in the shared places: the session log, and the rows everyone is served.
    const log = await readFile(join(stateRoot, 'sessions', `${sid}.jsonl`), 'utf8');
    assert.doesNotMatch(log, /topaz|mine/);
    const status = JSON.stringify((await call(port, ana, 'GET', '/api/status')).json);
    assert.doesNotMatch(status, /topaz|two-words/);

    // Refusals: bad input, an unknown session, an address that is not a page.
    assert.equal((await call(port, OWNER, 'POST', '/api/me/tags', { session: sid, tags: 'x' })).status, 400);
    assert.equal((await call(port, OWNER, 'POST', '/api/me/tags', { session: 'nope', tags: ['x'] })).status, 404);
    assert.equal((await call(port, OWNER, 'POST', '/api/me/bookmarks', { url: 'javascript:alert(1)' })).status, 400);

    // A bookmark removed is gone; the same address twice is one bookmark, renamed.
    await call(port, OWNER, 'POST', '/api/me/bookmarks', { url: '/p/abc', label: 'Plan v2' });
    const list = (await call(port, OWNER, 'GET', '/api/me/personal')).json['bookmarks'] as { id: string; label: string }[];
    assert.deepEqual(list.map((x) => x.label), ['Plan v2']);
    const after = (await call(port, OWNER, 'POST', '/api/me/bookmarks', { remove: list[0]!.id })).json;
    assert.deepEqual(after['bookmarks'], []);
  } finally {
    await close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('parked sessions and the list setup are the same on every device, merged per change, and survive a restart', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-personal-rail-'));
  const OWNER = 'shared-token-value-0123456789';
  const ana = await invite(stateRoot, 'Ana');
  const start = () => new Daemon({ port: 0, stateRoot, system: 't', providers: [], token: OWNER }).start();
  let d = await start();
  try {
    const fresh = (await call(d.port, OWNER, 'GET', '/api/me/personal')).json;
    assert.deepEqual(fresh['parked'], []);
    assert.equal(fresh['rail'], null, 'never stored: a device carries its own values over');

    // "Phone" parks one, "desktop" another -- one change each, neither undoes the other.
    assert.equal((await call(d.port, OWNER, 'POST', '/api/me/parked', { sessions: ['s1'], parked: true })).status, 200);
    assert.equal((await call(d.port, OWNER, 'POST', '/api/me/parked', { sessions: ['s2', 's3'], parked: true })).status, 200);
    assert.deepEqual((await call(d.port, OWNER, 'POST', '/api/me/parked', { sessions: ['s3'], parked: false })).json['parked'], ['s1', 's2']);
    // Fields merge too: the eye from one device, the word from the other.
    await call(d.port, OWNER, 'POST', '/api/me/rail', { showDone: true });
    await call(d.port, OWNER, 'POST', '/api/me/rail', { word: 'topaz', repo: 'C:/x/senka' });

    await d.close();
    d = await start();
    const after = (await call(d.port, OWNER, 'GET', '/api/me/personal')).json;
    assert.deepEqual(after['parked'], ['s1', 's2'], 'parked survives the restart');
    assert.deepEqual(after['rail'], { showDone: true, repo: 'C:/x/senka', word: 'topaz' });

    // Another person has her own.
    assert.deepEqual((await call(d.port, ana, 'GET', '/api/me/personal')).json['parked'], []);
    // Refusals.
    assert.equal((await call(d.port, OWNER, 'POST', '/api/me/parked', { sessions: 's1', parked: true })).status, 400);
    assert.equal((await call(d.port, OWNER, 'POST', '/api/me/parked', { sessions: ['s1'] })).status, 400);
    assert.equal((await call(d.port, OWNER, 'POST', '/api/me/rail', { showDone: 'yes' })).status, 400);
  } finally {
    await d.close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('personal folders move one session tree, keep older sessions readable and survive reopening', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-personal-folders-'));
  const store = new Store(stateRoot);
  const main = await store.create('Main task', process.cwd(), []);
  const child = await store.create('Child', process.cwd(), [], false, false, false, undefined, undefined, undefined, main);
  const owner = 'folder-test-owner-0123456789';
  const other = await invite(stateRoot, 'Ana');
  const d = await new Daemon({ port: 0, stateRoot, system: 't', providers: [], token: owner }).start();
  const change = (body: unknown, person = owner) => call(d.port, person, 'POST', '/api/me/folders', body);
  try {
    const folder = async (name: string) => {
      const result = await change({ action: 'create', name });
      assert.equal(result.status, 200);
      return (result.json['folders'] as { id: string; name: string }[]).find((f) => f.name === name)!.id;
    };
    const house = await folder('Kuća');
    const interior = await folder('Enterijer');
    assert.deepEqual((await change({ action: 'move', folder: house, session: main })).json['folderBySession'], { [main]: house });
    assert.deepEqual((await change({ action: 'move', folder: interior, session: child })).json['folderBySession'], { [main]: interior });
    assert.equal((await change({ action: 'move', folder: house, session: main }, other)).status, 404, 'the owner’s session is not hers to file (TODO -901)');
    const hers = (await call(d.port, other, 'POST', '/api/session', { title: 'Hers' })).json['id'];
    assert.equal((await change({ action: 'move', folder: house, session: hers }, other)).status, 400, 'nor is the owner’s folder');
    const reopened = await new PersonalStore(stateRoot).read('owner');
    assert.deepEqual(reopened.folderBySession, { [main]: interior });
    assert.deepEqual((await call(d.port, other, 'GET', '/api/me/personal')).json['folders'], []);
    assert.equal((await change({ action: 'rename', folder: interior, name: 'Studio' })).status, 200);
    assert.equal((await change({ action: 'move', folder: 'missing', session: main })).status, 400);
    assert.deepEqual((await new PersonalStore(stateRoot).read('owner')).folderBySession, { [main]: interior });
    assert.deepEqual((await change({ action: 'remove', folder: interior })).json['folderBySession'], {});
    assert.deepEqual((await store.list()).map((s) => s.id).sort(), [main, child, String(hers)].sort());
    assert.equal((await store.load(child))?.parent, main);
  } finally {
    await d.close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a damaged personal file is refused and never written over', async () => {
  const root = await mkdtemp(join(tmpdir(), 'senka-personal-bad-'));
  const store = new PersonalStore(root);
  await store.setTags('owner', 's1', ['a']);
  const dir = join(root, 'personal');
  const [name] = await readdir(dir);
  await writeFile(join(dir, name!), '{ not json', 'utf8');
  await assert.rejects(store.read('owner'));
  await assert.rejects(store.setTags('owner', 's1', ['b']));
  assert.equal(await readFile(join(dir, name!), 'utf8'), '{ not json', 'left as it was');
  await mkdir(dir, { recursive: true });
  await rm(root, { recursive: true, force: true });
});

test('tag and address rules', () => {
  assert.equal(normalTags(Array.from({ length: 11 }, (_, i) => `t${i}`)), 'at most 10 tags per session');
  assert.equal(typeof normalTags(['']), 'string');
  assert.equal(typeof normalTags(['x'.repeat(33)]), 'string');
  assert.equal(bookmarkUrl('https://example.com/a'), 'https://example.com/a');
  assert.equal(bookmarkUrl('/p/x'), '/p/x');
  assert.equal(bookmarkUrl('//evil.example'), null);
  assert.equal(bookmarkUrl('data:text/html,x'), null);
  assert.equal(bookmarkUrl('file:///c:/x'), null);
});
