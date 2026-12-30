/**
 * A colleague's own key opens their own sessions on this computer, and nobody else's
 * (TODO -901). Measured 2026-12-28: with a personal key every session of the owner could be
 * listed, read and written to.
 */

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { hashToken } from './auth.ts';
import { Daemon } from './daemon.ts';
import type { OwnershipFacts } from './main-senka.ts';
import { isSessionOf } from './main-senka.ts';
import type { Provider } from './providers.ts';
import { Store } from './state.ts';

const provider: Provider = { id: 'fixture', capabilities: [], send: async () => ({ text: 'ok', toolCalls: [], stop: 'end' }) };

interface Answer {
  readonly status: number;
  readonly text: string;
}

test('with a personal key a colleague reaches their own sessions and none of the owner’s, on every route', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-colleague-'));
  await writeFile(join(stateRoot, 'people.json'), JSON.stringify([
    { name: 'Vlasnik', hash: hashToken('key-owner'), owner: true },
    { name: 'Ana', hash: hashToken('key-ana') },
    { name: 'Boris', hash: hashToken('key-boris') },
  ]));
  const daemon = await new Daemon({ port: 0, stateRoot, providers: [provider], system: 'fixture', token: 'shared-key' }).start();
  // A named peer: on loopback's own name everyone is the owner.
  const call = (key: string | null, method: string, path: string, body?: unknown): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const data = body === undefined ? '' : JSON.stringify(body);
      const req = request(`http://127.0.0.1:${daemon.port}${path}`, {
        method,
        headers: { host: 'fixture-peer', 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(key === null ? {} : { authorization: `Bearer ${key}` }) },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (c: string) => {
          text += c;
          // An event stream never ends: its first bytes are the answer.
          if (path.endsWith('/events')) {
            resolve({ status: res.statusCode ?? 0, text });
            req.destroy();
          }
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end(data);
    });
  const open = async (key: string, body: object = {}): Promise<string> => {
    const r = await call(key, 'POST', '/api/session', body);
    assert.equal(r.status, 200, r.text);
    return (JSON.parse(r.text) as { id: string }).id;
  };
  try {
    const store = new Store(stateRoot);
    const secret = 'jorgovan-tajna';
    const owners = await open('key-owner', { title: secret });
    await store.append(owners, { t: 'user', at: new Date().toISOString(), text: `poverljivo ${secret}`, by: 'Vlasnik' });
    const boris = await open('key-boris', { title: 'Borisova' });
    const anas = await open('key-ana', { title: 'Anina' });
    const below = await open('key-ana', { title: 'Ispod Anine', parent: anas });

    // The lists.
    const rows = async (key: string): Promise<string[]> =>
      (JSON.parse((await call(key, 'GET', '/api/status')).text) as { sessions: { id: string }[] }).sessions.map((s) => s.id).sort();
    assert.deepEqual(await rows('key-ana'), [anas, below].sort());
    assert.deepEqual(await rows('key-owner'), [owners, boris, anas, below].sort(), 'the owner still sees everything');
    assert.deepEqual(await rows('shared-key'), [owners, boris, anas, below].sort());
    const search = async (key: string): Promise<string> => (await call(key, 'GET', `/api/sessions/search?q=${secret}`)).text;
    assert.ok((await search('key-owner')).includes(owners), 'the owner finds it');
    const found = await search('key-ana');
    assert.ok(!found.includes(owners), found);
    for (const path of ['/api/status', '/api/jobs?all=1', '/api/proposals', '/api/pages', '/api/schedules']) {
      const r = await call('key-ana', 'GET', path);
      for (const word of [owners, boris, secret]) {
        const i = r.text.indexOf(word);
        assert.equal(i, -1, `${path} names somebody else's session: ${r.text.slice(Math.max(0, i - 120), i + 60)}`);
      }
    }

    // By address: read, follow, write, stop, delete, hand on.
    // Nobody's id is refused too: a stream on it would wait for whoever comes to have it.
    for (const tail of ['', '/events']) assert.equal((await call('key-ana', 'GET', `/api/session/00000000-0000-4000-8000-000000000000${tail}`)).status, 404, tail);
    // Upper case names the same file on Windows and a Mac, and none on Linux.
    for (const id of [owners, boris, ...(process.platform === 'linux' ? [] : [owners.toUpperCase()])]) {
      for (const [method, path] of [
        ['GET', `/api/session/${id}`], ['GET', `/api/session/${id}/events`], ['GET', `/api/session/${id}/rewind`], ['GET', `/api/session/${id}/ship-it/waiting`],
        ['POST', `/api/session/${id}/send`], ['POST', `/api/session/${id}/stop`], ['POST', `/api/session/${id}/merge`], ['POST', `/api/session/${id}/copy`],
        ['POST', `/api/session/${id}/title`], ['DELETE', `/api/session/${id}`],
        ['GET', `/api/jobs?session=${id}`], ['GET', `/api/preview?session=${id}`], ['GET', `/api/media-rail?session=${id}&key=x`],
        ['GET', `/api/work?session=${id}&branch=fanout/x`], ['POST', `/api/image?session=${id}`], ['GET', `/api/image/x?session=${id}`],
        ['GET', `/api/jobs?session=${encodeURIComponent(id).replaceAll('-', '%2D')}`],
      ] as const) {
        const r = await call('key-ana', method, path, method === 'GET' ? undefined : { text: 'hi' });
        assert.equal(r.status, 404, `${method} ${path} answered ${r.status}: ${r.text.slice(0, 120)}`);
      }
      // Named in the body instead of the address.
      assert.equal((await call('key-ana', 'POST', '/api/session', { title: 'x', parent: id })).status, 404, 'a session under somebody else’s');
      assert.notEqual((await call('key-ana', 'POST', '/api/me/tags', { session: id, tags: ['x'] })).status, 200);
    }
    const mcp = await call('key-ana', 'POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'senka_send', arguments: { session_id: owners, prompt: 'hi' } } });
    assert.ok(!mcp.text.includes(secret), mcp.text);
    assert.equal((await store.load(owners))?.records.filter((r) => r.t === 'user').length, 1, 'nothing was written into it');
    assert.equal((await call('key-ana', 'GET', '/api/merge-jobs/nema')).status, 404);
    assert.equal((await call('key-ana', 'GET', '/api/proposal/nema')).status, 404);

    // Their own work is untouched, and no key opens nothing.
    for (const id of [anas, below]) {
      assert.equal((await call('key-ana', 'GET', `/api/session/${id}`)).status, 200);
      assert.equal((await call('key-ana', 'GET', `/api/session/${id}/events`)).status, 200);
    }
    assert.equal((await call('key-ana', 'POST', '/api/me/tags', { session: anas, tags: ['moje'] })).status, 200);
    assert.equal((await call('key-ana', 'POST', `/api/session/${anas}/send`, { text: `vidi ${owners}` })).status, 200, 'an id inside a message is text');
    assert.equal((await call('key-owner', 'GET', `/api/session/${anas}`)).status, 200);
    assert.equal((await call(null, 'GET', `/api/session/${owners}`)).status, 401);
  } finally {
    await daemon.close();
    await rm(stateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('whose a session is: opened by them, first written by them, or below one of theirs; anything unknown is not', async () => {
  const at = (id: string, more: Partial<OwnershipFacts>): OwnershipFacts => ({ id, workDir: '', ...more });
  const all = new Map([
    at('mine', { openedBy: 'Ana', localOwner: false }),
    at('old', { firstBy: 'Ana' }),
    at('hers-in-owners', { firstBy: 'Ana', localOwner: true }),
    at('child', { parent: 'mine' }),
    at('owner-child', { parent: 'mine', localOwner: true }),
    at('boris-child', { parent: 'mine', openedBy: 'Boris' }),
    at('unknown', {}),
    at('loop', { parent: 'loop' }),
    at('orphan', { parent: 'gone' }),
    at('imported', { imported: true, firstBy: 'Ana' }),
  ].map((f) => [f.id, f] as const));
  const got = [];
  for (const f of all.values()) if (await isSessionOf('Ana', f, (id) => all.get(id))) got.push(f.id);
  assert.deepEqual(got, ['mine', 'old', 'child']);
});
