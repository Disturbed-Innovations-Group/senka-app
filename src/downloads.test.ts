/**
 * One place for saved files (owner, 2026-11-16): a worker is told
 * <senka>/downloads/<day>/<session>/, a file it saves there lands there, and a
 * place the person names (here: the work folder) still wins.
 *
 * The daemon test CALLS the daemon and reads the disk; nothing inspects the
 * prompt text in the source.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Daemon } from './daemon.ts';
import { dlPath, downloadsDir, downloadsRoot, loadFileKey } from './downloads.ts';
import { localDay } from './journal.ts';
import { decide, type PolicyContext } from './policy.ts';
import type { Provider, Turn } from './providers.ts';

async function repo(): Promise<string> {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'senka-dl-')));
  const origin = join(parent, 'picked-repo');
  await mkdir(origin);
  const git = (...a: string[]): void => {
    execFileSync('git', ['-C', origin, ...a], { stdio: 'ignore' });
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(origin, 'README.md'), 'x\n', 'utf8');
  git('add', 'README.md');
  git('commit', '-q', '--no-verify', '-m', 'init');
  return origin;
}

test('a file saved by the worker lands in downloads/<day>/<session>/, and a named place still wins', async () => {
  const origin = await repo();
  const stateRoot = join(await realpath(await mkdtemp(join(tmpdir(), 'senka-dl-home-'))), 'state');
  await mkdir(stateRoot);
  let told: string | undefined;
  let step = 0;
  const provider: Provider = {
    id: 'a',
    capabilities: ['shell', 'write'],
    async send(_m, _t, system): Promise<Turn> {
      step++;
      if (step === 1) {
        told = /^Files saved for the person go in: (.+)$/m.exec(system)?.[1];
        return {
          text: '',
          stop: 'tools',
          toolCalls: [
            { id: 'w1', name: 'write', input: { path: join(told ?? 'missing', 'report.txt'), content: 'kept' } },
            { id: 'w2', name: 'write', input: { path: 'named.txt', content: 'here' } },
          ],
        };
      }
      return { text: '', stop: 'tools', toolCalls: [{ id: 'd', name: 'done', input: { report: 'x' } }] };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'BASE' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = async (u: string, b: unknown) =>
    (await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })).json() as Promise<Record<string, unknown>>;
  try {
    const { id } = (await post(`${base}/api/session`, { title: 'Kuća render', seedMessage: 'save the render', goal: 'Save it', doneWhen: 'Saved', workDir: origin, scope: [] })) as { id: string };
    await post(`${base}/api/session/${id}/send`, { text: 'save the render' });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as Record<string, unknown>;
      if ((snap['records'] as { t: string }[]).some((r) => r.t === 'outcome')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const want = join(dirname(stateRoot), 'downloads', localDay(new Date()), `kuca-render-${id.slice(0, 8)}`);
    assert.equal(told, want, 'the worker is told the dated session folder beside the state folder');
    assert.equal(await readFile(join(want, 'report.txt'), 'utf8'), 'kept', 'the saved file is there');
    // Served back with its name and extension intact (bug hunt finding 3): the
    // character class without a backslash once turned every letter into an underscore.
    const dl = await fetch(`http://127.0.0.1:${port}${dlPath('', downloadsRoot(stateRoot), join(want, 'report.txt'))}`);
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get('content-disposition'), 'attachment; filename="report.txt"', 'the download keeps its name and extension');
    // The session moved itself into its own worktree before writing: read where it works now.
    assert.equal(await readFile(join(dirname(origin), 'picked-repo-wt', `session-${id.slice(0, 8)}`, 'named.txt'), 'utf8'), 'here', 'a place the person names is not redirected');
  } finally {
    await close();
  }
});

test('one session is one folder a day, even after a rename; another day is a new folder', async () => {
  const root = join(await mkdtemp(join(tmpdir(), 'senka-dl-root-')), 'downloads');
  const day = new Date(2026, 10, 16, 23, 30);
  const first = await downloadsDir(root, { id: 'abcdef12-3456', title: 'Prvo ime' }, day);
  assert.equal(first, join(root, '2026-11-16', 'prvo-ime-abcdef12'));
  await mkdir(first, { recursive: true });
  assert.equal(await downloadsDir(root, { id: 'abcdef12-3456', title: 'Drugo ime' }, day), first, 'the folder made today is reused');
  assert.equal(await downloadsDir(root, { id: 'abcdef12-3456', title: 'Drugo ime' }, new Date(2026, 10, 17, 0, 5)), join(root, '2026-11-17', 'drugo-ime-abcdef12'));
  assert.equal(await downloadsDir(root, { id: 'abcdef12-3456' }, day), first);
  assert.equal(await downloadsDir(root, { id: '99999999-0000' }, day), join(root, '2026-11-16', '99999999'), 'no title: the id alone');
});

test('downloads sit beside the REAL state folder', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'senka-dl-real-')));
  assert.equal(downloadsRoot(join(home, 'state')), join(home, 'downloads'), 'a state folder not made yet');
});

test('policy: writes under downloads pass even with a scope; other folders are open since 2026-11-23', () => {
  // Paths of THIS machine: the remote suite runs on Linux, where C:\ is not absolute.
  const top = join(tmpdir(), 'senka-dl-policy');
  const dl = join(top, 'senka', 'downloads');
  const mine = join(dl, '2026-11-16', 'x-12345678');
  const ctx: PolicyContext = {
    workDir: join(top, 'work', 'repo'),
    scope: ['src/'],
    downloads: { root: dl, dir: async () => mine },
  };
  const write = (path: string) => ({ tool: 'write', input: { path, content: 'x' } });
  assert.deepEqual(decide(write(join(mine, 'a.png')), ctx), { kind: 'allow' });
  assert.equal(decide(write(join(top, 'senka', 'other', 'a.png')), ctx).kind, 'allow');
  assert.equal(decide(write('README.md'), ctx).kind, 'deny', 'the scope still holds in the work folder');
  const posix = mine.replace(/\\/g, '/');
  assert.deepEqual(decide({ tool: 'bash', input: { command: `mkdir -p ${posix} && cp a.png ${posix}/` } }, ctx), { kind: 'allow' });
});

test('saved files: signed address resolves, tampering and escapes do not, only this turn\'s files count', async () => {
  const { mkdtemp, mkdir, writeFile, rm, utimes } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join, basename } = await import('node:path');
  const { dlPath, dlResolve, filesSince } = await import('./downloads.ts');
  const { answerMedia, mediaKind } = await import('./media-links.ts');
  const root = await mkdtemp(join(tmpdir(), 'dl-'));
  try {
    const dir = join(root, '2026-11-23', 'pod-abc12345');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'old.png'), 'x');
    await new Promise((r) => setTimeout(r, 30));
    const since = Date.now();
    for (const n of ['pod.png', 'clip.mp4', 'kuca.glb']) await writeFile(join(dir, n), 'x');
    const got = await filesSince(dir, since);
    assert.deepEqual(got.map((f) => basename(f)).sort(), ['clip.mp4', 'kuca.glb', 'pod.png']);
    const files = got.map((f) => { const url = `http://h:1${dlPath('k', root, f)}`; return { url, kind: mediaKind(url) }; });
    const media = answerMedia([], { server: '', since: new Date(since).toISOString(), reportLinks: [], seen: new Set(), files });
    assert.deepEqual(media.map((m) => m.kind).sort(), ['image', 'model', 'video']);
    const u = new URL(files[0]!.url);
    const rel = decodeURIComponent(u.pathname.slice('/dl/'.length));
    assert.ok(dlResolve('k', root, rel, u.searchParams.get('s')!)?.startsWith(root));
    assert.equal(dlResolve('other', root, rel, u.searchParams.get('s')!), null, 'wrong key');
    assert.equal(dlResolve('k', root, '../x.png', u.searchParams.get('s')!), null, 'escape');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a file from outside is shown once copied into the session folder; a report naming an outside path is caught', async () => {
  const { mkdtemp, mkdir, writeFile, copyFile, rm, utimes } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { filesSince, strayPath } = await import('./downloads.ts');
  const root = await mkdtemp(join(tmpdir(), 'dl2-'));
  try {
    const dir = join(root, 'dl', 'pod-abc12345');
    const outside = join(root, 'blender', 'render.png');
    await mkdir(dir, { recursive: true });
    await mkdir(join(root, 'blender'), { recursive: true });
    await writeFile(outside, 'x');
    await utimes(outside, new Date('2026-01-01'), new Date('2026-01-01'));
    const since = Date.now() - 1000;
    assert.deepEqual(await filesSince(dir, since), [], 'nothing before the copy');
    assert.notEqual(strayPath(`Slika je ${outside}`, dir), null, 'outside path is caught');
    assert.notEqual(strayPath('Slika je C:/Blender/scene/render.png.', dir), null);
    await copyFile(outside, join(dir, 'render.png'));
    assert.equal((await filesSince(dir, since)).length, 1, 'the copy shows');
    assert.equal(strayPath(`Slika je ${join(dir, 'render.png')}`, dir), null, 'a path inside the folder passes');
    assert.equal(strayPath('Vidi https://cdn.example/a/render.png i tekst.', dir), null, 'an address is not a path');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('every day\'s folder of a session is found, and a file rendered again is a new address', async () => {
  const { sessionDirs, dlPath, dlResolve } = await import('./downloads.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-dl-days-'));
  const days = ['2026-11-29/kuca-abc12345', '2026-12-02/kuca-nova-abc12345', '2026-12-02/druga-99999999', 'x/kuca-abc12345'].map((d) => join(root, ...d.split('/')));
  for (const d of days) await mkdir(d, { recursive: true });
  assert.deepEqual(await sessionDirs(root, 'abc12345-ffff'), days.slice(0, 2));
  const f = join(days[0] as string, 'a.png');
  assert.notEqual(dlPath('k', root, f, 1), dlPath('k', root, f, 2));
  assert.equal(dlResolve('k', root, '2026-11-29/kuca-abc12345/a.png', new URL(`http://h${dlPath('k', root, f, 2)}`).searchParams.get('s') ?? ''), f);
});

test('a saved file is served in parts, so a video can be wound, and `download=1` saves it instead of opening it', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'senka-dl-range-'));
  const stateRoot = join(parent, 'state');
  const { port, close } = await new Daemon({ port: 0, stateRoot, providers: [], system: 't' }).start();
  t.after(async () => {
    await close();
    await rm(parent, { recursive: true, force: true, maxRetries: 5 });
  });
  const root = downloadsRoot(stateRoot);
  const file = join(root, '2026-12-26', 'x-abc12345', 'clip.mp4');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '0123456789');
  const url = `http://127.0.0.1:${port}${dlPath('', root, file)}`;
  const get = async (range?: string, extra = '') => {
    const r = await fetch(url + extra, range === undefined ? {} : { headers: { range } });
    return { status: r.status, body: await r.text(), at: r.headers.get('content-range'), size: r.headers.get('content-length'), how: r.headers.get('content-disposition'), parts: r.headers.get('accept-ranges') };
  };
  const whole = await get();
  assert.deepEqual([whole.status, whole.body, whole.parts, whole.at], [200, '0123456789', 'bytes', null]);
  assert.match(whole.how ?? '', /^inline;/);
  assert.match((await get(undefined, '&download=1')).how ?? '', /^attachment; filename="clip\.mp4"$/);
  const mid = await get('bytes=4-6');
  assert.deepEqual([mid.status, mid.body, mid.at, mid.size], [206, '456', 'bytes 4-6/10', '3']);
  assert.deepEqual([(await get('bytes=7-')).body, (await get('bytes=-2')).body, (await get('bytes=8-99')).body], ['789', '89', '89']);
  const past = await get('bytes=10-');
  assert.deepEqual([past.status, past.at], [416, 'bytes */10']);
  assert.equal((await get('bytes=0-1,3-4')).status, 200, 'several parts at once: the whole file');
  // TODO -822: the cases of the copy left in senka-wt/dl-range that were missing here.
  assert.deepEqual([(await get('bytes=4-2')).status, (await get('bytes=4-2')).body], [200, '0123456789'], 'a part that ends before it starts is no part: the whole file');
  assert.equal((await fetch(url, { headers: { range: 'bytes=3-5' } })).headers.get('content-type'), 'video/mp4', 'a part keeps the type of the file');
  const forged = url.replace(/([?&]s=)[^&]+/, '$1bad');
  assert.notEqual(forged, url, 'the address carries a signature');
  assert.equal((await fetch(forged, { headers: { range: 'bytes=0-' } })).status, 404, 'the signature still decides, for a part too');
});

