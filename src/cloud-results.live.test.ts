/**
 * A finished cloud job becomes a session on the owner's desktop, against a
 * REAL Supabase (local stack): the real job_inbox paging and row shapes.
 *
 *   cd cloud && supabase start
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621
 *   SENKA_CLOUD_TEST_KEY=<anon key printed by supabase start>
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { CloudResults, type ResultSessions } from './cloud-results.ts';
import { JobBoard } from './job-board.ts';
import type { Record_ } from './state.ts';

const URL_ = process.env['SENKA_CLOUD_TEST_URL'] ?? '';
const KEY = process.env['SENKA_CLOUD_TEST_KEY'] ?? '';
const skipLive = URL_ !== '' && KEY !== '' ? false : 'set SENKA_CLOUD_TEST_URL and SENKA_CLOUD_TEST_KEY (a local `supabase start` in cloud/)';

class MemoryBox implements SecretBox {
  readonly map = new Map<string, string>();
  async load(): Promise<void> {}
  get(n: string): string | null {
    return this.map.get(n) ?? null;
  }
  async set(n: string, v: string): Promise<void> {
    this.map.set(n, v);
  }
  async delete(n: string): Promise<boolean> {
    return this.map.delete(n);
  }
  reason(): string | null {
    return null;
  }
}

const roots: string[] = [];
const clouds: Cloud[] = [];
after(async () => {
  for (const c of clouds) c.stop();
  for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function account(tag: string): Promise<Cloud> {
  const root = await mkdtemp(join(tmpdir(), 'senka-results-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  clouds.push(c);
  await c.load();
  await c.setConfig(URL_, KEY);
  await c.signUp(`${tag}-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  return c;
}

it('live cloud reachable (cloud results)', { skip: skipLive }, () => {});

describe('finished cloud jobs become desktop sessions, against a real Supabase', { skip: skipLive }, () => {
  it('one session per finished job, none for history, none twice after a restart', async () => {
    const owner = await account('owner');
    const ownerBoard = new JobBoard(owner);
    const workerCloud = await account('worker');
    const workerBoard = new JobBoard(workerCloud);
    const workerId = await workerBoard.enrol(await ownerBoard.createEnrolment('fly-results'));

    // History: finished before the desktop ever looked.
    const old = await ownerBoard.enqueue('ask', { question: 'old question' }, { prefers: 'cloud' });
    const c1 = await workerBoard.claim(workerId, ['ask']);
    assert.equal(c1?.jobId, old);
    await workerBoard.finish(c1!.attemptId, true, { comparison: { text: 'old' }, answers: [] });

    const dir = await mkdtemp(join(tmpdir(), 'senka-results-state-'));
    roots.push(dir);
    const made: { title: string; recs: Record_[] }[] = [];
    const sessions: ResultSessions = {
      create: async (title) => {
        made.push({ title, recs: [] });
        return String(made.length - 1);
      },
      append: async (id, rec) => void made[Number(id)]!.recs.push(rec),
      remove: async () => true,
    };
    const results = (): CloudResults => new CloudResults({ board: ownerBoard, sessions, workDir: dir, stateFile: join(dir, 'state.json'), log: () => {} });

    // A clock edge: the job above must be strictly before "now".
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(await results().scan(), 0, 'history is not imported on the first start');

    const fresh = await ownerBoard.enqueue('ask', { question: 'Is the migration safe?' }, { prefers: 'cloud' });
    const c2 = await workerBoard.claim(workerId, ['ask']);
    assert.equal(c2?.jobId, fresh);
    await workerBoard.finish(c2!.attemptId, true, { comparison: { text: 'AGREED -- not safe' }, answers: [{ provider: 'kimi', ok: true, text: 'No.' }] });

    assert.equal(await results().scan(), 1);
    assert.equal(await results().scan(), 0, 'a restart does not import it again');
    assert.equal(made.length, 1);
    assert.match(made[0]!.title, /^☁ Is the migration safe\?/);
    assert.match((made[0]!.recs[1] as { text: string }).text, /AGREED -- not safe/);
  });
});
