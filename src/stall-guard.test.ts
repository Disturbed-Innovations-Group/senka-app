/**
 * The stall check (stall-guard.ts), driven through the real loop with a
 * scripted provider -- the shapes a stuck worker actually takes, and the
 * shapes of a working one that must stay untouched.
 *
 * Each positive case is written so it FAILS without the guard: the calls vary
 * on every step, so the identical-call guard (REPEAT_LIMIT) never ends them,
 * and with no step ceiling the scripted run would reach its end as `done`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runAgentLoop, type LoopEvent } from './agent-loop.ts';
import type { Provider, Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';
import { findBash } from './shell.ts';
import { StallGuard, failureShape, readParts, readTargets, readRange, readQuery } from './stall-guard.ts';
import { readWindow, shownLines, shownMany, windowArg, execute, READ_WINDOW } from './tools.ts';

function scripted(turns: readonly Turn[]): Provider {
  let i = 0;
  return {
    id: 'fake',
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      const t = turns[i++];
      if (t === undefined) throw new Error('script exhausted');
      return t;
    },
  };
}

let n = 0;
const call = (name: string, input: Record<string, unknown>): Turn => ({
  text: '',
  toolCalls: [{ id: `c${n++}`, name, input }],
  stop: 'tools',
});
const done = call('done', { report: 'finished' });

const base = { system: 'test', task: 'do the thing' };
const noBash = findBash() === null;

async function folder(): Promise<PolicyContext> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-stall-'));
  return { workDir: dir, scope: [] };
}

function git(dir: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}

/** A repository with one tracked file, `app.ts`, committed. */
async function repo(): Promise<PolicyContext> {
  const ctx = await folder();
  git(ctx.workDir, 'init', '-q', '-b', 'main');
  git(ctx.workDir, 'config', 'user.email', 't@t');
  git(ctx.workDir, 'config', 'user.name', 't');
  git(ctx.workDir, 'config', 'commit.gpgsign', 'false');
  await writeFile(join(ctx.workDir, 'app.ts'), 'export const v = 0;\n', 'utf8');
  git(ctx.workDir, 'add', 'app.ts');
  git(ctx.workDir, 'commit', '-qm', 'init');
  return { ...ctx, commitGate: false };
}

const stallEvents = (events: readonly LoopEvent[]) => events.filter((e) => e.toolName === 'stall-check');

/** Names made of letters outside a-f, so no two collapse into one `<hex>` shape. */
const word = (i: number): string => {
  const abc = 'ghijklmnopqrstuvwxyz';
  let s = '';
  let k = i + abc.length;
  while (k > 0) {
    s = abc[k % abc.length] + s;
    k = Math.floor(k / abc.length);
  }
  return s;
};

test('one unchanged file read 12 ways is nudged at read 8 and ended at read 12, naming the file', { skip: noBash }, async () => {
  const ctx = await folder();
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
  await writeFile(join(ctx.workDir, 'big.ts'), `${lines}\n`, 'utf8');
  const ways = [
    () => call('read', { path: 'big.ts' }),
    () => call('bash', { command: 'cat big.ts' }),
    () => call('bash', { command: "sed -n '10,40p' big.ts" }),
    // Not a grep: a search's first question of a file is not a re-read.
    () => call('bash', { command: 'head -n 60 big.ts' }),
  ];
  const turns = [...Array.from({ length: 12 }, (_, i) => ways[i % 4]!()), done];
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });

  assert.equal(out.status, 'failed', 'the identical-call guard alone would have let this run to `done`');
  assert.match(out.report, /big\.ts was read 12 times/);
  assert.equal(out.steps, 12);
  // The nudge came right after the 8th read.
  const calls = events.filter((e) => e.type === 'tool' && (e.toolName === 'read' || e.toolName === 'bash'));
  const nudgeAt = events.findIndex((e) => e.type === 'tool' && e.toolName === 'stall-check');
  assert.ok(nudgeAt !== -1, 'a stall-check nudge was emitted');
  assert.equal(calls.filter((c) => events.indexOf(c) < nudgeAt).length, 8, 'at read 8');
  assert.ok(out.messages.some((m) => m.role === 'user' && m.content.startsWith('STALL CHECK FROM SENKA') && m.content.includes('call `done`')), 'and it reached the model');
  assert.ok(
    out.messages.some((m) => m.role === 'user' && m.content.startsWith('STALL CHECK FROM SENKA') && m.content.includes('`read` with `offset`')),
    'the nudge names the way past a window: grep for the line, then read at an offset',
  );
  // The fail is also said as an event, which is what the daemon pushes on.
  assert.ok(events.some((e) => e.type === 'error' && e.toolName === 'stall-check' && /read 12 times/.test(e.detail)));
});

test('the same failure from a fresh scratch file each time is nudged at 5 and ended at 8', { skip: noBash }, async () => {
  const ctx = await repo();
  const turns: Turn[] = [];
  for (let k = 1; k <= 8; k++) {
    // Written through the SHELL, as the stalled run did (`cat << EOF > patch.js`):
    // an untracked file made that way is not progress.
    turns.push(call('bash', { command: `printf "require('x${k}')\\n" > scratch${k}.cjs` }));
    turns.push(call('bash', { command: `echo "ReferenceError: require is not defined in ES module scope at $PWD/scratch${k}.cjs:${k}" >&2; exit 1` }));
  }
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });

  assert.equal(out.status, 'failed');
  assert.match(out.report, /same failure came back 8 times/);
  assert.match(out.report, /require is not defined in ES module scope/);
  const nudges = stallEvents(events).filter((e) => e.type === 'tool');
  assert.equal(nudges.length, 1, 'one nudge');
  // Nudged after the 5th failing bash: 5 of the bash results precede it.
  const at = events.indexOf(nudges[0]!);
  assert.equal(events.filter((e, i) => i < at && e.type === 'result' && e.ok === false).length, 5);
});

