/**
 * What a worker produced, as opposed to how hard it tried.
 *
 * Measured on run mu9fjk8v, 2026-09-20: five workers, and the report said
 * `exhausted, 40 steps` for three of them. One of those three had written 356
 * lines across 8 files -- more than anyone else in the run. Read as failure,
 * and left untouched for a week while the files sat in a directory nothing
 * mentioned.
 *
 * A step count measures effort. These pin that the artefact is measured too,
 * and that it survives the two cases where it is easiest to lose: a worker
 * that failed after writing, and a session reopened later.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { inspect, mergeBase } from './worktree.ts';
import { fanout, summarise } from './fanout.ts';
import { ProviderFailure, type Provider, type Turn } from './providers.ts';
import type { PolicyContext } from './policy.ts';

const ctx = (dir: string): PolicyContext => ({ workDir: dir, scope: [] });

/** Run git and wait, so a repo can be built without a fixture. */
function git(args: readonly string[], cwd: string): Promise<number> {
  return new Promise((res) => {
    const c = spawn('git', args, { cwd, windowsHide: true, stdio: 'ignore' });
    c.on('error', () => res(1));
    c.on('close', (code) => res(code ?? 1));
  });
}

/** A repository with one commit, and its sha. */
async function repo(): Promise<{ dir: string; base: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-work-'));
  await git(['init', '-q'], dir);
  await git(['config', 'user.email', 't@t'], dir);
  await git(['config', 'user.name', 't'], dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-qm', 'base'], dir);
  return { dir, base: 'HEAD' };
}

test('a changed file is counted, by line', async () => {
  const { dir, base } = await repo();
  await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');

  const w = await inspect(dir, base);
  assert.notEqual(w, null);
  assert.equal(w?.files.length, 1);
  assert.equal(w?.added, 1);
  assert.equal(w?.uncommitted, true, 'it is only in the working tree');
  assert.equal(w?.committed, 0);
});

test('a NEW file is counted, which a plain diff leaves out', async () => {
  // The most significant thing a worker can produce, and the one `git diff`
  // says nothing about because git has never seen it.
  const { dir, base } = await repo();
  await writeFile(join(dir, 'src', 'new.ts'), 'one\ntwo\nthree\n', 'utf8');

  const w = await inspect(dir, base);
  const added = w?.files.find((f) => f.path.endsWith('new.ts'));
  assert.notEqual(added, undefined, 'the untracked file is reported');
  assert.equal(added?.isNew, true);
  assert.ok((added?.added ?? 0) >= 3, 'its lines are counted');
});

test('committed and uncommitted work count the same, and are distinguished', async () => {
  // What a worker produced must not depend on whether it got as far as
  // committing. The difference belongs in `committed`, not in whether the work
  // appears at all.
  const { dir, base } = await repo();
  await writeFile(join(dir, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-qm', 'work'], dir);

  const w = await inspect(dir, base + '~1');
  assert.ok((w?.added ?? 0) >= 1, 'committed work is still counted');
  assert.equal(w?.committed, 1);
  assert.equal(w?.uncommitted, false);
});

test('a branch is measured from where IT began, not from where the repo is now', async () => {
  // Measured 2026-09-20, and the most dangerous bug in this feature because it
  // looks like a working answer. Comparing week-old worktrees against a main
  // that had moved reported every commit main had gained as lines the WORKER
  // had deleted. Three workers came back with identical numbers, which is the
  // only reason it was caught rather than believed.
  const { dir } = await repo();

  // The worker's branch: one file, three lines.
  await git(['checkout', '-qb', 'fanout/t/a'], dir);
  await writeFile(join(dir, 'src', 'worker.ts'), 'one\ntwo\nthree\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-qm', 'worker work'], dir);

  // Meanwhile the trunk moves on, by a lot, as it does during a real run.
  await git(['checkout', '-q', '-'], dir);
  await writeFile(join(dir, 'src', 'trunk.ts'), Array.from({ length: 40 }, (_, i) => `l${i}`).join('\n'), 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-qm', 'trunk moved'], dir);
  await git(['checkout', '-q', 'fanout/t/a'], dir);

  const base = await mergeBase(dir, 'fanout/t/a');
  assert.notEqual(base, null, 'a common ancestor is found');

  const correct = await inspect(dir, base as string);
  assert.ok((correct?.added ?? 0) <= 4, `the worker wrote ~3 lines, got ${correct?.added}`);
  assert.equal(correct?.removed, 0, 'it deleted nothing');

  // The wrong way round, kept as the control: a test that passes without its
  // failing case proves nothing about which of the two is being used.
  const wrong = await inspect(dir, 'HEAD@{1}');
  assert.ok(
    (wrong?.removed ?? 0) > (correct?.removed ?? 0),
    'measuring against the moved trunk invents deletions, which is the bug',
  );
});

test('a directory that is not a repo is null, never an empty result', async () => {
  // Null means "never started"; an empty result would read as "did nothing",
  // and those are the two cases a human most needs to tell apart.
  const dir = await mkdtemp(join(tmpdir(), 'senka-nope-'));
  assert.equal(await inspect(dir, 'HEAD'), null);
});

/** Writes one file, then throws. The case a step count hides completely. */
function writesThenFails(id: string, path: string, body: string): Provider {
  let wrote = false;
  return {
    id,
    capabilities: ['shell', 'write'],
    async send(): Promise<Turn> {
      if (!wrote) {
        wrote = true;
        return {
          text: '',
          toolCalls: [{ id: 'c1', name: 'write', input: { path, content: body } }],
          stop: 'tools',
        };
      }
      throw new ProviderFailure({ kind: 'rate_limit', retryAfterMs: null }, 'limited');
    },
  };
}

test('a worker that FAILED after writing still reports what it wrote', async () => {
  // The measured case: reporting only `why` throws the work away and leaves
  // the files in a directory nothing mentions.
  const { dir } = await repo();

  const run = await fanout({
    mode: 'fanout',
    task: 'write something',
    system: 'sys',
    providers: [writesThenFails('a', 'src/out.ts', 'x\ny\nz\n')],
    ctx: ctx(dir),
    isolate: async () => ({ dir, branch: 'fanout/t/a' }),
    measure: (d: string) => inspect(d, 'HEAD'),
  });

  const r = run.results[0];
  assert.equal(r?.ok, false, 'it did fail');
  assert.notEqual(r?.work, undefined, 'and its work was measured anyway');
  assert.ok((r?.work?.added ?? 0) > 0, 'the lines it wrote are counted');
  assert.equal(r?.branch, 'fanout/t/a', 'and the branch is named, so it can be found');
});

test('a measurement that throws does not fail the run', async () => {
  // Losing the measurement costs a line in a report. Losing the result costs
  // the work itself.
  const { dir } = await repo();

  const run = await fanout({
    mode: 'fanout',
    task: 'q',
    system: 'sys',
    providers: [
      {
        id: 'a',
        capabilities: ['shell', 'write'],
        async send(): Promise<Turn> {
          return { text: 'done', toolCalls: [], stop: 'end' };
        },
      },
    ],
    ctx: ctx(dir),
    isolate: async () => ({ dir, branch: 'fanout/t/a' }),
    measure: async () => {
      throw new Error('git exploded');
    },
  });

  assert.equal(run.answered, 1, 'the answer survived');
});

test('the summary says what was produced, not only how many steps', async () => {
  // "exhausted, 40 steps" is the line that cost a week. It measures effort and
  // reads as failure.
  const { dir } = await repo();

  const run = await fanout({
    mode: 'fanout',
    task: 'q',
    system: 'sys',
    providers: [
      {
        id: 'a',
        capabilities: ['shell', 'write'],
        async send(): Promise<Turn> {
          return {
            text: '',
            toolCalls: [{ id: 'c1', name: 'write', input: { path: 'src/made.ts', content: 'a\nb\nc\nd\n' } }],
            stop: 'tools',
          };
        },
      },
    ],
    ctx: ctx(dir),
    maxSteps: 2,
    isolate: async () => ({ dir, branch: 'fanout/t/a' }),
    measure: (d: string) => inspect(d, 'HEAD'),
  });

  const s = summarise(run);
  assert.match(s, /lines? in \d+ files?/, 'it states the artefact');
  assert.ok(!/exhausted, \d+ steps/.test(s), 'and not the bare vocabulary that misled');
});

test('the words for a status say what happened', async () => {
  // Every one of these was previously printed as its raw status, and
  // `exhausted` was read as failure by the person who paid for the run.
  const app = await (await import('node:fs/promises')).readFile(
    join(import.meta.dirname, '..', 'web', 'app.js'),
    'utf8',
  );
  assert.match(app, /case 'exhausted': return 'out of steps'/);
  assert.match(app, /case 'blocked': return 'needs you'/);
});

test('every status a worker can end in is spelled out, in both places', async () => {
  // The failure this guards is adding a seventh status and having it print its
  // raw name in one surface and a friendly one in the other -- or, worse, fall
  // through a `default` nobody notices. `exhausted` already cost a week by
  // being read as failure; a status nobody translated would do the same.
  const read = (await import('node:fs/promises')).readFile;
  const loop = await read(join(import.meta.dirname, 'agent-loop.ts'), 'utf8');

  const declared = /readonly status: ([^;]+);/.exec(loop)?.[1] ?? '';
  const statuses = [...declared.matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  assert.ok(statuses.length >= 6, `found the status union: ${statuses.join(', ')}`);

  const summary = await read(join(import.meta.dirname, 'fanout.ts'), 'utf8');
  const client = await read(join(import.meta.dirname, '..', 'web', 'app.js'), 'utf8');

  for (const s of statuses) {
    assert.match(summary, new RegExp(`case '${s}':`), `summarise() names ${s}`);
    assert.match(client, new RegExp(`case '${s}': return`), `the client names ${s}`);
  }
});

test('the compass names the work, the open state and one next step', async () => {
  const app = await (await import('node:fs/promises')).readFile(
    join(import.meta.dirname, '..', 'web', 'app.js'),
    'utf8',
  );
  // Tolerant of a line break after `say(`: prettier wraps a long call, and a
  // test that fails on formatting reports the wrong thing.
  assert.match(app, /say\(\s*'WHERE'/, 'where the work is');
  assert.match(app, /say\(\s*'OPEN'/, 'what is unfinished');
  assert.match(app, /say\(\s*'NEXT'/, 'exactly one next action');
  // Biggest first: on mu9fjk8v the largest piece of work was the one reported
  // as "exhausted", and it is the one most worth reading.
  assert.match(app, /sort\(\(a, b\) => \(b\.added \?\? 0\) - \(a\.added \?\? 0\)\)/);
});

test('a reopened session gets the compass too', async () => {
  // Measured 2026-09-20: the compass was drawn only on `fanout-done`, so a
  // session reopened the next day -- exactly when "what did these five do"
  // gets asked -- showed lanes and no verdict at all. Reading it live is the
  // easy case; reading it later is the one that matters.
  const app = await (await import('node:fs/promises')).readFile(
    join(import.meta.dirname, '..', 'web', 'app.js'),
    'utf8',
  );
  assert.match(app, /r\.t === 'outcome'[\s\S]{0,600}compass\(/, 'replay draws it from the records');
  assert.match(app, /settled\.push\(/, 'worker records are gathered for it');
});

test('the compass reads the live shape and the stored one', async () => {
  // The live event nests the measurement under `work`; the record stores it
  // flat. A reader that knows only the shape its author tested is how the
  // reopened view silently shows zeros.
  const app = await (await import('node:fs/promises')).readFile(
    join(import.meta.dirname, '..', 'web', 'app.js'),
    'utf8',
  );
  assert.match(app, /r\.work\?\.added \?\? r\.added/, 'lines, either shape');
  assert.match(app, /r\.work\?\.files\?\.length \?\? r\.fileCount/, 'file count, either shape');
});

test('the work route refuses a branch that is not a fan-out branch', async () => {
  // This daemon runs shell commands, and a path taken from a query string is
  // the shape of a traversal bug.
  const src = await (await import('node:fs/promises')).readFile(
    join(import.meta.dirname, 'daemon.ts'),
    'utf8',
  );
  const route = /if \(path === '\/api\/work'\)[\s\S]*?\n    \}/.exec(src)?.[0] ?? '';
  assert.notEqual(route, '', 'the route exists');
  assert.match(route, /startsWith\('fanout\/'\)/, 'it checks the prefix');
  assert.match(route, /snap\.workDir/, 'and reads the repo from the session, not from cwd');
});
