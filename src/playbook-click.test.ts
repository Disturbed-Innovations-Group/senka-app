/**
 * Clicking a Playbook must open a session that is NAMED after it and that is
 * actually WORKING.
 *
 * Measured on the owner's own daemon, 2026-09-28: the only session ever
 * opened from a Playbook (`state/sessions/7fc4eabf-….jsonl`) held exactly one
 * record -- the creation line -- was titled `session`, and no turn had ever
 * begun in it. Three separate causes behind one symptom:
 *
 *   1. the panel sent the placeholder title `session` and an empty seed, so
 *      nothing could name the session;
 *   2. nothing ever posted to `/send`, the only route that begins a turn, so
 *      the pinned brief sat in context waiting for a message that never came;
 *   3. every click created another row, because an unused session from the
 *      same Playbook was never recognised.
 *
 * Two halves are proven here, each the way this repository already proves that
 * half: the daemon over real HTTP (compass-pills-daemon.test.ts), and the
 * panel against its own source (repo-picker-ui.test.ts).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const app = (): Promise<string> => readFile(join(process.cwd(), 'web', 'app.js'), 'utf8');

/** A real repository, because the create route checks the folder it is given. */
async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-pb-repo-'));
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

const stub: Provider = {
  id: 'stub',
  capabilities: [],
  async send(): Promise<Turn> {
    return { text: 'on it', toolCalls: [], stop: 'end' };
  },
};

test('a Playbook click names the session after the Playbook, and a second click adds no second empty one', async () => {
  const work = await repo();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-pb-state-'));
  await writeFile(
    join(stateRoot, 'playbooks.json'),
    JSON.stringify([
      { id: 'pb-root', name: 'Održavanje', parent: null },
      {
        id: 'pb-1',
        name: 'To-do: kritičnih 10',
        parent: 'pb-root',
        workDir: work,
        brief: 'Procedura, uvek istim redom.',
      },
    ]),
    'utf8',
  );

  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;

  const create = async (body: Record<string, unknown>): Promise<Record<string, unknown>> =>
    (await (
      await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ goal: 'Run the Playbook', doneWhen: 'The Playbook outcome is complete and checked', ...body }),
      })
    ).json()) as Record<string, unknown>;

  const titles = async (): Promise<Map<string, string>> => {
    const s = (await (await fetch(`${base}/api/status`)).json()) as { sessions: { id: string; title: string }[] };
    return new Map(s.sessions.map((r) => [r.id, r.title]));
  };

  try {
    const first = await create({ playbookId: 'pb-1' });
    const id = String(first['id']);
    assert.notEqual(id, 'undefined', 'the click creates a session');

    // The name. Root to leaf, exactly what the rail shows for the Playbook.
    assert.equal(first['playbookPath'], 'Održavanje > To-do: kritičnih 10');
    assert.equal(
      (await titles()).get(id),
      'Održavanje > To-do: kritičnih 10',
      'the session is named after the Playbook, not "session"',
    );

    // The folder comes back with the id -- the panel reads it to lock its
    // repository face, and the route used to send only the id.
    assert.match(String(first['workDir']).toLowerCase(), new RegExp(basename(work).toLowerCase()));

    // A second click on an unused session reuses it instead of stacking rows.
    const second = await create({ playbookId: 'pb-1' });
    assert.equal(second['id'], id, 'the click reuses the session it already opened and nobody used');
    assert.equal(second['reused'], true);
    assert.equal(second['playbookPath'], 'Održavanje > To-do: kritičnih 10');

    // Once the run has actually started, the next click starts a fresh one:
    // reusing a session that holds work would hijack it.
    const sent = await fetch(`${base}/api/session/${id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Start the Playbook "Održavanje > To-do: kritičnih 10" now.' }),
    });
    assert.equal(sent.status, 200);

    const third = await create({ playbookId: 'pb-1' });
    assert.notEqual(third['id'], id, 'a Playbook run that has begun is never taken over by the next click');
  } finally {
    await close();
  }
});

test('a name the caller gives, or one derived from a first message, still wins over the Playbook name', async () => {
  const work = await repo();
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-pb-state2-'));
  await writeFile(
    join(stateRoot, 'playbooks.json'),
    JSON.stringify([{ id: 'pb-1', name: 'To-do: kritičnih 10', parent: null, workDir: work, brief: 'b' }]),
    'utf8',
  );

  const daemon = new Daemon({ port: 0, stateRoot, providers: [stub], system: 'test system' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const create = async (body: Record<string, unknown>): Promise<Record<string, unknown>> =>
    (await (
      await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ goal: 'Run the Playbook', doneWhen: 'The Playbook outcome is complete and checked', ...body }),
      })
    ).json()) as Record<string, unknown>;

  try {
    const named = await create({ playbookId: 'pb-1', title: 'Topaz refund' });
    const derived = await create({ playbookId: 'pb-1', seedMessage: 'Popravi naplatu pred kraj meseca' });

    // The status is a snapshot rebuilt in the background: on a busy computer the first read is from before these two.
    const read = async () => (await (await fetch(`${base}/api/status`)).json()) as { sessions: { id: string; title: string }[] };
    let s = await read();
    for (let i = 0; i < 300 && ![named, derived].every((n) => s.sessions.some((r) => r.id === n['id'])); i++) {
      await new Promise((r) => setTimeout(r, 100));
      s = await read();
    }
    const title = (id: unknown): string | undefined => s.sessions.find((r) => r.id === id)?.title;

    assert.equal(title(named['id']), 'Topaz refund', 'a name a person typed is not replaced by the Playbook');
    assert.equal(
      title(derived['id']),
      'Popravi naplatu pred kraj meseca',
      'a name derived from the first message is about THIS work and wins too',
    );
    // ...and neither of those two is "reused" by the other: only an unused
    // session is, and each of these was created fresh.
    assert.notEqual(named['id'], derived['id']);
  } finally {
    await close();
  }
});

test('the panel starts the first turn on a Playbook click, and only after the stream is attached', async () => {
  const src = await app();

  const reqAt = src.indexOf('async function startSessionFromPlaybook(');
  const makeAt = src.indexOf('async function createSessionFromPlaybook(');
  const openAt = src.indexOf('\n  function openPlaybookRow(');
  assert.ok(reqAt !== -1 && makeAt !== -1 && openAt !== -1, 'the three Playbook-click functions exist');

  const body = src.slice(makeAt, openAt);
  const listen = body.indexOf('host.listen(');
  const start = body.indexOf('startPlaybookTurn(');
  assert.ok(listen !== -1, 'the event stream is attached');
  assert.ok(start !== -1, 'the click starts the first turn -- a session that never runs was the whole bug');
  assert.ok(listen < start, 'the turn starts only once the view is listening, or its first events are lost');

  // The borrowed name. `host.sessionTitle` is whatever was open BEFORE this
  // click, and sending it named a new session after an old one.
  const request = src.slice(reqAt, makeAt);
  assert.equal(/host\.sessionTitle/.test(request), false, 'no previously-open session name is sent as this one\'s');
  assert.equal(/['"]session['"]/.test(request), false, 'no placeholder title either -- the daemon does the naming');

  // The turn begins through the send route. Nothing else begins a turn.
  const kick = src.slice(src.indexOf('async function startPlaybookTurn('));
  assert.match(kick.slice(0, 1400), /\/send`/, 'it posts to the send route');
  assert.match(kick.slice(0, 1400), /working\(false\)/, 'a refused send stops the spinner instead of leaving it on');
});