test('a file copied in from elsewhere is new here, though a Windows copy keeps the old times', async (t) => {
  const { filesSince } = await import('./downloads.ts');
  const root = await mkdtemp(join(tmpdir(), 'senka-dl-copy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const old = join(root, 'render.png');
  const dir = join(root, 'dl', 'pod-abc12345');
  await mkdir(dir, { recursive: true });
  await writeFile(old, 'x');
  await new Promise((r) => setTimeout(r, 120));
  const since = Date.now();
  await copyFile(old, join(dir, 'render.png'));
  assert.equal((await filesSince(dir, since)).length, 1);
});

test('file addresses are signed with a key of this installation alone, and those made before it still open', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'senka-dl-key-'));
  const stateRoot = join(parent, 'state');
  const { port, close } = await new Daemon({ port: 0, stateRoot, providers: [], system: 't', token: 'the-access-token' }).start();
  t.after(async () => {
    await close();
    await rm(parent, { recursive: true, force: true, maxRetries: 5 });
  });
  const root = downloadsRoot(stateRoot);
  const file = join(root, '2026-12-29', 'x-abc12345', 'a.txt');
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, 'saved');
  const status = async (key: string): Promise<number> => (await fetch(`http://127.0.0.1:${port}${dlPath(key, root, file)}`)).status;
  const own = await loadFileKey(stateRoot);
  assert.equal(await loadFileKey(stateRoot), own, 'made once, then kept');
  const other = await loadFileKey(join(parent, 'another-installation'));
  assert.notEqual(own, other);
  assert.deepEqual([await status(own), await status('the-access-token'), await status(other), await status('')], [200, 200, 404, 404]);
});
