/**
 * The worker naming its own session.
 *
 * A person asked a model, in a Senka session, to name that session. The model
 * answered that it had. It had not, and could not have: measured 2026-09-20,
 * the tool roster was twelve tools with nothing that touched a title, and
 * across 46 session logs there was exactly ONE rename record -- written by the
 * panel's pencil button. The claim had nothing behind it and nothing
 * contradicted it, so it read as done.
 *
 * That is the failure these tests hold shut. The interesting cases are not
 * "does it write the record" but the two that look like success from the
 * outside: a worker whose refusal is silent, and a delegate that can relabel
 * the session that spawned it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Daemon } from './daemon.ts';
import { Store } from './state.ts';
import { runAgentLoop } from './agent-loop.ts';
import { RENAME_TOOL, ownerNamed, validateTask, validateTitle } from './session-title.ts';
import type { Message, Provider, Turn } from './providers.ts';
import type { ToolDefinition } from './tools.ts';

/**
 * A provider that calls `rename_session` once with whatever it is handed, then
 * finishes.
 *
 * Scripted rather than real: the point under test is what the DAEMON does with
 * the call, and a live model would make this a test of whether it felt like
 * renaming today.
 */
function namer(title: unknown, task?: unknown): Provider & { offered: string[]; results: string[]; calls: number } {
  // Mutated in place, never reassigned: the test holds this object and a
  // reassigned array would leave it reading the empty one it started with --
  // which looks exactly like a provider that was never called.
  const offered: string[] = [];
  const results: string[] = [];
  let step = 0;

  const p = {
    id: 'namer',
    capabilities: [] as readonly string[],
    offered,
    results,
    // How many times the provider actually answered. Without it, "the tool was
    // not offered" and "the loop never got that far" are the same assertion.
    calls: 0,
    async send(messages: readonly Message[], tools: readonly ToolDefinition[]): Promise<Turn> {
      p.calls++;
      offered.length = 0;
      offered.push(...tools.map((t) => t.name));
      // Everything the model was told back, so a refusal that never reached it
      // fails here rather than passing quietly.
      for (const m of messages) if (m.role === 'tool') results.push(m.content);

      // Asks ONCE, then finishes. A second call would write two records and
      // make "the last rename wins" the thing under test instead.
      if (step++ === 0) {
        const input: Record<string, unknown> = { title };
        if (task !== undefined) input['task'] = task;
        return { text: '', toolCalls: [{ id: 'c1', name: RENAME_TOOL.name, input }], stop: 'tools' };
      }
      return { text: 'finished', toolCalls: [], stop: 'end' };
    },
  };

  return p;
}

async function boot(provider: Provider): Promise<{ base: string; stateRoot: string; close: () => Promise<void> }> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-rename-tool-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test system' });
  const { port, close } = await daemon.start();
  return { base: `http://127.0.0.1:${port}`, stateRoot, close };
}

/** The title a RESTARTED daemon would show -- read through a fresh Store. */
async function titleOnDisk(stateRoot: string, id: string): Promise<string> {
  const snap = await new Store(stateRoot).load(id);
  assert.notEqual(snap, null, `session ${id} could not be read back`);
  return snap!.title;
}

