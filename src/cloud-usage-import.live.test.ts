/**
 * Cloud spend into the team report, against a REAL Supabase (local stack):
 * a cloud worker finishes a job whose result carries usage; the owner's
 * desktop imports it; the team report shows it ONCE -- also after a restart
 * (a fresh importer with an empty memory scanning the same job again).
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
import { CloudUsageImport } from './cloud-usage-import.ts';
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
  const root = await mkdtemp(join(tmpdir(), 'senka-usage-live-'));
  roots.push(root);
  const c = new Cloud({ stateRoot: root, secrets: new MemoryBox(), env: {} });
  clouds.push(c);
  await c.load();
  await c.setConfig(URL_, KEY);
  await c.signUp(`${tag}-${randomUUID().slice(0, 8)}@senka.test`, 'correct horse battery staple 9');
  return c;
}

it('live cloud reachable (cloud usage import)', { skip: skipLive }, () => {});

describe('cloud spend reaches the team report, against a real Supabase', { skip: skipLive }, () => {
  it('counted once, labelled ·cloud, Kimi at $0 and DeepSeek priced -- and still once after a restart', async () => {
    const owner = await account('owner');
    await owner.createTeam('Usage Test', 'Owner');
    const ownerBoard = new JobBoard(owner);
    await ownerBoard.registerDesktop('pc');

    // A cloud worker of this owner runs one job and reports usage in its result.
    const workerCloud = await account('worker');
    const workerBoard = new JobBoard(workerCloud);
    const workerId = await workerBoard.enrol(await ownerBoard.createEnrolment('fly-test'));
    const jobId = await ownerBoard.enqueue('ask', { question: 'q' }, { prefers: 'cloud' });
    const claimed = await workerBoard.claim(workerId, ['ask']);
    assert.equal(claimed?.jobId, jobId);
    assert.equal(
      await workerBoard.finish(claimed!.attemptId, true, {
        answered: 2,
        usage: [
          { provider: 'kimi', model: 'k3', inputTokens: 1200, outputTokens: 300 },
          { provider: 'deepseek', model: 'deepseek-v4-pro', inputTokens: 1000, outputTokens: 250 },
        ],
      }),
      true,
    );

    // The owner's desktop imports, sends, and imports AGAIN after a "restart".
    assert.equal(await new CloudUsageImport({ cloud: owner, board: ownerBoard, log: () => {} }).scan(), 2);
    await owner.flush();
    assert.equal(await new CloudUsageImport({ cloud: owner, board: ownerBoard, log: () => {} }).scan(), 2, 'a fresh importer re-sends (its memory is empty)...');
    await owner.flush();

    const rows = (await owner.rpc<{ provider: string | null; input_tokens: number; output_tokens: number; usd: number | null; turns: number }[]>('team_usage', {
      p_team: owner.currentTeam(),
      p_since: new Date(Date.now() - 86_400_000).toISOString(),
    })).filter((r) => r.provider !== null);
    const by = Object.fromEntries(rows.map((r) => [r.provider, r]));
    // ...and the server stores each call once.
    assert.equal(by['kimi·cloud']?.turns, 1);
    assert.equal(by['deepseek·cloud']?.turns, 1);
    assert.equal(Number(by['kimi·cloud']?.input_tokens), 1200);
    assert.equal(Number(by['kimi·cloud']?.usd), 0, 'Kimi is the prepaid coding key');
    assert.ok(Number(by['deepseek·cloud']?.usd) > 0, 'DeepSeek is billed per token');
  });

  it('an attempt whose lease ran out still gets its spend counted, from the late report', async () => {
    const owner = await account('owner-late');
    await owner.createTeam('Late Test', 'Owner');
    const ownerBoard = new JobBoard(owner);
    await ownerBoard.registerDesktop('pc');
    const workerCloud = await account('worker-late');
    const workerBoard = new JobBoard(workerCloud);
    const workerId = await workerBoard.enrol(await ownerBoard.createEnrolment('fly-late'));
    await ownerBoard.enqueue('ask', { question: 'q' }, { prefers: 'cloud' });
    const claimed = await workerBoard.claim(workerId, ['ask'], 30);
    assert.ok(claimed);

    // The lease runs out while the worker is "still talking to models".
    await new Promise((r) => setTimeout(r, 32_000));
    const stored = await workerBoard.finish(claimed.attemptId, false, {
      error: 'lease lost',
      usage: [{ provider: 'deepseek', model: 'deepseek-v4-pro', inputTokens: 700, outputTokens: 70, call: 'answer:deepseek' }],
    });
    assert.equal(stored, false, 'refused on the job -- the board marked it interrupted');

    assert.equal(await new CloudUsageImport({ cloud: owner, board: ownerBoard, log: () => {} }).scan(), 1);
    await owner.flush();
    const rows = (await owner.rpc<{ provider: string | null; input_tokens: number; turns: number }[]>('team_usage', {
      p_team: owner.currentTeam(),
      p_since: new Date(Date.now() - 86_400_000).toISOString(),
    })).filter((r) => r.provider !== null);
    assert.equal(rows.find((r) => r.provider === 'deepseek·cloud')?.turns, 1);
    assert.equal(Number(rows.find((r) => r.provider === 'deepseek·cloud')?.input_tokens), 700);
  });
});
