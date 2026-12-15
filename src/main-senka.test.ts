import assert from 'node:assert/strict';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hashToken } from './auth.ts';
import { Daemon } from './daemon.ts';
import { isOwnersSession, type OwnershipFacts, type answerMainSenka, type mainSenkaOverview } from './main-senka.ts';
import type { Provider } from './providers.ts';
import { Store } from './state.ts';

test('Main Senka reads the owner’s work, old unmarked sessions too, keeps source text away from the model, and clears answered questions', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-main-senka-'));
  const store = new Store(stateRoot);
  const secret = 'SENTINEL_PRIVATE_FIXTURE';
  await writeFile(join(stateRoot, 'people.json'), JSON.stringify([{ name: 'colleague', hash: hashToken('fixture-colleague') }]));
  const old = await store.create('Unattributed', '', []);
  const imported = await store.create('Imported result', join(stateRoot, 'cloud-results'), []);
  const share = await store.create('Shared work', '', [], false, false, false, undefined, { shareId: 'fixture', fromUser: 'colleague' });
  const { copilot, ...foreign } = {
    copilot: await store.create('Copilot room', join(stateRoot, 'copilot-work', 'event', 'folder'), []),
    written: await store.create('Colleague old work', '', []),
    empty: await store.create('Other child', '', [], false, false, false, undefined, undefined, undefined, share),
  };
  await store.append(foreign.written, { t: 'user', at: new Date().toISOString(), text: 'Mine', by: 'colleague' });
  await store.append(copilot, { t: 'user', at: new Date().toISOString(), text: 'Recorded as the owner', by: 'owner' });
  await store.append(old, { t: 'user', at: new Date().toISOString(), text: 'Old work', by: 'owner' });
  const extra = () => store.create('Another local session', '', [], false, false, false, undefined, undefined, undefined, undefined, undefined, true);
  await Promise.all(Array.from({ length: 100 }, extra));
  let calls = 0;
  const provider: Provider = {
    id: 'fixture', capabilities: [],
    async send(messages, tools) {
      calls++;
      if (tools.length > 0) {
        assert.deepEqual(tools.map((tool) => tool.name), ['read_main_senka_status']);
        return { text: '', toolCalls: [{ id: 'status', name: tools[0]!.name, input: {} }], stop: 'tools' };
      }
      const payload = messages.at(-1)?.content ?? '';
      assert.doesNotMatch(payload, /SENTINEL_PRIVATE_FIXTURE|Same title|Unattributed|Imported result|Shared work|Colleague/);
      const facts = JSON.parse(payload);
      assert.equal(facts.total, 103);
      assert.equal(facts.waiting, 1);
      assert.equal(facts.sessions.length, 10);
      assert.deepEqual(facts.sessions[0], { reference: 1, state: 'question', waiting: true });
      return { text: 'See #1.', toolCalls: [], stop: 'end' };
    },
  };
  const start = () => new Daemon({ port: 0, stateRoot, providers: [provider], system: 'fixture' }).start();
  let daemon = await start();
  const route = (path: string, body?: unknown, colleague = false) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const url = `http://127.0.0.1:${daemon.port}${path}`;
    if (!colleague) return fetch(url, {
      ...(data === undefined ? {} : { method: 'POST', body: data }),
      headers: { 'content-type': 'application/json' },
    });
    // Fetch rewrites Host on loopback. This fixture exercises a named peer.
    return new Promise<Response>((resolve, reject) => {
      const req = request(url, {
        method: data === undefined ? 'GET' : 'POST',
        headers: {
          host: 'fixture-peer', authorization: 'Bearer fixture-colleague', 'content-type': 'application/json',
          ...(data === undefined ? {} : { 'content-length': Buffer.byteLength(data) }),
        },
      }, (res) => {
        let payload = '';
        res.setEncoding('utf8').on('data', (chunk: string) => { payload += chunk; });
        res.on('end', () => resolve(new Response(payload, { status: res.statusCode ?? 500 })));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(data);
    });
  };
  const create = async (body: object, colleague = false): Promise<string> => {
    const r = await route('/api/session', body, colleague);
    assert.equal(r.status, 200, await r.clone().text());
    return ((await r.json()) as { id: string }).id;
  };
  const source = (id: string) => `/api/session/${id}?slim=1&from=main-senka`;
  try {
    const colleague = await create({ title: 'Colleague work', localOwner: true }, true);
    const parent = await create({ title: 'Same title', parent: colleague });
    const child = await create({ title: 'Same title', parent, workDir: process.cwd() });
    const at = new Date().toISOString();
    await store.append(child, { t: 'outcome', at, status: 'done', provider: 'fixture', report: `Which date for ${secret}?` });
    const list = await route('/api/main-senka');
    assert.equal(list.status, 200, await list.clone().text());
    const overview = await list.json() as ReturnType<typeof mainSenkaOverview>;
    assert.equal(overview.total, 103);
    assert.ok(overview.rows.some((row) => row.id === old));
    assert.equal(overview.waiting, 1);
    assert.equal(overview.rows.find((row: { id: string }) => row.id === parent)?.parent, undefined);
    assert.equal(overview.rows.find((row: { id: string }) => row.id === child)?.parent, parent);
    assert.equal(overview.rows.find((row: { id: string }) => row.id === child)?.question, `Which date for ${secret}?`);
    assert.equal((await route(source(old))).status, 200);
    assert.equal((await route(source(old), undefined, true)).status, 404);
    for (const id of [imported, share, colleague, copilot, ...Object.values(foreign)]) assert.equal((await route(source(id))).status, 404);
    assert.equal((await route('/api/main-senka', undefined, true)).status, 403);
    assert.equal((await route('/api/main-senka', { text: 'Status?' }, true)).status, 403);
    assert.equal((await route(source(child), undefined, true)).status, 404);
    assert.equal((await route(source(child))).status, 200);
    const formPost = await fetch(`http://127.0.0.1:${daemon.port}/api/main-senka`, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"text":"What is waiting?"}',
    });
    assert.equal(formPost.status, 415);
    assert.equal(calls, 0);
    const answer = await route('/api/main-senka', { text: 'What is waiting?' });
    assert.equal(answer.status, 200, await answer.clone().text());
    const { references } = await answer.json() as Awaited<ReturnType<typeof answerMainSenka>>;
    assert.deepEqual(references[0], { id: child, number: 1, title: 'Same title' });
    assert.equal(calls, 2);

    await daemon.close();
    daemon = await start();
    const currentOverview = async () => await (await route('/api/main-senka')).json() as ReturnType<typeof mainSenkaOverview>;
    assert.equal((await currentOverview()).waiting, 1);
    await store.append(child, { t: 'user', at: new Date().toISOString(), text: 'Friday' });
    assert.equal((await currentOverview()).waiting, 0);
    const damagedLog = join(stateRoot, 'sessions', '11111111-1111-4111-8111-111111111111');
    await writeFile(`${damagedLog}.jsonl`, `{broken\n${JSON.stringify({ t: 'user', at, text: 'Still on disk' })}\n`);
    // One log without its opening record (the owner's disk holds several) leaves the others readable.
    assert.equal((await currentOverview()).total, 103);
    await rename(join(stateRoot, 'sessions'), join(stateRoot, 'saved-sessions'));
    await writeFile(join(stateRoot, 'sessions'), 'not a directory');
    assert.equal((await route('/api/main-senka')).status, 500);
  } finally {
    await daemon.close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a Copilot room shows in Main Senka only when the app lists it as the owner’s own', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-main-senka-rooms-'));
  const store = new Store(stateRoot);
  const room = async (title: string, folder = 'event') => {
    const id = await store.create(title, join(stateRoot, 'copilot-work', folder, 'x'), []);
    await store.append(id, { t: 'user', at: new Date().toISOString(), text: 'hi', by: 'owner' });
    return id;
  };
  const [mine, team, shared, unlisted, digest] = [await room('mine'), await room('team'), await room('shared'), await room('unlisted'), await room('digest', '_digest')];
  const row = (senka: string, access: string) => ({ session_id: `thread-${access}`, generator: 'image', access, senka_session_id: senka });
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [], system: 'fixture',
    copilotBridge: { url: 'https://bridge.invalid/fn', headers: {}, label: 'test', names: { product: 'App', mcpServer: '' } },
    copilotPost: async (body: Record<string, unknown>) =>
      body['action'] === 'sessions' ? { sessions: [row(mine, 'mine'), row(team, 'team'), row(shared, 'shared')] } : {},
  } as never);
  const { port, close } = await daemon.start();
  try {
    const ids = async () => {
      const r = await fetch(`http://127.0.0.1:${port}/api/main-senka`);
      assert.equal(r.status, 200, await r.clone().text());
      return (await r.json() as ReturnType<typeof mainSenkaOverview>).rows.map((r) => r.id).sort();
    };
    // Until the list is read nothing says whose a room is, so none shows.
    let got = await ids();
    for (let i = 0; i < 100 && !got.includes(mine); i++) {
      assert.deepEqual(got, [digest]);
      await new Promise((r) => setTimeout(r, 50));
      got = await ids();
    }
    assert.deepEqual(got, [mine, digest].sort());
    const open = async (id: string) => (await fetch(`http://127.0.0.1:${port}/api/session/${id}?slim=1&from=main-senka`)).status;
    assert.deepEqual([await open(mine), await open(team), await open(shared), await open(unlisted)], [200, 404, 404, 404]);
  } finally {
    await close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('an unmarked session is the owner’s unless it or one above it is known to be someone else’s', async () => {
  const at = (id: string, more: Partial<OwnershipFacts> = {}): OwnershipFacts => ({ id, workDir: '', ...more });
  const all = new Map([
    at('others', { localOwner: false }), at('old'), at('import', { imported: true }),
    at('loop-a', { parent: 'loop-b' }), at('loop-b', { parent: 'loop-a' }),
  ].map((f) => [f.id, f] as const));
  const shown = (f: OwnershipFacts) => isOwnersSession(f, (id) => all.get(id), (s) => s.firstBy === 'colleague');
  assert.equal(await shown(at('x')), true);
  assert.equal(await shown(at('x', { localOwner: true, parent: 'others' })), true);
  assert.equal(await shown(at('x', { localOwner: false })), false);
  assert.equal(await shown(at('x', { firstBy: 'colleague' })), false);
  assert.equal(await shown(at('x', { imported: true })), false);
  assert.equal(await shown(at('x', { parent: 'others' })), false);
  assert.equal(await shown(at('x', { parent: 'import' })), false);
  assert.equal(await shown(at('x', { parent: 'old' })), true);
  assert.equal(await shown(at('x', { parent: 'deleted' })), true);
  assert.equal(await shown(at('loop-a', { parent: 'loop-b' })), true);
});
