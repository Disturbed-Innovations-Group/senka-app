/**
 * Visual work is not done until the person can see it (visual-proof.ts),
 * through the real loop: each omission is sent back, complete work passes,
 * work nobody can see is asked for nothing.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentLoop, type LoopOutcome } from './agent-loop.ts';
import { PageStore, pageTools } from './pages.ts';
import { runBrowserTool } from './browser.ts';
import { VisualWork, visualVerdict } from './visual-proof.ts';
import type { RequestedTool, Turn } from './providers.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
type Call = Omit<RequestedTool, 'id'>;

async function setup() {
  const top = await realpath(await mkdtemp(join(tmpdir(), 'senka-visual-')));
  const workDir = join(top, 'work');
  const dl = join(top, 'downloads');
  const dir = join(dl, '2026-12-02', 'kuca-abcd1234');
  await mkdir(workDir);
  await mkdir(dir, { recursive: true });
  return { top, workDir, dl, dir, shot: join(dir, 'soba.png'), scene: join(dir, 'kuca.blend'), store: new PageStore(join(top, 'pages')) };
}

type Setup = Awaited<ReturnType<typeof setup>>;

/** One run whose worker makes these calls, one per step; `before` runs ahead of the step it names. */
async function run(s: Setup, calls: readonly Call[], before: Readonly<Record<number, () => Promise<unknown>>> = {}, stepBudget?: { limit: number; used: number }): Promise<{ out: LoopOutcome; backs: string[] }> {
  let step = 0;
  const out = await runAgentLoop({
    ...(stepBudget !== undefined ? { stepBudget } : {}),
    system: 't',
    task: 'x',
    ctx: { workDir: s.workDir, scope: [], downloads: { root: s.dl, dir: async () => s.dir, dirs: async () => [s.dir] } },
    provider: {
      id: 'fake',
      capabilities: ['shell', 'write'],
      async send(): Promise<Turn> {
        await before[step]?.();
        const c = calls[Math.min(step, calls.length - 1)] as Call;
        return { text: '', stop: 'tools', toolCalls: [{ id: `c${step++}`, ...c }] };
      },
    },
    pages: pageTools(s.store, { actor: 'owner', session: 's' }, () => 'http://h:1', { image: async (f) => (f.startsWith(s.dir) ? `/dl/${encodeURIComponent(f)}` : null) }),
  });
  const backs = out.messages.flatMap((m) => (m.role === 'tool' && typeof m.content === 'string' && m.content.startsWith('NOT DONE. This is visual') ? [m.content] : []));
  return { out, backs };
}

const view = (f: string): Call => ({ name: 'view_media', input: { path: f } });
const page = (f: string): Call => ({ name: 'publish_page', input: { title: 'Soba', id: 'soba', gallery: { items: [{ title: 'Soba', now: [f], changed: ['zid'] }] } } });
const done = (extra: object = {}): Call => ({ name: 'done', input: { report: 'gotovo', ...extra } });
const shows = (f: string): Call => done({ visual: [{ what: 'zid', image: f }] });

test('work nobody can see is asked for nothing', async () => {
  const s = await setup();
  const { out, backs } = await run(s, [{ name: 'write', input: { path: 'a.ts', content: 'export const a = 1;\n' } }, done()]);
  assert.equal(out.status, 'done');
  assert.deepEqual(backs, []);
  assert.equal(out.openSteps, undefined);
});

test('a render nobody was shown is sent back twice with the list, then ends as not finished', async () => {
  const s = await setup();
  const { out, backs } = await run(s, [done()], { 0: () => writeFile(s.shot, PNG) });
  assert.equal(backs.length, 2);
  assert.match(backs[0] ?? '', /`visual` names nothing/);
  assert.ok((out.openSteps?.length ?? 0) > 0, 'never a plain done');
  assert.match(out.report, /Not finished/);
});

