/**
 * The composer's branch bar: commit, merge, ship it -- and ship it SELECTIVE.
 *
 * Three kinds of proof, kept apart because they prove different things:
 *
 *   - source assertions on web/, for the layout properties a refactor breaks
 *     quietly (the one-line box, the bar outside the card, the glyph);
 *   - throwaway git repositories, made by git rather than described, for what
 *     is waiting to ship and what the bar reports;
 *   - a real daemon with a FAKE queue script that records its arguments, for
 *     the property that matters most: a branch that is not waiting never
 *     reaches the queue. Measured 2026-09-24: until now the button submitted a
 *     ship-it naming no branch, and the worker published everything in
 *     development.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, access, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

import { waitingForShip, productionBranch, builtOnProduction, prepareBackmerge, removeLandedBackmerges, dirtyCount, gitFailed, repoIdentity } from './worktree.ts';
import { chooseShipBranches, isPartialShip, isProductionBackmerge, COMMIT_INSTRUCTION, Daemon } from './daemon.ts';
import { submitShipIt } from './jobq.ts';
import { Store } from './state.ts';
import type { Provider } from './providers.ts';

const read = (...p: string[]) => readFile(join(process.cwd(), ...p), 'utf8');

// ------------------------------------------------------------------- source

test('the input is one line tall, with no floor under it', async () => {
  const app = await read('web', 'app.js');
  const css = await read('web', 'app.css');
  assert.match(app, /<textarea data-input rows="1"/, 'one row');
  assert.equal(/min-height: 84px/.test(css), false, 'the desktop floor is gone');
  assert.equal(/textarea \{ min-height: 68px/.test(css), false, 'and the phone one');
  // Eight lines at most (owner, 2026-10-11), and never more than 40vh.
  assert.match(css, /max-height: min\(40vh, calc\(8 \* 1\.55em \+ 19px\)\)/, 'the ceiling is eight lines');

  const grow = app.slice(app.indexOf('function grow('));
  // Line endings are CRLF in a Windows checkout, so both are allowed.
  const body = grow.slice(0, grow.search(/\n {2}\}\r?\n/) + 4);
  assert.match(body, /visualViewport\?\.height \?\? window\.innerHeight/, 'capped against what is visible');
  assert.match(body, /\* 0\.4/, 'at 40% of it');
  assert.match(body, /style\.height = 'auto'/, 'and reset first, so it can shrink');
});

test('the branch bar sits before the card, and ship it is not in the tool row', async () => {
  const app = await read('web', 'app.js');
  const bar = app.indexOf('data-branch>');
  const form = app.indexOf('<form class="fo-composer"');
  assert.notEqual(bar, -1, 'the bar exists');
  assert.ok(bar < form, 'directly before the form');
  assert.equal(app.slice(bar, form).includes('<form'), false, 'with nothing form-like between');

  const toolsAt = app.indexOf('<div class="fo-tools">');
  const tools = app.slice(toolsAt, app.indexOf('</form>', toolsAt));
  assert.equal(tools.includes('pill-ship'), false, 'ship it is nowhere near Send');
  assert.equal(app.includes('class="fo-pills"'), false, 'the corner pills are gone from the card');

  for (const act of ['pill-commit', 'pill-merge', 'pill-ship', 'pill-preview']) {
    assert.match(app, new RegExp(`data-act="${act}"`), `${act} exists`);
  }
});

test('the preview glyph is an inline data URI', async () => {
  const css = await read('web', 'app.css');
  assert.match(css, /--fo-glyph-preview:\s*url\("data:image\/svg\+xml,/, 'inline, fetched from nowhere');
  assert.match(css, /mask:\s*var\(--fo-glyph-preview\)/, 'and something wears it');
});

test('no backtick inside the shell template', async () => {
  // client-nan.test.ts proves the same from the other side (every element
  // survives); this names the cause directly for the markup added here.
  const app = await read('web', 'app.js');
  const start = app.indexOf('root.innerHTML = `') + 'root.innerHTML = `'.length;
  const end = app.indexOf('\n  `;', start);
  const tpl = app.slice(start, end);
  assert.equal(tpl.includes('`'), false);
  assert.ok(tpl.includes('data-branch'), 'and the bar is inside the part that survives');
});

test('the commit button sends the daemon\'s exact words', async () => {
  // The daemon records COMMIT_INSTRUCTION as the user turn; the panel draws
  // its own copy live. Two copies that drift would show one thing now and
  // another on reopen.
  const app = await read('web', 'app.js');
  const at = app.indexOf('const COMMIT_TEXT =');
  const src = app.slice(at, at + app.slice(at).search(/;\r?\n/));
  const parts = [...src.matchAll(/'([^']*)'/g)].map((m) => m[1]).join('');
  assert.equal(parts, COMMIT_INSTRUCTION);
  assert.match(COMMIT_INSTRUCTION, /Stage each file by name/);
  assert.match(COMMIT_INSTRUCTION, /Do not merge, do not push/);
});

test('the mode menu names each switch\'s scope', async () => {
  const app = await read('web', 'app.js');
  const menu = app.match(/<details[^>]*data-menu="mode"[\s\S]*?<\/details>/)?.[0] ?? '';
  const fresh = menu.indexOf('For new sessions');
  const here = menu.indexOf('This session');
  assert.ok(fresh !== -1 && here !== -1, 'both headings exist');
  assert.ok(fresh < menu.indexOf('data-act="auto"') && menu.indexOf('data-act="proof"') < here, 'Auto and Proof are for new sessions');
  assert.ok(here < menu.indexOf('data-act="plan-mode"') && here < menu.indexOf('data-act="desktop"'), 'Plan and Desktop are this one');
  assert.match(app, /<option value="">Any model<\/option>/, 'and the model picker no longer says a second "Auto"');
});

// ---------------------------------------------------------------- git repos

type G = (...args: string[]) => SpawnSyncReturns<string>;

async function repo(prefix: string): Promise<{ dir: string; g: G }> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const g: G = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'first');
  g('branch', 'development');
  return { dir, g };
}

/** A branch with one commit, merged into development in git's own wording. */
async function mergeIn(dir: string, g: G, branch: string, file: string, base = 'development'): Promise<void> {
  if (g('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).status === 0) g('checkout', '-q', branch);
  else g('checkout', '-q', '-b', branch, base);
  await writeFile(join(dir, file), `${branch} ${file}`, 'utf8');
  g('add', file);
  g('commit', '-qm', `work on ${branch}`);
  g('checkout', '-q', 'development');
  g('merge', '--no-ff', '-q', branch, '-m', `Merge branch '${branch}' into development`);
}

test('waitingForShip: two merges into development are both waiting', async () => {
  const { dir, g } = await repo('senka-ship-');
  // Both cut from main, so neither carries the other.
  await mergeIn(dir, g, 'feat/a', 'b.txt', 'main');
  await mergeIn(dir, g, 'feat/b', 'c.txt', 'main');

  const q = await waitingForShip(dir, 'main', 'development');
  assert.ok(q !== null);
  const w = q.waiting;
  assert.deepEqual(w.map((r) => r.branch).sort(), ['feat/a', 'feat/b']);
  assert.equal(q.skippedMerges, 0);
  assert.equal(q.aheadCount, 4, 'two work commits and two merges');
  for (const r of w) {
    assert.deepEqual(r.carries, [], `${r.branch} carries nothing`);
    assert.equal(r.unverified, false);
    assert.match(r.merge, /^[0-9a-f]{40}$/, 'the merge commit');
    assert.equal(g('rev-parse', `${r.merge}^2`).stdout.trim(), r.tip, 'tip is its second parent');
    assert.ok(Number.isFinite(Date.parse(r.at)));
  }
});

test('waitingForShip: a branch already promoted to main is not offered again', async () => {
  const { dir, g } = await repo('senka-ship-');
  await mergeIn(dir, g, 'feat/a', 'b.txt');
  await mergeIn(dir, g, 'feat/b', 'c.txt');
  // Promote feat/a alone -- the selective path this whole change exists for.
  g('checkout', '-q', 'main');
  g('merge', '--no-ff', '-q', 'feat/a', '-m', "Merge branch 'feat/a'");
  g('checkout', '-q', 'development');

  const w = await waitingForShip(dir, 'main', 'development');
  assert.deepEqual(w?.waiting.map((r) => r.branch), ['feat/b']);
  assert.deepEqual(w?.waiting[0]?.carries, [], 'an ancestor already in main is not carried');
});

test('waitingForShip: the same branch merged twice is one row, the newest', async () => {
  const { dir, g } = await repo('senka-ship-');
  await mergeIn(dir, g, 'feat/b', 'c.txt');
  await mergeIn(dir, g, 'feat/b', 'd.txt');
  const newest = g('rev-parse', 'development').stdout.trim();

  const w = await waitingForShip(dir, 'main', 'development');
  assert.equal(w?.waiting.length, 1);
  assert.equal(w?.waiting[0]?.merge, newest, 'the later merge, whose tip a promotion would carry');
});

test('waitingForShip: a subject git did not write is skipped, never guessed', async () => {
  const { dir, g } = await repo('senka-ship-');
  await mergeIn(dir, g, 'feat/a', 'b.txt');
  g('commit', '--amend', '-qm', 'tidied things up');
  const q = await waitingForShip(dir, 'main', 'development');
  assert.deepEqual(q?.waiting, []);
  // ...but COUNTED, so the sheet does not claim nothing is waiting.
  assert.equal(q?.skippedMerges, 1);
  assert.ok((q?.aheadCount ?? 0) > 0);
});

test('waitingForShip: a branch cut after another was merged CARRIES it', async () => {
  // The ancestor drag: x is cut from a development that already holds a, so
  // promoting x's tip promotes a as well, ticked or not.
  const { dir, g } = await repo('senka-carry-');
  await mergeIn(dir, g, 'feat/a', 'b.txt');
  await mergeIn(dir, g, 'feat/x', 'x.txt');

  const q = await waitingForShip(dir, 'main', 'development');
  const x = q?.waiting.find((r) => r.branch === 'feat/x');
  const a = q?.waiting.find((r) => r.branch === 'feat/a');
  assert.deepEqual(x?.carries, ['feat/a']);
  assert.deepEqual(a?.carries, [], 'and not the other way round');
});

test('waitingForShip: git failing answers null, never an empty list', async () => {
  const { dir } = await repo('senka-shipfail-');
  assert.equal(await waitingForShip(dir, 'no-such-ref', 'development'), null);
  assert.equal(await waitingForShip(await mkdtemp(join(tmpdir(), 'senka-notrepo-')), 'main', 'development'), null);
});

test('productionBranch and dirtyCount say "git failed" rather than a false fact', async () => {
  // Outside a repository rev-parse exits 128, not 1: that is git failing,
  // not "this repository has no production branch".
  const plain = await mkdtemp(join(tmpdir(), 'senka-notrepo-'));
  const p = await productionBranch(plain, 'development');
  assert.ok(gitFailed(p), `expected an error, got ${JSON.stringify(p)}`);

  assert.equal(await dirtyCount(plain), 'not-a-repo', 'git says so in its own words');

  // Inside a repository, a corrupt index makes status fail for a reason that
  // is NOT "not a repository".
  const { dir } = await repo('senka-badindex-');
  await writeFile(join(dir, '.git', 'index'), 'garbage', 'utf8');
  const d = await dirtyCount(dir);
  assert.ok(gitFailed(d), `expected an error, got ${JSON.stringify(d)}`);
});

test('productionBranch: none when main is also the integration branch', async () => {
  const { dir } = await repo('senka-prod-');
  assert.equal(await productionBranch(dir, 'development'), 'main');
  // Senka's own shape: no development, main is both.
  assert.equal(await productionBranch(dir, 'main'), 'none');
});

test('production backmerge is the one allowed production-based branch into integration', () => {
  assert.equal(isProductionBackmerge('main', 'development', 'main'), true);
  assert.equal(isProductionBackmerge('feat/x', 'development', 'main'), false);
  assert.equal(isProductionBackmerge('main', 'main', 'none'), false);
});

test('a partial ship is every promotion except integration\'s own tip', () => {
  assert.equal(isPartialShip('ship/development-8172e5f7', 'development'), false, 'Ship it of everything');
  assert.equal(isPartialShip('development', 'development'), false);
  assert.equal(isPartialShip('ship/only-wip-session-cb9327ac-b7e8d97f', 'development'), true);
  assert.equal(isPartialShip('ship/fix-copilot-mcp-bridge-f4f48f01', 'development'), true, 'one ticked branch');
  assert.equal(isPartialShip('ship/development-tools-8172e5f7', 'development'), true, 'a branch named development-tools is not integration');
  assert.equal(isPartialShip('wip/session-02da8d3d', 'development'), true, 'a branch landed into main directly');
});

test('builtOnProduction: a branch cut from main carries main-only commits into development', async () => {
  const { dir, g } = await repo('senka-onprod-');
  // A copy that reached main without development (a ship-only pick).
  g('checkout', '-q', 'main');
  await writeFile(join(dir, 'pick.txt'), 'pick', 'utf8');
  g('add', 'pick.txt');
  g('commit', '-qm', 'picked onto main');
  g('checkout', '-q', '-b', 'ship/x', 'main');
  await writeFile(join(dir, 'x.txt'), 'x', 'utf8');
  g('add', 'x.txt');
  g('commit', '-qm', 'own work');
  g('checkout', '-q', '-b', 'feat/y', 'development');
  await writeFile(join(dir, 'y.txt'), 'y', 'utf8');
  g('add', 'y.txt');
  g('commit', '-qm', 'y work');

  const carried = await builtOnProduction(dir, 'ship/x', 'development', 'main');
  if (gitFailed(carried)) throw new Error(carried.error);
  assert.deepEqual(carried.map((l) => l.replace(/^\S+ /, '')), ['picked onto main'], 'only the main-only copy, not the own work');
  assert.deepEqual(await builtOnProduction(dir, 'feat/y', 'development', 'main'), [], 'a branch from development carries nothing');
});

/**
 * Measured 2026-11-08 (job eabd4d7f): after a "Ship only this" the backmerge was
 * queued as `main` itself and ran in the folder holding main; the orchestrator
 * refused it ("Stojis na zasticenoj grani 'main'") on every retry.
 */
test('a backmerge gets its own branch and folder at production tip; integration is not touched', async () => {
  const { dir, g } = await repo('senka-backmerge-');
  // main and development disagree on a.txt: the merge the queue will run conflicts.
  g('checkout', '-q', 'development');
  await writeFile(join(dir, 'a.txt'), 'dev', 'utf8');
  g('commit', '-qam', 'dev edit');
  g('checkout', '-q', 'main');
  await writeFile(join(dir, 'a.txt'), 'picked', 'utf8');
  g('commit', '-qam', 'picked onto main');
  const devBefore = g('rev-parse', 'development').stdout.trim();
  const mainTip = g('rev-parse', 'main').stdout.trim();

  const made = await prepareBackmerge(dir, 'main');
  if ('error' in made) throw new Error(made.error);
  assert.equal(made.branch, `backmerge/main-${mainTip.slice(0, 8)}`);
  const inIt = (...args: string[]) => spawnSync('git', args, { cwd: made.dir, encoding: 'utf8' }).stdout.trim();
  assert.equal(inIt('branch', '--show-current'), made.branch, 'the queue merges from a folder on the backmerge branch, not on main');
  assert.equal(inIt('rev-parse', 'HEAD'), mainTip);
  assert.ok(isProductionBackmerge(made.branch, 'development', 'main'), 'exempt from the built-on-production refusal');
  assert.ok(!isProductionBackmerge('backmerge/main-x', 'main', 'main'));
  assert.deepEqual(await prepareBackmerge(dir, 'main'), made, 'the same tip twice is the same branch and folder');

  // Not landed (the conflict stopped it): development is as it was, and the branch stays for a retry.
  assert.equal(await removeLandedBackmerges(dir, 'main', 'development'), null);
  assert.equal(g('rev-parse', 'development').stdout.trim(), devBefore, 'development untouched');
  assert.equal(g('rev-parse', '--verify', '--quiet', `refs/heads/${made.branch}`).status, 0, 'kept for Try again');
  await access(made.dir);
});

test('a backmerge that landed is removed with its folder', async () => {
  const { dir, g } = await repo('senka-backmerge-landed-');
  await writeFile(join(dir, 'pick.txt'), 'pick', 'utf8');
  g('add', 'pick.txt');
  g('commit', '-qm', 'picked onto main');
  const made = await prepareBackmerge(dir, 'main');
  if ('error' in made) throw new Error(made.error);
  g('checkout', '-q', 'development');
  g('merge', '-q', '--no-ff', made.branch, '-m', 'backmerge');
  assert.equal(await removeLandedBackmerges(dir, 'main', 'development'), null);
  assert.equal(g('rev-parse', '--verify', '--quiet', `refs/heads/${made.branch}`).status, 1, 'branch deleted');
  await assert.rejects(access(made.dir), 'folder removed');
});

// ------------------------------------------------------------- pure decision

test('chooseShipBranches refuses empty, unknown and nameless; dedupes the rest', () => {
  const waiting = [{ branch: 'feat/a' }, { branch: 'feat/b' }];
  assert.equal(chooseShipBranches([], waiting, 'development').ok, false, 'empty list');
  assert.equal(chooseShipBranches(undefined, waiting, 'development').ok, false, 'no list at all');
  assert.equal(chooseShipBranches(['feat/zzz'], waiting, 'development').ok, false, 'a name not waiting');
  assert.equal(chooseShipBranches(['feat/a', 'feat/zzz'], waiting, 'development').ok, false, 'one bad name refuses all');
  assert.equal(chooseShipBranches([''], waiting, 'development').ok, false, 'a blank name');
  const ok = chooseShipBranches(['feat/b', 'feat/a', 'feat/b'], waiting, 'development');
  assert.deepEqual(ok, { ok: true, branches: ['feat/b', 'feat/a'] });

  // Ancestor drag: x carries a. x alone is refused, naming a; x with a passes.
  const drag = [{ branch: 'feat/a', carries: [] }, { branch: 'feat/x', carries: ['feat/a'] }];
  const alone = chooseShipBranches(['feat/x'], drag, 'development');
  assert.equal(alone.ok, false);
  assert.match(alone.ok ? '' : alone.error, /feat\/a/);
  assert.deepEqual(chooseShipBranches(['feat/x', 'feat/a'], drag, 'development'), { ok: true, branches: ['feat/x', 'feat/a'] });
  assert.equal(chooseShipBranches(['feat/a'], drag, 'development').ok, true, 'the ancestor alone carries nothing');
});

test('submitShipIt refuses a name with whitespace before anything runs', async () => {
  // The script path does not exist: reaching the spawn would answer a
  // different error, so a refusal here proves the check came first.
  const cfg = { scriptPath: join(tmpdir(), 'no-such-jobq.ps1'), repoDir: tmpdir() };
  const r = await submitShipIt(cfg, ['feat/a', 'feat b']);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.output, /not a branch name/);
  const none = await submitShipIt(cfg, []);
  assert.equal(none.ok, false);
});

// ------------------------------------------------------------ real daemon

const silent: Provider = {
  id: 'silent',
  capabilities: [],
  async send() {
    return { text: '', toolCalls: [], stop: 'end' as const };
  },
};

/** A stand-in for jobq.ps1 that records every call and accepts it. */
async function fakeQueue(): Promise<{ scriptPath: string; log: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-fakeq-'));
  const log = join(dir, 'calls.txt');
  const scriptPath = join(dir, 'jobq.ps1');
  await writeFile(
    scriptPath,
    `if ($args[0] -eq 'list') { Write-Output '[]'; exit 0 }\r\nAdd-Content -Encoding utf8 -Path '${log}' -Value ($args -join '|')\r\nWrite-Output 'Primljeno: 0001-ship-it'\r\n`,
    'utf8',
  );
  return { scriptPath, log };
}

test('ship it offers and ships a waiting branch of ANOTHER repository of the task, through that repository\'s own queue', async () => {
  // Measured 2026-10-27: a Stvorio branch of a Senka session waited for ship
  // it, and the sheet said nothing was waiting -- it read only the own repo.
  const own = await repo('senka-shipo-own-');
  const other = await repo('senka-shipo-other-');
  await mergeIn(other.dir, other.g, 'feat/s', 's.txt');
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-shipo-wt-')), 'wt');
  own.g('worktree', 'add', '-q', '-b', 'wip/own', wt, 'development');
  const q = await fakeQueue();

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-shipo-state-'));
  // The pinned queue serves only the other repository; the own one has none and no mq.
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system', jobq: { scriptPath: q.scriptPath, repoDir: other.dir } });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const store = new Store(stateRoot);
    const id = await store.create('two repos', own.dir, []);
    const at = new Date().toISOString();
    // Moved into its own worktree: that folder must not be mistaken for the other repository.
    await store.append(id, { t: 'moved', at, workDir: wt, branch: 'wip/own' });
    await store.append(id, { t: 'repo', at, repo: other.dir, dir: other.dir, branch: 'feat/s' });

    const w = (await (await fetch(`${base}/api/session/${id}/ship-it/waiting`)).json()) as {
      ok: boolean; repos: { index: number; ok: boolean; production?: string; waiting?: { branch: string; origin: string }[] }[];
    };
    assert.equal(w.ok, false, 'the own repository has no ship path here');
    assert.equal(w.repos.length, 1, JSON.stringify(w));
    assert.equal(w.repos[0]?.ok, true, JSON.stringify(w.repos[0]));
    assert.equal(w.repos[0]?.production, 'main');
    assert.deepEqual(w.repos[0]?.waiting?.map((r) => [r.branch, r.origin]), [['feat/s', 'current']]);

    const ship = async (body: unknown) =>
      (await (await fetch(`${base}/api/session/${id}/ship-it`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()) as {
        ok: boolean; error?: string; jobId?: string;
      };
    assert.equal((await ship({ branches: ['feat/s'], repo: 5 })).ok, false, 'a repository the session does not have');
    assert.equal((await ship({ branches: ['feat/s'] })).ok, false, 'without `repo` it is the own repository, which has no ship path');
    await assert.rejects(access(q.log), 'the queue was never called by a refusal');
    const good = await ship({ branches: ['feat/s'], repo: 0 });
    assert.equal(good.ok, true, JSON.stringify(good));
    const calls = (await readFile(q.log, 'utf8')).trim().split(/\r?\n/);
    assert.equal(calls.length, 1);
    assert.match(calls[0] ?? '', /\|-Type\|ship-it\|-ShipItPhrase\|-Branch\|feat\/s$/);
  } finally {
    await close();
  }
});

test('ship-it POST: a branch not waiting is refused and NOTHING is submitted; a waiting one is one job', async () => {
  const { dir, g } = await repo('senka-shipd-');
  await mergeIn(dir, g, 'feat/a', 'b.txt');
  await mergeIn(dir, g, 'feat/b', 'c.txt');
  const q = await fakeQueue();

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-shipd-state-'));
  const daemon = new Daemon({
    port: 0, stateRoot, providers: [silent], system: 'test system',
    jobq: { scriptPath: q.scriptPath, repoDir: dir },
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const id = await new Store(stateRoot).create('ship', dir, []);
    const ship = async (branches: unknown) =>
      (await (await fetch(`${base}/api/session/${id}/ship-it`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ branches }),
      })).json()) as { ok: boolean; error?: string; jobId?: string };

    const waiting = (await (await fetch(`${base}/api/session/${id}/ship-it/waiting`)).json()) as {
      ok: boolean; integration: string; production: string; waiting: { branch: string }[];
    };
    assert.equal(waiting.ok, true);
    assert.equal(waiting.production, 'main');
    assert.deepEqual(waiting.waiting.map((w) => w.branch).sort(), ['feat/a', 'feat/b']);

    const bad = await ship(['feat/zzz']);
    assert.equal(bad.ok, false, 'a name nobody offered');
    assert.match(bad.error ?? '', /not waiting/);
    const empty = await ship([]);
    assert.equal(empty.ok, false, 'an empty list');
    // feat/b was cut from a development that already held feat/a, so its tip
    // carries feat/a. Ticking b alone would ship a unticked: refused, naming a.
    const dragged = await ship(['feat/b']);
    assert.equal(dragged.ok, false, 'a ticked branch that carries an unticked one');
    assert.match(dragged.error ?? '', /carry feat\/a/);
    await assert.rejects(access(q.log), 'and the queue was never called');

    const good = await ship(['feat/a', 'feat/b']);
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal(good.jobId, '0001-ship-it');
    const calls = (await readFile(q.log, 'utf8')).trim().split(/\r?\n/);
    assert.equal(calls.length, 1, 'ONE job for both branches');
    assert.match(calls[0] ?? '', /\|-Type\|ship-it\|-ShipItPhrase\|-Branch\|feat\/a feat\/b$/, 'names space-joined');
  } finally {
    await close();
  }
});

