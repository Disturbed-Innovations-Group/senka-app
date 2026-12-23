/**
 * The 2026-09-25 rejection, taken apart one cause at a time.
 *
 * The owner asked for a PLAN ("upali konsenzus i daj mi neki plan"). The worker
 * delivered it and wrote no file. It was still reviewed three times -- for
 * "+59 -4" another session wrote in the same checkout -- by a different judge
 * in round 2 than in rounds 0 and 1, who demanded the code nobody had asked
 * for. The session ended "rejected" with the items printed three times and
 * nothing to press. Each test below pins one of those causes shut.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { gatePrompt, reviewPrompt, preferReviewer, type SupervisorPick } from './supervisor.ts';
import { awaitsOwner, nextIsOwnersDecision, sessionState } from './session-state.ts';
import { readOnlyShell, changedPaths } from './work-probe.ts';
import { splitByTouched } from './worktree.ts';
import { mayChangeTree } from './agent-loop.ts';
import { delegate } from './delegate.ts';
import { decide, type PolicyContext } from './policy.ts';
import { Daemon } from './daemon.ts';
import { OWNER_TEST_TOKEN, ownerFetch as fetch } from './test-fixtures/owner-http.ts';
import type { Message, Provider, Turn } from './providers.ts';

const run = promisify(execFile);

// ---------------------------------------------------------------- 1. owner's words

test('the review prompt names the owner as the only authority, and a plan as a full deliverable', () => {
  const r = reviewPrompt({
    task: 'upali konsenzus i daj mi neki plan',
    klass: 'hard',
    direction: 'pa tek onda kodirati',
    report: 'plan',
    files: [],
    added: 0,
    removed: 0,
    round: 0,
  });
  assert.match(r, /owner's own words -- the ONLY authority/);
  assert.match(r, /NOT the owner -- where it asks for more than the TASK, the TASK wins/);
  assert.match(r, /a sound plan or answer IS the complete deliverable/);
  assert.match(r, /were not caused by this agent .* are not fix items/);
});

test('the gate may not grow a plan request into implementation', () => {
  assert.match(gatePrompt({ task: 'daj mi plan', klass: 'hard', workDir: '/w' }), /never add implementation the owner did not ask for/);
});

// ---------------------------------------------------------------- 2. own work only

test('a read-only shell command is told apart from one that can write', () => {
  for (const c of [
    'git status --short',
    'git --no-optional-locks status --short',
    'git grep example -- src\nresult=$?\nprintf "search status %s\\n" "$result"\nexit "$result"',
    'git log -n 5 --oneline && git diff --stat',
    'npm test 2>&1',
    'node --test src/a.test.ts | tail -20',
    'grep -n foo src/a.ts; cat package.json',
    'npx tsc --noEmit',
    // The proof runners: a plan turn measuring its baseline must not be moved
    // into a worktree with no dependencies, where the same command then fails.
    'npm run lint',
    'npx eslint src',
    'npx vitest run',
    'powershell -NoProfile -ExecutionPolicy Bypass -File .\\scripts\\proof.ps1',
    './scripts/proof.ps1',
  ]) {
    assert.equal(readOnlyShell(c), true, c);
  }
  assert.equal(readOnlyShell('npx eslint --fix src'), false, 'a fixer still writes');
  for (const c of [
    'sed -i s/a/b/ src/a.ts',
    'sed --in-place s/a/b/ src/a.ts',
    'python tmp_route_patch.py',
    'git commit -m x',
    'cat a > b',
    'git branch feat/x',
    'find . -name "*.tmp" -delete',
    'git status && node patch.mjs',
    'npm run lint -- --fix',
    'npm test -- -u',
    'npx tsc',
    'git diff --output=patch.diff',
  ]) {
    assert.equal(readOnlyShell(c), false, c);
  }
});

test('changed paths include a file that a commit made clean', () => {
  const before = new Map([['a.ts', ' M a.ts\t1:1'], ['b.ts', '?? b.ts\t2:2']]);
  const after = new Map([['b.ts', '?? b.ts\t3:3'], ['c.ts', '?? c.ts\t1:1']]);
  assert.deepEqual(changedPaths(before, after).sort(), ['a.ts', 'b.ts', 'c.ts']);
});

test('the measured work splits into the turn\'s own files and another session\'s', () => {
  const work = {
    files: [
      { path: 'web/app.js', added: 19, removed: 3, isNew: false },
      { path: 'src/route-mark.test.ts', added: 40, removed: 0, isNew: true },
      { path: 'docs/PLAN.md', added: 10, removed: 1, isNew: false },
    ],
    added: 69,
    removed: 4,
    committed: 2,
    uncommitted: true,
  };
  const top = join(tmpdir(), 'repo');
  const none = splitByTouched(work, new Set(), top);
  assert.equal(none.own.files.length, 0, 'a turn that touched nothing owns nothing');
  assert.equal(none.own.committed, 0, "another session's commit is not claimed");
  assert.deepEqual(none.foreign, ['web/app.js', 'src/route-mark.test.ts', 'docs/PLAN.md']);
  const mine = splitByTouched(work, new Set([join(top, 'docs', 'PLAN.md')]), top);
  assert.deepEqual(mine.own.files.map((f) => f.path), ['docs/PLAN.md']);
  assert.equal(mine.own.added, 10);
  assert.equal(mine.foreign.length, 2);
  // Exact, never by suffix: writing index.ts at the top does not claim src/a/index.ts.
  const nested = { ...work, files: [{ path: 'src/a/index.ts', added: 1, removed: 0, isNew: false }] };
  assert.equal(splitByTouched(nested, new Set([join(top, 'index.ts')]), top).own.files.length, 0);
  // "Could not tell" is reviewed, never filed as someone else's.
  assert.equal(splitByTouched(work, new Set(['*']), top).own.files.length, 3);
});

// ---------------------------------------------------------------- 3. same judge, same record

test('a fix round asks the earlier reviewer first, and carries the earlier verdicts', () => {
  const pick = (id: string): SupervisorPick => ({ provider: { id, capabilities: [], send: async () => ({ text: '', toolCalls: [], stop: 'end' }) }, tuning: { model: id } });
  const order = preferReviewer([pick('claude'), pick('gpt'), pick('gemini')], 'gemini').map((p) => p.provider.id);
  assert.deepEqual(order, ['gemini', 'claude', 'gpt']);
  assert.deepEqual(preferReviewer([pick('gpt')], 'kimi').map((p) => p.provider.id), ['gpt'], 'an absent reviewer changes nothing');
  const r = reviewPrompt({
    task: 't',
    klass: 'hard',
    direction: null,
    report: 'r',
    files: ['a.ts'],
    added: 1,
    removed: 0,
    round: 2,
    earlier: [{ round: 0, provider: 'gpt', verdict: 'FIX', body: 'implementation is not needed for this request' }],
    foreign: ['web/app.js'],
  });
  assert.match(r, /EARLIER REVIEWS OF THIS SAME TASK/);
  assert.match(r, /MAY withdraw an earlier item/);
  assert.match(r, /round 0, gpt: FIX\nimplementation is not needed/);
  assert.match(r, /CHANGED IN THE FOLDER BY SOMEONE ELSE.*1 file/);
});

// ---------------------------------------------------------------- 5. waiting on the owner

test('a compass whose next step is the owner\'s decision is a question', () => {
  const incident = 'Plan je spreman.\n\n📍 GDE SI: grana `feat/route-mark`\n➡️ SLEDEĆE: tvoja odluka o breakpointu (predlog 1440px) — pa otvaram worktree i kodiram Fazu 1.\n🔓 OTVORENO: implementacija nije počela';
  assert.equal(awaitsOwner(incident), true);
  assert.equal(awaitsOwner('Done.\n➡️ **NEXT:** your call on the naming'), true);
  assert.equal(awaitsOwner('Da nastavim?'), true, 'a trailing question still counts');
  assert.equal(awaitsOwner('Gotovo.\n➡️ SLEDEĆE: merge u development.'), false, 'a next step that is not his is not a question');
  assert.equal(awaitsOwner('Done.\n➡️ NEXT: you can call ship it when ready.'), false, '"you" and "call" apart are not a decision');
  // A fix round is left unreviewed only on the explicit form, never on a trailing question.
  assert.equal(nextIsOwnersDecision('Fixed.\nShould I also run the e2e suite?'), false);
  assert.equal(nextIsOwnersDecision(incident), true);
  assert.equal(sessionState({ running: false, heldProposal: false, last: { status: 'done', report: incident } }).state, 'question');
});

// ---------------------------------------------------------------- 6. which calls may move the session

test('only a call that can change the tree may move the session into a worktree', () => {
  assert.equal(mayChangeTree('write', {}), true);
  assert.equal(mayChangeTree('edit', {}), true);
  assert.equal(mayChangeTree('bash', { command: 'git -C x commit -m y' }), true);
  assert.equal(mayChangeTree('bash', { command: 'git add src/a.ts' }), true);
  assert.equal(mayChangeTree('bash', { command: 'git status && npm test' }), false);
  assert.equal(mayChangeTree('bash', { command: 'python tmp_route_patch.py' }), true, 'a patch script writes with no git verb');
  assert.equal(mayChangeTree('bash', { command: "cat > src/a.ts <<'EOF'\nx\nEOF" }), true);
  assert.equal(mayChangeTree('read', { path: 'a' }), false);
});

// ---------------------------------------------------------------- 7. -n is --no-verify only to commit

test('-n is refused on git commit, and nowhere else', () => {
  const ctx: PolicyContext = { workDir: 'C:\\work\\repo', scope: [] };
  const sh = (command: string) => ({ tool: 'bash', input: { command } });
  for (const c of ['git commit -n -m x', 'git commit -nm x', 'git commit --no-verify -m x', 'git commit -m "a|b" -n', "git commit -m 'x; y' -n"]) {
    assert.equal(decide(sh(c), ctx).kind, 'deny', c);
  }
  for (const c of ['git log -n 5 --oneline', 'git status --short; grep -n foo src/a.ts', 'git grep -n seedMessage']) {
    assert.notEqual(decide(sh(c), ctx).kind, 'deny', c);
  }
});

// ---------------------------------------------------------------- integration

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-scope-'));
  await run('git', ['init', '-q'], { cwd: dir });
  await run('git', ['config', 'user.email', 't@t'], { cwd: dir });
  await run('git', ['config', 'user.name', 't'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), 'x\n');
  await run('git', ['add', 'README.md'], { cwd: dir });
  await run('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

type Rec = { t: string; status?: string; by?: string; text?: string; report?: string; verdict?: string; stage?: string; workDir?: string; worker?: string };

/** One session, one message; `worker` is called with the work folder, so it can play another session too. */
async function session(
  work: string,
  make: (work: string) => { worker: Provider; supervisors: readonly Provider[] },
  text: string,
  after?: (post: (u: string, b: unknown) => Promise<Response>, id: string) => Promise<void>,
  vaultDir?: string,
  contracted = false,
): Promise<Rec[]> {
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-scope-state-'));
  const { worker, supervisors } = make(work);
  const daemon = new Daemon({
    port: 0,
    stateRoot,
    providers: [worker],
    token: OWNER_TEST_TOKEN,
    supervisors: [...supervisors],
    system: 't',
    ...(vaultDir !== undefined ? { vaultDir } : {}),
  });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  try {
    const post = (u: string, b: unknown) => fetch(`${base}${u}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    const contract = contracted ? { seedMessage: text, goal: text, doneWhen: 'The requested outcome is verified' } : {};
    const { id } = (await (await post('/api/session', { title: 't', workDir: work, scope: [], ...contract })).json()) as { id: string };
    await post(`/api/session/${id}/send`, { text });
    if (after !== undefined) await after(post, id);
    const snap = (await (await fetch(`${base}/api/session/${id}`)).json()) as { records: Rec[] };
    // The fixture repo has nowhere to merge; auto-merge's one note about that
    // is not a turn, and not what these tests read.
    return snap.records.filter((r) => r.status !== 'auto-merge-skipped');
  } finally {
    await close();
  }
}

const reply = (text: string): Turn => ({ text, toolCalls: [], stop: 'end' });

test('a turn that wrote nothing is not reviewed for what another session wrote beside it', async () => {
  const work = await repo();
  let reviews = 0;
  const records = await session(work, (dir) => ({
    worker: {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write', 'judgement'],
      async send(messages: readonly Message[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'Evo plana: kolona desno.' } }], stop: 'tools' };
        // The OTHER session, saving its work while this one reads.
        await writeFile(join(dir, 'app.js'), 'const other = 1;\n'.repeat(20));
        return { text: '', toolCalls: [{ id: 'r', name: 'bash', input: { command: 'git status --short' } }], stop: 'tools' };
      },
    },
    supervisors: [
      {
        id: 'gpt',
        capabilities: [],
        async send(messages: readonly Message[]): Promise<Turn> {
          const p = messages[0]?.content ?? '';
          if (p.includes('Give the agent its DIRECTION')) return reply('VERDICT: PROCEED\nDIRECTION: read first');
          reviews++;
          return reply('VERDICT: FIX\n1. explain app.js');
        },
      },
    ],
  }), 'fix the auth check in src/a.ts and give me a plan');
  assert.equal(reviews, 0, 'nothing of its own changed, so nothing was reviewed');
  assert.equal(records.filter((r) => r.t === 'outcome').at(-1)?.status, 'done');
  assert.ok(
    records.some((r) => r.t === 'supervisor' && r.verdict === 'SKIPPED' && /another session/.test(r.text ?? '')),
    'and it says why, rather than going quiet',
  );
  // A skipped review still says whose turn it was.
  assert.ok(records.some((r) => r.t === 'supervisor' && r.verdict === 'SKIPPED' && typeof r.worker === 'string' && r.worker !== ''));
});

test('a fix round that ends on the owner\'s decision is not reviewed again, and the round-2 reviewer is the round-0 one', async () => {
  const work = await repo();
  const seen = { gpt: 0, gemini: 0, work: 0 };
  let geminiPrompt = '';
  const records = await session(work, () => ({
    worker: {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write', 'judgement'],
      async send(messages: readonly Message[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') {
          const report = seen.work === 1 ? 'wrote it' : 'Popravljeno.\n➡️ SLEDEĆE: tvoja odluka o breakpointu (predlog 1440px)';
          return { text: '', toolCalls: [{ id: `d${seen.work}`, name: 'done', input: { report } }], stop: 'tools' };
        }
        seen.work++;
        // Round 0 writes; the fix round only reads, then asks the owner.
        if (seen.work === 1) return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'src/a.ts', content: 'export const a = 1;\n' } }], stop: 'tools' };
        return { text: '', toolCalls: [{ id: 'r', name: 'bash', input: { command: 'git status --short' } }], stop: 'tools' };
      },
    },
    supervisors: [
      {
        id: 'gpt',
        capabilities: [],
        async send(messages: readonly Message[]): Promise<Turn> {
          if ((messages[0]?.content ?? '').includes('Give the agent its DIRECTION')) return reply('VERDICT: PROCEED\nDIRECTION: x');
          seen.gpt++;
          return reply('VERDICT: FIX\n1. name the breakpoint');
        },
      },
      {
        id: 'gemini',
        capabilities: [],
        async send(messages: readonly Message[]): Promise<Turn> {
          seen.gemini++;
          geminiPrompt = messages[0]?.content ?? '';
          return reply('VERDICT: FIX\n1. write the code');
        },
      },
    ],
  }), 'fix the auth check in src/a.ts');
  assert.equal(seen.gpt, 1, 'round 0 reviewed by gpt');
  assert.equal(seen.gemini, 0, 'nobody new was brought in');
  assert.equal(geminiPrompt, '');
  assert.equal(seen.work, 2, 'one fix round ran');
  assert.ok(records.some((r) => r.t === 'supervisor' && r.verdict === 'SKIPPED' && /waits on your decision/.test(r.text ?? '')));
  assert.notEqual(records.filter((r) => r.t === 'outcome').at(-1)?.status, 'rejected');
});

test('when the round-0 reviewer is down, the next one gets its verdict in the prompt', async () => {
  const work = await repo();
  let gptCalls = 0;
  let geminiPrompt = '';
  let file = 0;
  await session(work, () => ({
    worker: {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write', 'judgement'],
      async send(messages: readonly Message[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') return { text: '', toolCalls: [{ id: `d${file}`, name: 'done', input: { report: 'ok' } }], stop: 'tools' };
        file++;
        return { text: '', toolCalls: [{ id: `w${file}`, name: 'write', input: { path: `src/o${file}.ts`, content: `export const v = ${file};\n` } }], stop: 'tools' };
      },
    },
    supervisors: [
      {
        id: 'gpt',
        capabilities: [],
        async send(messages: readonly Message[]): Promise<Turn> {
          if ((messages[0]?.content ?? '').includes('Give the agent its DIRECTION')) return reply('VERDICT: PROCEED\nDIRECTION: x');
          gptCalls++;
          if (gptCalls > 1) throw new Error('websocket closed by server before response.completed');
          return reply('VERDICT: FIX\n1. implementation is not needed; just name the breakpoint');
        },
      },
      {
        id: 'gemini',
        capabilities: [],
        async send(messages: readonly Message[]): Promise<Turn> {
          geminiPrompt = messages[0]?.content ?? '';
          return reply('VERDICT: PASS');
        },
      },
    ],
  }), 'fix the auth check in src/a.ts');
  assert.match(geminiPrompt, /round 0, gpt: FIX\n1\. implementation is not needed/);
});

test('after the last FIX the owner can accept the work, once', async () => {
  const work = await repo();
  let file = 0;
  let accepted: Response | undefined;
  let again: Response | undefined;
  const records = await session(work, () => ({
    worker: {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write', 'judgement'],
      async send(messages: readonly Message[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') return { text: '', toolCalls: [{ id: `d${file}`, name: 'done', input: { report: 'ok' } }], stop: 'tools' };
        file++;
        return { text: '', toolCalls: [{ id: `w${file}`, name: 'write', input: { path: `src/o${file}.ts`, content: `export const v = ${file};\n` } }], stop: 'tools' };
      },
    },
    supervisors: [
      {
        id: 'gpt',
        capabilities: [],
        async send(messages: readonly Message[]): Promise<Turn> {
          if ((messages[0]?.content ?? '').includes('Give the agent its DIRECTION')) return reply('VERDICT: PROCEED\nDIRECTION: x');
          return reply(`VERDICT: FIX\n1. item ${file}`);
        },
      },
    ],
  }), 'fix the auth check in src/a.ts', async (post, id) => {
    accepted = await post(`/api/session/${id}/accept-review`, {});
    again = await post(`/api/session/${id}/accept-review`, {});
  });
  const outcomes = records.filter((r) => r.t === 'outcome');
  assert.equal(outcomes.at(-2)?.status, 'rejected');
  assert.equal(outcomes.at(-1)?.status, 'accepted');
  assert.equal(accepted?.status, 200);
  assert.equal(again?.status, 409, 'nothing left to accept');
  assert.equal(records.filter((r) => r.t === 'supervisor' && r.stage === 'escalated').length, 0, 'the items are said once, not three times');
});

test('the first write in a shared checkout holding another session\'s files moves the session into its own worktree', async () => {
  const work = await repo();
  // Another session's uncommitted work, already there when this one starts.
  await writeFile(join(work, 'theirs.ts'), 'export const theirs = 1;\n');
  const vault = await mkdtemp(join(tmpdir(), 'senka-scope-vault-'));
  let note = '';
  const records = await session(work, () => ({
    worker: {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write'],
      async send(messages: readonly Message[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') {
          note = String(last.content);
          return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
        }
        return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'src/mine.ts', content: 'export const mine = 1;\n' } }], stop: 'tools' };
      },
    },
    supervisors: [],
  }), 'rename the button label', undefined, vault);
  const dir = records.find((r) => r.t === 'moved')?.workDir;
  try {
    assert.ok(dir, 'a move was recorded');
    // The owner's log names the branch the work went to, not the origin's.
    const days = await readdir(join(vault, 'Daily'));
    const log = await readFile(join(vault, 'Daily', days[0] ?? ''), 'utf8');
    assert.match(log, /wip\/session-/, 'the journal records the worktree branch');
    assert.match(note, /NOTE FROM SENKA: .*own worktree/);
    assert.equal(existsSync(join(dir, 'src', 'mine.ts')), true, 'the write landed in the new worktree');
    assert.equal(existsSync(join(work, 'src', 'mine.ts')), false, 'and not in the shared checkout');
    assert.equal(existsSync(join(work, 'theirs.ts')), true, "the other session's file is untouched");
  } finally {
    if (dir !== undefined) {
      await run('git', ['worktree', 'remove', '--force', dir], { cwd: work }).catch(() => undefined);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  }
});

test('the first write in a clean shared checkout still gets its own worktree', async () => {
  const work = await repo();
  const records = await session(work, () => ({
    worker: {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write'],
      async send(messages: readonly Message[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
        return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'src/mine.ts', content: 'export const mine = 1;\\n' } }], stop: 'tools' };
      },
    },
    supervisors: [],
  }), 'rename the button label', undefined, undefined, true);
  const dir = records.find((r) => r.t === 'moved')?.workDir;
  try {
    assert.ok(dir, 'a clean main checkout is not shared by a writing session');
    assert.equal(existsSync(join(dir, 'src', 'mine.ts')), true);
    assert.equal(existsSync(join(work, 'src', 'mine.ts')), false);
  } finally {
    if (dir !== undefined) {
      await run('git', ['worktree', 'remove', '--force', dir], { cwd: work }).catch(() => undefined);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
    }
  }
});

test("a delegated sub-task's writes are reported as the caller's", async () => {
  const work = await repo();
  const seen: string[] = [];
  let step = 0;
  const provider: Provider = {
    id: 'claude',
    capabilities: ['shell', 'repo', 'write'],
    async send(): Promise<Turn> {
      step++;
      if (step === 1) return { text: '', toolCalls: [{ id: 'w', name: 'write', input: { path: 'src/d.ts', content: 'x\n' } }], stop: 'tools' };
      return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
    },
  };
  await delegate({ provider, ctx: { workDir: work, scope: [] }, system: 's', task: 't', allowWrite: true, onTouched: (p) => seen.push(...p) });
  assert.deepEqual(seen, [join(work, 'src', 'd.ts')]);
});

test('in a worktree of its own, every change is the session\'s and is reviewed', async () => {
  const main = await repo();
  const wt = join(main, '..', `${main.split(/[\\/]/).pop()}-own`);
  await run('git', ['worktree', 'add', wt, '-b', 'own'], { cwd: main });
  let reviews = 0;
  try {
    await session(wt, (dir) => ({
      worker: {
        id: 'claude',
        capabilities: ['shell', 'repo', 'write', 'judgement'],
        async send(messages: readonly Message[]): Promise<Turn> {
          const last = messages[messages.length - 1];
          if (last?.role === 'tool') return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
          // A change the loop cannot attribute (made across a read-only command).
          await writeFile(join(dir, 'made.ts'), 'export const m = 1;\n');
          return { text: '', toolCalls: [{ id: 'r', name: 'bash', input: { command: 'git status --short' } }], stop: 'tools' };
        },
      },
      supervisors: [
        {
          id: 'gpt',
          capabilities: [],
          async send(messages: readonly Message[]): Promise<Turn> {
            if ((messages[0]?.content ?? '').includes('Give the agent its DIRECTION')) return reply('VERDICT: PROCEED\nDIRECTION: x');
            reviews++;
            return reply('VERDICT: PASS');
          },
        },
      ],
    }), 'fix the auth check in src/a.ts');
    assert.equal(reviews, 1, 'nobody else writes in its own worktree, so nothing is filed as foreign');
  } finally {
    await run('git', ['worktree', 'remove', '--force', wt], { cwd: main }).catch(() => undefined);
  }
});

test('a read-only Git search with a quoted alternation never makes a worktree', async () => {
  const work = await repo();
  let output = '';
  const records = await session(work, () => ({
    worker: {
      id: 'claude',
      capabilities: ['shell', 'repo', 'write'],
      async send(messages: readonly Message[]): Promise<Turn> {
        const last = messages[messages.length - 1];
        if (last?.role === 'tool') {
          output = last.content;
          return { text: '', toolCalls: [{ id: 'd', name: 'done', input: { report: 'ok' } }], stop: 'tools' };
        }
        return { text: '', toolCalls: [{ id: 'r', name: 'bash', input: { command: "git grep -n -E 'x|missing' HEAD -- README.md" } }], stop: 'tools' };
      },
    },
    supervisors: [],
  }), 'explain the repository');
  assert.match(output, /HEAD:README\.md:1:x/);
  assert.equal(records.some((r) => r.t === 'moved'), false);
  assert.doesNotMatch(JSON.stringify(records), /install dependencies/);
});
