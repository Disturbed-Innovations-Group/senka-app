import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CopilotSessionList, appCopilotSessions } from './copilot-sessions.ts';

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  session_id: id, generator: 'image', title: `T ${id}`, archived: false, access: 'mine',
  owner: { user_id: 'u', name: 'Ana', mine: true }, shared_by: null,
  folder: { id: 'f1', title: 'Launch' }, event: { id: 'e1', title: 'Nike' }, updated_at: '2026-11-08T10:00:00Z', senka_session_id: null,
  ...extra,
});

test('appCopilotSessions: status and access from the app, linked to the local session first, malformed rows dropped', () => {
  const out = appCopilotSessions(
    [row('a', { live: true }), row('b', { archived: true, senka_session_id: 's-b', live: 'yes' }), row('c', { access: 'shared', shared_by: { name: 'Mia' } }), row('d', { access: 'team' }), { generator: 'image' }, 'x'],
    { a: 's-a', 'thread:c': 's-gone' },
    (id) => id !== 's-gone',
  );
  assert.deepEqual(out.map((s) => [s.threadId, s.status, s.access, s.sessionId]), [
    ['a', 'active', 'mine', 's-a'],
    ['b', 'history', 'mine', 's-b'],
    ['c', 'active', 'shared', null],
    ['d', 'active', 'team', null],
  ]);
  assert.deepEqual(out.map((s) => s.live), [true, false, false, false], 'live only when the app says true');
  assert.equal(out[2]!.sharedBy, 'Mia');
  assert.equal(out[0]!.event?.title, 'Nike');
  assert.deepEqual(appCopilotSessions({ not: 'a list' }, {}, () => true), []);
});

test('CopilotSessionList: a failed read keeps the last good list and says why; poke waits for the age', async () => {
  let t = 0;
  let fail = false;
  let reads = 0;
  const list = new CopilotSessionList(async () => {
    reads++;
    if (fail) throw new Error('bridge down');
    return appCopilotSessions([row('a')], {}, () => true);
  }, () => t);
  await list.refresh();
  assert.equal(list.current().sessions.length, 1);
  fail = true;
  await list.refresh();
  assert.equal(list.current().sessions.length, 1, 'the last good list stays');
  assert.equal(list.current().error, 'bridge down');
  t += 10_000;
  list.poke(30_000);
  assert.equal(reads, 2, 'too fresh: not read again');
  t += 30_000;
  list.poke(30_000);
  assert.equal(reads, 3);
});