// Session 2394711c (2026-12-16): a finished, merged menu change sent back for pictures on its LAST step
// ended "reached its 60 steps limit; the work is larger than estimated" -- the worker's answer was lost.
test('done on the last steps is not sent back for pictures: it lands with the visual line open', async () => {
  const s = await setup();
  const css: Call = { name: 'write', input: { path: 'web/style.css', content: 'a{}\n' } };
  const { out, backs } = await run(s, [css, done(), done()], {}, { limit: 3, used: 0 });
  assert.deepEqual(backs, []);
  assert.doesNotMatch(out.report, /larger than estimated/);
  assert.match(out.report, /^gotovo/);
  assert.match(out.report, /Not finished/);
  assert.ok((out.openSteps?.length ?? 0) > 0, 'never a plain done');
});

test('each omission is named: not opened, not on a page', async () => {
  const s = await setup();
  const make = { 0: () => writeFile(s.shot, PNG) };
  const noView = await run(s, [page(s.shot), shows(s.shot)], make);
  assert.match(noView.backs[0] ?? '', /not opened with view_media/);
  assert.doesNotMatch(noView.backs[0] ?? '', /not on a page/);
  const t = await setup();
  const noPage = await run(t, [view(t.shot), shows(t.shot)], { 0: () => writeFile(t.shot, PNG) });
  assert.match(noPage.backs[0] ?? '', /not on a page/);
  assert.doesNotMatch(noPage.backs[0] ?? '', /not opened/);
});

test('a picture older than the scene it shows is refused; a new render of it passes', async () => {
  const s = await setup();
  await writeFile(s.shot, PNG);
  const old = new Date(Date.now() - 60_000);
  await utimes(s.shot, old, old);
  const { out, backs } = await run(s, [view(s.shot), page(s.shot), shows(s.shot), view(s.shot), page(s.shot), shows(s.shot)], {
    0: () => writeFile(s.scene, 'scene'),
    3: () => writeFile(s.shot, PNG),
  });
  assert.equal(backs.length, 1);
  assert.match(backs[0] ?? '', /OLDER than the last save/);
  assert.equal(out.openSteps, undefined);
  assert.equal(out.visual?.visual, true);
});

test('a page published before the last render does not show it', async () => {
  const s = await setup();
  const { backs } = await run(s, [page(s.shot), view(s.shot), shows(s.shot)], {
    0: () => writeFile(s.shot, PNG),
    1: async () => {
      const later = new Date(Date.now() + 10_000);
      await utimes(s.shot, later, later);
    },
  });
  assert.match(backs[0] ?? '', /not on a page published after it was made/);
});

test('a changed screen needs its picture, and a reason is enough when nothing visible changed', async () => {
  const s = await setup();
  const css: Call = { name: 'write', input: { path: 'web/style.css', content: 'a{}\n' } };
  assert.equal((await run(s, [css, done()])).backs.length, 2);
  const said = await run(await setup(), [css, done({ noVisualChange: 'only a comment' })]);
  assert.deepEqual(said.backs, []);
  assert.equal(said.out.visual?.noChange, 'only a comment');
});

test('what counts as visual: running a 3D program and making pictures, not looking or tests', async () => {
  const s = await setup();
  const visual = async (name: string, input: object): Promise<boolean> => {
    const w = new VisualWork();
    w.saw(name, input, s.workDir);
    return (await visualVerdict(w, {}, [s.dir], Date.now())).visual;
  };
  assert.equal(await visual('bash', { command: '"/c/Blender/blender.exe" -b kuca.blend -P render.py' }), true);
  assert.equal(await visual('bg_start', { command: 'blender.exe --background x.blend' }), true);
  assert.equal(await visual('mcp__blender__execute_code', {}), true);
  assert.equal(await visual('mcp__senka__mcp__stvorio__generate_video', {}), true);
  assert.equal(await visual('mcp__stvorio__run_in_copilot', { renders: true }), true);
  assert.equal(await visual('mcp__stvorio__run_in_copilot', { renders: false }), false);
  assert.equal(await visual('mcp__blender__get_scene_info', {}), false);
  assert.equal(await visual('bash', { command: 'npm test' }), false);
  assert.equal(await visual('edit', { path: 'web/app.test.js' }), false);
  assert.equal(await visual('edit', { path: 'web/app.js' }), true);
});