test('ship-it deletion preflight queues nothing without approval and continues with only ticked optional deletions', async () => {
  const { dir, g } = await repo('senka-ship-delete-');
  await mergeIn(dir, g, 'feat/delete', 'delete.txt');
  const plannerDir = join(dir, 'scripts', 'ship');
  await mkdir(plannerDir, { recursive: true });
  await writeFile(join(plannerDir, 'ship.mjs'), `
console.log(JSON.stringify({ base: 'base-commit', head: 'head-commit', destructive_items: [
  { id: 'edge-function:a', kind: 'edge-function', path: 'supabase/functions/a', reason: 'delete a', source: 'selected diff', required: false },
  { id: 'edge-function:b', kind: 'edge-function', path: 'supabase/functions/b', reason: 'delete b', source: 'selected diff', required: false }
] }));
`, 'utf8');
  // the preflight reads the planner from the integration commit, not the checkout's files
  g('add', 'scripts/ship/ship.mjs');
  g('commit', '-qm', 'planner');
  const q = await fakeQueue();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-ship-delete-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system', jobq: { scriptPath: q.scriptPath, repoDir: dir } });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const id = await new Store(stateRoot).create('delete ship', dir, []);
    const send = async (destructiveApproval?: unknown) =>
      (await (await fetch(`${base}/api/session/${id}/ship-it`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ branches: ['feat/delete'], ...(destructiveApproval === undefined ? {} : { destructiveApproval }) }),
      })).json()) as {
        ok: boolean;
        needsDestructiveApproval?: boolean;
        deletionPlan?: { id: string; items: { id: string }[] };
        jobId?: string;
      };

    const held = await send();
    assert.equal(held.ok, false);
    assert.equal(held.needsDestructiveApproval, true);
    assert.deepEqual(held.deletionPlan?.items.map((x) => x.id), ['edge-function:a', 'edge-function:b']);
    await assert.rejects(access(q.log), 'nothing reaches the queue before the owner answers');

    const continued = await send({ planId: held.deletionPlan?.id, items: ['edge-function:a'] });
    assert.equal(continued.ok, true, JSON.stringify(continued));
    const call = await readFile(q.log, 'utf8');
    assert.match(call, /-ApprovedDestructive\|edge-function:a/);
    assert.doesNotMatch(call, /edge-function:b/);
    assert.match(call, /-ApprovalBy\|owner/);
  } finally {
    await close();
  }
});

