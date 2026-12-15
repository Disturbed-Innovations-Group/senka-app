import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashToken } from './auth.ts';
import { Daemon } from './daemon.ts';
import { MemoryConfirmations, MemoryStore } from './memory-store.ts';
import { rememberRepo } from './recent-repos.ts';
import { git, repoRoot } from './worktree.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const body = '\uFEFF---\r\nname: finding\r\ndescription: Old description\r\nmetadata:\r\n  type: project\r\n---\r\n\r\nOriginal body.\r\n';
const indexHead = '\uFEFF# Memory Index\r\n\r\n';
const indexRow = '- [finding](finding.md) — Old description\r\n';
const indexTail = 'An unrelated hand-written line.\r\n';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'senka-memory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'memory');
  await mkdir(dir);
  await writeFile(join(dir, 'finding.md'), body);
  await writeFile(join(dir, 'MEMORY.md'), indexHead + indexRow + indexTail);
  return { root, dir };
}

test('local Settings HTTP: ownership, isolation, editing, confirmation and restore', async (t) => {
  const { root, dir } = await fixture(t);
  const projects = join(root, 'claude-projects');
  const repo = join(root, 'second-repo');
  await mkdir(repo);
  assert.equal((await git(['init', '-q'], repo)).code, 0);
  await rememberRepo(root, repo);
  const canonical = await repoRoot(repo);
  assert.ok(canonical);
  const other = join(projects, canonical.replace(/[^a-zA-Z0-9]/g, '-').replace(/^./, (s) => s.toLowerCase()), 'memory');
  const copilot = join(projects, 'copilot', 'memory');
  await mkdir(other, { recursive: true });
  await mkdir(copilot, { recursive: true });
  await writeFile(join(other, 'second.md'), '---\nname: second\n---\nSecond project only.');
  await writeFile(join(copilot, 'room.md'), '---\nname: room\n---\nCopilot only.');
  const credentialLike = 'sk-' + 'examplefixture0000000000000';
  await writeFile(join(dir, 'masked.md'), '---\nname: masked\n---\n' + credentialLike);
  await writeFile(join(dir, 'stray.md'), 'No header here.');
  await symlink(other, join(dir, 'unrelated.md'), 'junction');
  const owner = 'owner-memory-fixture-token';
  const colleague = 'colleague-memory-fixture-token';
  await writeFile(join(root, 'people.json'), JSON.stringify([{ name: 'colleague', hash: hashToken(colleague) }]));
  const server = await new Daemon({
    port: 0, stateRoot: root, system: 'fixture', token: owner, claudeProjectsDir: projects,
    knowledge: { memoryDir: dir, rulesFile: join(root, 'CLAUDE.md'), skillsDir: join(root, 'skills') },
  }).start();
  try {
    const origin = 'http://127.0.0.1:' + server.port;
    const call = (path = '', method = 'GET', values?: unknown, token = owner, from = origin) => fetch(origin + '/api/memories' + path, {
      method,
      headers: { ...(token === '' ? {} : { authorization: 'Bearer ' + token }), origin: from, 'content-type': 'application/json' },
      ...(values === undefined ? {} : { body: JSON.stringify(values) }),
    });
    assert.equal((await call('', 'GET', undefined, '')).status, 401);
    assert.equal((await call('', 'GET', undefined, colleague)).status, 403);
    assert.equal((await call('', 'GET', undefined, owner, 'https://example.invalid')).status, 403);
    const scopeResult = await call();
    assert.equal(scopeResult.status, 200);
    assert.equal(scopeResult.headers.get('cache-control'), 'no-store');
    const { scopes } = await scopeResult.json() as { scopes: { label: string; id: string }[] };
    assert.equal(scopes.length, 3);
    const local = scopes.find((s) => s.label === 'Default memory')!.id;
    const localQuery = '?scope=' + local;
    const otherQuery = '?scope=' + scopes.find((s) => s.label === canonical)!.id;
    const copilotQuery = '?scope=' + scopes.find((s) => s.label === 'Copilot')!.id;
    const item = '/' + hash('finding.md');
    assert.equal((await call('/' + hash('../finding.md') + localQuery)).status, 404);
    assert.equal((await call(item + otherQuery)).status, 404);
    assert.equal((await call('/' + hash('second.md') + otherQuery)).status, 200);
    assert.equal((await call('/' + hash('room.md') + copilotQuery)).status, 200);
    const listing = await (await call(localQuery)).text();
    assert.match(listing, /Missing a memory name/);
    assert.ok(!listing.includes(hash('MEMORY.md')));
    assert.equal((await call('/' + hash('MEMORY.md') + localQuery)).status, 404);
    assert.equal((await call('/' + hash('unrelated.md') + localQuery)).status, 409);
    const masked = await (await call('/' + hash('masked.md') + localQuery)).text();
    assert.ok(!masked.includes(credentialLike));
    assert.equal(JSON.parse(masked).entry.editable, false);

    const original = await (await call(item + localQuery)).json() as { entry: { version: string; type: string } };
    const originalVersion = original.entry.version;
    assert.equal(original.entry.type, 'project');
    assert.equal((await call(item + localQuery, 'PATCH', {
      version: originalVersion, description: "It's updated", body: 'Updated body.\n',
    })).status, 200);
    const updated = body.replace('Old description', "'It''s updated'").replace('Original body.', 'Updated body.');
    assert.equal(await readFile(join(dir, 'finding.md'), 'utf8'), updated);
    const newIndex = indexHead + indexRow.replace('Old description', "It's updated") + indexTail;
    assert.equal(await readFile(join(dir, 'MEMORY.md'), 'utf8'), newIndex);
    assert.equal((await call(item + localQuery, 'PATCH', { version: originalVersion, description: 'Stale', body: 'Stale' })).status, 409);

    const { entry: { version } } = await (await call(item + localQuery)).json() as { entry: { version: string } };
    const archivePath = item + '/archive' + localQuery;
    assert.equal((await call(archivePath, 'POST', { version })).status, 409);
    const intent = await call(item + '/archive-intent' + localQuery, 'POST', { version });
    assert.equal(intent.status, 200);
    const { confirmation } = await intent.json() as { confirmation: string };
    assert.equal(await readFile(join(dir, 'finding.md'), 'utf8'), updated, 'opening the confirmation changes nothing');
    assert.equal((await call(archivePath, 'POST', { version: originalVersion, confirmation })).status, 409);
    assert.equal((await call(archivePath, 'POST', { version, confirmation })).status, 200);
    assert.equal((await call(archivePath, 'POST', { version, confirmation })).status, 409);
    await assert.rejects(() => readFile(join(dir, 'finding.md')), { code: 'ENOENT' });
    assert.equal(await readFile(join(dir, 'MEMORY.md'), 'utf8'), indexHead + indexTail);
    assert.equal((await call(item + localQuery)).status, 404);
    const archived = localQuery + '&archived=1';
    const { entry: saved } = await (await call(item + archived)).json() as { entry: { version: string } };
    const restore = item + '/restore' + archived;
    await writeFile(join(dir, 'finding.md'), 'Other writer');
    assert.equal((await call(restore, 'POST', { version: saved.version })).status, 409);
    assert.equal(await readFile(join(dir, 'finding.md'), 'utf8'), 'Other writer');
    assert.equal((await call(item + archived)).status, 200);
    await rm(join(dir, 'finding.md'));
    assert.equal((await call(restore, 'POST', { version: saved.version })).status, 200);
    assert.equal(await readFile(join(dir, 'finding.md'), 'utf8'), updated);
    assert.equal(await readFile(join(dir, 'MEMORY.md'), 'utf8'), newIndex);
    assert.equal((await call(item + archived)).status, 404);
    const refresh = await Promise.all([call(archived), call(localQuery)]);
    assert.deepEqual(refresh.map((res) => res.status), [200, 200]);
  } finally { await server.close(); }
});

