import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { invite } from './people.ts';
import { ContextService, type ContextInput } from './context-service.ts';
import { Daemon } from './daemon.ts';
import { looksSecret } from './policy.ts';
import { changeProjectKnowledge, knowledgePrompt, knowledgeStore, readProjectKnowledge, resolveKnowledgeProject, selectProjectKnowledge } from './project-knowledge.ts';
import type { Provider } from './providers.ts';
import { rememberRepo } from './recent-repos.ts';
import { buildTurnContext } from './turn-context.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'senka-project-knowledge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'state');
  const first = join(dir, 'first');
  const nested = join(first, 'nested');
  const other = join(dir, 'other');
  await Promise.all([mkdir(nested, { recursive: true }), mkdir(other)]);
  assert.equal(await rememberRepo(state, first), true);
  assert.equal(await rememberRepo(state, other), true);
  return { dir, state, first, nested, other };
}

function git(cwd: string, ...args: string[]): void {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

test('knowledge projects follow real worktree identity and the closest explicitly added ordinary folder', async (t) => {
  const { dir, state, first, nested, other } = await fixture(t);
  const sibling = join(dir, 'first-copy');
  await mkdir(sibling);
  const main = await resolveKnowledgeProject(state, first);
  assert.ok(main);
  assert.deepEqual(await resolveKnowledgeProject(state, nested), main);
  assert.equal(await resolveKnowledgeProject(state, sibling), null);
  await rememberRepo(state, nested);
  assert.notEqual((await resolveKnowledgeProject(state, nested))?.id, main.id);

  git(first, 'init', '-q', '-b', 'main');
  await writeFile(join(first, 'readme.txt'), 'Fixture');
  git(first, 'add', 'readme.txt');
  git(first, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  const one = join(dir, 'worktree-one');
  const two = join(dir, 'worktree-two');
  git(first, 'worktree', 'add', '-q', '--detach', one);
  git(first, 'worktree', 'add', '-q', '--detach', two);
  git(other, 'clone', '-q', first, 'clone');
  git(first, 'remote', 'add', 'origin', first);
  assert.deepEqual(await resolveKnowledgeProject(state, one), main);
  assert.deepEqual(await resolveKnowledgeProject(state, two), main);
  assert.notEqual((await resolveKnowledgeProject(state, join(other, 'clone')))?.id, main.id);
});

test('revision conflicts preserve the saved file and only safe bounded excerpts enter context', async (t) => {
  const { state, first } = await fixture(t);
  const scope = await resolveKnowledgeProject(state, first);
  assert.ok(scope);
  assert.equal(looksSecret(join(knowledgeStore(state), scope.id + '.json')), true);
  assert.equal(looksSecret(join(state, 'project-knowledge.ts')), false);
  const add = (revision: number, name: string, text: string, base = false) =>
    changeProjectKnowledge(state, scope, { revision, name, text, base });
  await assert.rejects(add(0, '../foo.md', 'fixture'), { status: 400 });
  await assert.rejects(add(0, 'env.txt', 'fixture'), { status: 400 });
  await assert.rejects(add(0, 'notes.txt', 'API_KEY=placeholder-fixture-123456'), { status: 400 });
  await assert.rejects(add(0, 'notes.txt', 'bad \u0000 input'), { status: 400 });
  await assert.rejects(add(0, 'base.md', 'a'.repeat(2049), true), { status: 413 });
  const results = await Promise.allSettled([
    add(0, 'base.md', 'Orion scope', true),
    add(0, 'conflict.md', 'This should not overwrite the first save.'),
  ]);
  assert.equal(results[0]?.status, 'fulfilled');
  assert.equal(results[1]?.status, 'rejected');
  assert.equal((await readProjectKnowledge(state, scope)).revision, 1);
  await add(1, 'deployment.md', 'Lyra is the delivery code.');
  const current = await add(2, 'unrelated.md', 'Orchids are watered weekly.');
  const selected = selectProjectKnowledge(current, 'What does deployment.md say about the Lyra delivery?', 8192);
  assert.deepEqual(selected.map((e) => e.name), ['base.md', 'deployment.md']);
  assert.match(knowledgePrompt(selected), /Lyra is the delivery code/);
  assert.deepEqual(selectProjectKnowledge(current, 'Lyra', 15), []);
  assert.deepEqual(selectProjectKnowledge(current, '?', 8192).map((e) => e.name), ['base.md']);
  const recorded = buildTurnContext({ blocks: selected.map((e) => ({ title: e.name, source: e.name, kind: 'project-knowledge', text: e.content, cachedPrefix: false })) });
  assert.equal(recorded.rules[1]?.source, 'deployment.md');
  assert.ok(recorded.rules.every((r) => r.text === undefined && r.bytes > 0));
});

test('a fresh context uses replacements and moves, and a late build cannot restore removed knowledge', async (t) => {
  const { state, first, other } = await fixture(t);
  const a = await resolveKnowledgeProject(state, first);
  const b = await resolveKnowledgeProject(state, other);
  assert.ok(a && b);
  const firstData = await changeProjectKnowledge(state, a, { revision: 0, name: 'base.md', text: 'Alnilam', base: true });
  await changeProjectKnowledge(state, b, { revision: 0, name: 'base.md', text: 'Betelgeuse', base: true });
  const id = firstData.files[0]!.id;
  const service = new ContextService({ testLoaderStallMs: 75 });
  t.after(() => service.close());
  const rulesFile = join(state, 'rules.md');
  await writeFile(rulesFile, 'Fixture rules.');
  const input: ContextInput = {
    options: { stateRoot: state, knowledge: { rulesFile, skillsDir: join(state, 'skills') }, vault: null, vaultOff: { path: '', why: 'fixture' } },
    snap: { id: 'fixture', workDir: first, playbookId: 'fixture', playbookPath: 'Fixture' },
    text: 'What is the code?', system: 'fixture system', firstTurn: false, projectKnowledge: true,
  };
  const current = await service.prepare(input);
  assert.match(knowledgePrompt(current.projectExcerpts ?? []), /Alnilam/);
  await changeProjectKnowledge(state, a, { id, revision: 1, name: 'base.md', text: 'Bellatrix', base: true });
  const replaced = await service.prepare(input);
  assert.match(knowledgePrompt(replaced.projectExcerpts ?? []), /Bellatrix/);
  await changeProjectKnowledge(state, a, { id, revision: 2, remove: true });
  const late = await service.prepare(input, Date.now() + 5);
  assert.equal(late.projectExcerpts, undefined);
  assert.doesNotMatch(late.system, /Bellatrix/);
  assert.equal((await service.prepare(input)).projectExcerpts, undefined);
  const moved = await service.prepare({ ...input, snap: { ...input.snap, movedTo: { dir: other } } });
  assert.match(knowledgePrompt(moved.projectExcerpts ?? []), /Betelgeuse/);
  assert.equal((await service.prepare({ ...input, copilot: {} })).projectExcerpts, undefined);
});

test('HTTP and the normal Send route enforce owner scope and keep source contents out of turn metadata', async (t) => {
  const { state, first, other } = await fixture(t);
  const prompts: string[] = [];
  const provider: Provider = {
    id: 'stub', capabilities: [],
    async send(_messages, _tools, system) {
      prompts.push(system);
      return { text: 'Fixture response', toolCalls: [], stop: 'end' };
    },
  };
  await writeFile(join(state, 'playbooks.json'), JSON.stringify([{ id: 'project-test', name: 'Fixture playbook', parent: null, brief: 'Fixture Playbook brief' }]));
  const ownerToken = 'fixture-owner-only';
  const memberToken = await invite(state, 'Member');
  const daemon = new Daemon({ port: 0, stateRoot: state, providers: [provider], system: 'fixture system', token: ownerToken });
  const { port, close } = await daemon.start();
  t.after(close);
  const base = 'http://127.0.0.1:' + port;
  const call = (path: string, body?: unknown, token = ownerToken): Promise<Response> => new Promise((resolve, reject) => {
    // Use node:http because fetch rewrites Host and would give a loopback client owner privileges.
    const req = request(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { host: 'fixture.senka.test', authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    }, (res) => {
      res.setEncoding('utf8');
      let text = '';
      res.on('data', (chunk: string) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve(new Response(text, { status: res.statusCode ?? 502 })));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const path = '/api/project-knowledge?folder=' + encodeURIComponent(first);
  const listing = await call(path);
  assert.equal(listing.status, 200);
  const { project } = await listing.json() as { project: string };
  const added = await call(path, { project, revision: 0, name: 'brief.md', text: 'Fixture project marker Vega42', base: true });
  assert.equal(added.status, 200, await added.clone().text());
  const saved = await added.json() as { files: { id: string }[] };
  const filePath = path + '&id=' + saved.files[0]!.id;
  assert.match(await (await call(filePath)).text(), /Vega42/);
  assert.equal((await call(filePath, undefined, memberToken)).status, 403);
  assert.equal((await call(path, { project, revision: 1, remove: true }, memberToken)).status, 403);
  assert.equal((await call(path, { project: 'other', revision: 1 })).status, 409);
  const oversized = await fetch(base + path, {
    method: 'POST', headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
    body: new ReadableStream({ start(controller) { controller.enqueue(Buffer.alloc(400_000, 97)); controller.close(); } }),
    duplex: 'half',
  } as RequestInit);
  assert.equal(oversized.status, 413);

  const create = async (workDir: string, playbookId?: string, token = ownerToken) => {
    const r = await call('/api/session', { workDir, playbookId, goal: 'Check knowledge', doneWhen: 'The model receives its reference' }, token);
    assert.equal(r.status, 200, await r.clone().text());
    return '/api/session/' + (await r.json() as { id: string }).id;
  };
  const session = await create(first);
  const send = async (sessionPath: string, token = ownerToken) => {
    prompts.length = 0;
    const r = await call(sessionPath + '/send', { text: 'Read the fixture', prefer: 'stub' }, token);
    assert.equal(r.status, 200, await r.clone().text());
    return prompts.join('\n');
  };
  assert.match(await send(session), /Vega42/);
  const snapshot = await (await call(session)).text();
  assert.match(snapshot, /"kind":"project-knowledge"/);
  assert.doesNotMatch(snapshot, /Vega42/);
  const playbookPrompt = await send(await create(first, 'project-test'));
  assert.match(playbookPrompt, /Vega42/);
  assert.match(playbookPrompt, /Fixture Playbook brief/);
  assert.doesNotMatch(await send(await create(other)), /Vega42/);
  // A member works in a session of their own (TODO -901), and the owner's sources do not reach it.
  assert.equal((await call(session + '/send', { text: 'Read the fixture', prefer: 'stub' }, memberToken)).status, 404);
  assert.doesNotMatch(await send(await create(first, undefined, memberToken), memberToken), /Vega42/);
  assert.equal((await call(path, { project, revision: 1, id: saved.files[0]!.id, remove: true })).status, 200);
  assert.doesNotMatch(await send(session), /Vega42/);
});