test('/branch: a dirty file counts, a commit clears it and puts one ahead', async () => {
  const { dir, g } = await repo('senka-bar-');
  g('checkout', '-q', '-b', 'feat/bar', 'development');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-bar-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [silent], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const id = await new Store(stateRoot).create('bar', dir, []);
    const facts = async () =>
      (await (await fetch(`${base}/api/session/${id}/branch`)).json()) as Record<string, unknown>;

    await writeFile(join(dir, 'new.txt'), 'x', 'utf8');
    const before = await facts();
    assert.equal(before['branch'], 'feat/bar');
    assert.equal(before['target'], 'development');
    assert.equal(before['dirty'], 1);
    assert.equal(before['ahead'], 0);
    // No queue on this daemon: ship it is off, and says why in words.
    assert.equal(before['canShip'], false);
    assert.match(String(before['shipReason']), /no merge queue/);

    g('add', 'new.txt');
    g('commit', '-qm', 'the new file');
    const after = await facts();
    assert.equal(after['dirty'], 0);
    assert.equal(after['ahead'], 1);
    assert.equal(after['merged'], null, 'not on the integration branch, so no merge is claimed');

    // A folder that is not a repository answers nulls, not an error.
    const plain = await new Store(stateRoot).create('plain', await mkdtemp(join(tmpdir(), 'senka-plain-')), []);
    const p = (await (await fetch(`${base}/api/session/${plain}/branch`)).json()) as Record<string, unknown>;
    assert.equal(p['ok'], true);
    assert.equal(p['branch'], null);
    assert.equal(p['dirty'], null);
  } finally {
    await close();
  }
});

