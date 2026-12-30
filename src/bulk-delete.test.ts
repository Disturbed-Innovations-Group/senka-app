/**
 * Deleting several sessions at once.
 *
 * The rail deletes one row at a time, behind an arm-then-confirm. With 46
 * sessions on this machine, clearing out a run of throwaway ones is 92 clicks,
 * so the list stops being cleared and stops being useful.
 *
 * The batch reuses the EXISTING per-session DELETE rather than adding a route:
 * that one already stops a running turn, drops held proposals, removes the log
 * and removes the session's images, and a second route doing four things
 * slightly differently is how the two drift. These tests hold the daemon half
 * of that promise -- several deletes in a row behave, a failure in the middle
 * does not strand the rest, and a session mid-turn is left alone.
 *
 * The panel half (tick boxes, the count, arm-then-confirm) is proven live in
 * the browser: this project carries no DOM library, and a source-parsing test
 * of app.js counts text it never executes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: '', toolCalls: [], stop: 'end' as const };
  },
};

async function boot(): Promise<{ base: string; stateRoot: string; close: () => Promise<void> }> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-bulk-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, stateRoot, close };
}

/** Session logs actually on disk, which is what a restarted daemon would read. */
async function logsOnDisk(stateRoot: string): Promise<string[]> {
  const files = await readdir(join(stateRoot, 'sessions')).catch(() => [] as string[]);
  return files.filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6)).sort();
}

const del = (base: string, id: string) => fetch(`${base}/api/session/${id}`, { method: 'DELETE' });

const listed = async (base: string): Promise<string[]> => {
  const r = await fetch(`${base}/api/status`);
  const body = (await r.json()) as { sessions: { id: string }[] };
  return body.sessions.map((s) => s.id).sort();
};

test('deleting several sessions in a row removes exactly those, and no others', async () => {
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const ids: string[] = [];
    for (const t of ['one', 'two', 'three', 'four', 'five']) {
      ids.push(await store.create(t, process.cwd(), []));
    }

    const doomed = ids.slice(0, 3);
    const kept = ids.slice(3).sort();

    for (const id of doomed) {
      assert.equal((await del(base, id)).status, 200, `${id} deleted`);
    }

    // Read back from DISK, not from the client's idea of what it just did.
    // The point of a batch is that several things changed at once and any one
    // of them could have failed quietly.
    assert.deepEqual(await logsOnDisk(stateRoot), kept);
    assert.deepEqual(await listed(base), kept, 'the rail agrees with the disk');
  } finally {
    await close();
  }
});

test('one failure in the middle does not strand the rest', async () => {
  // The panel keeps going past a refusal and reports which ids failed. If the
  // daemon answered a missing session with something the client treats as
  // fatal, the remaining sessions would silently survive a batch the person
  // watched confirm.
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const a = await store.create('a', process.cwd(), []);
    const b = await store.create('b', process.cwd(), []);

    assert.equal((await del(base, a)).status, 200);
    // The one in the middle is already gone -- the shape a second client, or a
    // second click, produces.
    //
    // Paired with the 200s either side, which is the control: a 404 on its own
    // is also what a route that no longer exists answers, and that reading
    // would make this assertion meaningless.
    assert.equal((await del(base, a)).status, 404, 'a missing session is 404, not 500');
    assert.equal((await del(base, b)).status, 200, 'the batch continues past it');

    assert.deepEqual(await logsOnDisk(stateRoot), []);
  } finally {
    await close();
  }
});

