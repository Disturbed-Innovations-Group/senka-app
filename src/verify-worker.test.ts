/**
 * The verify worker's mirror heals itself (cloud/verify/worker.mjs): one empty
 * ref file made git refuse every bundle, and the owner's second PC did no check
 * from 2026-11-30 to 2026-12-14.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitBin } from './git-bin.ts';

const worker = join(import.meta.dirname, '..', 'cloud', 'verify', 'worker.mjs');

// The public copy ships without the owner's server side.
test('a broken ref in the mirror is dropped and the good ones stay', { skip: !existsSync(worker) && 'no cloud/verify in this copy' }, async () => {
  const data = await mkdtemp(join(tmpdir(), 'senka-verify-'));
  const mirror = join(data, 'repos', 'demo.git');
  const git = (...args: string[]): string => {
    const r = spawnSync(gitBin(), ['--git-dir', mirror, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8', input: '' });
    assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const port = await new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => done(p)); });
  });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(join(data, 'repos'), { recursive: true });
    assert.equal(spawnSync(gitBin(), ['init', '--bare', '--quiet', mirror]).status, 0);
    const good = git('commit-tree', git('hash-object', '-t', 'tree', '-w', '--stdin'), '-m', 'good');
    git('update-ref', `refs/seen/${good}`, good);
    const empty = 'a'.repeat(40);
    const gone = 'b'.repeat(40);
    await writeFile(join(mirror, 'refs', 'seen', empty), '');
    await writeFile(join(mirror, 'refs', 'seen', gone), `${gone}\n`);
    let said = '';
    // A user that does not exist: on Linux too it runs everything as this one.
    child = spawn(process.execPath, [worker], { env: { ...process.env, PORT: String(port), VERIFY_DATA: data, VERIFY_RUN_AS: 'senka-no-such-user' }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout?.on('data', (d) => (said += d));
    child.stderr?.on('data', (d) => (said += d));
    let tips: string[] | null = null;
    for (let i = 0; i < 300 && tips === null; i++) {
      try {
        tips = ((await (await fetch(`http://127.0.0.1:${port}/haves?repo=demo`)).json()) as { tips: string[] }).tips;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    assert.deepEqual(tips, [good], said);
    assert.equal(existsSync(join(mirror, 'refs', 'seen', empty)), false);
    assert.equal(existsSync(join(mirror, 'refs', 'seen', gone)), false);
    assert.equal(git('rev-list', '--all', '--count'), '1', 'git reads the whole mirror again');
  } finally {
    if (child !== undefined && child.exitCode === null) {
      const ended = new Promise((r) => child?.once('exit', r));
      child.kill();
      await ended;
    }
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
