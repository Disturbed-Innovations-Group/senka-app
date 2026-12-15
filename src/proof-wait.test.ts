/** A limit counts work, not the time a check stood in line (proof-wait.ts). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { limitWork, newWaitFile, waitedMs } from './proof-wait.ts';
import { runProof } from './proof.ts';

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('seconds waited in line are added to the limit; what an earlier run waited is not', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-wait-'));
  try {
    const file = join(dir, 'w');
    assert.equal(waitedMs(file), 0, 'no file: nothing waited');
    await writeFile(file, '50', 'utf8');
    const t0 = Date.now();
    let trippedAt = 0;
    limitWork(300, file, () => (trippedAt = Date.now() - t0));
    await writeFile(file, '51', 'utf8'); // one more second in line
    await sleep(900);
    assert.equal(trippedAt, 0, 'the limit moved by the second it waited');
    // A reader that meets the writer halfway sees an empty file: what was read before still counts.
    await writeFile(file, '', 'utf8');
    await sleep(900);
    assert.ok(trippedAt >= 1_290, `tripped at ${trippedAt} ms`);

    let cancelled = true;
    limitWork(100, newWaitFile(), () => (cancelled = false))();
    await sleep(250);
    assert.ok(cancelled, 'a cancelled limit never trips');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a proof that only waited its turn is not ended as too slow', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-wait-proof-'));
  try {
    // Says it waited 600 s, then works for 62 s -- over the 60 s limit (room for npm to start on a loaded computer), inside it plus the wait.
    await writeFile(join(dir, 'p.cjs'), "require('node:fs').writeFileSync(process.env.PROOF_WAIT_FILE, '600');\nsetTimeout(() => {}, 62000);\n", 'utf8');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { proof: 'node p.cjs' } }), 'utf8');
    const r = await runProof({ workDir: dir, timeoutMs: 60_000 });
    assert.equal(r.kind, 'pass', JSON.stringify(r));
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