test('repoIdentity: one answer for a repo and its worktree, notRepo only when git says so, stderr never compared', async () => {
  const { dir, g } = await repo('senka-ident-');
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-ident-wt-')), 'w');
  g('worktree', 'add', '-q', wt, '-b', 'feat/w', 'development');

  const a = await repoIdentity(dir);
  const b = await repoIdentity(wt);
  assert.ok('repo' in a && 'repo' in b, 'both are repositories');
  assert.equal(a.repo, b.repo, 'the worktree is the same repository');
  assert.equal(/\.git$/i.test(a.repo), true, 'and the identity is the shared .git, not text from stderr');

  const plain = await repoIdentity(await mkdtemp(join(tmpdir(), 'senka-ident-plain-')));
  assert.ok('notRepo' in plain, 'a plain folder is not a repository, in git\'s own words');

  const gone = await repoIdentity(join(tmpdir(), 'senka-ident-does-not-exist-' + Date.now()));
  assert.ok('error' in gone, 'a folder that does not exist is a FAILURE, not "not a repository"');
});

test('preview belongs to ONE repository: its worktrees get it, any other repository is told it has none', async () => {
  // Measured 2026-09-24: pressing preview in a Senka session opened Stvorio's
  // 8080, because the address was machine-wide.
  const home = await repo('senka-prev-home-');
  const other = await repo('senka-prev-other-');
  const wt = join(await mkdtemp(join(tmpdir(), 'senka-prev-wt-')), 'x');
  home.g('worktree', 'add', '-q', wt, '-b', 'feat/x', 'development');

  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-prev-state-'));
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [silent],
    system: 'test system',
    // Nothing listens here: "up" is false, which is fine -- the property under
    // test is WHICH sessions are given the address at all.
    previewUrl: 'http://127.0.0.1:9/',
    previewRepoDir: home.dir,
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const ask = async (sid: string) =>
    (await (await fetch(`${base}/api/preview?session=${sid}`)).json()) as Record<string, unknown>;
  try {
    const store = new Store(stateRoot);
    const inHome = await ask(await store.create('home', home.dir, []));
    assert.equal(inHome['url'], 'http://127.0.0.1:9/', 'the preview repository gets the address');
    assert.equal(inHome['foreign'], undefined);

    const inWorktree = await ask(await store.create('wt', wt, []));
    assert.equal(inWorktree['url'], 'http://127.0.0.1:9/', 'and so does a worktree of it');

    const inOther = await ask(await store.create('other', other.dir, []));
    assert.equal(inOther['url'], null, 'another repository is NOT sent to it');
    assert.equal(inOther['foreign'], true);
    assert.match(String(inOther['error']), /no preview server/, 'and is told why');

    const plain = await ask(await store.create('plain', await mkdtemp(join(tmpdir(), 'senka-prev-plain-')), []));
    assert.equal(plain['url'], null, 'a folder outside any repository is not sent to it either');

    // A session that was named but cannot be read is refused: a check that
    // could not run is not a pass.
    const unknown = await ask('00000000-0000-4000-8000-000000000000');
    assert.equal(unknown['url'], null, 'an unknown session is not handed the address');
    assert.match(String(unknown['error']), /unknown session/);
    const bogus = await ask('..%2F..%2Fx');
    assert.equal(bogus['url'], null, 'nor is something that is not a session id');

    const noSession = (await (await fetch(`${base}/api/preview`)).json()) as Record<string, unknown>;
    assert.equal(noSession['url'], 'http://127.0.0.1:9/', 'with no session there is nothing to compare: machine-wide, as before');
  } finally {
    await close();
  }
});

