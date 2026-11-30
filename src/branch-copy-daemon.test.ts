// "Try another idea from here": a copy of the conversation up to one message, in its own worktree (docs/PLAN-grananje-razgovora.md, phase 1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';
import { recordsUpTo, type Record_ } from './state.ts';

const run = promisify(execFile);
const post = (url: string, body: unknown): Promise<Response> =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
type Rec = Record<string, unknown>;

test('recordsUpTo keeps the turns before the message, after rewinds, and none of the session facts', () => {
  const recs = [
    { t: 'session', at: 's', id: 'x', title: 'T', workDir: '.', scope: [] },
    { t: 'user', at: 'u1', text: 'one' },
    { t: 'outcome', at: 'o1', provider: 'p', status: 'done', report: 'r1' },
    { t: 'rename', at: 'n1', title: 'New' },
    { t: 'user', at: 'u2', text: 'two' },
    { t: 'outcome', at: 'o2', provider: 'p', status: 'done', report: 'r2' },
    { t: 'user', at: 'u3', text: 'three' },
  ] as unknown as Record_[];
  assert.deepEqual(recordsUpTo(recs, 'u3')?.map((r) => r.at), ['u1', 'o1', 'u2', 'o2']);
  assert.deepEqual(recordsUpTo(recs, 'u2')?.map((r) => r.at), ['u1', 'o1']);
  assert.equal(recordsUpTo(recs, 'nope'), null);
  const rewound = [...recs, { t: 'rewind', at: 'w1', toAt: 'u2' }] as unknown as Record_[];
  assert.equal(recordsUpTo(rewound, 'u3'), null, 'a message a rewind removed cannot be copied from');
});

test('the rewind menu offers the copy on every message, and the copy says where it starts', async () => {
  const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8');
  assert.match(app, /tr\('↳ Try another idea from here', '↳ Isprobaj drugu ideju odavde'\)/);
  assert.match(app, /host\.api\(`\/api\/session\/\$\{id\}\/copy`/);
  assert.match(app, /r\.t === 'copied'/);
  assert.match(app, /Nesačuvane \(nekomitovane\) izmene originala nisu prenete u kopiju/);
});

test('a copy holds the conversation before the message, starts in its own worktree, and the original is untouched', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-copy-state-'));
  const repo = await mkdtemp(join(tmpdir(), 'senka-copy-repo-'));
  await run('git', ['-C', repo, 'init', '-q', '-b', 'main']);
  await writeFile(join(repo, 'a.txt'), 'v1\n');
  await run('git', ['-C', repo, 'add', '.']);
  await run('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'one']);
  await writeFile(join(repo, 'loose.txt'), 'not committed\n');
  let n = 0;
  const provider: Provider = { id: 'alpha', capabilities: ['shell', 'write'], async send() { n++; return { text: `answer ${n}`, toolCalls: [], stop: 'end' }; } };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  let copyDir = '';
  try {
    const { id } = (await (await post(`${base}/api/session`, { title: 'Original', workDir: repo, scope: [] })).json()) as { id: string };
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'first idea' })).status, 200);
    assert.equal((await post(`${base}/api/session/${id}/send`, { text: 'second idea' })).status, 200);
    const log = join(stateRoot, 'sessions', `${id}.jsonl`);
    const before = await readFile(log, 'utf8');
    const recs = ((await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] }).records;
    const second = recs.filter((r) => r['t'] === 'user')[1]!['at'] as string;

    assert.equal((await post(`${base}/api/session/${id}/copy`, { toAt: 'no-such' })).status, 400);
    const res = await post(`${base}/api/session/${id}/copy`, { toAt: second });
    assert.equal(res.status, 200);
    const made = (await res.json()) as Rec;
    assert.equal(made['text'], 'second idea', 'the message goes back into the box, not sent');
    assert.equal(made['uncommittedLeft'], 1, 'the uncommitted file of the original is said as not carried');
    copyDir = made['workDir'] as string;
    assert.notEqual(copyDir, repo);
    assert.ok(existsSync(join(copyDir, 'a.txt')), 'its own worktree, from the committed code');
    assert.ok(!existsSync(join(copyDir, 'loose.txt')), 'uncommitted work is not carried');

    const copy = ((await (await fetch(`${base}/api/session/${made['id']}`)).json()) as { records: Rec[]; parent?: string }).records;
    assert.equal(copy.find((r) => r['t'] === 'session')?.['planOnly'], true);
    assert.equal(copy.findLast((r) => r['t'] === 'mode')?.['planOnly'], false);
    assert.deepEqual(copy.filter((r) => r['t'] === 'user').map((r) => r['text']), ['first idea']);
    assert.ok(!copy.some((r) => r['t'] === 'outcome' && r['report'] === 'answer 2'), 'nothing from the message on');
    const copied = copy.find((r) => r['t'] === 'copied')!;
    assert.equal(copied['fromSession'], id);
    assert.equal(copied['fromAt'], second);
    assert.match(String(copied['startSha']), /^[0-9a-f]{7,}$/);

    await writeFile(join(copyDir, 'a.txt'), 'changed in the copy\n');
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'v1\n', 'the original folder is untouched');
    assert.equal(await readFile(log, 'utf8'), before, 'the original log is byte for byte the same');

    const config = join(repo, '.git', 'config');
    const originalConfig = await readFile(config);
    const sessions = await readdir(join(stateRoot, 'sessions'));
    try {
      await writeFile(config, '[broken\n');
      const failed = await post(`${base}/api/session/${id}/copy`, { toAt: second });
      assert.equal(failed.status, 500);
      assert.match(String(((await failed.json()) as Rec)['error']), /no copy was made/);
      assert.deepEqual(await readdir(join(stateRoot, 'sessions')), sessions);
    } finally {
      await writeFile(config, originalConfig);
    }
  } finally {
    await close();
    if (copyDir !== '') await run('git', ['-C', repo, 'worktree', 'remove', '--force', copyDir]).catch(() => undefined);
    await rm(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }
});
