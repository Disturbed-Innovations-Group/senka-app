/**
 * The CLI step path never blocks the daemon's main loop.
 *
 * Measured 2026-09-30 on the owner's machine: one fs.stat took 13 s under
 * load. Every codex/claude/agy step used to create its scratch folder, write
 * the system prompt, the tool list and -- for codex -- every attached image
 * (megabytes, decoded from base64) with *Sync calls, read the recorded calls
 * back the same way, kill a timed-out tree with spawnSync taskkill, and clean
 * agy's history with rmSync/readdirSync. Each of those held the HTTP loop for
 * as long as the disk took. Source guards, the idiom of login-check.test.ts:
 * a synchronous call that creeps back in fails here, by name.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AvailabilityService } from './availability-service.ts';
import { cliProvider } from './cli-provider.ts';
import { KNOWN_PROVIDERS } from './providers.ts';

const source = (file: string): Promise<string> => readFile(new URL(file, import.meta.url), 'utf8');

test('cli-provider.ts makes no synchronous filesystem or process call', async () => {
  const src = await source('./cli-provider.ts');
  const found = [...src.matchAll(/\b(\w+Sync)\s*\(/g)].map((m) => m[1]);
  assert.deepEqual(found, [], `synchronous calls on the step path: ${found.join(', ')}`);
});

test('the agy history cleanup after every step is asynchronous', async () => {
  const src = await source('./agy.ts');
  const start = src.indexOf('export async function cleanupAgyStep(');
  assert.ok(start >= 0, 'cleanupAgyStep is async');
  const body = src.slice(start, src.indexOf('\n}\n', start));
  assert.doesNotMatch(body, /\b\w+Sync\s*\(/, 'no *Sync call inside cleanupAgyStep');
});

test('a step awaits the agy cleanup, so its problems are still reported', async () => {
  const src = await source('./cli-provider.ts');
  assert.match(src, /const leftover = await cleanupAgyStep\(/);
});

test('a codex step writes each attached image to disk, byte for byte, before the CLI runs', async () => {
  // The only path that decodes base64 and writes megabytes: the live proof
  // needs Codex quota, so the written file is checked by a stand-in CLI.
  const dir = await mkdtemp(join(tmpdir(), 'senka-step-image-'));
  const fake = join(dir, 'fake.mjs');
  await writeFile(fake, `
import { readFileSync, statSync } from 'node:fs';
if (process.argv.includes('login')) { console.log('Logged in using ChatGPT'); }
else {
  const arg = process.argv.find((a) => a.startsWith('--image='));
  const file = arg === undefined ? '' : arg.slice('--image='.length);
  const text = file === '' ? 'no image arg' : 'image ' + statSync(file).size + ' ' + readFileSync(file).subarray(0, 4).toString('hex');
  process.stdin.resume();
  process.stdin.on('end', () => console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify({ text, tool_calls: [] }) } })));
}
`);
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = fake;
  const service = new AvailabilityService();
  try {
    await service.refresh('codex');
    const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'gpt')!;
    // A ceiling, not part of the proof: a step that answers returns at once.
    // Measured 2026-10-10 with six copies of this file at once: 16.7 s.
    const provider = cliProvider(cfg, 'codex', cfg.model, undefined, 60_000, service);
    // A real PNG signature plus 2 MB of payload.
    const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(2_000_000, 7)]);
    const turn = await provider.send([{ role: 'user', content: 'what is this?', images: [{ mime: 'image/png', base64: bytes.toString('base64') }] }], [], 'test');
    assert.equal(turn.text, `image ${bytes.length} 89504e47`);
  } finally {
    await service.close();
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS']; else process.env['SENKA_FAKE_CLI_JS'] = saved;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('a timed-out step kills its CLI BEFORE it rejects, and leaves no scratch folder behind', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'senka-step-timeout-'));
  const fake = join(dir, 'fake.mjs');
  const pidFile = join(dir, 'pid');
  const seenFile = join(dir, 'seen');
  // The step gets a temp folder of its own. Measured 2026-10-05: in the full
  // suite (--test-concurrency=6) the shared temp folder also held other files'
  // `senka-codex-renew-*` and `senka-codex-*` folders, created mid-test, and
  // this test counted them as its own leak -- it failed in 2 of 3 runs on a
  // busy machine and passed 5/5 alone. os.tmpdir() reads these on every call.
  const privateTmp = join(dir, 'tmp');
  await mkdir(privateTmp);
  const savedTmp = { TEMP: process.env['TEMP'], TMP: process.env['TMP'], TMPDIR: process.env['TMPDIR'] };
  // Answers the sign-in check; as a STEP it records its pid and what the temp
  // folder held while it ran, then never ends.
  await writeFile(fake, `
import { readdirSync, writeFileSync } from 'node:fs';
if (process.argv.includes('login')) { console.log('Logged in using ChatGPT'); }
else {
  writeFileSync(${JSON.stringify(seenFile)}, JSON.stringify(readdirSync(${JSON.stringify(privateTmp)})));
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  setInterval(() => {}, 1000);
}
`);
  const saved = process.env['SENKA_FAKE_CLI_JS'];
  process.env['SENKA_FAKE_CLI_JS'] = fake;
  for (const name of Object.keys(savedTmp)) process.env[name] = privateTmp;
  const service = new AvailabilityService();
  try {
    assert.equal(tmpdir(), privateTmp, 'the step sees the private temp folder');
    assert.equal((await service.refresh('codex')).state, 'ready');
    const cfg = KNOWN_PROVIDERS.find((p) => p.id === 'gpt')!;
    // The step's limit must outlast the CLI's own start, or the kill lands
    // before the stand-in has written its pid and there is nothing to check.
    // Measured 2026-10-10 with six copies of this file at once: node took
    // longer than 1.5 s to reach its first line, every run failed on a missing
    // pid file. So a run where the CLI never started proves nothing and is
    // repeated with a longer limit; a run where it did is checked in full.
    let pidText: string | undefined;
    for (const limit of [1_500, 5_000, 15_000, 45_000]) {
      const provider = cliProvider(cfg, 'codex', cfg.model, undefined, limit, service);
      await assert.rejects(provider.send([{ role: 'user', content: 'hi' }], [], 'test'), new RegExp(`timed out after ${limit} ms`));
      // Empty counts as not started: writeFileSync creates the file before it
      // writes, and a CLI killed in between leaves it empty (measured: `pid 0`,
      // which process.kill(0, 0) reads as THIS process group -- alive).
      pidText = await readFile(pidFile, 'utf8').then((t) => (/^\d+$/.test(t) ? t : undefined), () => undefined);
      if (pidText !== undefined) break;
      console.error(`the stand-in CLI had not started within ${limit} ms; again with a longer limit`);
    }
    assert.ok(pidText !== undefined, 'the stand-in CLI started within the longest limit');
    const pid = Number(pidText);
    let alive = true;
    try { process.kill(pid, 0); } catch { alive = false; }
    assert.equal(alive, false, `the CLI (${pid}) is dead by the time the step rejects`);
    // Without this the check below would pass for a step that never made one.
    const seen: string[] = JSON.parse(await readFile(seenFile, 'utf8'));
    assert.ok(seen.some((n) => n.startsWith('senka-codex-')), `the step made its scratch folder here (saw: ${seen.join(', ')})`);
    const left = (await readdir(privateTmp)).filter((n) => n.startsWith('senka-codex-'));
    assert.deepEqual(left, [], 'its scratch folder is gone');
  } finally {
    await service.close();
    for (const [name, value] of Object.entries(savedTmp)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    if (saved === undefined) delete process.env['SENKA_FAKE_CLI_JS']; else process.env['SENKA_FAKE_CLI_JS'] = saved;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
