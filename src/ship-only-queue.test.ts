/**
 * Ship it where the repository keeps its OWN queue (Stvorio), and the
 * session's branch carries other waiting work (owner, 2026-11-17): it switches
 * to Ship only this like the queue-less path does, and the copy goes to THAT
 * repository's queue -- never past it, never with the carried work.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mergeRoute, type MergeRouteDeps } from './merge-routes.ts';
import { sessionShipPlan } from './session-ship.ts';

test('sessionShipPlan: a queue repository whose branch drags other work switches to Ship only this', () => {
  const [item] = sessionShipPlan([{
    label: 'stvorio', repo: 0, ok: true, integration: 'development', production: 'main', via: 'queue',
    waiting: [
      { branch: 'wip/s', origin: 'current', carries: ['wip/other', 'fix/mq'] },
      { branch: 'wip/other', origin: 'other' },
    ],
  }]);
  assert.equal(item?.state, 'ready', JSON.stringify(item));
  if (item?.state !== 'ready') return;
  assert.deepEqual([item.branches, item.only, item.via], [['wip/s'], true, 'queue']);
  assert.match(item.note ?? '', /switched to Ship only this.*wip\/other, fix\/mq.*stays waiting/);
});

const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', env: gitEnv });
  assert.equal(r.status, 0, r.stderr);
}

async function route(asTicked: boolean): Promise<{ answer: Record<string, unknown>; submitted: string; asked: unknown[] }> {
  const repo = await mkdtemp(join(tmpdir(), 'senka-ship-only-queue-'));
  try {
    git(repo, 'init', '-q', '-b', 'development');
    await writeFile(join(repo, 'a.txt'), 'a', 'utf8');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-qm', 'a');
    const script = join(repo, 'jobq.ps1');
    // The queue itself is PowerShell, which the Linux proof does not have: the hand-off is recorded instead.
    let submitted = '';
    const row = { branch: 'wip/s', tip: 'a'.repeat(40), merge: 'b'.repeat(40), subject: '', at: '2026-11-17T10:00:00Z', carries: ['wip/other'], unverified: false };
    const asked: unknown[] = [];
    let answer: Record<string, unknown> = {};
    const d = {
      store: { load: async () => ({ id: 's1', workDir: repo, repos: [] }) },
      queueFor: async () => ({ repoDir: repo, scriptPath: script }),
      shipPlan: async () => ({ ok: true, integration: 'development', production: 'main', waiting: [row, { ...row, branch: 'wip/other', carries: [] }], aheadCount: 2, skippedMerges: 0 }),
      chooseShipBranches: (b: unknown, waiting: readonly { branch: string; carries: readonly string[] }[]) => {
        const names = b as string[];
        const dragged = waiting.filter((w) => names.includes(w.branch)).flatMap((w) => w.carries);
        return dragged.length > 0 ? { ok: false, error: 'would drag' } : { ok: true, branches: names };
      },
      shipOnlyRef: async (...args: unknown[]) => {
        asked.push(args);
        return { ok: true, asTicked, ref: asTicked ? { name: 'ship/wip-s-aaaaaaaa', at: row.tip } : { name: 'ship/only-wip-s-aaaaaaaa', at: 'c'.repeat(40) } };
      },
      submitShipIt: async (cfg: { scriptPath: string }, branches: readonly string[]) => {
        submitted += `${cfg.scriptPath}|${branches.join('|')}\n`;
        return { ok: true, jobId: '1234-ship-it', output: 'Primljeno: 1234-ship-it' };
      },
      body: async () => ({ branches: ['wip/s'], only: true }),
      json: (_res: unknown, _status: number, value: unknown) => {
        answer = value as Record<string, unknown>;
      },
    } as unknown as MergeRouteDeps;
    const handled = await mergeRoute('/api/session/s1/ship-it', { method: 'POST' } as IncomingMessage, {} as ServerResponse, d);
    assert.equal(handled, true);
    return { answer, submitted, asked };
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}

test('ship only this through a repository\'s own queue: the copy of its own commits is the one branch the queue gets', async () => {
  const { answer, submitted, asked } = await route(false);
  assert.equal(answer['ok'], true, JSON.stringify(answer));
  assert.deepEqual(answer['branches'], ['ship/only-wip-s-aaaaaaaa']);
  assert.equal(asked.length, 1, 'the same shipOnlyRef the queue-less path uses');
  assert.deepEqual((asked[0] as unknown[]).slice(0, 2).map((x) => (typeof x === 'string' ? 'root' : x)), ['root', ['wip/s']]);
  assert.match(submitted, /jobq\.ps1\|ship\/only-wip-s-aaaaaaaa\n$/, 'handed to the repository queue, the copy alone');
  assert.equal(answer['jobId'], '1234-ship-it');
  assert.doesNotMatch(submitted, /\|wip\/s\b|wip\/other/, 'neither the dragging branch nor the carried one is submitted');
});

test('ship only this through a queue refuses when the own commits do not apply alone -- nothing is submitted', async () => {
  const { answer, submitted } = await route(true);
  assert.equal(answer['ok'], false);
  assert.match(String(answer['error']), /do not apply on main without the other work.*nothing was shipped/);
  assert.equal(submitted, '');
});