test('commit POST refuses a session mid-turn with 409 and starts nothing', async () => {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-commit-'));
  let release: () => void = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let calls = 0;
  // A signal, not a poll: under the full suite the first commit took 10 s to
  // reach the worker and a 2 s poll gave up (TODO -155).
  let reachedWorker: () => void = () => {};
  const reached = new Promise<void>((r) => { reachedWorker = r; });
  const slow: Provider = {
    id: 'slow',
    capabilities: [],
    async send() {
      calls++;
      reachedWorker();
      await held;
      return { text: 'ok', toolCalls: [], stop: 'end' as const };
    },
  };
  const daemon = new Daemon({ port: 0, stateRoot, providers: [slow], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const id = await new Store(stateRoot).create('c', process.cwd(), []);
    // The first commit takes the session's turn and is held open.
    const first = fetch(`${base}/api/session/${id}/commit`, { method: 'POST', body: '{}' });
    await Promise.race([reached, new Promise((r) => setTimeout(r, 60_000))]);
    assert.ok(calls > 0, 'the first commit reached the worker through the ordinary send path');

    const second = await fetch(`${base}/api/session/${id}/commit`, { method: 'POST', body: '{}' });
    assert.equal(second.status, 409);
    assert.equal(((await second.json()) as { ok: boolean }).ok, false);

    release();
    assert.equal((await first).status, 200);
    const snap = await new Store(stateRoot).load(id);
    const users = (snap?.records ?? []).filter((r) => (r as { t: string }).t === 'user');
    assert.equal(users.length, 1, 'one turn, not two');
    assert.equal((users[0] as { text: string }).text, COMMIT_INSTRUCTION, 'logged as the fixed instruction');
  } finally {
    release();
    await close();
  }
});