test('control: the same failures with an edit of a tracked file every third step finish, with no stall event', { skip: noBash }, async () => {
  const ctx = await repo();
  const turns: Turn[] = [];
  let v = 0;
  for (let k = 1; k <= 8; k++) {
    turns.push(call('write', { path: `scratch${k}.cjs`, content: `require('x${k}')\n` }));
    turns.push(call('bash', { command: `echo "ReferenceError: require is not defined in ES module scope at $PWD/scratch${k}.cjs:${k}" >&2; exit 1` }));
    turns.push(call('edit', { path: 'app.ts', old: `v = ${v}`, new: `v = ${v + 1}` }));
    v++;
  }
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });

  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), []);
});

test('control: paging one long file in 12 disjoint windows raises nothing', { skip: noBash }, async () => {
  const ctx = await folder();
  const lines = Array.from({ length: 600 }, (_, i) => `line ${i}`).join('\n');
  await writeFile(join(ctx.workDir, 'long.ts'), `${lines}\n`, 'utf8');
  const turns: Turn[] = Array.from({ length: 12 }, (_, i) => call('bash', { command: `sed -n '${i * 50 + 1},${i * 50 + 50}p' long.ts` }));
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), [], 'reading a long file in pages is reading, not circling');
});

/** A file far past one `read` window: ~235 KB, like the component a run was ended on. */
async function longFile(ctx: PolicyContext, name: string, count = 4200): Promise<string> {
  const text = `${Array.from({ length: count }, (_, i) => `const line${i} = '${'x'.repeat(48)}';`).join('\n')}\n`;
  await writeFile(join(ctx.workDir, name), text, 'utf8');
  return text;
}

test('control: a long file paged with `read` offsets to its end raises nothing', async () => {
  const ctx = await folder();
  await longFile(ctx, 'overlay.tsx');
  // Twelve windows of 350 lines: disjoint, each one past the last.
  const turns: Turn[] = Array.from({ length: 12 }, (_, i) => call('read', { path: 'overlay.tsx', offset: i * 350 + 1, limit: 350 }));
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), [], 'paging with the read tool is reading, not circling');
});

test('control: a long file paged by following the footer, with no limit, raises nothing', async () => {
  const ctx = await folder();
  // Long enough to take more windows than the fail limit (12).
  const total = 16_000;
  const text = await longFile(ctx, 'overlay.tsx', total);
  // What a model does when it obeys the footer: offset = last shown + 1.
  const shown = shownLines(String(readWindow(text)));
  assert.ok(shown !== undefined && shown[1] < total, 'one window does not hold the whole file');
  const step = shown[1];
  const turns: Turn[] = [call('read', { path: 'overlay.tsx' })];
  for (let off = step + 1; off <= total; off += step) turns.push(call('read', { path: 'overlay.tsx', offset: off }));
  assert.ok(turns.length > 12, `paged in ${turns.length} reads, past the fail limit`);
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), []);
});

test('reading the same first window of a long file over and over is still circling', async () => {
  const ctx = await folder();
  await longFile(ctx, 'overlay.tsx');
  // Varied so the identical-call guard does not end it first: same window, different spellings.
  const ways = [
    () => call('read', { path: 'overlay.tsx' }),
    () => call('read', { path: './overlay.tsx' }),
    () => call('read', { path: 'overlay.tsx', offset: 1 }),
    () => call('read', { path: 'overlay.tsx', offset: '1' }),
  ];
  const turns = [...Array.from({ length: 12 }, (_, i) => ways[i % 4]!()), done];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns) });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /overlay\.tsx was read 12 times/);
});

test('control: twelve DIFFERENT searches of one long file raise nothing', async () => {
  const ctx = await folder();
  await longFile(ctx, 'overlay.tsx');
  const turns: Turn[] = Array.from({ length: 14 }, (_, i) => call('grep', { pattern: `line${i * 300}\\b`, path: 'overlay.tsx' }));
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), [], 'looking up different names is finding one\'s way');
});

test('the same search asked again counts; a new one does not', () => {
  const g = new StallGuard(0);
  for (let i = 0; i < 20; i++) g.onCall([{ path: '/r/o.tsx', print: '1:1', query: `name${i}\u0000` }]);
  assert.equal(g.tick(0).fail, undefined, 'twenty different questions');
  const h = new StallGuard(0);
  for (let i = 0; i < 12; i++) h.onCall([{ path: '/r/o.tsx', print: '1:1', query: 'same\u0000' }]);
  assert.match(h.tick(0).fail ?? '', /read 12 times/);
  // A search does not make the first whole read after it a re-read.
  const k = new StallGuard(0);
  k.onCall([{ path: '/r/o.tsx', print: '1:1', query: 'a\u0000' }]);
  for (let i = 0; i < 7; i++) k.onCall([{ path: '/r/o.tsx', print: '1:1', range: [i * 100 + 1, i * 100 + 100] }]);
  assert.deepEqual(k.tick(0), {});
  assert.equal(readQuery('grep', { pattern: 'x', glob: '*.ts' }), 'x\u0000*.ts');
  assert.equal(readQuery('read', { path: 'a' }), undefined);
});