/** Send a message and wait for the turn to finish. */
async function say(base: string, id: string, text: string): Promise<void> {
  const res = await fetch(`${base}/api/session/${id}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  assert.equal(res.status, 200);
}

/** Poll the log until `pred` holds, or give up. Turns run asynchronously. */
async function until(stateRoot: string, id: string, pred: (raw: string) => boolean, ms = 6000): Promise<string> {
  const path = join(stateRoot, 'sessions', `${id}.jsonl`);
  const deadline = Date.now() + ms;
  let raw = '';
  while (Date.now() < deadline) {
    raw = await readFile(path, 'utf8').catch(() => '');
    if (pred(raw)) return raw;
    await new Promise((r) => setTimeout(r, 25));
  }
  return raw;
}

test('the worker names the session, and the name survives a restart', async () => {
  const p = namer('Devet funkcija');
  const { base, stateRoot, close } = await boot(p);
  try {
    const id = await new Store(stateRoot).create('ajde da proverimo da li radi imenovanje', process.cwd(), []);
    await say(base, id, 'nazovi ovu sesiju');

    const raw = await until(stateRoot, id, (r) => r.includes('"t":"rename"'));
    // The control: a turn that never ran writes no rename record AND asks the
    // provider nothing, and only the second of those two tells them apart.
    assert.equal(p.calls > 0, true, 'the provider was never asked; the turn did not run');
    assert.ok(raw.includes('"t":"rename"'), `no rename record was written; log was:\n${raw}`);
    assert.equal(await titleOnDisk(stateRoot, id), 'Devet funkcija');
  } finally {
    await close();
  }
});

test('a model-written name is marked as the model\'s, not the person\'s', async () => {
  // `by` is what tells the two apart on replay. Without it a model's guess is
  // indistinguishable from a name the person typed -- and the refusal below,
  // which is the whole protection, has nothing to read.
  const p = namer('Kreditni saldo');
  const { base, stateRoot, close } = await boot(p);
  try {
    const id = await new Store(stateRoot).create('first', process.cwd(), []);
    await say(base, id, 'name it');

    const raw = await until(stateRoot, id, (r) => r.includes('"t":"rename"'));
    const rec = raw
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((r) => r['t'] === 'rename');

    assert.notEqual(rec, undefined, 'no rename record');
    assert.equal(rec?.['by'], 'model');
  } finally {
    await close();
  }
});

test('the worker is REFUSED when the person already named the session', async () => {
  // The name in the rail is the one the person scans by. A worker told to
  // "give it a better name" must not take it away from them.
  const p = namer('Nesto drugo');
  const { base, stateRoot, close } = await boot(p);
  try {
    const id = await new Store(stateRoot).create('first', process.cwd(), []);

    // The person names it, through the route that omits `by`.
    const named = await fetch(`${base}/api/session/${id}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Moje ime' }),
    });
    assert.equal(named.status, 200);

    await say(base, id, 'rename it to something better');
    await until(stateRoot, id, (r) => r.includes('finished') || r.includes('already named'));

    // The control. "The name was not replaced" is also what a turn that never
    // ran looks like, and that reading would make this test worthless.
    assert.equal(p.calls > 0, true, 'the provider was never asked; nothing was refused');
    assert.equal(await titleOnDisk(stateRoot, id), 'Moje ime');
  } finally {
    await close();
  }
});

