/**
 * A Playbook about a KIND of work, not one repository, runs where the owner
 * points it -- and the worker is told where that is.
 *
 * Measured 2026-09-29: "To-do: kritičnih 10" had `senka` saved as its folder.
 * The owner clicked it, chose the Stvorio items, and the worker searched
 * Documents, Downloads and the home folder for a `stvorio-development` repo it
 * had no path for -- and could not have changed anything there anyway, since
 * writes are fenced to the session's own folder. Behind that, the Playbook's
 * brief never reached the worker at all: `buildContext` was called without it.
 *
 * Proven the way playbook-click.test.ts proves the click: the daemon over real
 * HTTP, the panel against its own source.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import type { Provider, Turn } from './providers.ts';

const app = (): Promise<string> => readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');

async function repo(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const g = (...a: string[]): unknown => spawnSync('git', a, { cwd: dir, encoding: 'utf8' });
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  g('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'a.txt'), 'one', 'utf8');
  g('add', 'a.txt');
  g('commit', '-qm', 'init');
  return dir;
}

const lower = (s: unknown): string => String(s).toLowerCase();

async function start(stateRoot: string, provider: Provider, rulesFile?: string, todoFile?: string) {
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    ...(todoFile === undefined ? {} : { todoFile }),
    providers: [provider],
    system: 'test system',
    ...(rulesFile === undefined ? {} : { knowledge: { rulesFile, skillsDir: join(stateRoot, 'no-skills') } }),
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const create = async (body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }> => {
    const r = await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ goal: 'Run the selected Playbook', doneWhen: 'The Playbook outcome is complete and checked', ...body }),
    });
    return { status: r.status, json: (await r.json()) as Record<string, unknown> };
  };
  return { base, close, create };
}

const quiet: Provider = {
  id: 'stub',
  capabilities: [],
  async send(): Promise<Turn> {
    return { text: 'on it', toolCalls: [], stop: 'end' };
  },
};

test('a Playbook with no folder opens in the folder the picker sent; one with a folder keeps its own', async () => {
  const stvorio = await repo('senka-pb-stvorio-');
  const senka = await repo('senka-pb-senka-');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-pb-repo-state-'));
  await writeFile(
    join(stateRoot, 'playbooks.json'),
    JSON.stringify([
      { id: 'todo', name: 'To-do: kritičnih 10', parent: null, brief: 'b' },
      { id: 'fixed', name: 'Senka release', parent: null, workDir: senka },
    ]),
    'utf8',
  );
  const { close, create } = await start(stateRoot, quiet);

  try {
    const inStvorio = await create({ playbookId: 'todo', pickedWorkDir: stvorio });
    assert.equal(inStvorio.status, 200);
    assert.match(lower(inStvorio.json['workDir']), new RegExp(lower(basename(stvorio))), 'runs where the picker points');

    // The picker moved: the unused row in the OTHER folder is not handed back.
    const inSenka = await create({ playbookId: 'todo', pickedWorkDir: senka });
    assert.notEqual(inSenka.json['id'], inStvorio.json['id'], 'a different folder is a different job');
    assert.match(lower(inSenka.json['workDir']), new RegExp(lower(basename(senka))));

    // Same folder again: that unused row IS reused.
    const again = await create({ playbookId: 'todo', pickedWorkDir: stvorio });
    assert.equal(again.json['id'], inStvorio.json['id']);
    assert.equal(again.json['reused'], true);

    // A folder the owner picked that does not exist is refused, not replaced
    // by the daemon's own folder.
    const bad = await create({ playbookId: 'todo', pickedWorkDir: join(stvorio, 'no-such-folder') });
    assert.equal(bad.status, 400);
    assert.equal(bad.json['ok'], false);

    // A Playbook that names its repository is never moved by the picker.
    const fixed = await create({ playbookId: 'fixed', pickedWorkDir: stvorio });
    assert.match(lower(fixed.json['workDir']), new RegExp(lower(basename(senka))));
  } finally {
    await close();
  }
});

test('System > TODO max sees a clean integration worktree before its first status check and reuses it', async () => {
  const home = await repo('senka-todo-home-');
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git(home, 'branch', 'development');
  git(home, 'switch', '-qc', 'other-task');
  await writeFile(join(home, 'a.txt'), 'other task');
  git(home, 'commit', '-qam', 'other task');
  await writeFile(join(home, 'a.txt'), 'unsaved work');
  await writeFile(join(home, 'notes'), 'private draft');
  const before = git(home, 'status', '--porcelain');
  const state = await mkdtemp(join(tmpdir(), 'senka-todo-state-'));
  await writeFile(join(state, 'playbooks.json'), JSON.stringify([
    { id: 'system', name: 'System', parent: null },
    { id: 'max', name: 'TODO max', parent: 'system', brief: 'Check status before writing.' },
  ]));
  const prompts: string[] = [];
  const { base, close, create } = await start(state, {
    ...quiet,
    async send(_m, _t, system): Promise<Turn> {
      prompts.push(system);
      return { text: 'checked', toolCalls: [], stop: 'end' };
    },
  });
  try {
    const s = await create({ playbookId: 'max', pickedWorkDir: home });
    assert.equal(s.status, 200);
    const id = String(s.json['id']);
    const store = new Store(state);
    let first: string | undefined;
    for (const text of ['Start the Playbook "System > TODO max" now.', 'continue']) {
      const sent = await fetch(`${base}/api/session/${id}/send`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }),
      });
      assert.equal(sent.status, 200, await sent.text());
      const moved = (await store.load(id))?.movedTo;
      assert.ok(moved);
      first ??= moved.dir;
      assert.equal(moved.dir, first);
      assert.match(moved.branch, /^wip\/session-/);
      assert.equal(git(moved.dir, 'branch', '--show-current'), moved.branch);
      assert.equal(git(moved.dir, 'rev-parse', 'HEAD'), git(home, 'rev-parse', 'development'));
      assert.equal(git(moved.dir, 'status', '--porcelain'), '');
      assert.ok(lower(prompts.at(-1)).includes(lower(moved.dir)));
      assert.match(prompts.at(-1) ?? '', /leave the entry open for the owner/);
      assert.match(prompts.at(-1) ?? '', /never wait for it or poll it/);
      assert.doesNotMatch(prompts.at(-1) ?? '', /verify the commit landed before the next change/);
    }
    assert.equal(git(home, 'status', '--porcelain'), before);
    assert.equal(await readFile(join(home, 'a.txt'), 'utf8'), 'unsaved work');
    assert.equal(await readFile(join(home, 'notes'), 'utf8'), 'private draft');
  } finally {
    await close();
  }
});

test('TODO max opens the running session only for the same repo, including simultaneous clicks', async () => {
  const home = await repo('senka-max-click-');
  spawnSync('git', ['branch', 'development'], { cwd: home });
  const other = await repo('senka-max-other-');
  const state = await mkdtemp(join(tmpdir(), 'senka-max-click-state-'));
  await writeFile(join(state, 'playbooks.json'), JSON.stringify([
    { id: 'system', name: 'System', parent: null },
    { id: 'max', name: 'TODO max', parent: 'system', brief: 'Check entries.' },
  ]));
  const gate = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((ready) => { resolve = ready; });
    return { promise, resolve };
  };
  const started = gate();
  const finish = gate();
  let calls = 0;
  const { base, close, create } = await start(state, {
    ...quiet,
    async send() {
      calls++;
      started.resolve();
      await finish.promise;
      return { text: 'checked', toolCalls: [], stop: 'end' };
    },
  });
  const click = (pickedWorkDir = home) => create({ playbookId: 'max', pickedWorkDir });
  try {
    const [first, second] = await Promise.all([click(), click()]);
    const id = first.json['id'];
    assert.ok(id);
    assert.equal(second.json['id'], id);
    const send = () => fetch(`${base}/api/session/${String(id)}/send`, {
      method: 'POST', body: JSON.stringify({ text: 'Start the Playbook "System > TODO max" now.', playbookStart: true }),
    });
    const pending = send();
    await Promise.race([started.promise, pending.then(async r => assert.fail(await r.text()))]);
    const again = await click();
    assert.equal(again.json['id'], id);
    assert.equal(again.json['running'], true);
    assert.equal((await send()).status, 200);
    assert.notEqual((await click(other)).json['id'], id);
    finish.resolve();
    assert.equal((await pending).status, 200);
    assert.equal(calls, 1);
    const next = await click();
    assert.equal(next.status, 200);
    assert.notEqual(next.json['id'], id);
  } finally {
    finish.resolve();
    await close();
  }
});

test('System > TODO max: the daemon holds the run while this repository has open entries with no row (session 13203d22)', async () => {
  const home = await repo('senka-todo-gate-');
  spawnSync('git', ['branch', 'development'], { cwd: home });
  const state = await mkdtemp(join(tmpdir(), 'senka-todo-gate-state-'));
  await writeFile(join(state, 'playbooks.json'), JSON.stringify([
    { id: 'system', name: 'System', parent: null },
    { id: 'max', name: 'TODO max', parent: 'system', brief: 'Work the open entries one by one.' },
  ]));
  const todoFile = join(state, 'TODO.md');
  const entry = (n: number, repoName: string): string[] => [`### -${n}. stavka ${n} (2026-12-26)`, `- **REPO:** ${repoName}`, '- **status:** OTVORENO', ''];
  const list = (...entries: string[][]): string => ['# TODO', '', '## Otvoreno', '', ...entries.flat(), '## Zatvoreno', ''].join('\n');
  await writeFile(todoFile, list(entry(3, 'drugi-repo'), entry(2, basename(home)), entry(1, basename(home))));
  const held: string[] = [];
  const { base, close, create } = await start(state, {
    ...quiet,
    async send(messages): Promise<Turn> {
      const back = messages.map((m) => String(m.content)).filter((c) => c.startsWith('NOT DONE. TODO max:'));
      if (back.length === 0) return { text: 'Rešila sam jednu stavku.', toolCalls: [], stop: 'end' };
      if (held.length === 0) {
        held.push(...back);
        // The rest of the run, as the list then shows it: nothing of this repository is open.
        await writeFile(todoFile, list(entry(3, 'drugi-repo')));
      }
      return { text: 'Lista ovog repoa je obrađena.', toolCalls: [], stop: 'end' };
    },
  }, undefined, todoFile);
  try {
    const s = await create({ playbookId: 'max', pickedWorkDir: home });
    const sent = await fetch(`${base}/api/session/${String(s.json['id'])}/send`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Start the Playbook "System > TODO max" now.' }),
    });
    assert.equal(sent.status, 200, await sent.text());
    assert.equal(held.length, 1, 'the first ending was sent back');
    assert.ok(held[0]?.includes('2 open entries of this repository have no row in docs/todo-max.md yet (next: -2, -1)'), held[0]);
    const records = (await new Store(state).load(String(s.json['id'])))?.records ?? [];
    const outcome = records.findLast((r) => r.t === 'outcome') as { report?: string } | undefined;
    assert.equal(outcome?.report, 'Lista ovog repoa je obrađena.');
  } finally {
    await close();
  }
});

test('the worker receives the brief, its own folder, and the other repositories by path', async () => {
  const stvorio = await repo('senka-pb-ctx-stvorio-');
  const other = await repo('senka-pb-ctx-other-');
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-pb-ctx-state-'));
  const rulesFile = join(stateRoot, 'rules.md');
  await writeFile(rulesFile, '# rules\n', 'utf8');
  await writeFile(
    join(stateRoot, 'playbooks.json'),
    JSON.stringify([{ id: 'todo', name: 'To-do: kritičnih 10', parent: null, brief: 'Procedura: BRIEF-MARKER-7.' }]),
    'utf8',
  );

  const systems: string[] = [];
  const seen: Provider = {
    id: 'stub',
    capabilities: [],
    async send(_m, _t, system): Promise<Turn> {
      systems.push(system);
      return { text: 'on it', toolCalls: [], stop: 'end' };
    },
  };
  const { base, close, create } = await start(stateRoot, seen, rulesFile);

  try {
    // A session elsewhere, so the daemon knows a second repository.
    const elsewhere = await create({ workDir: other });
    assert.equal(elsewhere.status, 200);

    const s = await create({ playbookId: 'todo', pickedWorkDir: stvorio });
    const id = String(s.json['id']);
    const sent = await fetch(`${base}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Start the Playbook "To-do: kritičnih 10" now.' }),
    });
    assert.equal(sent.status, 200);

    for (let i = 0; i < 100 && systems.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    const system = systems[0] ?? '';
    assert.match(system, /# Playbook: To-do: kritičnih 10/, 'the Playbook block is in the prompt');
    assert.match(system, /BRIEF-MARKER-7/, 'the brief itself reaches the worker -- it never did before');
    assert.match(lower(system), new RegExp(`runs for the repository in \\*\\*[^*]*${lower(basename(stvorio))}`), 'its own folder is named');
    assert.match(lower(system), new RegExp(lower(basename(other))), 'another known repository is listed by path');
  } finally {
    await close();
  }
});

test('a second Playbook click while the first is in flight is ignored, and the click is answered at once', async () => {
  // Measured 2026-09-29: the daemon answered seconds late, the owner clicked
  // twice, two sessions were created and neither was sent its first message.
  const src = await app();
  const openAt = src.indexOf('\n  function openPlaybookRow(');
  const open = src.slice(openAt, src.indexOf('\n  function newSession(', openAt));
  const guard = /if \(playbookOpening === openSeq\) \{[^}]*return;/.exec(open);
  const bumpAt = open.indexOf('const seq = ++openSeq;');
  assert.ok(guard !== null, 'a second click in the same view returns');
  assert.ok(bumpAt > guard.index, 'before it can move openSeq and abandon the first open');
  assert.match(open, /turn\('trace', '', `opening "/, 'the click says it is opening, before any answer arrives');
  assert.match(open, /\.finally\(\(\) => \{ if \(playbookOpening === seq\) playbookOpening = null;/, 'a completed request releases only its own guard');
});

test('the panel sends the folder the picker face showed, read before the view is cleared', async () => {
  const src = await app();

  const openAt = src.indexOf('\n  function openPlaybookRow(');
  assert.ok(openAt !== -1);
  const open = src.slice(openAt, src.indexOf('\n  function newSession(', openAt));
  const pickedAt = open.indexOf('pickedRepo()');
  const clearAt = open.indexOf('state.sessionId = null');
  assert.ok(pickedAt !== -1 && clearAt !== -1);
  assert.ok(pickedAt < clearAt, 'with the session cleared first, the face falls back to the next-session folder');

  const reqAt = src.indexOf('async function startSessionFromPlaybook(');
  const request = src.slice(reqAt, src.indexOf('async function startPlaybookTurn(', reqAt));
  assert.match(request, /pickedWorkDir: picked/, 'the picked folder is sent');

  // A leaf with no folder of its own is clickable -- it used to be a dead row.
  assert.match(src, /const clickable = ownFolder \|\| kids\.length === 0;/);

  // The two bindings a merge left inside renderRepoFace are bound once.
  const faceAt = src.indexOf('function renderRepoFace(');
  // app.js is checked out with CRLF on this machine; the end of the function
  // is found either way.
  const end = /\r?\n {2}\}\r?\n/.exec(src.slice(faceAt));
  assert.ok(faceAt !== -1 && end !== null, 'renderRepoFace and its end are found');
  const face = src.slice(faceAt, faceAt + end.index);
  assert.equal(face.includes('playbookFindInput'), false, 'no binding inside the redraw');
});
