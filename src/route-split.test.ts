/**
 * The route modules split out of daemon.ts on 2026-10-02 (push, schedules,
 * media, Playbooks), reached through a real daemon over HTTP.
 *
 * Each module's own logic moved unchanged; what can break in a move is the
 * WIRING -- a route the daemon no longer calls, a dependency handed in wrong,
 * a fall-through that now answers instead of passing on. One request per
 * module, plus the one fall-through case, proves the wiring.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch as fetch } from './test-fixtures/owner-http.ts';
import type { Provider } from './providers.ts';

const idle: Provider = {
  id: 'a',
  capabilities: ['shell', 'write'],
  async send() {
    return { text: 'nothing', toolCalls: [], stop: 'end' };
  },
};

async function boot() {
  const root = await mkdtemp(join(tmpdir(), 'senka-split-'));
  const daemon = new Daemon({ port: 0, stateRoot: root, providers: [idle], system: 's', token: OWNER_TEST_TOKEN });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, close };
}

const call = async (url: string, method: string, body?: unknown) => {
  const r = await fetch(url, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
  return { status: r.status, json };
};

test('split routes: each module answers through the daemon, and a fall-through still falls through', async () => {
  const { base: b, close } = await boot();
  try {
    // Push subscriptions are protected even over loopback.
    const push = await globalThis.fetch(`${b}/api/push/subscribe`, { method: 'POST', body: '{}' });
    assert.equal(push.status, 401);
    assert.match(await push.text(), /needs a token/);

    // schedule-routes.ts: the list answers; loopback is the owner, so a bad
    // body reaches validation (400) rather than the owner check (403).
    const list = await call(`${b}/api/schedules`, 'GET');
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.json['schedules']));
    assert.equal((await call(`${b}/api/schedules`, 'POST', {})).status, 400);
    assert.equal((await call(`${b}/api/schedules/`, 'DELETE')).status, 404);

    // media-routes.ts: an image for no session, and speech with nothing to say.
    assert.equal((await call(`${b}/api/image?session=nope`, 'POST')).status, 400);
    const speak = await call(`${b}/api/speak`, 'POST', {});
    assert.equal(speak.status, 400);
    assert.match(String(speak.json['error']), /text or sessionId/);

    // playbook-routes.ts: create, change, and read back.
    const made = await call(`${b}/api/playbooks`, 'POST', { name: 'Split check', brief: 'b' });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    const id = String((made.json['playbook'] as { id: string }).id);
    const changed = await call(`${b}/api/playbooks/${id}`, 'PUT', { name: 'Renamed' });
    assert.equal(changed.status, 200);
    assert.equal((changed.json['playbook'] as { name: string }).name, 'Renamed');
    const all = await call(`${b}/api/playbooks`, 'GET');
    assert.deepEqual((all.json['playbooks'] as { name: string }[]).map((p) => p.name), ['Renamed']);

    // With the owner's token the credential handlers answer wrong methods,
    // an unknown tool and an unknown provider.
    assert.equal((await call(`${b}/api/accounts`, 'POST', {})).status, 405);
    assert.equal((await call(`${b}/api/accounts/nope/sign-in`, 'GET')).status, 405);
    assert.equal((await call(`${b}/api/accounts/nope/sign-in`, 'POST', {})).status, 404);
    assert.equal((await call(`${b}/api/keys`, 'POST', {})).status, 405);
    assert.equal((await call(`${b}/api/providers/nope/models`, 'GET')).status, 404);
    assert.equal((await call(`${b}/api/providers`, 'DELETE')).status, 405);

    // merge-routes.ts: an unknown job and an unknown session, through each route.
    assert.equal((await call(`${b}/api/merge-jobs/nope`, 'GET')).status, 404);
    assert.equal((await call(`${b}/api/merge-jobs/nope/retry`, 'POST')).status, 404);
    assert.equal((await call(`${b}/api/merge-jobs/nope/dismiss`, 'POST')).status, 404);
    assert.equal((await call(`${b}/api/session/nope/merge`, 'POST')).status, 404);
    assert.equal((await call(`${b}/api/session/nope/ship-it`, 'POST', { branches: [] })).status, 404);
    assert.equal((await call(`${b}/api/session/nope/ship-it/waiting`, 'GET')).status, 404);

    // A method the Playbook route does not handle is NOT answered there: it
    // falls through to the later routes, as it did inline -- whatever they
    // say, it is not the Playbook route's 200.
    const fell = await call(`${b}/api/playbooks/${id}`, 'GET');
    assert.notEqual(fell.status, 200);
    // And the lock it took was given back: a write right after still works.
    assert.equal((await call(`${b}/api/playbooks/${id}`, 'DELETE')).status, 200);
  } finally {
    await close();
  }
});