test('readWindow: a short file is unchanged; a long one is cut on a line and says where to go on', () => {
  assert.equal(readWindow('a\nb\n'), 'a\nb\n', 'whole file, byte for byte, when it fits');
  assert.equal(readWindow('a\nb\n', 1, 10), 'a\nb\n', 'a window holding the whole file is the file');
  const ten = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join('\n');
  const w = readWindow(ten, 4, 3);
  assert.equal(w, 'l4\nl5\nl6\n\n[lines 4-6 of 10; read again with offset 7 to continue]');
  assert.deepEqual(shownLines(w), [4, 6]);
  const tail = readWindow(ten, 9);
  assert.equal(tail, 'l9\nl10\n\n[lines 9-10 of 10]', 'the last window says no more');
  assert.deepEqual(shownLines(tail), [9, 10]);
  assert.deepEqual(readWindow(ten, 50), { error: 'offset 50 is past the end: the file has 10 lines' }, 'a failure, not a quiet answer');
  assert.deepEqual(readWindow('', 2), { error: 'offset 2 is past the end: the file has 0 lines' });
  // Past MAX_OUTPUT with no window: cut on a line boundary, never mid-line.
  const big = Array.from({ length: 3000 }, (_, i) => `row ${i} ${'y'.repeat(40)}`).join('\n');
  const cut = readWindow(big);
  assert.equal(typeof cut, 'string');
  if (typeof cut !== 'string') return;
  const body = cut.slice(0, cut.lastIndexOf('\n\n['));
  assert.ok(body.length <= READ_WINDOW, `an unasked window is at most READ_WINDOW (${body.length})`);
  assert.ok(body.length > READ_WINDOW - 100, 'and fills it');
  // An asked-for limit may fill one whole answer.
  const asked = String(readWindow(big, 1, 2000));
  const askedBody = asked.slice(0, asked.lastIndexOf('\n\n['));
  assert.ok(askedBody.length > READ_WINDOW && askedBody.length <= 60_000, `asked window ${askedBody.length}`);
  // A file up to one answer still comes back whole, byte for byte.
  const mid = `${'m'.repeat(100)}\n`.repeat(500);
  assert.equal(readWindow(mid), mid);
  assert.ok(body.split('\n').every((l) => /^row \d+ y{40}$/.test(l)), 'every line shown is whole');
  const [a, b] = shownLines(cut)!;
  assert.equal(a, 1);
  assert.equal(body.split('\n').length, b);
  assert.equal(shownLines('plain text\nwith no footer'), undefined);
  // One line past the ceiling (a minified bundle) is clipped, not handed over whole.
  const minified = String(readWindow(`${'z'.repeat(200_000)}\n`));
  assert.ok(minified.length < READ_WINDOW + 1_000, `clipped to ${minified.length}`);
  assert.match(minified, /\[line cut: 180000 more characters; .*bash/);
  assert.deepEqual(shownLines(minified), [1, 1]);
});

test('read_many: a long file shows its first window, and files past one answer are NAMED, not cut', async () => {
  const ctx = await folder();
  const long = await longFile(ctx, 'long.tsx');
  await writeFile(join(ctx.workDir, 'small.ts'), 'export const a = 1;\n', 'utf8');
  for (const n of ['b1', 'b2', 'b3', 'b4']) await writeFile(join(ctx.workDir, `${n}.ts`), `${'q'.repeat(59)}\n`.repeat(300), 'utf8');
  const asked = ['small.ts', 'long.tsx', 'b1.ts', 'b2.ts', 'b3.ts', 'b4.ts'];
  const r = await execute({ tool: 'read_many', input: { paths: asked } }, ctx);
  assert.equal(r.ok, true);
  const text = r.ok ? r.content : '';
  assert.ok(text.length <= 60_000, `one answer: ${text.length}`);
  assert.ok(!text.includes('[truncated:'), 'never the old blind cut');
  const many = shownMany(text, asked);
  const shown = many.shown;
  assert.equal(shown.get('small.ts'), undefined, 'a short file whole');
  assert.ok(shown.has('small.ts'));
  const w = shown.get('long.tsx');
  assert.ok(w !== undefined && w[0] === 1 && w[1] < long.split('\n').length - 1, `long file: its first window ${JSON.stringify(w)}`);
  assert.match(text, /read again with offset \d+ to continue/);
  // b1..b4 are 18 KB each: some fit, the rest are named as left out.
  const left = ['b1.ts', 'b2.ts', 'b3.ts', 'b4.ts'].filter((p) => !shown.has(p));
  assert.ok(left.length > 0, 'something did not fit');
  assert.match(text, new RegExp(`not shown, past the size of one answer: ${left.join(', ').replace(/\./g, '\\.')} -- read them with read`));
  assert.deepEqual([...many.notRead].sort(), [...left].sort(), 'left-out files are not read');
});

test('read_many: the note naming left-out files is never the part cut, and paths past the cap are named', async () => {
  const ctx = await folder();
  const names: string[] = [];
  // Twenty files of ~19.9 KB with long names: three fit, the rest must all be named.
  for (let i = 0; i < 20; i++) {
    const n = `f${String(i).padStart(2, '0')}_${'n'.repeat(80)}.txt`;
    names.push(n);
    await writeFile(join(ctx.workDir, n), `${'z'.repeat(99)}\n`.repeat(199), 'utf8');
  }
  const r = await execute({ tool: 'read_many', input: { paths: [...names, 'extra1.ts', 'extra2.ts'] } }, ctx);
  const text = r.ok ? r.content : '';
  assert.ok(text.length <= 60_000, `${text.length}`);
  assert.ok(!text.includes('[truncated:'), 'the closing note was not cut');
  const many = shownMany(text, [...names, 'extra1.ts', 'extra2.ts']);
  for (const n of names) assert.ok(many.shown.has(n) || (many.notRead.has(n) && text.includes(n)), `${n} is shown or named`);
  assert.match(text, /not read, more than 20 paths in one call: extra1\.ts, extra2\.ts/);
  assert.ok(many.notRead.has('extra1.ts') && many.notRead.has('extra2.ts'));
});

test('read_many: a file whose own text looks like a part header does not split it; unreadable is not read', async () => {
  const ctx = await folder();
  const body = `${Array.from({ length: 3000 }, (_, i) => `row ${i} ${'y'.repeat(30)}`).join('\n')}\n`;
  // Near its top, where the first window shows it: a blank line, then a fake header.
  const fake = body.replace('row 5 ', '\n===== other.ts =====\nrow 5 ');
  await writeFile(join(ctx.workDir, 'log.txt'), fake, 'utf8');
  await writeFile(join(ctx.workDir, 'other.ts'), 'export const o = 1;\n', 'utf8');
  const asked = ['log.txt', 'other.ts', 'a-folder'];
  await import('node:fs/promises').then((fs) => fs.mkdir(join(ctx.workDir, 'a-folder')));
  const r = await execute({ tool: 'read_many', input: { paths: asked } }, ctx);
  const many = shownMany(r.ok ? r.content : '', asked);
  const w = many.shown.get('log.txt');
  assert.ok(w !== undefined && w[0] === 1, `log.txt keeps its own window: ${JSON.stringify(w)}`);
  assert.equal(many.shown.get('other.ts'), undefined, 'the real other.ts, whole');
  assert.ok(many.shown.has('other.ts'));
  assert.ok(many.notRead.has('a-folder'), 'unreadable is not counted as read');
});

test('control: read_many of a long file, then paging on from its footer, raises nothing', async () => {
  const ctx = await folder();
  const total = 16_000;
  const text = await longFile(ctx, 'overlay.tsx', total);
  const step = shownLines(String(readWindow(text)))![1];
  const turns: Turn[] = [call('read_many', { paths: ['overlay.tsx'] })];
  for (let off = step + 1; off <= total; off += step) turns.push(call('read', { path: 'overlay.tsx', offset: off }));
  assert.ok(turns.length > 12, `paged in ${turns.length} reads`);
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), []);
});