test('?ifIdle REFUSES a session mid-turn, and the log is still there', async () => {
  // The rail decides what is "running" from a status poll up to fifteen
  // seconds old. A session that starts a turn between the arm click and the
  // confirm click still looks idle to the client, and the plain DELETE stops
  // a turn by design -- so the batch would kill one the bar had just promised
  // to keep. Only the daemon knows, so the daemon is where it is enforced.
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ifidle-'));

  // A provider that does not answer until it is told to, which is how a turn
  // is held open for the length of the assertion.
  //
  // It also answers on its OWN after five seconds. A promise that only a
  // `finally` can resolve hangs the whole run when an assertion above it
  // throws -- measured: this test held the suite past its timeout on the
  // first attempt, which reads as a broken daemon rather than a broken test.
  let release = () => {};
  const held = new Promise<void>((r) => {
    release = r;
    setTimeout(r, 5000).unref?.();
  });
  const slow: Provider = {
    id: 'slow',
    capabilities: [],
    async send() {
      await held;
      return { text: 'done', toolCalls: [], stop: 'end' as const };
    },
  };

  const daemon = new Daemon({ port: 0, stateRoot, providers: [slow], system: 'test' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  try {
    const id = await new Store(stateRoot).create('busy one', process.cwd(), []);

    // NOT awaited. The send route awaits the whole turn before answering, so
    // awaiting it here means the turn is already over by the first assertion
    // and the session is never observed running -- measured: the control
    // below caught exactly that on the first attempt.
    const sending = fetch(`${base}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'take your time' }),
    });

    // Wait until the daemon actually reports it as running, rather than
    // assuming the send registered it -- otherwise a 200 below could mean
    // "idle, correctly deleted" and the test would pass for the wrong reason.
    const deadline = Date.now() + 5000;
    let running: string[] = [];
    while (Date.now() < deadline) {
      const s = (await (await fetch(`${base}/api/status`)).json()) as { running: string[] };
      running = s.running;
      if (running.includes(id)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(running.includes(id), 'the session never started a turn; the refusal proves nothing');

    const refused = await fetch(`${base}/api/session/${id}?ifIdle`, { method: 'DELETE' });
    assert.equal(refused.status, 409, 'a running session is refused, not stopped');
    assert.deepEqual(await logsOnDisk(stateRoot), [id], 'the transcript is still on disk');

    // The control: without the flag the same call deletes, which is what a
    // single-row ✕ does on purpose. If this also returned 409, the assertion
    // above would be about the route being broken rather than about ifIdle.
    assert.equal((await del(base, id)).status, 200, 'the plain DELETE still stops the turn');
    assert.deepEqual(await logsOnDisk(stateRoot), []);

    release();
    await sending.catch(() => {});
  } finally {
    // Released BEFORE close(), and given a moment to unwind: `close()` waits
    // on a turn in flight, so shutting down with the provider still parked
    // deadlocks the run rather than failing it.
    release();
    await new Promise((r) => setTimeout(r, 100));
    await close();
  }
});

test('?ifIdle deletes an IDLE session exactly like the plain route', async () => {
  // Otherwise the refusal above would be satisfied by a flag that refuses
  // everything, and the batch would silently delete nothing at all.
  const { base, stateRoot, close } = await boot();
  try {
    const id = await new Store(stateRoot).create('idle one', process.cwd(), []);
    const r = await fetch(`${base}/api/session/${id}?ifIdle`, { method: 'DELETE' });
    assert.equal(r.status, 200);
    assert.deepEqual(await logsOnDisk(stateRoot), []);
  } finally {
    await close();
  }
});

test('every deleted session leaves one line in the daemon log: which, what it was called, how long, and who asked', async (t) => {
  const { base, stateRoot, close } = await boot();
  const said: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void said.push(a.join(' ')));
  try {
    const store = new Store(stateRoot);
    const name = 'the first\none';
    const one = await store.create(name, process.cwd(), []);
    const two = await store.create('second', process.cwd(), []);
    assert.equal((await del(base, one)).status, 200);
    assert.equal((await fetch(`${base}/api/session/${two}?ifIdle`, { method: 'DELETE' })).status, 200);
    assert.equal((await del(base, 'does-not-exist')).status, 404);
    const lines = said.filter((l) => l.includes(': DELETED '));
    assert.equal(lines.length, 2, 'one line each, none for a session that was not there');
    assert.ok(lines[0]!.startsWith(`session ${one}: DELETED 20`), lines[0]);
    assert.ok(lines[0]!.includes(` by owner, single delete; title ${JSON.stringify(name)}, 1 record(s)`), lines[0]);
    assert.ok(lines[1]!.startsWith(`session ${two}: DELETED 20`) && lines[1]!.includes(' by owner, batch delete; title "second"'), lines[1]);
  } finally {
    await close();
  }
});

test('a deleted session takes its images with it, one at a time or in a batch', async () => {
  // Reusing the single-session route is what makes this true for a batch for
  // free. A separate batch route is the version that forgets.
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('with a picture', process.cwd(), []);

    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const up = await fetch(`${base}/api/image?session=${id}`, {
      method: 'POST',
      headers: { 'content-type': 'image/png' },
      body: png,
    });
    assert.equal(up.status, 200, `image upload failed: ${await up.text()}`);

    const before = await readdir(join(stateRoot, 'images')).catch(() => [] as string[]);
    assert.ok(before.includes(id), 'the image folder exists before the delete');

    assert.equal((await del(base, id)).status, 200);

    const after = await readdir(join(stateRoot, 'images')).catch(() => [] as string[]);
    assert.ok(!after.includes(id), 'the pictures went with the conversation');
  } finally {
    await close();
  }
});

test('the status route is what the panel re-reads after a batch', async () => {
  // The panel prunes its selection against this list, so a session that
  // vanished from it must really be gone. If /api/status kept answering with a
  // deleted session, "Delete 3" would keep counting a row nothing can remove.
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const a = await store.create('a', process.cwd(), []);
    const b = await store.create('b', process.cwd(), []);

    assert.deepEqual(await listed(base), [a, b].sort());
    await del(base, a);
    assert.deepEqual(await listed(base), [b]);
  } finally {
    await close();
  }
});