test('interrupted archive completes without losing bytes or unrelated index lines', async (t) => {
  const { root, dir } = await fixture(t);
  let invalidations = 0;
  const manager = new MemoryStore(root, () => invalidations++, (selected) => selected === dir);
  const folder = join(root, 'memory-archive', await manager.key(dir));
  await mkdir(folder, { recursive: true });
  const archived = JSON.stringify({ data: Buffer.from(body).toString('base64'), mode: 0o600, mtime: 1000, row: null });
  await writeFile(join(folder, 'finding.md'), archived);
  await writeFile(join(folder, 'pending.json'), JSON.stringify({
    dir, name: 'finding.md', changes: [
      { target: 'archive', before: null, data: Buffer.from(archived).toString('base64') },
      { target: 'index', before: hash(indexHead + indexRow + indexTail), data: Buffer.from(indexHead + indexTail).toString('base64') },
      { target: 'active', before: hash(body), data: null },
    ],
  }));
  await manager.recoverOnStart();
  await assert.rejects(() => readFile(join(folder, 'pending.json')), { code: 'ENOENT' });
  await assert.rejects(() => readFile(join(dir, 'finding.md')), { code: 'ENOENT' });
  assert.equal(await readFile(join(dir, 'MEMORY.md'), 'utf8'), indexHead + indexTail);
  assert.equal(Buffer.from(JSON.parse(await readFile(join(folder, 'finding.md'), 'utf8')).data, 'base64').toString('utf8'), body);
  assert.equal(invalidations, 1);
});

