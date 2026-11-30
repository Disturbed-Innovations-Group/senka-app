/**
 * Renaming a session.
 *
 * A session is named from its first message, which is written before anyone
 * knows what the session turned out to be about. With ten of them in the rail
 * the name is the only thing distinguishing one from another, so it has to be
 * changeable -- and the change has to OUTLIVE the tab that made it, or it is
 * only a label on one screen.
 *
 * The log is append-only, so a rename is a record rather than an edit. That
 * makes the interesting failure a quiet one: the record lands in the file, the
 * request answers 200, and `load` keeps returning the name from the head
 * record because nothing taught it to look for the newer one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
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

async function boot(): Promise<{
  base: string;
  stateRoot: string;
  close: () => Promise<void>;
}> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-rename-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, stateRoot, close };
}

/**
 * The title a RESTARTED daemon would show.
 *
 * Read through a fresh Store every time, never through the one that wrote it:
 * an in-memory title that was never persisted satisfies an assertion against
 * the object that set it and proves nothing about the next launch.
 *
 * `load` answers null for a session it cannot read. Asserting here rather than
 * reaching through with `?.` keeps that from becoming `undefined === undefined`
 * further down, which passes.
 */
async function titleOnDisk(stateRoot: string, id: string): Promise<string> {
  const snap = await new Store(stateRoot).load(id);
  assert.notEqual(snap, null, `session ${id} could not be read back`);
  return snap!.title;
}

const rename = (base: string, id: string, title: string) =>
  fetch(`${base}/api/session/${id}/rename`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  });

test('a renamed session keeps its new name after the daemon restarts', async () => {
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('help me with the thing', process.cwd(), []);

    const res = await rename(base, id, 'Topaz refund');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, title: 'Topaz refund' });

    assert.equal(await titleOnDisk(stateRoot, id), 'Topaz refund');
  } finally {
    await close();
  }
});

test('the original first message is still in the log after a rename', async () => {
  // A rename must not be implemented by rewriting the head record. The first
  // message is the only record of what was actually asked, and losing it to a
  // cosmetic change would be an unrecoverable edit made for a reversible one.
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('help me with the thing', process.cwd(), []);
    await rename(base, id, 'Topaz refund');

    const raw = await readFile(join(stateRoot, 'sessions', `${id}.jsonl`), 'utf8');
    assert.ok(raw.includes('help me with the thing'), 'the first message survived');
    assert.ok(raw.includes('Topaz refund'), 'the new name is in the log');
  } finally {
    await close();
  }
});

test('the LAST rename wins, not the first', async () => {
  // Scanning forward finds the earliest rename and stops, which reads as "the
  // rename did not take" from the second one onwards -- and only from the
  // second one, so it survives any test that renames once.
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('first', process.cwd(), []);

    await rename(base, id, 'second');
    await rename(base, id, 'third');

    assert.equal(await titleOnDisk(stateRoot, id), 'third');
  } finally {
    await close();
  }
});

test('an empty name is refused, and the old one is left alone', async () => {
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('ask about credits', process.cwd(), []);

    for (const bad of ['', '   ', '\t']) {
      const res = await rename(base, id, bad);
      assert.equal(res.status, 400, `"${bad}" was refused`);
    }

    assert.equal(await titleOnDisk(stateRoot, id), 'ask about credits');
  } finally {
    await close();
  }
});

test('a name with a line break is refused', async () => {
  // The rail draws one row per session. A newline in the name is how a list
  // silently loses its alignment, and in a JSONL log it is how one record
  // becomes two -- the second of which parses as nothing.
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('ask about credits', process.cwd(), []);

    const res = await rename(base, id, 'line one\nline two');
    assert.equal(res.status, 400);
    assert.equal(await titleOnDisk(stateRoot, id), 'ask about credits');
  } finally {
    await close();
  }
});

test('an over-long name is refused rather than silently cut', async () => {
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('ask about credits', process.cwd(), []);

    const res = await rename(base, id, 'x'.repeat(81));
    assert.equal(res.status, 400);

    // 80 exactly is the boundary and must pass: an off-by-one here rejects a
    // name the interface says is allowed.
    assert.equal((await rename(base, id, 'y'.repeat(80))).status, 200);
    assert.equal(await titleOnDisk(stateRoot, id), 'y'.repeat(80));
  } finally {
    await close();
  }
});

test('renaming a session that does not exist answers 404, and writes nothing', async () => {
  const { base, stateRoot, close } = await boot();
  try {
    const res = await rename(base, 'no-such-session', 'whatever');
    assert.equal(res.status, 404);

    // A 404 that still appended would leave a session file behind for an id
    // that was never created, which later reads as a corrupt session rather
    // than as a rejected request.
    await assert.rejects(() => readFile(join(stateRoot, 'sessions', 'no-such-session.jsonl'), 'utf8'));
  } finally {
    await close();
  }
});

test('a rename is broadcast, so another open tab sees it', async () => {
  // Without this, a shared daemon keeps showing the old name in every browser
  // except the one that made the change -- and the person who renamed it is
  // the only one who cannot see that it worked for anyone else.
  const { base, stateRoot, close } = await boot();
  try {
    const store = new Store(stateRoot);
    const id = await store.create('first', process.cwd(), []);

    // Server-sent events, and the stream is opened BEFORE the rename: a
    // subscriber that attaches afterwards would see nothing and read as a
    // missing broadcast, which is the same shape as the bug being tested for.
    const stop = new AbortController();
    const stream = await fetch(`${base}/api/session/${id}/events`, { signal: stop.signal });
    assert.equal(stream.status, 200);

    const seen: Array<Record<string, unknown>> = [];
    const reader = stream.body!.getReader();
    const pump = (async () => {
      const dec = new TextDecoder();
      let buf = '';
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          buf += dec.decode(value, { stream: true });
          for (const line of buf.split('\n')) {
            if (!line.startsWith('data: ')) continue;
            try {
              seen.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
            } catch {
              /* a partial frame will be complete on the next read */
            }
          }
          buf = buf.slice(buf.lastIndexOf('\n') + 1);
        }
      } catch {
        /* aborting the stream is how this test ends */
      }
    })();

    await rename(base, id, 'Anon RLS hole');

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !seen.some((m) => m['type'] === 'renamed')) {
      await new Promise((r) => setTimeout(r, 25));
    }
    stop.abort();
    await pump;

    const msg = seen.find((m) => m['type'] === 'renamed');
    assert.notEqual(msg, undefined, `no renamed event arrived; saw ${JSON.stringify(seen)}`);
    assert.equal(msg?.['title'], 'Anon RLS hole');
  } finally {
    await close();
  }
});