test('control: twelve DIFFERENT shell greps of one file raise nothing', { skip: noBash }, async () => {
  const ctx = await folder();
  await longFile(ctx, 'overlay.tsx');
  const turns: Turn[] = Array.from({ length: 14 }, (_, i) => call('bash', { command: `grep -n -A2 "line${i * 300}\\b" overlay.tsx` }));
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), []);
});

test('the same shell grep spelled two ways is still circling', { skip: noBash }, async () => {
  const ctx = await folder();
  await longFile(ctx, 'overlay.tsx');
  const ways = [() => call('bash', { command: 'grep -n line42 overlay.tsx' }), () => call('bash', { command: 'grep -n "line42" overlay.tsx' })];
  const turns = [...Array.from({ length: 12 }, (_, i) => ways[i % 2]!()), done];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns) });
  assert.equal(out.status, 'failed');
  assert.match(out.report, /overlay\.tsx was read 12 times/);
});

test('shell grep queries: the pattern, past flags and their values; nothing for pipes or non-searches', () => {
  assert.equal(readQuery('bash', { command: 'grep -n -A5 "foo bar" src/a.ts' }), 'foo bar\u0000');
  assert.equal(readQuery('bash', { command: "grep -A 5 -m 3 'x' a.ts" }), 'x\u0000');
  assert.equal(readQuery('bash', { command: 'rg -e needle src' }), 'sh\u0000e:needle');
  assert.equal(readQuery('bash', { command: 'grep --regexp=needle a.ts' }), 'sh\u0000e:needle');
  assert.notEqual(readQuery('bash', { command: 'grep -e a -e b x.ts' }), readQuery('bash', { command: 'grep -e a -e c x.ts' }), 'every -e counts');
  assert.notEqual(
    readQuery('bash', { command: 'grep --after-context 5 foo a.ts' }),
    readQuery('bash', { command: 'grep --after-context 5 bar a.ts' }),
    'a spaced flag value is not the pattern',
  );
  assert.equal(readQuery('bash', { command: 'grep -f pats.txt a.ts' }), 'sh\u0000f:pats.txt');
  assert.equal(readQuery('bash', { command: 'cat a.ts | grep x' }), undefined, 'cat reads the file whole');
  assert.equal(readQuery('bash', { command: 'cat a.ts' }), undefined);
  assert.equal(readQuery('bash', { command: "sed -n '1,5p' a.ts" }), undefined);
});

test('window arguments: whole numbers >= 1 and quoted digits are taken, absent is absent, anything else is refused', () => {
  assert.equal(windowArg(900), 900);
  assert.equal(windowArg('900'), 900);
  assert.equal(windowArg(' 12 '), 12);
  assert.equal(windowArg(undefined), undefined);
  assert.equal(windowArg(null), undefined);
  for (const bad of ['nine', '10-20', '300.5', '-5', -5, 0, 300.5, Number.NaN]) {
    assert.equal(windowArg(bad), null, `${JSON.stringify(bad)} is refused, not read as "whole file"`);
  }
});

test('a bad window or one past the end fails out loud and is not counted as a re-read', async () => {
  const ctx = await folder();
  await longFile(ctx, 'overlay.tsx');
  const turns: Turn[] = [
    call('read', { path: 'overlay.tsx', offset: -50 }),
    call('read', { path: 'overlay.tsx', offset: 'abc' }),
    ...Array.from({ length: 12 }, (_, i) => call('read', { path: 'overlay.tsx', offset: 90_000 + i })),
    done,
  ];
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  const results = events.filter((e) => e.type === 'result');
  assert.equal(results[0]?.ok, false);
  assert.match(results[0]?.detail ?? '', /whole numbers >= 1/);
  assert.equal(results[1]?.ok, false);
  assert.match(results[2]?.detail ?? '', /past the end: the file has 4200 lines/);
  assert.ok(!/read \d+ times/.test(out.report), `no re-read verdict: ${out.report}`);
});

