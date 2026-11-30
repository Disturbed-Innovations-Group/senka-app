/**
 * self-update.ts against a scripted git, plus the two daemon routes.
 *
 * The git here is a table of answers keyed by the command, so each test states
 * exactly the repository it pretends to be. A command the table does not know
 * fails loudly (code 128), so a check that starts asking something new cannot
 * pass by accident.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkForUpdate, readVersion, type Git } from './self-update.ts';
import { Daemon } from './daemon.ts';
import type { Provider } from './providers.ts';

type Answers = Record<string, { code: number; text: string }>;

function scripted(answers: Answers, seen: string[] = []): Git {
  return async (args) => {
    // `-c key=value` is how a call is configured, not what it asks.
    const key = args.filter((a, i) => a !== '-c' && args[i - 1] !== '-c').join(' ');
    seen.push(key);
    return answers[key] ?? { code: 128, text: `unscripted: git ${key}` };
  };
}

const ON_MAIN: Answers = {
  'symbolic-ref --quiet --short HEAD': { code: 0, text: 'main' },
  'rev-parse --abbrev-ref main@{upstream}': { code: 0, text: 'origin/main' },
  'status --porcelain --untracked-files=no': { code: 0, text: '' },
  'fetch --quiet origin main': { code: 0, text: '' },
  'log -1 --format=%H %h %cI HEAD': { code: 0, text: 'aaaaaaaaaaaa1111 aaaaaaa 2026-10-01T10:00:00+02:00' },
  'log -1 --format=%H %h %cI origin/main': { code: 0, text: 'bbbbbbbbbbbb2222 bbbbbbb 2026-10-07T18:48:00+02:00' },
};

test('reads the version as short id, full id and date', async () => {
  const v = await readVersion('/x', scripted(ON_MAIN));
  assert.deepEqual(v, { full: 'aaaaaaaaaaaa1111', sha: 'aaaaaaa', date: '2026-10-01T10:00:00+02:00' });
});

test('behind GitHub with nothing of its own: an update is offered, with the newest commit', async () => {
  const s = await checkForUpdate('/x', scripted({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t3' } }));
  assert.equal(s.state, 'available');
  assert.ok(s.state === 'available');
  assert.equal(s.behind, 3);
  assert.equal(s.latest.sha, 'bbbbbbb');
});

test('level with GitHub: current, and nothing offered', async () => {
  const s = await checkForUpdate('/x', scripted({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t0' } }));
  assert.equal(s.state, 'current');
});

test('the fetch never prompts for a password', async () => {
  const calls: string[][] = [];
  const git: Git = async (args, cwd, signal) => {
    calls.push([...args]);
    return scripted({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t0' } })(args, cwd, signal);
  };
  await checkForUpdate('/x', git);
  const fetch = calls.find((c) => c.includes('fetch'));
  assert.ok(fetch, 'it fetched');
  assert.ok(fetch.join(' ').includes('credential.interactive=never'), 'a background check must never open a sign-in window');
});

test('detached (the owner\'s live folder): not offered, and says why', async () => {
  const seen: string[] = [];
  const s = await checkForUpdate('/x', scripted({ 'symbolic-ref --quiet --short HEAD': { code: 1, text: '' } }, seen));
  assert.equal(s.state, 'not-applicable');
  assert.ok(s.state === 'not-applicable' && /not on a branch/.test(s.reason));
  assert.ok(!seen.some((c) => c.startsWith('fetch')), 'no fetch for a copy that will never be updated');
});

test('a branch that does not track origin: not offered', async () => {
  const s = await checkForUpdate('/x', scripted({ ...ON_MAIN, 'rev-parse --abbrev-ref main@{upstream}': { code: 128, text: 'fatal: no upstream' } }));
  assert.ok(s.state === 'not-applicable' && /does not track/.test(s.reason));
});

test('files changed by hand: not offered, with the count', async () => {
  const s = await checkForUpdate('/x', scripted({ ...ON_MAIN, 'status --porcelain --untracked-files=no': { code: 0, text: ' M src/a.ts\n M src/b.ts' } }));
  assert.ok(s.state === 'not-applicable' && /2 file\(s\)/.test(s.reason));
});

test('lockfiles rewritten by npm install do not count as hand edits', async () => {
  // Measured 2026-10-07: every install left app/package-lock.json modified, and
  // counting it would have meant no colleague was ever offered an update.
  const s = await checkForUpdate('/x', scripted({
    ...ON_MAIN,
    'status --porcelain --untracked-files=no': { code: 0, text: ' M app/package-lock.json\n M package-lock.json' },
    'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t2' },
  }));
  assert.equal(s.state, 'available');
  const mixed = await checkForUpdate('/x', scripted({ ...ON_MAIN, 'status --porcelain --untracked-files=no': { code: 0, text: ' M app/package-lock.json\n M src/a.ts' } }));
  assert.ok(mixed.state === 'not-applicable' && /1 file\(s\)/.test(mixed.reason), 'a real edit next to a lockfile is still a real edit');
});

test('commits of its own: not offered (that would be a merge)', async () => {
  const s = await checkForUpdate('/x', scripted({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '2\t5' } }));
  assert.ok(s.state === 'not-applicable' && /2 commit/.test(s.reason));
});

test('GitHub unreachable: an error with git\'s own words, not "current"', async () => {
  const s = await checkForUpdate('/x', scripted({ ...ON_MAIN, 'fetch --quiet origin main': { code: 128, text: 'fatal: unable to access github.com: Could not resolve host' } }));
  assert.equal(s.state, 'error');
  assert.ok(s.state === 'error' && /Could not resolve host/.test(s.error));
});

// --- the daemon routes ---------------------------------------------------------

const provider: Provider = {
  id: 'stub',
  label: 'STUB',
  capabilities: ['shell'],
  async send() {
    return { text: 'ok', toolCalls: [], stop: 'end' as const };
  },
};

async function boot(answers: Answers, apply?: (dir: string) => Promise<{ ok: boolean; detail: string }>) {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-update-'));
  const applied: string[] = [];
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [provider],
    system: 'test',
    updates: {
      git: scripted(answers),
      apply: apply ?? (async (dir) => {
        applied.push(dir);
        return { ok: true, detail: 'fake install started' };
      }),
    },
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  // The first check runs after listen; wait until it has answered. A deadline, not 50 x 20 ms:
  // on a machine full of other checks the first answer took longer than 1 s (2026-11-30).
  for (const until = Date.now() + 15_000; Date.now() < until; ) {
    const v = (await fetch(`${base}/api/version`).then((r) => r.json())) as { update: { state: string } };
    if (v.update.state !== 'unchecked') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  return { base, close, applied };
}

test('/api/version and /api/status carry the running version and the update state', async (t) => {
  const { base, close } = await boot({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t4' } });
  t.after(close);
  const v = (await fetch(`${base}/api/version`).then((r) => r.json())) as { running: { sha: string }; update: { state: string; behind: number }; dir: string };
  assert.equal(v.running.sha, 'aaaaaaa');
  assert.equal(v.update.state, 'available');
  assert.equal(v.update.behind, 4);
  assert.equal(typeof v.dir, 'string', 'install.ps1 needs the folder to know it is restarting the right Senka');
  const s = (await fetch(`${base}/api/status`).then((r) => r.json())) as { version: { running: { sha: string }; checks: boolean } };
  assert.equal(s.version.running.sha, 'aaaaaaa');
  assert.equal(s.version.checks, true);
});

test('header button end to end: /api/status poll -> renderUpdate shows it -> click POSTs /api/update -> install starts', async (t) => {
  const { base, close, applied } = await boot({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t2' } });
  t.after(close);
  const { readFile } = await import('node:fs/promises');
  const src = await readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');
  // The button's code, lifted from app.js as the page runs it: renderUpdate plus the click handler.
  const code = src.slice(src.indexOf('  function renderUpdate(v) {'), src.indexOf("  const where = $('[data-where]');"));
  const btn = { hidden: true, textContent: '', title: '', disabled: false, dataset: {} as Record<string, string>, onclick: null as null | (() => Promise<unknown>) };
  const host = {
    async api(path: string, init?: RequestInit) {
      const r = await fetch(`${base}${path}`, init);
      const body = (await r.json()) as { error?: string };
      if (!r.ok) throw new Error(body.error ?? String(r.status));
      return body;
    },
  };
  const render = new Function('updateBtn', 'host', 'location', `${code}\nreturn renderUpdate;`)(btn, host, { reload() {} }) as (v: unknown) => void;
  const s = (await host.api('/api/status')) as { version: unknown };
  render(s.version);
  assert.equal(btn.hidden, false, 'the poll shows the button');
  assert.match(btn.textContent, /New Senka version/);
  await btn.onclick!();
  assert.equal(applied.length, 1, 'the click started the install');
  assert.match(btn.textContent, /Updating/);
  render(((await host.api('/api/status')) as { version: unknown }).version);
  assert.equal(btn.disabled, true, 'while updating, the next poll keeps it pressed');
});

test('POST /api/update starts the install once, and a second click is refused', async (t) => {
  const { base, close, applied } = await boot({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t1' } });
  t.after(close);
  const first = await fetch(`${base}/api/update`, { method: 'POST' });
  assert.equal(first.status, 202);
  assert.match(((await first.json()) as { message: string }).message, /bbbbbbb/);
  assert.equal(applied.length, 1);
  const second = await fetch(`${base}/api/update`, { method: 'POST' });
  assert.equal(second.status, 409);
  assert.match(((await second.json()) as { error: string }).error, /already running/);
  assert.equal(applied.length, 1, 'two clicks start one install');
});

test('POST /api/update when already current is refused with the reason, and installs nothing', async (t) => {
  const { base, close, applied } = await boot({ ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t0' } });
  t.after(close);
  const r = await fetch(`${base}/api/update`, { method: 'POST' });
  assert.equal(r.status, 409);
  assert.match(((await r.json()) as { error: string }).error, /already the newest/);
  assert.equal(applied.length, 0);
});

test('an install that cannot start is a 500 with the reason, and the button works again', async (t) => {
  const { base, close } = await boot(
    { ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t1' } },
    async () => ({ ok: false, detail: 'could not start install.ps1: ENOENT' }),
  );
  t.after(close);
  const r = await fetch(`${base}/api/update`, { method: 'POST' });
  assert.equal(r.status, 500);
  assert.match(((await r.json()) as { error: string }).error, /ENOENT/);
  const v = (await fetch(`${base}/api/version`).then((x) => x.json())) as { updating: string | null };
  assert.equal(v.updating, null, 'a failed start must not leave the update marked as running');
});

test('an install that fails after starting clears "Updating" and says where to look', async (t) => {
  const { base, close } = await boot(
    { ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t1' } },
    async () => ({ ok: true, detail: 'started', exited: Promise.resolve(1), log: 'C:/x/state/update.log' }),
  );
  t.after(close);
  assert.equal((await fetch(`${base}/api/update`, { method: 'POST' })).status, 202);
  await new Promise((r) => setTimeout(r, 50));
  const v = (await fetch(`${base}/api/version`).then((x) => x.json())) as { updating: string | null; update: { state: string; error?: string } };
  assert.equal(v.updating, null, 'a failed install must not leave the panel saying "Updating" forever');
  assert.equal(v.update.state, 'error');
  assert.match(v.update.error ?? '', /ended with 1.*update\.log/);
});

test('an install that succeeds shows "installed" until the restart, not "current"', async (t) => {
  // The disk moves under the running daemon: HEAD reads the new commit after the install.
  const answers: Answers = { ...ON_MAIN, 'rev-list --left-right --count HEAD...origin/main': { code: 0, text: '0\t1' } };
  let finish!: (code: number) => void;
  const exited = new Promise<number>((r) => (finish = r));
  const { base, close } = await boot(answers, async () => ({ ok: true, detail: 'started', exited }));
  t.after(close);
  assert.equal((await fetch(`${base}/api/update`, { method: 'POST' })).status, 202);
  answers['log -1 --format=%H %h %cI HEAD'] = answers['log -1 --format=%H %h %cI origin/main']!;
  answers['rev-list --left-right --count HEAD...origin/main'] = { code: 0, text: '0\t0' };
  finish(0);
  await new Promise((r) => setTimeout(r, 50));
  const v = (await fetch(`${base}/api/version?check=1`).then((x) => x.json())) as { running: { sha: string }; updating: string | null; update: { state: string; installed?: { sha: string } } };
  assert.equal(v.updating, null);
  assert.equal(v.update.state, 'installed', 'even a fresh check must not call the OLD running code "current"');
  assert.equal(v.update.installed?.sha, 'bbbbbbb');
  assert.equal(v.running.sha, 'aaaaaaa', 'the running version is still the one loaded at start');
});

test('a daemon without update checks says so, and refuses an update', async (t) => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-update-off-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  t.after(close);
  const s = (await fetch(`http://127.0.0.1:${port}/api/status`).then((r) => r.json())) as { version: { checks: boolean; running: unknown } };
  assert.equal(s.version.checks, false);
  assert.equal(s.version.running, null);
  const r = await fetch(`http://127.0.0.1:${port}/api/update`, { method: 'POST' });
  assert.equal(r.status, 409);
});