test('a refusal is handed BACK to the worker, never swallowed', async () => {
  // A refused call that answers like a successful one is the original bug in a
  // new place: the model reports a name it does not have.
  const p = namer('Nesto drugo');
  const { base, stateRoot, close } = await boot(p);
  try {
    const id = await new Store(stateRoot).create('first', process.cwd(), []);
    await fetch(`${base}/api/session/${id}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Moje ime' }),
    });

    await say(base, id, 'rename it');
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && !p.results.some((r) => r.startsWith('ERROR:'))) {
      await new Promise((r) => setTimeout(r, 25));
    }

    // The control, as on its siblings. Without it an empty `results` reads as
    // "refused silently" when the real cause may be a turn that never ran --
    // the right verdict for the wrong reason, which is how a test stops
    // detecting the thing it names.
    assert.equal(p.calls > 0, true, 'the provider was never asked; nothing was refused');
    assert.ok(
      p.results.some((r) => r.startsWith('ERROR:') && r.includes('already named')),
      `the worker was not told it was refused; it saw ${JSON.stringify(p.results)}`,
    );
  } finally {
    await close();
  }
});

test('the tool applies the SAME rules as the route', async () => {
  // One validator, two callers. Two copies drift, and the pair that drifts
  // silently is a tool accepting a newline the route rejects -- which writes a
  // record that splits one JSONL line into two.
  for (const bad of ['', '   ', 'a\nb', 'x'.repeat(81)]) {
    assert.equal(validateTitle(bad).ok, false, `"${bad.slice(0, 12)}" should be refused`);
  }
  const good = validateTitle('  Topaz refund  ');
  assert.deepEqual(good, { ok: true, title: 'Topaz refund' }, 'a name is stored trimmed');
  // 80 exactly is the boundary the interface promises.
  assert.equal(validateTitle('y'.repeat(80)).ok, true);
});

test('ownerNamed reads only the LAST rename', async () => {
  const at = '2026-09-20T00:00:00.000Z';
  const person = { t: 'rename', at, title: 'Moje ime' } as const;
  const model = { t: 'rename', at, title: 'Model ime', by: 'model' } as const;

  assert.equal(ownerNamed([person]), 'Moje ime');
  assert.equal(ownerNamed([model]), null, 'a model name does not protect itself');
  // The person renaming AFTER the model takes the name back.
  assert.equal(ownerNamed([model, person]), 'Moje ime');
  // The model naming after the person is what the refusal prevents, so this
  // shape should not occur -- but if it ever did, the LAST record still wins,
  // matching the replay in state.ts rather than inventing a second rule.
  assert.equal(ownerNamed([person, model]), null);
  assert.equal(ownerNamed([]), null);
});

test('a name that could NOT be stored is reported, not swallowed', async () => {
  // The dangerous shape is a THROW, not a refusal. `Store.append` re-throws on
  // ENOSPC, EACCES and a state root that went away. An exception escaping the
  // handler skips both the emit and the tool message, which leaves a tool_use
  // with no tool_result -- a pair vendors reject as a corrupt session -- and,
  // worse, a model that was never told its name did not land. That is this
  // tool's own bug reappearing inside its fix.
  const p = namer('Ime');
  const out = await runAgentLoop({
    provider: p,
    ctx: { workDir: process.cwd(), scope: [] },
    system: 'test',
    task: 'name it',
    maxSteps: 3,
    renameSession: async () => {
      throw new Error('ENOSPC: no space left on device');
    },
  });

  assert.notEqual(out.status, 'failed', 'a failed write must not take the whole turn down');
  assert.ok(
    p.results.some((r) => r.startsWith('ERROR:') && r.includes('could not be stored')),
    `the worker was not told the write failed; it saw ${JSON.stringify(p.results)}`,
  );
  // Every tool_use needs its tool_result beside it, or a resumed session
  // rebuilds a broken pair from the log.
  assert.equal(p.results.length, 1, 'exactly one result for the one call');
});

test('a worker that cannot name anything is TOLD so, not answered with "unknown tool"', async () => {
  // Reachable in production: `rename_session` can arrive from replayed
  // history in a worker that has no callback -- a delegate, or a resumed
  // session. Matching on the callback first would drop it through to
  // execute(), which answers "unknown tool: rename_session" and says nothing
  // about why naming is unavailable here.
  const p = namer('Ime');
  await runAgentLoop({
    provider: p,
    ctx: { workDir: process.cwd(), scope: [] },
    system: 'test',
    task: 'name it',
    maxSteps: 3,
  });

  assert.equal(p.calls > 0, true, 'the provider was never asked');
  const said = p.results.join(' | ');
  assert.ok(said.includes('not available'), `expected an explicit refusal; saw ${said}`);
  assert.ok(!said.includes('unknown tool'), `fell through to execute(): ${said}`);
});

test('a worker with no way to store a name is not offered the tool', async () => {
  // The tool rides on the callback, exactly like `delegate`. This is what keeps
  // a delegated sub-task from relabelling the session that spawned it: it runs
  // without the callback, so the tool is not in its list at all.
  const p = namer('irrelevant');
  const out = await runAgentLoop({
    provider: p,
    ctx: { workDir: process.cwd(), scope: [] },
    system: 'test',
    task: 'do nothing',
    maxSteps: 2,
  });

  // The control. Without it, a loop that threw before reaching the provider
  // leaves `offered` empty and this test passes for the wrong reason -- which
  // is exactly what it did on its first run.
  assert.equal(p.calls > 0, true, 'the provider was never asked; the tool list proves nothing');
  assert.ok(p.offered.length > 0, 'no tools at all were offered');

  assert.ok(!p.offered.includes(RENAME_TOOL.name), `rename_session was offered: ${p.offered.join(', ')}`);
  assert.notEqual(out.status, 'failed');
});

test('a worker WITH the callback is offered it', async () => {
  // The negative above passes just as well if the tool never exists, so the
  // positive has to sit beside it.
  const p = namer('Novo ime');
  const stored: string[] = [];
  await runAgentLoop({
    provider: p,
    ctx: { workDir: process.cwd(), scope: [] },
    system: 'test',
    task: 'name it',
    maxSteps: 3,
    renameSession: async (title) => {
      stored.push(title);
      return { ok: true };
    },
  });

  assert.equal(p.calls > 0, true, 'the provider was never asked');
  assert.ok(p.offered.includes(RENAME_TOOL.name), `not offered; saw ${p.offered.join(', ')}`);
  assert.deepEqual(stored, ['Novo ime']);
});

test('the worker can store a one-line task beside the name', async () => {
  // The header shows the name centred with a short description of the work
  // beside it. The description comes from the same call: the worker already
  // read the request to name it, and a mechanical first-line cut is what
  // this replaces.
  const p = namer('Glas u oba smera', 'kako uključiti diktat i glasovni odgovor');
  const { base, stateRoot, close } = await boot(p);
  try {
    const id = await new Store(stateRoot).create('prva poruka', process.cwd(), []);
    await say(base, id, 'reci mi kako radi diktat');

    const raw = await until(stateRoot, id, (r) => r.includes('"t":"rename"'));
    assert.equal(p.calls > 0, true, 'the provider was never asked; the turn did not run');

    const rec = raw
      .split('\n')
      .filter((l) => l.trim() !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((r) => r['t'] === 'rename');
    assert.equal(rec?.['task'], 'kako uključiti diktat i glasovni odgovor', 'the task line was not stored with the name');

    // And it replays: a restarted daemon still has it.
    const snap = await new Store(stateRoot).load(id);
    assert.equal(snap?.task, 'kako uključiti diktat i glasovni odgovor');
  } finally {
    await close();
  }
});

test('a task line that breaks the rules is refused like a bad name', async () => {
  // Same reasoning as the title rules: one line, bounded, or the record it
  // lands in is not one line any more.
  for (const bad of ['a\nb', 'x'.repeat(121)]) {
    assert.equal(validateTask(bad).ok, false, 'a multi-line or over-long task must be refused');
  }
  assert.deepEqual(validateTask(undefined), { ok: true, task: undefined });
  assert.deepEqual(validateTask('   '), { ok: true, task: undefined }, 'an empty task keeps what is stored');
  assert.deepEqual(validateTask('  vrati novac  '), { ok: true, task: 'vrati novac' });
  assert.equal(validateTask('y'.repeat(120)).ok, true, 'the boundary itself is allowed');

  // And the tool reports the refusal rather than writing it.
  const p = namer('Ime', 'jedna\ndva');
  const out = await runAgentLoop({
    provider: p,
    ctx: { workDir: process.cwd(), scope: [] },
    system: 'test',
    task: 'name it',
    maxSteps: 3,
    renameSession: async () => ({ ok: true as const }),
  });
  assert.notEqual(out.status, 'failed');
  assert.ok(
    p.results.some((r) => r.startsWith('ERROR:')),
    `an invalid task line was not refused; saw ${JSON.stringify(p.results)}`,
  );
});

test('a pencil rename keeps the stored task line', async () => {
  // The panel's rename carries a name only. If replay read the LAST rename
  // for the task too, the person fixing a name would erase the description
  // the worker stored -- a fact nobody typed over, gone.
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-task-keep-')));
  const id = await store.create('prva', process.cwd(), []);
  const at = new Date().toISOString();
  await store.append(id, { t: 'rename', at, title: 'Glas', by: 'model', task: 'kako radi diktat' });
  await store.append(id, { t: 'rename', at: new Date().toISOString(), title: 'Glas 2' });

  const snap = await store.load(id);
  assert.equal(snap?.title, 'Glas 2', 'the last rename still names the session');
  assert.equal(snap?.task, 'kako radi diktat', 'a name-only rename must not erase the stored task');
});

test('a rename with no task leaves the snapshot without one', async () => {
  // Sessions renamed before the field existed, and every pencil rename,
  // must not gain a phantom task by replay.
  const store = new Store(await mkdtemp(join(tmpdir(), 'senka-task-none-')));
  const id = await store.create('prva', process.cwd(), []);
  await store.append(id, { t: 'rename', at: new Date().toISOString(), title: 'Samo ime' });

  const snap = await store.load(id);
  assert.equal(snap?.task, undefined);
});