test('the same failing read retried over and over is still ended -- by the same-failure check, not the read count', async () => {
  // A failed read shows nothing, so it is not a "read" -- but its failure is
  // counted, and the same failure eight times ends the run.
  const ctx = await folder();
  const ways = [() => call('read', { path: 'gone.ts' }), () => call('read', { path: './gone.ts' })];
  const turns = [...Array.from({ length: 12 }, (_, i) => ways[i % 2]!()), done];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns) });
  assert.equal(out.status, 'failed', out.report);
  assert.match(out.report, /same failure came back 8 times/);
  // Control: a failing read, then the right path, then work -- no stall.
  const ctx2 = await folder();
  await writeFile(join(ctx2.workDir, 'here.ts'), 'x\n', 'utf8');
  const out2 = await runAgentLoop({ ...base, ctx: ctx2, provider: scripted([call('read', { path: 'gone.ts' }), call('read', { path: 'here.ts' }), done]) });
  assert.equal(out2.status, 'done', out2.report);
});

test('the nudge for a repeated search does not tell the model to search again', () => {
  const g = new StallGuard(0);
  let nudge = '';
  for (let i = 0; i < 8; i++) {
    g.onCall([{ path: '/r/o.tsx', print: '1:1', query: 'same\u0000' }]);
    nudge = g.tick(0).nudge ?? nudge;
  }
  assert.match(nudge, /same search of it again/);
  assert.ok(!nudge.includes('`grep` for the exact name'), nudge);
  const h = new StallGuard(0);
  for (let i = 0; i < 8; i++) {
    h.onCall([{ path: '/r/o.tsx', print: '1:1' }]);
    nudge = h.tick(0).nudge ?? nudge;
  }
  assert.match(nudge, /`grep` for the exact name/);
});

test('control: a NEW module rewritten with `write` while the same assertion fails is not ended', { skip: noBash }, async () => {
  const ctx = await repo();
  const turns: Turn[] = [];
  for (let k = 1; k <= 8; k++) {
    turns.push(call('write', { path: 'newmod.ts', content: `export const n = ${k};\n` }));
    turns.push(call('bash', { command: `echo "AssertionError: Expected values to be strictly equal: ${k} !== 9" >&2; exit 1` }));
  }
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), [], 'a file-tool write of a new file is progress');
});

test('control: 60 reads of 60 different files raise nothing', async () => {
  const ctx = await folder();
  const turns: Turn[] = [];
  for (let i = 0; i < 60; i++) {
    await writeFile(join(ctx.workDir, `f${i}.txt`), `file ${i}\n`, 'utf8');
    turns.push(call('read', { path: `f${i}.txt` }));
  }
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done');
  assert.deepEqual(stallEvents(events), [], 'a pure-read run is quiet, however long');
});

test('control: 41 different failing steps with no writes tell the owner once and never end the run', async () => {
  const ctx = await folder();
  const turns: Turn[] = Array.from({ length: 41 }, (_, i) => call('grep', { pattern: 'x', path: `missing-${word(i)}` }));
  turns.push(done);
  const events: LoopEvent[] = [];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  const said = stallEvents(events);
  assert.equal(said.length, 1, 'one notice');
  assert.equal(said[0]?.type, 'error', 'for the owner, not a nudge to the model');
  assert.match(said[0]?.detail ?? '', /no durable progress for 40 steps/);
});

test('failure shapes set aside numbers, paths and quoted names, and nothing else', () => {
  assert.equal(
    failureShape('ERROR: exit 1\nReferenceError: require is not defined at C:\\tmp\\a\\scratch3.cjs:12'),
    failureShape('ERROR: exit 1\nReferenceError: require is not defined at C:\\tmp\\b\\scratch7.cjs:40'),
  );
  assert.notEqual(failureShape("ERROR: Cannot find module 'x'"), failureShape('ERROR: Type error in foo'));
  // Noise lines are not part of a shape.
  assert.equal(failureShape('profile says hi\nERROR: boom', ['profile says hi']), failureShape('ERROR: boom'));
});

test('read targets: file tools name theirs, reading shell commands give their words, writing ones give none', () => {
  assert.deepEqual(readTargets('read', { path: 'a.ts' }), ['a.ts']);
  assert.ok(readTargets('bash', { command: "sed -n '10,40p' a.ts" }).includes('a.ts'));
  assert.ok(readTargets('bash', { command: 'grep -A5 foo src/a.ts' }).includes('src/a.ts'));
  assert.deepEqual(readTargets('bash', { command: "sed -i 's/a/b/' a.ts" }), []);
  assert.deepEqual(readTargets('bash', { command: 'cat a.ts > b.ts' }), []);
  assert.deepEqual(readTargets('write', { path: 'a.ts' }), []);
});

test('failure shapes drop the lines every failure carries, and keep error codes apart', () => {
  // The bash header and npm's banner say nothing about WHICH failure it was.
  assert.notEqual(
    failureShape('exit 1\n> senka@0.1.0 test\nAssertionError: expected a'),
    failureShape('exit 1\n> senka@0.1.0 test\nTypeError: b is not a function'),
  );
  // Two TypeScript errors on different lines are one shape only if the CODE matches.
  assert.notEqual(failureShape('src/a.ts(12,3): error TS2322: nope'), failureShape('src/a.ts(40,1): error TS2345: nope'));
  assert.equal(failureShape('src/a.ts(12,3): error TS2322: nope'), failureShape('src/a.ts(40,1): error TS2322: nope'));
});

