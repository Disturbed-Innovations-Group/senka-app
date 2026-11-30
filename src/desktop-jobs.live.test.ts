/**
 * Desktop first, against a REAL Supabase (local stack): the board's claim
 * rule with a desktop that advertises what it claims.
 *
 *   SENKA_CLOUD_TEST_URL=http://127.0.0.1:55621  SENKA_CLOUD_TEST_KEY=<anon key>
 */

import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { Cloud, type SecretBox } from './cloud.ts';
import { DESKTOP_KINDS } from './desktop-jobs.ts';
import { JobBoard } from './job-board.ts';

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
  const root = await mkdtemp(join(tmpdir(), 'senka-desktop-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  clouds.push(c);
  await c.load();
  await c.setConfig(URL_, KEY);
  await c.signUp(`${tag}-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  return c;
}

it('live cloud reachable (desktop jobs)', { skip: skipLive }, () => {});

describe('a present desktop gets first pick; the cloud is not starved', { skip: skipLive }, () => {
  it('desktop claiming the kind -> cloud waits and desktop takes it; a kind the desktop does not claim -> cloud at once', async () => {
    const owner = await account('owner');
    const ownerBoard = new JobBoard(owner);
    const desktopId = await ownerBoard.registerDesktop('pc');
    await ownerBoard.heartbeat(desktopId, { claims: DESKTOP_KINDS });

    const cloud = await account('worker');
    const cloudBoard = new JobBoard(cloud);
    const cloudId = await cloudBoard.enrol(await ownerBoard.createEnrolment('fly-first'));

    const anyAsk = await ownerBoard.enqueue('ask', { question: 'q' }, { prefers: 'any' });
    assert.equal(await cloudBoard.claim(cloudId, ['ask']), null, 'the cloud waits while the desktop is present and claims `ask`');
    const mine = await ownerBoard.claim(desktopId, DESKTOP_KINDS);
    assert.equal(mine?.jobId, anyAsk, 'the desktop takes it');
    await ownerBoard.finish(mine!.attemptId, true, { answered: 1 });

    // A kind the desktop does not advertise: no waiting.
    const other = await ownerBoard.enqueue('summary', { text: 't' }, { prefers: 'any' });
    const c = await cloudBoard.claim(cloudId, ['summary']);
    assert.equal(c?.jobId, other);
    await cloudBoard.finish(c!.attemptId, true, {});
  });
});
