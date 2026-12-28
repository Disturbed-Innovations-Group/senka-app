import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Daemon } from './daemon.ts';
import type { Provider, Turn } from './providers.ts';

const done = (report: string): Turn => ({ text: '', toolCalls: [{ id: 'done', name: 'done', input: { report } }], stop: 'tools' });
const waitFor = async (why: string, ok: () => Promise<boolean>): Promise<void> => {
  // Each step is a whole turn (worktree + git); on a loaded machine one takes 10-20 s.
  const until = Date.now() + 120_000;
  while (!(await ok())) {
    if (Date.now() > until) throw new Error(`timed out: ${why}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
};

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'senka-handoff-'));
  const git = (...args: string[]) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  await writeFile(join(dir, 'README.md'), 'x\n');
  git('add', 'README.md'); git('commit', '-qm', 'init'); git('branch', 'development');
  return dir;
}

async function run(steps: readonly { role: string; instruction: string }[], reports: readonly string[]): Promise<{ records: { t: string; text?: string }[]; seen: string[]; merges: number; refused: number }> {
  const workDir = await repo();
  const seen: string[] = [];
  let merges = 0;
  let refused = 0;
  const tried = new Set<number>();
  const provider: Provider = {
    id: 'fake', capabilities: [],
    async send(messages, tools): Promise<Turn> {
      const text = messages.map((m) => String(m.content ?? '')).join('\n');
      const i = steps.findIndex((step) => text.includes(`Your part: ${step.instruction}`));
      const merge = tools.find((t) => t.name.includes('submit_merge'));
      // Each worker tries to merge once; the daemon must refuse it, as for any subtask.
      if (merge !== undefined && !tried.has(i)) {
        tried.add(i);
        seen.push(text);
        return { text: '', toolCalls: [{ id: `m${i}`, name: merge.name, input: { branch: 'x' } }], stop: 'tools' };
      }
      if (!tried.has(i)) { tried.add(i); seen.push(text); }
      else if (/this is a subtask/.test(JSON.stringify(messages))) refused++;
      else merges++;
      if (reports[i] === '') throw new Error('worker failed');
      return done(reports[i] ?? 'unexpected');
    },
  };
  const stateRoot = await mkdtemp(join(tmpdir(), 'senka-handoff-state-'));
  const daemon = new Daemon({ port: 0, stateRoot, providers: [provider], system: 'test' });
  const { port, close } = await daemon.start();
  const base = `http://127.0.0.1:${port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const made = await post('/api/session', { title: 'parent', workDir, scope: [], goal: 'g', doneWhen: 'd', proveBeforeDone: false });
    const parent = ((await made.json()) as { id: string }).id;
    const started = await post(`/api/session/${parent}/handoff`, { goal: 'goal', steps });
    assert.equal(started.status, 200);
    await waitFor('handoff to finish', async () => {
      const s = await (await fetch(`${base}/api/session/${parent}`)).json() as { records: { t: string; text?: string }[] };
      return s.records.some((r) => r.t === 'assistant' && (r.text ?? '').includes('senka:form')) || s.records.some((r) => r.t === 'assistant' && (r.text ?? '').startsWith('Handoff stopped'));
    });
    const snapshot = await (await fetch(`${base}/api/session/${parent}`)).json() as { records: { t: string; text?: string }[] };
    return { records: snapshot.records, seen, merges, refused };
  } finally { await close(); }
}

test('handoff runs serially, passes the prior report, asks the owner, and refuses every merge', async () => {
  const steps = [{ role: 'writer', instruction: 'write' }, { role: 'reviewer', instruction: 'review' }];
  const r = await run(steps, ['first report', 'second report']);
  assert.equal(r.seen.length, 2);
  assert.doesNotMatch(r.seen[0]!, /first report/);
  assert.match(r.seen[1]!, /first report/);
  const card = r.records.find((x) => x.t === 'assistant' && (x.text ?? '').includes('senka:form'))?.text ?? '';
  assert.match(card, /Approve/); assert.match(card, /Send back for changes/); assert.match(card, /Reject/);
  assert.equal(r.merges, 0, 'no merge went through');
  assert.equal(r.refused, 2, 'both workers were told they may not merge');
});

test('handoff stops visibly when a step fails', async () => {
  const steps = [{ role: 'writer', instruction: 'write' }, { role: 'reviewer', instruction: 'review' }];
  const r = await run(steps, ['first report', '']);
  const stopped = r.records.find((x) => x.t === 'assistant' && (x.text ?? '').startsWith('Handoff stopped'))?.text ?? '';
  assert.match(stopped, /step 2/);
});