test('through the loop: two different commands killed at their limit do not end the run; the same kind twice does', { skip: noBash }, async () => {
  const ctx = { ...(await repo()), bashTimeoutMs: 4_000 };
  const run = async (second: string) =>
    await runAgentLoop({ ...base, ctx, provider: scripted([call('bash', { command: 'date; sleep 30' }), call('bash', { command: second }), done]) });
  const other = await run('date; tail -f /dev/null');
  assert.equal(other.status, 'done', other.report);
  assert.equal(other.messages.filter((m) => m.role === 'tool' && m.content.startsWith('ERROR: timed out after 4000 ms')).length, 2, 'both really hit the limit');
  const same = await run('date; sleep 31');
  assert.equal(same.status, 'failed');
  assert.match(same.report, /ran into their time limit 2 times/);
});

test('a run whose shell edits cannot be measured is nudged but never ended', () => {
  const g = new StallGuard(0);
  g.onUnmeasured();
  let nudged = false;
  for (let i = 0; i < 20; i++) {
    g.onCall([{ path: '/r/a.ts', print: '1:1' }]);
    g.onResult(false, 'exit 1\nReferenceError: same');
    const v = g.tick(0);
    assert.equal(v.fail, undefined, `step ${i + 1}: an unmeasured edit could have been real work`);
    if (v.nudge !== undefined) nudged = true;
  }
  assert.ok(nudged, 'the model is still told');
});

test('paging disjoint windows is not a re-read; an overlapping window is', () => {
  const g = new StallGuard(0);
  for (let i = 0; i < 12; i++) g.onCall([{ path: '/r/long.ts', print: '1:1', range: [i * 50 + 1, i * 50 + 50] }]);
  assert.equal(g.tick(0).fail, undefined);
  const h = new StallGuard(0);
  for (let i = 0; i < 12; i++) h.onCall([{ path: '/r/app.js', print: '1:1', range: [1630 + i, 1670 + i] }]);
  assert.match(h.tick(0).fail ?? '', /read 12 times/);
  assert.deepEqual(readRange('bash', { command: "sed -n '1635,1675p' web/app.js" }), [1635, 1675]);
  assert.deepEqual(readRange('bash', { command: 'head -n 40 x.ts' }), [1, 40]);
  assert.equal(readRange('bash', { command: 'cat x.ts' }), undefined);
});

test('a durable change starts every count over, and a changed file resets its own', () => {
  const g = new StallGuard(0);
  for (let i = 0; i < 7; i++) {
    g.onCall([{ path: '/r/a.ts', print: '1:1' }]);
    assert.deepEqual(g.tick(0), {});
  }
  g.onCall([{ path: '/r/a.ts', print: '2:2' }]);
  assert.deepEqual(g.tick(0), {}, 'a new print is a changed file');
  for (let i = 0; i < 7; i++) g.onResult(false, 'ERROR: exit 1\nsame thing');
  g.onDurable(0);
  g.onResult(false, 'ERROR: exit 1\nsame thing');
  assert.deepEqual(g.tick(0), {}, 'the failures before the durable change no longer count');
});

test('a context fold forgets what was shown: re-reading folded-away lines is not circling (session 49c5b29a)', () => {
  // The run ended 2026-10-26: daemon.ts (13 063 lines) paged in windows,
  // with the context folded five times between them; 12 "re-reads" counted.
  const F = 'fold';
  const run: Array<readonly [number, number] | typeof F | 'grep'> = [
    F, [1, 300], [3780, 3919], [3920, 4099], [4100, 4239], [4240, 4499], [4500, 4719], [4720, 4819], [10940, 11019], [10960, 10971],
    F, 'grep', [3845, 3924], [2610, 2689], [3735, 3854], [3580, 3734], 'grep', [1256, 1295], 'grep', 'grep', [11005, 11124], [11125, 11224],
    F, [1, 357], 'grep', [1780, 1859], [2600, 2679], [3700, 3899], [3840, 3969],
    F, [3830, 3909], 'grep', [4050, 4099],
    F, 'grep', [3840, 3919],
  ];
  const replay = (folds: boolean): string | undefined => {
    const g = new StallGuard(0);
    let q = 0;
    let fail: string | undefined;
    for (const s of run) {
      if (s === F) {
        if (folds) g.onFold(new Set());
        continue;
      }
      g.onCall([s === 'grep' ? { path: '/r/daemon.ts', print: '1:1', query: `q${q++}` } : { path: '/r/daemon.ts', print: '1:1', range: s }]);
      fail ??= g.tick(0).fail;
    }
    return fail;
  };
  assert.match(replay(false) ?? '', /read 12 times/, 'without the fold signal this is the false ending');
  assert.equal(replay(true), undefined, 'every overlap came after the earlier window was folded away');

  // A fold does not forgive circling inside one context: the count stays.
  const h = new StallGuard(0);
  let ended: string | undefined;
  for (let i = 0; i < 8; i++) {
    for (let k = 0; k < 3; k++) h.onCall([{ path: '/r/a.ts', print: '1:1', range: [10, 40] }]);
    h.onFold(new Set());
    ended ??= h.tick(0).fail;
  }
  assert.match(ended ?? '', /read 1[23] times/);
});