test('an address stands for a picture only when the app returned it', async () => {
  const s = await setup();
  const url = 'https://cdn.example/a.png?x=1';
  const w = new VisualWork();
  w.published(JSON.stringify({ images: [url] }));
  w.saw('mcp__stvorio__generate_image', {}, s.workDir, 'queued');
  const input = { visual: [{ what: 'slika', image: url }] };
  assert.match((await visualVerdict(w, input, [s.dir], Date.now())).missing.join(), /not an address the app returned/);
  w.saw('mcp__stvorio__check_job', {}, s.workDir, JSON.stringify({ url }));
  assert.deepEqual((await visualVerdict(w, input, [s.dir], Date.now())).missing, []);
});

test('a gallery takes any number of pictures, only this session\'s, and shows old beside new', async () => {
  const s = await setup();
  const tools = pageTools(s.store, { actor: 'o' }, () => null, { image: async (f) => (f.startsWith(s.dir) ? `/dl/${encodeURIComponent(f)}?s=1` : null), serbian: true });
  const items = Array.from({ length: 30 }, (_, i) => ({ title: `Soba <${i}>`, now: [join(s.dir, `n${i}.png`)], before: [join(s.dir, `o${i}.png`)], open: ['ugao'] }));
  const r = await tools.run('publish_page', { title: 'Kuća', id: 'kuca', gallery: { items } });
  assert.equal(r.ok, true, r.text);
  assert.equal((JSON.parse(r.text) as { images: string[] }).images.length, 30);
  const html = (await s.store.html('kuca'))?.html ?? '';
  assert.equal(html.match(/<img src="\/dl\//g)?.length, 90, 'overview + new + old');
  assert.ok(html.includes('Soba &lt;0&gt;') && html.includes('Nije urađeno'));
  const kept = (await s.store.meta('kuca'))?.gallery;
  assert.equal(kept?.items.length, 30, 'the page keeps its gallery, so the session page can draw it');
  assert.match(kept?.items[0]?.now[0] ?? '', /^\/dl\//, 'with the served addresses, not the paths on the disk');
  const again = await tools.run('publish_page', { title: 'Kuća', id: 'kuca', gallery: { items } });
  assert.equal((JSON.parse(again.text) as { version: number }).version, 2, 'the same link, a new version');
  assert.match((await tools.run('publish_page', { title: 'x', gallery: { items: [{ title: 'a', now: ['/etc/passwd'] }] } })).text, /not a picture or video saved/);
  assert.match((await tools.run('publish_page', { title: 'x', online: true, gallery: { items } })).text, /cannot be published online/);
});

test('browser_screenshot keeps its picture in downloads, never over an earlier one', async () => {
  const s = await setup();
  const handle = { tools: [], call: async () => ({ ok: true as const, content: 'shot', images: [{ mime: 'image/png', base64: PNG.toString('base64') }] }) };
  const ctx = { workDir: s.workDir, scope: [], downloads: { root: s.dl, dir: async () => s.dir } };
  const r = await runBrowserTool(handle, 'browser_screenshot', { save: '../../ekran.png' }, ctx);
  assert.ok(r.ok && String(r.content).includes(`Saved: ${join(s.dir, 'ekran.png')}`));
  const w = new VisualWork();
  w.saw('browser_screenshot', {}, s.workDir, r.ok ? String(r.content) : '');
  assert.equal(w.opened.size, 1);
  const second = await runBrowserTool(handle, 'browser_screenshot', { save: 'ekran.png' }, ctx);
  assert.ok(!second.ok && 'error' in second && /name is taken/.test(second.error));
});