test('a restore conflict leaves the archive readable and preserves both copies', async (t) => {
  const { root, dir } = await fixture(t);
  let invalidations = 0;
  const manager = new MemoryStore(root, () => invalidations++, (selected) => selected === dir);
  const folder = join(root, 'memory-archive', await manager.key(dir));
  await mkdir(folder, { recursive: true });
  const archived = JSON.stringify({ data: Buffer.from(body).toString('base64'), mode: 0o600, mtime: 1000, row: null });
  await writeFile(join(folder, 'finding.md'), archived);
  await writeFile(join(folder, 'pending.json'), JSON.stringify({
    dir, name: 'finding.md', changes: [
      { target: 'active', before: null, data: Buffer.from(body).toString('base64') },
      { target: 'index', before: hash('an older index'), data: Buffer.from('the new index').toString('base64') },
      { target: 'archive', before: hash(archived), data: null },
    ],
  }));
  const list = await manager.access(dir, true);
  assert.ok('entries' in list && list.entries?.some((e) => e.name === 'finding'));
  assert.match(list.warning ?? '', /conflicts with a newer file/);
  const item = await manager.access(dir, true, hash('finding.md'));
  assert.ok('entry' in item && item.entry?.body.includes('Original body.'));
  await assert.rejects(() => manager.access(dir, true, hash('finding.md'), { kind: 'restore', version: hash(archived) }), { status: 409 });
  assert.equal(invalidations, 0);
  assert.equal(await readFile(join(folder, 'finding.md'), 'utf8'), archived);
  assert.equal(await readFile(join(dir, 'finding.md'), 'utf8'), body);
  assert.equal(await readFile(join(dir, 'MEMORY.md'), 'utf8'), indexHead + indexRow + indexTail);
});

test('editing preserves the complete index link when a filename contains parentheses', async (t) => {
  const { root, dir } = await fixture(t);
  const manager = new MemoryStore(root, () => {}, (selected) => selected === dir);
  const name = 'note(v1).md';
  await writeFile(join(dir, name), body);
  const link = '- [Version note](<note(v1).md>)';
  await writeFile(join(dir, 'MEMORY.md'), indexHead + link + ' — Old description\r\n' + indexTail);
  await manager.access(dir, false, hash(name), { kind: 'edit', version: hash(body), description: 'Corrected', body: 'New text.' });
  assert.equal(await readFile(join(dir, 'MEMORY.md'), 'utf8'), indexHead + link + ' — Corrected\r\n' + indexTail);
});

test('archive confirmation expires and is tied to the owner, item and version', () => {
  const confirmations = new MemoryConfirmations();
  const subject = 'owner-one scope-one memory-one version-one';
  const expired = confirmations.issue(subject, 0);
  assert.throws(() => confirmations.consume(expired, subject, 120_000), { status: 409 });
  const live = confirmations.issue(subject, 1);
  assert.throws(() => confirmations.consume(live, subject.replace('owner-one', 'owner-two'), 2), { status: 409 });
  confirmations.consume(live, subject, 2);
  assert.throws(() => confirmations.consume(live, subject, 3), { status: 409 });
});