test('the stalled kimi run of 2026-10-26: one undefined name searched through both tools is one question; a chained grep is not a whole read', () => {
  // The worker called `this.branchWatchTick()` and never wrote it, then asked
  // daemon.ts for that name again and again, through `grep` and the shell.
  const asks = [
    readQuery('grep', { pattern: 'branchWatchTick', path: 'src/daemon.ts' }),
    readQuery('bash', { command: 'grep -n "branchWatchTick" src/daemon.ts' }),
    readQuery('bash', { command: 'grep -n "branchWatchTick" src/daemon.ts; grep -n "branchWatchTick" web/app.js' }),
    readQuery('bash', { command: 'grep -n "branchWatchTick" src/daemon.ts; echo "---"' }),
    readQuery('bash', { command: 'grep -n "branchWatchTick" src/daemon.ts | head -50' }),
  ];
  assert.deepEqual(new Set(asks), new Set(['branchWatchTick\u0000']), 'the same name, whichever tool asked');
  assert.equal(readQuery('bash', { command: "grep -n x src/daemon.ts; sed -n '7914p' src/daemon.ts" }), undefined, 'a window shown too is not only a search');

  // The false half: a chained grep, then NEW windows of the file -- paging, not re-reading.
  const g = new StallGuard(0);
  g.onCall([{ path: '/r/daemon.ts', print: '1:1', range: [7900, 7959] }]);
  g.onCall([{ path: '/r/daemon.ts', print: '1:1', query: asks[2]! }]);
  for (const range of [[4700, 4819], [4820, 5039], [6337, 6416], [9400, 9479]] as const) g.onCall([{ path: '/r/daemon.ts', print: '1:1', range }]);
  for (let i = 0; i < 12; i++) assert.equal(g.tick(0).fail, undefined);

  // The true half: the same name asked twelve times is still ended, told at 8 that it is not defined there.
  const h = new StallGuard(0);
  let nudge = '';
  let ended: string | undefined;
  for (let i = 0; i < 12; i++) {
    h.onCall([{ path: '/r/daemon.ts', print: '1:1', query: asks[i % asks.length]! }]);
    const v = h.tick(0);
    nudge = v.nudge ?? nudge;
    ended ??= v.fail;
  }
  assert.match(nudge, /same search of it again/);
  assert.match(nudge, /not defined in this file: write it with `edit`/);
  assert.match(ended ?? '', /daemon\.ts was read 12 times/);
});

test('a fold forgets only the reads whose results it dropped; a read still in context still counts', () => {
  const g = new StallGuard(0);
  let ended: string | undefined;
  for (let i = 0; i < 12; i++) {
    g.onCall([{ path: '/r/a.ts', print: '1:1', callId: `c${i}` }]);
    // Every fold keeps the newest result: the window just read is still shown.
    g.onFold(new Set([`c${i}`]));
    ended ??= g.tick(0).fail;
  }
  assert.match(ended ?? '', /read 12 times/);
  const h = new StallGuard(0);
  for (let i = 0; i < 12; i++) {
    h.onCall([{ path: '/r/a.ts', print: '1:1', query: 'same\u0000', callId: `q${i}` }]);
    h.onFold(new Set([`q${i}`]));
  }
  assert.match(h.tick(0).fail ?? '', /read 12 times/, 'a repeated search still in context counts too');
});

test('a fold that drops the read warning gives it again before the ending; one it kept is not repeated', () => {
  // Independent verification (kimi, 2026-10-26): the reads survived the fold, the warning did not.
  const run = (stillSaid?: (t: string) => boolean): { after: string | undefined; ended: string | undefined } => {
    const g = new StallGuard(0);
    const kept = new Set<string>();
    for (let i = 0; i < 8; i++) {
      kept.add(`read-${i}`);
      g.onCall([{ path: '/r/daemon.ts', print: '1:1', range: [100, 199], callId: `read-${i}` }]);
      g.tick(0);
    }
    g.onFold(kept, stillSaid);
    g.onCall([{ path: '/r/daemon.ts', print: '1:1', range: [100, 199], callId: 'read-8' }]);
    const after = g.tick(0).nudge;
    for (let i = 9; i < 12; i++) g.onCall([{ path: '/r/daemon.ts', print: '1:1', range: [100, 199], callId: `read-${i}` }]);
    return { after, ended: g.tick(0).fail };
  };
  const dropped = run();
  assert.match(dropped.after ?? '', /you have read \/r\/daemon\.ts 9 times/);
  assert.match(dropped.ended ?? '', /daemon\.ts was read 12 times/);
  const keptWarning = run((t) => t.startsWith('STALL CHECK FROM SENKA: you have read /r/daemon.ts '));
  assert.equal(keptWarning.after, undefined, 'the warning is still in context: not said twice');
  assert.match(keptWarning.ended ?? '', /daemon\.ts was read 12 times/);
});

/** What session 76a8e907 asked of web/app.js (21 187 lines), in order, before it was ended on 2026-12-27. */
const FINDING_ONES_WAY: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
  ['bash', { command: String.raw`cd . && wc -l web/app.js web/app.css && echo '---' && grep -n "fioka\|drawer\|search\|tag\|folder" web/app.js | head -80` }],
  ['read', { path: 'web/app.js', offset: 1740, limit: 220 }],
  ['bash', { command: String.raw`cd . && grep -n "rail-drawer\|drawer-btn\|find-row\|data-kind" web/app.js` }],
  ['read', { path: 'web/app.js', offset: 6840, limit: 180 }],
  ['read', { path: 'web/app.js', offset: 7380, limit: 120 }],
  ['read', { path: 'web/app.js', offset: 8330, limit: 110 }],
  ['bash', { command: 'cd . && grep -n "data-act" web/app.js | head -60' }],
  ['bash', { command: String.raw`cd . && grep -n "closest('\[data-act\]')\|closest(\"\[data-act\]\")\|dataset.act" web/app.js | head -40` }],
  ['bash', { command: String.raw`cd . && grep -n "case 'new'\|case 'select'\|\.onclick = " web/app.js | sed -n '1,80p'` }],
  ['bash', { command: String.raw`cd . && grep -n "show-done\|'new':\|act === 'view'" web/app.js | head -30` }],
  ['bash', { command: "cd . && sed -n '20280,20340p' web/app.js" }],
  ['bash', { command: String.raw`cd . && grep -n "filterWord\|filterRepo\|findOpen" web/app.js | head -70` }],
  ['bash', { command: "cd . && sed -n '7530,7600p' web/app.js && echo '===' && sed -n '20000,20040p' web/app.js" }],
  ['bash', { command: String.raw`cd . && grep -n "state.railDrawer =\|railDrawer:" web/app.js && echo '===' && sed -n '1505,1535p' web/app.js` }],
  ['bash', { command: "cd . && sed -n '19990,20010p' web/app.js" }],
];

test('control: different searches and new windows of one long file, each behind `cd X &&`, raise nothing (session 76a8e907)', { skip: noBash }, async () => {
  // A repository, as there: where shell effects cannot be measured the check only warns.
  const ctx = await repo();
  await mkdir(join(ctx.workDir, 'web'));
  await writeFile(join(ctx.workDir, 'web', 'app.css'), 'a {}\n', 'utf8');
  // Every search finds something: a search that fails is another check's business.
  const names = `fioka data-kind data-act dataset.act case 'new' show-done filterWord railDrawer:`;
  await writeFile(join(ctx.workDir, 'web', 'app.js'), `${names}\n${Array.from({ length: 21_186 }, (_, i) => `row ${i}`).join('\n')}\n`, 'utf8');
  const events: LoopEvent[] = [];
  const turns = [...FINDING_ONES_WAY.map(([name, input]) => call(name, input)), done];
  const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns), onEvent: (e) => events.push(e) });
  assert.equal(out.status, 'done', out.report);
  assert.deepEqual(stallEvents(events).map((e) => e.detail), []);
});

test('the same search or window behind `cd X &&` is still circling', { skip: noBash }, async () => {
  const circles = [
    [String.raw`cd . && grep -n "line42\|line43" overlay.tsx`, String.raw`cd . && grep -n 'line42\|line43' overlay.tsx | head -40`],
    ["cd . && sed -n '10,40p' overlay.tsx", "cd . && wc -l overlay.tsx && sed -n '12,38p' overlay.tsx"],
    ['cd . && cat overlay.tsx', 'cd . && cat ./overlay.tsx'],
  ];
  for (const ways of circles) {
    const ctx = await folder();
    await longFile(ctx, 'overlay.tsx');
    const turns = [...Array.from({ length: 12 }, (_, i) => call('bash', { command: ways[i % 2]! })), done];
    const out = await runAgentLoop({ ...base, ctx, provider: scripted(turns) });
    assert.equal(out.status, 'failed', ways[0]);
    assert.match(out.report, /overlay\.tsx was read 12 times/);
  }
});

test('a chain is taken look by look: its searches and its windows, with quoted separators left alone', () => {
  const chain = String.raw`cd . && wc -l a.js && grep -n "x\|y;z" a.js | head -9; sed -n '5,9p' a.js || true`;
  const parts = readParts('bash', { command: chain });
  assert.deepEqual(parts.map((p) => p['command']), ['cd .', 'wc -l a.js', String.raw`grep -n "x\|y;z" a.js | head -9`, "sed -n '5,9p' a.js", 'true']);
  assert.deepEqual(parts.map((p) => readTargets('bash', p).includes('a.js')), [false, false, true, true, false], 'wc shows none of the file');
  assert.equal(readQuery('bash', parts[2]!), String.raw`x\|y;z` + '\u0000');
  assert.deepEqual(readRange('bash', parts[3]!), [5, 9]);
  assert.deepEqual(readParts('bash', { command: "cd . && sed -i 's/a/b/' a.js" }), [], 'a writing chain reads nothing');
  const read = { path: 'a.js' };
  assert.deepEqual(readParts('read', read), [read]);
  // A second grep is part of the question, not a whole read.
  const narrowed = (w: string) => readQuery('bash', { command: `grep -n x a.js | grep -v ${w}` });
  assert.notEqual(narrowed('one'), undefined);
  assert.notEqual(narrowed('one'), narrowed('two'));
  assert.notEqual(
    readQuery('bash', { command: String.raw`grep -n "f(\"a\")" a.js` }),
    readQuery('bash', { command: String.raw`grep -n "f(\"b\")" a.js` }),
    'an escaped quote does not end the pattern',
  );
});

test('one call counts once per file, and only when nothing it showed was new', () => {
  const at = (extra: object) => ({ path: '/r/a.js', print: '1:1', ...extra });
  const g = new StallGuard(0);
  for (let i = 0; i < 14; i++) g.onCall([at({ query: 'same' }), at({ range: [i * 10 + 1, i * 10 + 10] })]);
  assert.deepEqual(g.tick(0), {}, 'a repeated search beside a new window is paging');
  const h = new StallGuard(0);
  for (let i = 0; i < 11; i++) h.onCall([at({ query: 'same' }), at({ range: [1, 10] })]);
  assert.equal(h.tick(0).fail, undefined, 'two looks in one call are one read');
  h.onCall([at({ query: 'same' }), at({ range: [1, 10] })]);
  assert.match(h.tick(0).fail ?? '', /read 12 times/);
});
